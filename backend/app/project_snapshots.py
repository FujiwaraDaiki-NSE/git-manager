"""SQLite-backed Git observations; dynamic project fields are composed per read."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import threading
import time

from app import config, github, project, project_facts, scanner
from app.bus import bus

_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="project-snapshot")
_guard = threading.Lock()
_locks: dict[str, threading.Lock] = {}
_running: set[str] = set()
# 解析済み観測は大規模プロジェクトで1件数百MBになるため、最近読んだ分だけ保持する。
_PARSED_FACTS_LIMIT = 4
_parsed_facts: dict[tuple[Path, str], tuple[str, float, dict, dict]] = {}


@contextmanager
def _connection():
    config.DATA_DIR.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(config.DATA_DIR / "project-snapshots.sqlite3", timeout=30)
    connection.execute("""CREATE TABLE IF NOT EXISTS project_snapshots (
        project_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
        observed_at REAL NOT NULL, facts TEXT NOT NULL,
        failed_fingerprint TEXT, error TEXT)""")
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def load(project_id, *, metadata_only=False):
    if not (config.DATA_DIR / "project-snapshots.sqlite3").exists():
        return None
    cache_key = (config.DATA_DIR, project_id)
    cached = None
    parameters = (project_id,)
    facts_column = "NULL"
    if not metadata_only:
        with _guard:
            cached = _parsed_facts.get(cache_key)
        if cached is None:
            facts_column = "facts"
        else:
            # Read metadata and choose whether to return facts from the same SQLite row.
            facts_column = "CASE WHEN fingerprint = ? AND observed_at = ? THEN NULL ELSE facts END"
            parameters = (cached[0], cached[1], project_id)
    with _connection() as connection:
        row = connection.execute(
            f"SELECT fingerprint, observed_at, {facts_column}, failed_fingerprint, error FROM project_snapshots WHERE project_id = ?",
            parameters,
        ).fetchone()
    if row is None:
        return None
    fingerprint, observed_at, raw_facts, failed_fingerprint, error = row
    facts = None
    if cached is not None and raw_facts is None:
        facts = cached[2]
        with _guard:
            # Keep recently read projects at the end; the oldest entry is dropped first.
            if _parsed_facts.get(cache_key) is cached:
                _parsed_facts[cache_key] = _parsed_facts.pop(cache_key)
    elif not metadata_only:
        facts = json.loads(raw_facts)
        with _guard:
            # A slow reader must not replace an entry published while it was parsing.
            if _parsed_facts.get(cache_key) is cached:
                _parsed_facts.pop(cache_key, None)
                _parsed_facts[cache_key] = (fingerprint, observed_at, facts, {})
                while len(_parsed_facts) > _PARSED_FACTS_LIMIT:
                    del _parsed_facts[next(iter(_parsed_facts))]
    return {"fingerprint": fingerprint, "observed_at": observed_at, "facts": facts, "failed_fingerprint": failed_fingerprint, "error": error}


def _scan_snapshot_files(root: Path):
    if not root.is_dir():
        return
    directories = [str(root)]
    while directories:
        try:
            with os.scandir(directories.pop()) as entries:
                children = list(entries)
        except OSError:
            continue
        for entry in children:
            if entry.is_dir(follow_symlinks=False):
                directories.append(entry.path)
            elif not entry.name.endswith(".lock"):
                if entry.is_symlink():
                    # DirEntry.is_file() would cache the target stat, hiding a later deletion.
                    if Path(entry.path).is_file():
                        yield entry.path, entry
                elif entry.is_file(follow_symlinks=False):
                    # A filesystem without d_type can cache stat during the type checks.
                    yield entry.path, None


def fingerprint(repo):
    """Track shared refs/reflogs plus every private HEAD and index, without Git."""
    layout = scanner.repo_layout(repo)
    if layout is None:
        raise RuntimeError("Gitディレクトリを取得できません")
    common = Path(layout.common_git_dir)
    files: dict[str, os.DirEntry[str] | None] = {
        str(common / name): None for name in ("HEAD", "index", "config", "packed-refs", "shallow", "info/grafts")
    }
    for name in ("refs", "logs", "worktrees"):
        files.update(_scan_snapshot_files(common / name))
    values = []
    # Match Path ordering by comparing components, including when a directory shares a prefix with a file.
    for path in sorted(files, key=lambda path: path.split(os.sep)):
        entry = files[path]
        try:
            stat = os.stat(path) if entry is None else entry.stat()
        except FileNotFoundError:
            values.append((path, None))
        else:
            values.append((path, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size))
    return hashlib.sha256(json.dumps([2, values]).encode()).hexdigest()


def _validate(result):
    if result is None or result["graph"] is None or result["branch_rows"] is None:
        raise RuntimeError("プロジェクトのGit情報を取得できませんでした")


def _build(repo, project_id, state_rows, repo_lock, range_name="7d", saved=None):
    # Extend unchanged observations only when the all graph is requested.
    for _ in range(3):
        with repo_lock:
            before = fingerprint(repo)
            facts = deepcopy(saved["facts"]) if saved is not None and saved["fingerprint"] == before else {}
            with project_facts.using(facts):
                for build_range in (("7d", "all") if range_name == "all" else ("7d",)):
                    result = project.build(repo, project_id, state_rows, range_name=build_range, github_data=github.unavailable("PR情報は未取得です"))
                    _validate(result)
            after = fingerprint(repo)
        if before == after:
            observed_at = time.time()
            with _connection() as connection:
                connection.execute("""INSERT INTO project_snapshots VALUES (?, ?, ?, ?, NULL, NULL)
                    ON CONFLICT(project_id) DO UPDATE SET fingerprint=excluded.fingerprint,
                    observed_at=excluded.observed_at, facts=excluded.facts,
                    failed_fingerprint=NULL, error=NULL""", (project_id, after, observed_at, json.dumps(facts, ensure_ascii=False)))
            return load(project_id)
    raise RuntimeError("Git状態が計算中に変化しました。再取得してください")


def _lock(project_id):
    with _guard:
        return _locks.setdefault(project_id, threading.Lock())


def _refresh(repo, project_id, state_rows, repo_lock):
    current = None
    try:
        with _lock(project_id):
            saved = load(project_id, metadata_only=True)
            current = fingerprint(repo)
            if saved is not None and saved["fingerprint"] == current:
                return
            _build(repo, project_id, state_rows, repo_lock)
    except Exception as error:
        with _connection() as connection:
            connection.execute("UPDATE project_snapshots SET failed_fingerprint=?, error=? WHERE project_id=?", (current, str(error), project_id))
    finally:
        with _guard:
            _running.discard(project_id)
        bus.publish_threadsafe("project", {"id": project_id})


def retry_failed(project_ids):
    """An explicit refresh/rescan may retry a failed observation unchanged."""
    if not (config.DATA_DIR / "project-snapshots.sqlite3").exists():
        return
    with _connection() as connection:
        connection.executemany("UPDATE project_snapshots SET failed_fingerprint=NULL, error=NULL WHERE project_id=? AND error IS NOT NULL", [(item,) for item in project_ids])


def refresh_existing(repo, project_id, state_rows, repo_lock):
    saved = load(project_id, metadata_only=True)
    if saved is None:
        return
    current = fingerprint(repo)
    if saved["fingerprint"] == current or saved["failed_fingerprint"] == current:
        return
    with _guard:
        if project_id in _running:
            return
        _running.add(project_id)
    bus.publish_threadsafe("project", {"id": project_id})
    _executor.submit(_refresh, repo, project_id, deepcopy(state_rows), repo_lock)


def _shareable_git_result(key, value):
    # Keep raw command results only. Failed commands and walks that silently
    # omit missing objects must be retried if objects arrive without ref changes.
    if '"--ignore-missing"' in key:
        return False
    if key.startswith('["app.gitinfo._run", '):
        return isinstance(value, str)
    if key.startswith('["app.gitinfo._run_with_status", '):
        return value[1] == 0
    return False


def get(repo, project_id, state_rows, repo_lock, range_name, as_of, load_github):
    saved = load(project_id)
    graph_key = json.dumps([project.GRAPH_OBSERVATION_KEY, [repo, None if range_name == "all" else project.MAX_PROJECT_COMMITS]], sort_keys=True, ensure_ascii=False)
    if saved is None or graph_key not in saved["facts"]:
        with _lock(project_id):
            saved = load(project_id)
            if saved is None or graph_key not in saved["facts"]:
                saved = _build(repo, project_id, state_rows, repo_lock, range_name, saved)
    current = fingerprint(repo)
    stale = current != saved["fingerprint"]
    failed = stale and saved["failed_fingerprint"] == current
    if stale and not failed:
        refresh_existing(repo, project_id, state_rows, repo_lock)
    base_facts = saved["facts"]
    request_facts = base_facts.copy()
    cache_key = (config.DATA_DIR, project_id)
    cached = None
    if not stale:
        with _guard:
            entry = _parsed_facts.get(cache_key)
            if entry is not None and entry[2] is base_facts:
                cached = entry
                request_facts.update(entry[3])
    with project_facts.using(request_facts):
        result = project.build(repo, project_id, state_rows, range_name=range_name, as_of=as_of, github_data=load_github())
    if result is None:
        raise RuntimeError("プロジェクト情報の合成に失敗しました")
    if cached is not None:
        additional = {
            key: value for key, value in request_facts.items()
            if key not in base_facts and _shareable_git_result(key, value)
        }
        with _guard:
            if _parsed_facts.get(cache_key) is cached:
                for key, value in additional.items():
                    cached[3].setdefault(key, value)
    result["snapshot"] = {"observed_at": saved["observed_at"], "status": "failed" if failed else "refreshing" if stale else "ready", "error": saved["error"] if failed else None}
    return result
