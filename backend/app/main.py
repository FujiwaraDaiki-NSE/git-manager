"""gitdash backend。読み取り専用。fetch 以外は git に書き込まない。"""
from __future__ import annotations

import asyncio
import json
import os
import re
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any, Callable

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app import compare, file_history, stashes, tags, reflog, repository_files, blame, worktree_diff
from app import content_search, ignore_inspector, file_attributes
from app import conflict_inspector, commit_containment, tree_sizes
from app import agent_events, branch_history, branch_ref_relations, config, detail, github, gitinfo, graph, mcp_server, paths, project, project_snapshots, scanner, store
from app.bus import bus
from app.watcher import Watcher

# ホストパスをキーにした現在の状態
STATE: dict[str, dict[str, Any]] = {}
STATE_LOCK = threading.Lock()
_pending_snapshot_checks: dict[str, str] = {}
_running_snapshot_checks: set[str] = set()

pool = ThreadPoolExecutor(max_workers=config.WORKERS, thread_name_prefix="git")
refresh_pool = ThreadPoolExecutor(max_workers=config.WORKERS, thread_name_prefix="refresh")
fetch_pool = ThreadPoolExecutor(max_workers=config.FETCH_WORKERS, thread_name_prefix="fetch")
github_pr_pool = ThreadPoolExecutor(max_workers=config.GITHUB_PR_WORKERS, thread_name_prefix="github-pr")

scanning = {"active": False, "found": 0}
fetching = {"active": False, "total": 0, "done": 0, "failed": 0}
watcher: Watcher | None = None

# Git処理と重なるイベントは短時間まとめ、抑制期間の終了後に取得する。
# 読み取り専用statusではoptional lockを無効にして自己更新を防ぐ。
SUPPRESS_SEC = 3.0
_suppress: dict[str, float] = {}

# 同一リポジトリで git を並行実行すると index.lock を奪い合って壊れる
_repo_locks: dict[str, threading.Lock] = {}
_repo_locks_guard = threading.Lock()

# Fetches share refs across worktrees, but must not block interactive reads.
_fetch_locks: dict[str, threading.Lock] = {}
_fetch_locks_guard = threading.Lock()

# inotify は 1 操作で複数イベントを出すのでまとめてから叩く
DEBOUNCE_SEC = 1.0
_pending: set[str] = set()
_pending_task: asyncio.Task | None = None

MAX_GRAPH_LIMIT = 2_000


class _RefreshResult(dict[str, Any]):
    """A refresh result with worker-side publication and fetch information."""

    def __init__(self, values: dict[str, Any], *, state_published: bool = False, fetch_unchanged: bool = False) -> None:
        super().__init__(values)
        self.state_published = state_published
        self.fetch_unchanged = fetch_unchanged


def _repo_lock_key(host_path: str) -> str:
    """Use one lock for every worktree belonging to the same repository."""
    with STATE_LOCK:
        known = STATE.get(host_path)
        common = known.get("common_dir") if known else None
    if common:
        return os.path.realpath(os.path.abspath(common))

    container_path = paths.to_container(host_path)
    layout = scanner.repo_layout(container_path)
    if layout is not None:
        return os.path.realpath(os.path.abspath(paths.to_host(layout.common_root)))
    return os.path.realpath(os.path.abspath(host_path))


def _repo_lock(host_path: str) -> threading.Lock:
    """Return the lock shared by the main repository and linked worktrees."""
    key = _repo_lock_key(host_path)
    with _repo_locks_guard:
        lock = _repo_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _repo_locks[key] = lock
        return lock


def _fetch_lock(host_path: str) -> threading.Lock:
    """Return the fetch lock shared by all worktrees of a repository."""
    key = _repo_lock_key(host_path)
    with _fetch_locks_guard:
        lock = _fetch_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _fetch_locks[key] = lock
        return lock


def _repo_context(host_path: str) -> dict[str, Any]:
    """Copy worktree metadata needed when a cached row is refreshed."""
    with STATE_LOCK:
        known = STATE.get(host_path, {})
        return {
            key: known[key]
            for key in (
                "common_dir",
                "is_worktree",
                "worktree_state",
                "worktree",
                "merged",
                "merged_branches",
                "merged_branch",
                "branch",
                "detached",
            )
            if key in known
        }


def _known_repo(host_path: str) -> str:
    with STATE_LOCK:
        if host_path not in STATE:
            raise HTTPException(status_code=404, detail="リポジトリが見つかりません")
    return paths.to_container(host_path)


def _build_graph_sync(
    host_path: str,
    repo: str,
    all_refs: bool,
    limit: int,
) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return graph.build(repo, all_refs, limit)


def _get_commit_sync(host_path: str, repo: str, commit_hash: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return detail.get_commit(repo, commit_hash)


def _get_branch_history_sync(host_path: str, repo: str, heads: list[str], offset: int) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return branch_history.read_page(repo, heads, offset)


def _get_branches_sync(host_path: str, repo: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return detail.get_branches(repo)



def _get_submodules_sync(host_path: str, repo: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return detail.get_submodules(repo)


def _get_submodule_subject_sync(host_path: str, repo: str, submodule: str, recorded_commit: str) -> str | None:
    with _repo_lock(host_path):
        return detail.get_submodule_subject(repo, submodule, recorded_commit)


def _get_submodule_files_sync(host_path: str, repo: str, submodule: str, recorded_commit: str) -> list[dict[str, Any]] | None:
    with _repo_lock(host_path):
        return detail.get_submodule_files(repo, submodule, recorded_commit)


def _read_stashes_sync(host_path: str, repo: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return stashes.get_stashes(repo)


def _read_stash_sync(host_path: str, repo: str, commit_hash: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return stashes.get_stash(repo, commit_hash)


def _search_stash_saved_path_sync(host_path: str, repo: str, hashes: list[str], file: str) -> dict[str, list[str]] | None:
    with _repo_lock(host_path):
        return stashes.search_saved_path(repo, hashes, file)


def _compare_sync(
    host_path: str, repo: str, base: str, target: str, mode: str,
    read_comparison: Callable[[str, str, str, str], dict[str, Any]],
) -> dict[str, Any]:
    with _repo_lock(host_path):
        return read_comparison(repo, base, target, mode)


def _file_history_sync(host_path: str, repo: str, revision: str, file: str, follow: bool, offset: int) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return file_history.get_file_history(repo, revision, file, follow, offset)



def _tags_sync(host_path: str, repo: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return tags.get_tags(repo)


def _tag_sync(host_path: str, repo: str, name: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return tags.get_tag(repo, name)


def _reflog_sync(host_path: str, repo: str, ref: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return reflog.get_reflog(repo, ref)



def _repository_files_sync(host_path: str, repo: str, revision: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return repository_files.list_files(repo, revision)


def _repository_file_sync(host_path: str, repo: str, revision: str, file: str, text_only: bool) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        read = repository_files.get_file_text if text_only else repository_files.get_file
        return read(repo, revision, file)


def _blame_sync(host_path: str, repo: str, revision: str, file: str, start: int, end: int) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return blame.get_blame(repo, revision, file, start, end)


def _worktree_diff_sync(host_path: str, repo: str, stage: str, file: str | None, ignore_whitespace: bool) -> dict[str, Any]:
    with _repo_lock(host_path):
        return worktree_diff.get_worktree_diff(repo, stage, file, ignore_whitespace)


def _content_search_sync(host_path: str, repo: str, revision: str, query: str, case_sensitive: bool, directory: str, comparison: bool) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return content_search.get_content_search(repo, revision, query, case_sensitive, directory, comparison)


def _ignored_sync(host_path: str, repo: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return ignore_inspector.inventory_ignored(repo)


def _check_ignore_sync(host_path: str, repo: str, candidates: list[str]) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return ignore_inspector.check_ignore(repo, candidates)


def _eol_sync(host_path: str, repo: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return file_attributes.get_eol_inventory(repo)


def _attributes_sync(host_path: str, repo: str, candidates: list[str], mode: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return file_attributes.inspect_attributes(repo, candidates, mode)


def _conflicts_sync(host_path: str, repo: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return conflict_inspector.get_conflicts(repo)


def _conflict_stage_sync(host_path: str, repo: str, file: str, stage: int, expected_hash: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return conflict_inspector.get_conflict_stage(repo, file, stage, expected_hash)


def _conflict_comparison_sync(
    host_path: str, repo: str, file: str, from_stage: int, to_stage: int, from_hash: str, to_hash: str,
) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return conflict_inspector.get_conflict_comparison(repo, file, from_stage, to_stage, from_hash, to_hash)


def _containment_sync(
    host_path: str, repo: str, revision: str, ref_type: commit_containment.ContainmentRefType,
) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return commit_containment.get_containment(repo, revision, ref_type)


def _tree_sizes_sync(host_path: str, repo: str, revision: str) -> dict[str, Any] | None:
    with _repo_lock(host_path):
        return tree_sizes.get_tree_sizes(repo, revision)


def _get_project_sync(
    host_path: str,
    repo: str,
    project_id: str,
    state_rows: dict[str, dict[str, Any]],
    range_name: str,
    as_of: datetime | None = None,
) -> dict[str, Any] | None:
    """Build one project payload while sharing the repository Git lock."""
    merged_future = github_pr_pool.submit(github.load, repo)
    open_future = github_pr_pool.submit(github.load_open, repo)
    return project_snapshots.get(repo, project_id, state_rows, _repo_lock(host_path), range_name, as_of,
                                 lambda: {**merged_future.result(), "open": open_future.result()})


def _queue_project_snapshot_check(row: dict[str, Any]) -> None:
    project_id = row.get("common_dir")
    if not isinstance(project_id, str):
        return
    with STATE_LOCK:
        already_pending = project_id in _pending_snapshot_checks
        _pending_snapshot_checks[project_id] = row["path"]
        # During a running check, this entry requests one follow-up check.
        if not already_pending and project_id not in _running_snapshot_checks:
            refresh_pool.submit(_refresh_project_snapshot, project_id)


def _refresh_project_snapshot(project_id: str) -> None:
    try:
        with STATE_LOCK:
            host_path = _pending_snapshot_checks.pop(project_id)
            _running_snapshot_checks.add(project_id)
            siblings = {path: dict(item) for path, item in STATE.items() if item.get("common_dir") == project_id or path == project_id}
        representative = next((path for path, item in siblings.items() if item.get("is_worktree") is False), host_path)
        project_snapshots.refresh_existing(paths.to_container(representative), project_id, siblings, _repo_lock(representative))
    finally:
        with STATE_LOCK:
            _running_snapshot_checks.discard(project_id)
            if project_id in _pending_snapshot_checks:
                refresh_pool.submit(_refresh_project_snapshot, project_id)


def _store_repo(repo: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Keep fetch observations shared by common repository, including failures."""
    with STATE_LOCK:
        existing = STATE.get(repo["path"], {})
        merged = {**existing, **repo}
        common = merged.get("common_dir")
        siblings = [row for row in STATE.values() if common is not None and row.get("common_dir") == common]
        observations = [row["fetch_status"] for row in [*siblings, merged] if row.get("fetch_status") is not None]
        latest = max(observations, key=lambda item: item["attempted_at"], default=None)
        successes = [row["fetched_at"] for row in [*siblings, merged] if row.get("fetched_at") is not None]
        last_success = max(successes, default=None)
        merged.update(fetch_status=latest, fetched_at=last_success)
        STATE[repo["path"]] = merged
        changed = []
        for row in siblings:
            if row["path"] != repo["path"] and (row.get("fetch_status") != latest or row.get("fetched_at") != last_success):
                row.update(fetch_status=latest, fetched_at=last_success)
                changed.append(dict(row))
        return merged, changed


def _upsert(repo: dict[str, Any]) -> None:
    merged, siblings = _store_repo(repo)
    for row in [merged, *siblings]:
        bus.publish("repo", row)
    _queue_project_snapshot_check(merged)


def _upsert_threadsafe(repo: dict[str, Any]) -> None:
    """Store and publish rows from a worker thread on the event loop."""
    merged, siblings = _store_repo(repo)
    for row in [merged, *siblings]:
        bus.publish_threadsafe("repo", row)
    _queue_project_snapshot_check(merged)


def _remove_threadsafe(host_path: str) -> None:
    """Remove a stale project member and notify both SSE and the watcher."""
    with STATE_LOCK:
        removed = STATE.pop(host_path, None)
    if removed is None:
        return
    if watcher is not None:
        watcher.unwatch(paths.to_container(host_path))
    bus.publish_threadsafe("removed", {"path": host_path})


def _stub(
    container_path: str,
    mtime: float,
    context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """探索で見つかった直後の、まだ git を叩いていない行。"""
    stub = {
        "path": paths.to_host(container_path),
        "name": os.path.basename(container_path.rstrip("/")),
        "activity": mtime,
        "pending": True,
    }
    if context:
        stub.update(context)
    return stub


def _suppress_key(host_path: str) -> str:
    return _repo_lock_key(host_path)


def _fetch_fingerprint(container: str) -> str | None:
    try:
        return project_snapshots.fingerprint(container)
    except (OSError, RuntimeError):
        # An unreadable fingerprint cannot establish that the fetch was a no-op.
        return None


def _refresh_sync(
    host_path: str,
    fetch: bool = False,
    context: dict[str, Any] | None = None,
    refresh_project_metadata: bool = False,
) -> dict[str, Any] | None:
    container = paths.to_container(host_path)
    with STATE_LOCK:
        existing_fetched_at = STATE.get(host_path, {}).get("fetched_at")
        existing_fetch_status = STATE.get(host_path, {}).get("fetch_status")
    context = context if context is not None else _repo_context(host_path)
    if refresh_project_metadata and not context.get("common_dir"):
        layout = scanner.repo_layout(container)
        if layout is not None:
            context = {
                **context,
                "common_dir": paths.to_host(layout.common_root),
            }
    # Network I/O must not hold the lock shared with interactive reads.
    fetch_status = None
    fetch_unchanged = False
    if fetch and config.FETCH_ENABLED:
        with _fetch_lock(host_path):
            before = _fetch_fingerprint(container)
            fetch_status = gitinfo.do_fetch(container)
            if fetch_status is not None and fetch_status["result"] == "success" and before is not None:
                fetch_unchanged = before == _fetch_fingerprint(container)
    project_result: dict[str, Any] | None = None
    target_confirmed_absent = False
    state_published = False
    with _repo_lock(host_path):
        # Set suppression before listing metadata as worktree add/remove also
        # changes the shared gitdir and would otherwise schedule a duplicate
        # refresh while this one is reconciling the project.
        suppress_until = time.time() + SUPPRESS_SEC
        _suppress[host_path] = suppress_until
        _suppress[_suppress_key(host_path)] = suppress_until
        if refresh_project_metadata and context.get("common_dir"):
            common_host = context["common_dir"]
            # The stored common path can be a separate git directory rather
            # than a checkout.  Run Git from the concrete checkout that
            # triggered this refresh.
            worktrees = gitinfo.list_worktrees(container)
            main_head = worktrees[0].get("head") if worktrees else None
            merged = (
                gitinfo.merged_branches(container, main_head)
                if isinstance(main_head, str)
                else None
            )
            default_branch = gitinfo.default_branch(container)
            if worktrees is not None:
                with STATE_LOCK:
                    common_row = STATE.get(common_host)
                verified_main_host = (
                    common_host
                    if common_row is not None
                    and common_row.get("is_worktree") is False
                    else None
                )
                project_contexts = _worktree_contexts(
                    common_host,
                    worktrees,
                    merged or set(),
                    default_branch,
                    verified_main_host,
                )
                project_result, target_present = _refresh_project_members(
                    common_host,
                    project_contexts,
                    host_path,
                )
                target_confirmed_absent = not target_present
                for path, current_context in project_contexts.items():
                    if _path_key(path) == _path_key(host_path):
                        context = current_context
                        break

        if project_result is not None:
            result = project_result
            state_published = True
        elif target_confirmed_absent:
            result = None
        else:
            result = gitinfo.collect(container, context=context, fetch_status=fetch_status)
            if result.get("fetched_at") is None:
                result["fetched_at"] = existing_fetched_at
            if result.get("fetch_status") is None:
                result["fetch_status"] = existing_fetch_status
        if result is None:
            # The target was confirmed to have disappeared from Git's
            # worktree list.  Keep the removal emitted by reconciliation and
            # do not let _refresh_many reinsert this stale row.
            suppress_until = time.time() + SUPPRESS_SEC
            _suppress[host_path] = suppress_until
            _suppress[_suppress_key(host_path)] = suppress_until
            return None
        result["activity"] = scanner.activity_mtime(container)
        result["pending"] = False
        # git の書き込みが落ち着くまで、取得完了時点から数える
        suppress_until = time.time() + SUPPRESS_SEC
        _suppress[host_path] = suppress_until
        _suppress[_suppress_key(host_path)] = suppress_until
    return _RefreshResult(result, state_published=state_published, fetch_unchanged=fetch_unchanged)


async def _refresh_many(
    host_paths: list[str],
    fetch: bool = False,
    contexts: dict[str, dict[str, Any]] | None = None,
    refresh_project_metadata: bool = False,
) -> None:
    loop = asyncio.get_running_loop()
    executor = fetch_pool if fetch else refresh_pool
    tasks = [
        loop.run_in_executor(
            executor,
            _refresh_sync,
            p,
            fetch,
            (contexts or {}).get(p),
            refresh_project_metadata,
        )
        for p in host_paths
    ]
    for coro in asyncio.as_completed(tasks):
        try:
            result = await coro
            if result is None:
                continue
            _upsert_result = result
            if isinstance(result, _RefreshResult) and result.state_published:
                # A metadata refresh reconciles and publishes the target from
                # its worker thread together with all siblings.
                continue
            _upsert(_upsert_result)
        except Exception:
            continue


def _path_key(path: str) -> str:
    return os.path.normcase(os.path.realpath(os.path.abspath(path)))


def _worktree_contexts(
    common_host: str,
    worktrees: list[dict[str, Any]],
    merged: set[str],
    default_branch: str | None,
    verified_main_host: str | None,
) -> dict[str, dict[str, Any]]:
    """Build current project metadata from Git's worktree and merged refs."""
    common_key = _path_key(common_host)
    checked_out = {
        item.get("branch")
        for item in worktrees
        if item.get("branch")
    }
    main_branch = next(
        (
            item.get("branch")
            for item in worktrees
            if _path_key(paths.to_host(os.path.abspath(str(item.get("path", "")))))
            == common_key
        ),
        None,
    )
    protected = {name for name in (main_branch, default_branch) if name}
    merged_candidates = sorted(merged - protected)
    orphaned = [name for name in merged_candidates if name not in checked_out]

    contexts: dict[str, dict[str, Any]] = {}
    for item in worktrees:
        raw_path = item.get("path")
        if not raw_path:
            continue
        host_path = paths.to_host(os.path.abspath(str(raw_path)))
        is_main = _path_key(host_path) == common_key
        if item.get("administrative_candidate") is True and (
            verified_main_host is None
            or _path_key(host_path) != _path_key(verified_main_host)
        ):
            continue
        # When only a linked worktree from a --separate-git-dir repository is
        # visible, Git reports the common git directory as its first
        # "worktree" record.  It is administration data, not a checkout.
        if is_main and scanner.repo_layout(paths.to_container(host_path)) is None:
            continue
        branch = item.get("branch")
        context: dict[str, Any] = {
            "common_dir": common_host,
            "is_worktree": not is_main,
            "worktree_state": None if is_main else item.get("state"),
            "worktree": host_path if not is_main else None,
            "merged": bool(branch and not is_main and branch in merged),
            "merged_branches": merged_candidates,
            "merged_branch": orphaned[0] if is_main and orphaned else None,
            "branch": branch,
            "detached": bool(item.get("detached", False)),
        }
        contexts[host_path] = context
    return contexts


def _refresh_project_members(
    common_host: str,
    project_contexts: dict[str, dict[str, Any]],
    target_host_path: str,
) -> tuple[dict[str, Any] | None, bool]:
    """Reconcile and refresh every member of one common Git repository.

    This function is called while the common repository lock is held.  Git's
    worktree list is the source of truth: rows absent from it are removed,
    newly listed rows are collected and inserted, and every surviving sibling
    is collected with its current merged/lock/branch context.
    """
    common_key = _path_key(common_host)
    with STATE_LOCK:
        existing_paths = [
            path
            for path, repo in STATE.items()
            if (
                isinstance(repo.get("common_dir"), str)
                and _path_key(repo["common_dir"]) == common_key
            )
            or _path_key(path) == common_key
        ]

    current_by_key = {
        _path_key(path): (path, context)
        for path, context in project_contexts.items()
    }
    current_keys = set(current_by_key)
    for path in existing_paths:
        if _path_key(path) not in current_keys:
            _remove_threadsafe(path)

    target_key = _path_key(target_host_path)
    target_result: dict[str, Any] | None = None
    target_present = target_key in current_by_key

    for path, context in project_contexts.items():
        container_path = paths.to_container(path)
        with STATE_LOCK:
            existing_fetched_at = STATE.get(path, {}).get("fetched_at")
            existing_fetch_status = STATE.get(path, {}).get("fetch_status")
        try:
            result = gitinfo.collect(container_path, context=context)
        except Exception:
            # A single inaccessible sibling must not prevent the rest of the
            # project from being reconciled.
            continue
        result["fetch_status"] = existing_fetch_status
        if existing_fetched_at is not None:
            result["fetched_at"] = existing_fetched_at
        result["path"] = path
        result["activity"] = scanner.activity_mtime(container_path)
        result["pending"] = False
        _upsert_threadsafe(result)
        if _path_key(path) == target_key:
            target_result = result
        if watcher is not None and os.path.isdir(container_path):
            watcher.watch(container_path)

    if not target_present:
        return None, False
    return target_result, True


def _base_worktree_context(container_path: str) -> tuple[str, dict[str, Any]]:
    """Build metadata that can be obtained without starting a git process."""
    host_path = paths.to_host(container_path)
    layout = scanner.repo_layout(container_path)
    if layout is None:
        common_dir = host_path
        is_worktree = False
    else:
        common_dir = paths.to_host(layout.common_root)
        is_worktree = layout.is_worktree
    return host_path, {
        "common_dir": common_dir,
        "is_worktree": is_worktree,
        "worktree_state": None,
        "worktree": host_path if is_worktree else None,
        "merged": False,
    }


def _list_worktrees_sync(
    host_path: str,
) -> tuple[list[dict[str, Any]] | None, set[str] | None, str | None]:
    """List one common repository and its merged branches under one lock."""
    container_path = paths.to_container(host_path)
    with _repo_lock(host_path):
        worktrees = gitinfo.list_worktrees(container_path)
        if worktrees is None:
            return None, None, None
        main_head = worktrees[0].get("head") if worktrees else None
        merged = (
            gitinfo.merged_branches(container_path, main_head)
            if isinstance(main_head, str)
            else None
        )
        default_branch = gitinfo.default_branch(container_path)
    return worktrees, merged, default_branch


async def _discover() -> None:
    """探索し、common repository 単位で範囲外 worktree も補完する。"""
    scanning["active"] = True
    scanning["found"] = 0
    bus.publish("scan", {"active": True, "found": 0})

    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()

    def walk() -> None:
        try:
            for path in scanner.find_repos():
                loop.call_soon_threadsafe(queue.put_nowait, path)
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)

    threading.Thread(target=walk, daemon=True, name="scan").start()

    # key -> (host path, container path, activity mtime, context)
    discovered: dict[str, dict[str, Any]] = {}
    # key -> main/common host path and paths yielded by the filesystem scan
    groups: dict[str, dict[str, Any]] = {}

    def publish_stub(
        container_path: str,
        mtime: float,
        context: dict[str, Any],
        host_path: str,
    ) -> None:
        stub = _stub(container_path, mtime, context)
        # Worktree paths reported by git are canonical state keys.  Keep the
        # explicit host path when the path came from a list outside the scan.
        stub["path"] = host_path
        with STATE_LOCK:
            existing = STATE.get(host_path, {})
            state = {**existing, **stub}
            STATE[host_path] = state
        bus.publish("repo", state)

    def add_record(
        container_path: str,
        mtime: float,
        context: dict[str, Any],
        *,
        publish: bool,
    ) -> str:
        host_path = paths.to_host(container_path)
        key = _path_key(host_path)
        record = discovered.get(key)
        if record is None:
            record = {
                "host_path": host_path,
                "container_path": container_path,
                "mtime": mtime,
                "context": dict(context),
            }
            discovered[key] = record
            if publish:
                publish_stub(container_path, mtime, record["context"], host_path)
        else:
            record["mtime"] = max(record["mtime"], mtime)
            record["context"].update(context)
            if publish:
                publish_stub(
                    record["container_path"],
                    record["mtime"],
                    record["context"],
                    record["host_path"],
                )
        return key

    while True:
        path = await queue.get()
        if path is None:
            break
        host_path, context = _base_worktree_context(path)
        mtime = scanner.activity_mtime(path)
        key = add_record(path, mtime, context, publish=True)
        layout = scanner.repo_layout(path)
        common_container = layout.common_root if layout is not None else path
        common_host = paths.to_host(common_container)
        group_identity = (
            paths.to_host(layout.common_git_dir)
            if layout is not None
            else common_host
        )
        group_key = _path_key(group_identity)
        group = groups.setdefault(
            group_key,
            {
                "common_host": common_host,
                "main_host": host_path,
                "verified_main_host": None,
                "verified_main_uses_pointer": False,
                "scan_paths": [],
            },
        )
        group["scan_paths"].append(path)
        if layout is not None and not layout.is_worktree:
            uses_pointer = os.path.isfile(os.path.join(path, ".git"))
            if group["verified_main_host"] is None or uses_pointer:
                group["common_host"] = host_path
                group["main_host"] = host_path
                group["verified_main_host"] = host_path
                group["verified_main_uses_pointer"] = uses_pointer

        # ``found`` counts unique paths, not duplicate scanner hits.
        scanning["found"] = len(discovered)
        if watcher is not None:
            await asyncio.to_thread(watcher.watch, path)

    # A worktree can live outside SCAN_ROOT.  Submit every common repository
    # at once so a slow repository does not delay metadata discovery for all
    # groups that follow it; publish/merge each result as it completes.
    async def resolve_group(
        group: dict[str, Any],
    ) -> tuple[dict[str, Any], tuple[list[dict[str, Any]] | None, set[str] | None, str | None]]:
        result = await loop.run_in_executor(
            refresh_pool,
            _list_worktrees_sync,
            group["main_host"],
        )
        return group, result

    group_tasks = [resolve_group(group) for group in groups.values()]
    for group_future in asyncio.as_completed(group_tasks):
        group, result = await group_future
        worktrees, merged, default_branch = result
        if worktrees is None:
            continue
        merged = merged or set()
        common_host = group["common_host"]
        common_key = _path_key(common_host)
        if group["verified_main_uses_pointer"]:
            # The parent of an external ``.git`` directory looks like a
            # normal repository to a filesystem scan.  Once its real main
            # checkout is independently identified by the .git pointer,
            # discard that administration-only scan record.
            for scan_path in group["scan_paths"]:
                scan_layout = scanner.repo_layout(scan_path)
                if (
                    scan_layout is not None
                    and not scan_layout.is_worktree
                    and not os.path.isfile(os.path.join(scan_path, ".git"))
                    and _path_key(paths.to_host(scan_path)) != common_key
                ):
                    discovered.pop(_path_key(paths.to_host(scan_path)), None)
        project_contexts = _worktree_contexts(
            common_host,
            worktrees,
            merged,
            default_branch,
            group["verified_main_host"],
        )
        for worktree_info in worktrees:
            raw_path = worktree_info.get("path")
            if not raw_path:
                continue
            container_path = os.path.abspath(str(raw_path))
            host_path = paths.to_host(container_path)
            is_main = _path_key(host_path) == common_key
            context = project_contexts.get(host_path)
            if context is None:
                continue
            key = add_record(
                container_path,
                scanner.activity_mtime(container_path),
                context,
                publish=True,
            )
            record = discovered[key]
            # Use the exact host path in a remove command and in the API when
            # the scanner and worktree list used different path spellings.
            record["context"]["worktree"] = host_path if not is_main else None
            record["context"]["common_dir"] = common_host
            record["context"]["is_worktree"] = not is_main
            record["context"].update(context)
            if watcher is not None and os.path.isdir(container_path):
                await asyncio.to_thread(watcher.watch, container_path)

    scanning["active"] = False
    bus.publish("scan", {"active": False, "found": len(discovered)})

    # 活動が新しい順。git を 1 度も起動する前に順序が決まっている
    ordered_records = sorted(
        discovered.values(),
        key=lambda record: record["mtime"],
        reverse=True,
    )
    ordered = [record["host_path"] for record in ordered_records]
    contexts = {record["host_path"]: record["context"] for record in ordered_records}

    # 消えたリポジトリを落とす
    alive = set(ordered)
    with STATE_LOCK:
        gone = [p for p in STATE if p not in alive]
        for p in gone:
            STATE.pop(p, None)
    for p in gone:
        if watcher is not None:
            watcher.unwatch(paths.to_container(p))
        bus.publish("removed", {"path": p})

    await _refresh_many(ordered, contexts=contexts)
    store.save(STATE)
    bus.publish("done", {"count": len(ordered)})

    if config.FETCH_ENABLED:
        asyncio.create_task(_fetch_round(ordered))


# 再走査で fetch ラウンドが重なると進捗カウンターが混ざるため、ラウンドは直列に実行する。
# 待たされたラウンドは開始時に対象を選び直すので、直前のラウンドで取得済みの共通リポジトリは再fetchしない。
_fetch_round_lock = asyncio.Lock()


async def _fetch_round(host_paths: list[str]) -> None:
    async with _fetch_round_lock:
        await _fetch_round_serialized(host_paths)


async def _fetch_round_serialized(host_paths: list[str]) -> None:
    """ネットワーク処理。ローカルとは別プールで、画面が埋まった後に走る。"""
    now = time.time()
    projects: dict[str, list[str]] = {}
    with STATE_LOCK:
        for p in host_paths:
            repo = STATE.get(p) or {}
            common = repo.get("common_dir") or p
            projects.setdefault(common, []).append(p)

        targets: list[tuple[str, str, list[str]]] = []
        for common, members in projects.items():
            representative = next(
                (
                    path
                    for path in members
                    if path == common and (STATE.get(path) or {}).get("remote")
                ),
                None,
            )
            if representative is None:
                representative = next(
                    (path for path in members if (STATE.get(path) or {}).get("remote")),
                    None,
                )
            if representative is None:
                continue
            last = max((STATE.get(path) or {}).get("fetched_at") or 0 for path in members)
            if now - last >= config.FETCH_INTERVAL_SEC:
                targets.append((common, representative, members))

    if not targets:
        return
    fetching.update(active=True, total=len(targets), done=0, failed=0)
    bus.publish("fetch", dict(fetching))
    loop = asyncio.get_running_loop()

    async def fetch_project(
        common: str,
        representative: str,
        members: list[str],
    ) -> tuple[str, str, list[str], dict[str, Any] | None]:
        fetched = await loop.run_in_executor(
            fetch_pool,
            _refresh_sync,
            representative,
            True,
        )
        if fetched is None:
            return common, representative, members, None
        _upsert(fetched)
        fetched_at = fetched.get("fetched_at")
        if fetched["fetch_status"] is None or fetched["fetch_status"]["result"] != "success":
            return common, representative, members, fetched
        if isinstance(fetched, _RefreshResult) and fetched.fetch_unchanged:
            return common, representative, members, fetched
        with STATE_LOCK:
            for path in members:
                if path in STATE:
                    STATE[path]["fetched_at"] = fetched_at
        # Fetch can change merged/ahead/behind state. Recompute project
        # metadata after refs have moved, without executing another fetch.
        result = await loop.run_in_executor(
            fetch_pool,
            _refresh_sync,
            representative,
            False,
            None,
            True,
        )
        return common, representative, members, result

    fetch_tasks = [fetch_project(*target) for target in targets]
    refresh_after_fetch: list[str] = []
    for future in asyncio.as_completed(fetch_tasks):
        result = None
        try:
            _common, representative, members, result = await future
        except Exception:
            continue
        finally:
            fetching["done"] += 1
            if result is None or result["fetch_status"] is None or result["fetch_status"]["result"] != "success":
                fetching["failed"] += 1
            bus.publish("fetch", dict(fetching))
        if result is None:
            continue
        if isinstance(result, _RefreshResult) and result.fetch_unchanged:
            # The first upsert already propagated the fetch result to siblings.
            continue
        if isinstance(result, _RefreshResult) and result.state_published:
            # Project metadata reconciliation already updated and published
            # every current member.  Re-upserting the old representative or
            # refreshing the pre-fetch member snapshot can resurrect a
            # removed worktree.
            continue
        _upsert(result)
        fetched_at = result.get("fetched_at")
        if fetched_at is None:
            continue
        with STATE_LOCK:
            for path in members:
                if path in STATE:
                    STATE[path]["fetched_at"] = fetched_at
        refresh_after_fetch.extend(path for path in members if path != representative)
    if refresh_after_fetch:
        await _refresh_many(refresh_after_fetch)
    store.save(STATE)
    fetching.update(active=False, total=len(targets))
    bus.publish("fetch", dict(fetching))


def _load_cached_state() -> dict[str, dict[str, Any]]:
    """Discard rows from the pre-worktree cache schema before first SSE."""
    cached: dict[str, dict[str, Any]] = {}
    for host_path, repo in store.load().items():
        if not isinstance(host_path, str) or not isinstance(repo, dict):
            continue
        if not isinstance(repo.get("common_dir"), str):
            continue
        if not isinstance(repo.get("is_worktree"), bool):
            continue
        if repo.get("worktree_state") not in {"ok", "prunable", "locked", None}:
            continue
        # Status entries from before original_path existed are a stale schema.
        if any(isinstance(entry, dict) and "original_path" not in entry for entry in repo.get("entries") or []):
            continue
        if not (
            scanner.repo_layout(paths.to_container(host_path)) is not None
            or repo.get("worktree_state") in {"prunable", "locked"}
        ):
            continue
        cached[host_path] = repo
    return cached


async def _drain_pending() -> None:
    global _pending_task
    try:
        await asyncio.sleep(DEBOUNCE_SEC)
        while _pending:
            now = time.time()
            deadlines = {
                path: max(_suppress.get(path, 0), _suppress.get(_suppress_key(path), 0))
                for path in _pending
            }
            targets = [path for path, deadline in deadlines.items() if deadline <= now]
            if not targets:
                await asyncio.sleep(max(0.01, min(deadlines.values()) - now))
                continue
            _pending.difference_update(targets)
            await _refresh_many(
                _project_refresh_representatives(targets),
                refresh_project_metadata=True,
            )
    finally:
        _pending_task = None


def _project_refresh_representatives(host_paths: list[str]) -> list[str]:
    """Choose one usable checkout per common Git repository."""
    with STATE_LOCK:
        snapshot = {path: dict(repo) for path, repo in STATE.items()}

    grouped: dict[str, list[str]] = {}
    for host_path in host_paths:
        repo = snapshot.get(host_path, {})
        common = repo.get("common_dir")
        identity = common if isinstance(common, str) else host_path
        grouped.setdefault(_path_key(identity), []).append(host_path)

    representatives: list[str] = []
    for identity_key, pending_paths in grouped.items():
        known_paths = [
            path
            for path, repo in snapshot.items()
            if _path_key(
                repo.get("common_dir")
                if isinstance(repo.get("common_dir"), str)
                else path
            )
            == identity_key
        ]
        main_paths = [
            path
            for path in known_paths
            if snapshot[path].get("is_worktree") is False
        ]
        candidates = list(dict.fromkeys(main_paths + pending_paths + known_paths))
        representative = next(
            (
                path
                for path in candidates
                if scanner.repo_layout(paths.to_container(path)) is not None
            ),
            None,
        )
        if representative is not None:
            representatives.append(representative)
            continue
        # The last visible linked checkout can be removed while its main
        # checkout is outside the scan.  With no directory from which Git can
        # list the project, the vanished pending path itself is authoritative;
        # remove it instead of collecting an error row back into STATE.
        for path in pending_paths:
            repo = snapshot.get(path, {})
            if (
                scanner.repo_layout(paths.to_container(path)) is None
                and repo.get("worktree_state") not in {"locked", "prunable"}
            ):
                _remove_threadsafe(path)
    return representatives


def _on_watch_event(container_path: str) -> None:
    """inotify スレッドから呼ばれる。イベントループへ受け渡す。"""
    host_path = paths.to_host(container_path)
    loop = getattr(app.state, "loop", None)
    if loop is None:
        return

    def schedule() -> None:
        global _pending_task
        # Watcher already collapses shared-gitdir noise.  Keep every private
        # worktree target in this debounce batch: two linked HEAD changes can
        # carry different working-tree status and must both be refreshed.
        _pending.add(host_path)
        if _pending_task is None or _pending_task.done():
            _pending_task = asyncio.create_task(_drain_pending())

    loop.call_soon_threadsafe(schedule)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global watcher
    loop = asyncio.get_running_loop()
    _app.state.loop = loop
    bus.bind(loop)
    try:
        agent_events.initialize()
    except (OSError, sqlite3.Error):
        # Git browsing remains available when the optional integration's
        # persistence directory has not been mounted.
        pass
    mcp_server.set_state_provider(_state_snapshot)
    mcp_server.set_event_publisher(lambda event: bus.publish("agent_event", event))

    # 探索せずキャッシュから即座に立ち上げる
    cached = _load_cached_state()
    with STATE_LOCK:
        STATE.update(cached)

    if config.WATCH_ENABLED:
        watcher = Watcher(_on_watch_event)
        watcher.start()
        if watcher.available:
            for host_path in list(STATE):
                container = paths.to_container(host_path)
                if os.path.isdir(container):
                    watcher.watch(container)

    asyncio.create_task(_discover())
    mcp_http_lifespan = mcp_http_app.router.lifespan_context(mcp_http_app)
    async with mcp_http_lifespan:
        yield

    if watcher is not None:
        watcher.stop()
    pool.shutdown(wait=False)
    refresh_pool.shutdown(wait=False)
    fetch_pool.shutdown(wait=False)
    github_pr_pool.shutdown(wait=False)
    github.shutdown()


app = FastAPI(title="gitdash", docs_url="/api/docs", lifespan=lifespan)


mcp_http_app = mcp_server.mcp.streamable_http_app()
app.mount("/mcp", mcp_http_app, name="mcp")


def _state_snapshot() -> dict[str, dict[str, Any]]:
    with STATE_LOCK:
        return {path: dict(row) for path, row in STATE.items()}


@app.post(
    "/api/agent-events",
    operation_id="report_agent_status",
    response_model=agent_events.ReportAgentStatusResponse,
    summary="Report an explicit agent lifecycle or semantic status event",
)
async def report_agent_status(
    request: agent_events.AgentEventRequest,
) -> agent_events.ReportAgentStatusResponse:
    """Persist an agent event after exact-worktree validation.

    This endpoint has a side effect: accepted events are appended to the
    agent-event SQLite log and published to SSE after the database commit.
    Lifecycle events alter only ``run_state``; semantic status events must set
    all semantic fields explicitly, including nulls used for clearing.
    """
    try:
        response = agent_events.append(request, _state_snapshot())
    except agent_events.DuplicateEventConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except (OSError, sqlite3.Error) as exc:
        raise HTTPException(status_code=503, detail="agent event persistence unavailable") from exc
    # append() commits before returning. Never notify subscribers before that.
    snapshot = response.snapshot
    if snapshot is None:
        raise HTTPException(status_code=503, detail="agent event snapshot unavailable")
    bus.publish(
        "agent_event",
        {
            "event_id": request.event_id,
            "worktree": request.worktree,
            "kind": snapshot.get("kind"),
            "branch": snapshot.get("branch"),
            "status": snapshot.get("status"),
            "snapshot": snapshot,
        },
    )
    return response


@app.get("/api/agent-events", operation_id="list_agent_events")
async def list_agent_events(
    project_id: str | None = None,
    worktree: str | None = None,
    branch: str | None = None,
    as_of: datetime | None = None,
    after_sequence: int | None = None,
    before_sequence: int | None = None,
    limit: int | None = None,
) -> dict[str, Any]:
    """Read the append-only agent history, optionally replayed as-of a time."""
    if as_of is not None and (as_of.tzinfo is None or as_of.utcoffset() is None):
        raise HTTPException(status_code=422, detail="as_of must include a timezone")
    if limit is not None and limit < 1:
        raise HTTPException(status_code=422, detail="limit must be positive")
    try:
        rows = agent_events.events(project_id=project_id, worktree=worktree, branch=branch, as_of=as_of, after_sequence=after_sequence, before_sequence=before_sequence, limit=limit)
    except (OSError, sqlite3.Error) as exc:
        raise HTTPException(status_code=503, detail="agent event persistence unavailable") from exc
    return {"events": rows}


@app.get("/api/repos")
async def get_repos() -> dict[str, Any]:
    with STATE_LOCK:
        repos = list(STATE.values())
    repos.sort(key=lambda r: r.get("activity", 0), reverse=True)
    return {
        "count": len(repos),
        "scanning": scanning["active"],
        "repos": repos,
        "commands": {
            "status": "git status -sb",
            "log": "git log --oneline --graph --all",
        },
    }


@app.get("/api/projects")
async def get_projects() -> dict[str, Any]:
    """Return lightweight project cards without loading graph/diff data."""
    with STATE_LOCK:
        snapshot = {path: dict(repo) for path, repo in STATE.items()}
    projects = await asyncio.get_running_loop().run_in_executor(pool, project.summary_rows, snapshot)
    return {
        "count": len(projects),
        "scanning": scanning["active"],
        "projects": projects,
    }


@app.get("/api/project")
async def get_project(path: str, range: str = "current", as_of: datetime | None = None) -> dict[str, Any]:
    """Return one project control payload composed from Git observations."""
    if range not in project.PROJECT_RANGES:
        raise HTTPException(status_code=422, detail="range は current、24h、7d、all のいずれかで指定してください")
    if as_of is not None and (as_of.tzinfo is None or as_of.utcoffset() is None):
        raise HTTPException(status_code=422, detail="as_of must include a timezone")
    with STATE_LOCK:
        selected = STATE.get(path)
        if selected is None:
            raise HTTPException(status_code=404, detail="リポジトリが見つかりません")
        project_id = selected.get("common_dir")
        project_id = project_id if isinstance(project_id, str) and project_id else path
        siblings = {
            sibling_path: dict(row)
            for sibling_path, row in STATE.items()
            if row.get("common_dir") == project_id
            or sibling_path == project_id
        }
        representative = next(
            (
                sibling_path
                for sibling_path, row in siblings.items()
                if row.get("is_worktree") is False
            ),
            path,
        )
    repo = paths.to_container(representative)
    loop = asyncio.get_running_loop()
    try:
        result = await loop.run_in_executor(
            pool, _get_project_sync, representative, repo, project_id, siblings, range, as_of,
        )
    except (RuntimeError, OSError, sqlite3.Error) as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="プロジェクトの Git 情報を取得できませんでした")
    return result


@app.get("/api/repo/branch-pairs")
async def get_branch_pairs(path: str) -> dict[str, Any]:
    """Load all ref comparisons only when the relations view is opened."""
    result = await get_project(path)
    repo = paths.to_container(result["main_path"])

    def read():
        with _repo_lock(path):
            return branch_ref_relations.build(repo, result["branch_rows"])

    return await asyncio.get_running_loop().run_in_executor(pool, read)


@app.get("/api/repo/graph")
async def get_repo_graph(
    path: str,
    all: bool = False,
    limit: int = 200,
) -> dict[str, Any]:
    if limit < 1:
        raise HTTPException(status_code=422, detail="limit は 1 以上で指定してください")
    if limit > MAX_GRAPH_LIMIT:
        raise HTTPException(
            status_code=422,
            detail=f"limit は {MAX_GRAPH_LIMIT} 以下で指定してください",
        )
    repo = _known_repo(path)
    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(
        pool,
        _build_graph_sync,
        path,
        repo,
        all,
        limit,
    )
    if result is None:
        raise HTTPException(status_code=502, detail="git log を実行できませんでした")
    return result


@app.get("/api/repo/branch-history")
async def get_repo_branch_history(
    path: str,
    heads: list[str] = Query(..., min_length=1, max_length=128),
    offset: int = Query(..., ge=0),
) -> dict[str, Any]:
    repo = _known_repo(path)
    if not all(re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", head) for head in heads):
        raise HTTPException(status_code=422, detail="履歴の先端は完全なコミットハッシュで指定してください")
    result = await asyncio.get_running_loop().run_in_executor(
        pool, _get_branch_history_sync, path, repo, heads, offset,
    )
    if result is None:
        raise HTTPException(status_code=502, detail="ブランチの履歴を取得できませんでした")
    return result


@app.get("/api/repo/commit")
async def get_repo_commit(path: str, hash: str) -> dict[str, Any]:
    repo = _known_repo(path)
    if not detail.valid_hash(hash):
        raise HTTPException(status_code=400, detail="不正なコミットハッシュです")
    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(pool, _get_commit_sync, path, repo, hash)
    if result is None:
        raise HTTPException(status_code=404, detail="コミットが見つかりません")
    return result


@app.get("/api/repo/branches")
async def get_repo_branches(path: str) -> dict[str, Any]:
    repo = _known_repo(path)
    loop = asyncio.get_running_loop()
    result = await loop.run_in_executor(pool, _get_branches_sync, path, repo)
    if result is None:
        raise HTTPException(status_code=502, detail="ブランチ一覧を取得できませんでした")
    return result


@app.get("/api/repo/submodules")
async def get_repo_submodules(path: str) -> dict[str, Any]:
    repo = _known_repo(path)
    result = await asyncio.get_running_loop().run_in_executor(pool, _get_submodules_sync, path, repo)
    if result is None:
        raise HTTPException(status_code=502, detail="サブモジュールの状態を取得できませんでした")
    return result


def _known_submodule_parent(path: str, recorded_commit: str) -> str:
    repo = _known_repo(path)
    if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", recorded_commit):
        raise HTTPException(status_code=422, detail="記録コミットは完全なコミットハッシュで指定してください")
    return repo


@app.get("/api/repo/submodule-subject")
async def get_repo_submodule_subject(path: str, submodule: str, recorded_commit: str) -> dict[str, str | None]:
    repo = _known_submodule_parent(path, recorded_commit)
    subject = await asyncio.get_running_loop().run_in_executor(
        pool, _get_submodule_subject_sync, path, repo, submodule, recorded_commit,
    )
    return {"subject": subject}


@app.get("/api/repo/submodule-files")
async def get_repo_submodule_files(path: str, submodule: str, recorded_commit: str) -> dict[str, list[dict[str, Any]] | None]:
    repo = _known_submodule_parent(path, recorded_commit)
    files = await asyncio.get_running_loop().run_in_executor(
        pool, _get_submodule_files_sync, path, repo, submodule, recorded_commit,
    )
    return {"files": files}


@app.get("/api/repo/stashes")
async def list_repo_stashes(path: str) -> dict[str, Any]:
    repo = _known_repo(path)
    result = await asyncio.get_running_loop().run_in_executor(pool, _read_stashes_sync, path, repo)
    if result is None:
        raise HTTPException(status_code=502, detail="stash一覧を取得できませんでした")
    return result


@app.get("/api/repo/stash")
async def read_repo_stash(path: str, hash: str) -> dict[str, Any]:
    repo = _known_repo(path)
    if not stashes.valid_hash(hash):
        raise HTTPException(status_code=422, detail="stashは完全なコミットハッシュで指定してください")
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _read_stash_sync, path, repo, hash)
    except stashes.StashNotFound as error:
        raise HTTPException(status_code=404, detail="stashが見つかりません。一覧を更新してください") from error
    if result is None:
        raise HTTPException(status_code=502, detail="stashの内容を取得できませんでした。一覧を更新して確認してください")
    return result


class StashSavedPathRequest(BaseModel):
    path: str
    hashes: list[str]
    file: str


@app.post("/api/repo/stash-saved-path")
async def search_repo_stash_saved_path(request: StashSavedPathRequest) -> dict[str, list[str]]:
    repo = _known_repo(request.path)
    if not request.hashes or not all(stashes.valid_hash(value) for value in request.hashes):
        raise HTTPException(status_code=422, detail="検索するstashは完全なコミットハッシュで指定してください")
    try:
        repository_files.validate_file_path(request.file)
    except repository_files.RepositoryFilesInputError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    result = await asyncio.get_running_loop().run_in_executor(
        pool, _search_stash_saved_path_sync, request.path, repo, request.hashes, request.file,
    )
    if result is None:
        raise HTTPException(status_code=502, detail="stash一覧を取得できませんでした")
    return result


async def _compare_repo(
    path: str, base: str, target: str, mode: str,
    read_comparison: Callable[[str, str, str, str], dict[str, Any]],
) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        return await asyncio.get_running_loop().run_in_executor(
            pool, _compare_sync, path, repo, base, target, mode, read_comparison,
        )
    except compare.ComparisonError as error:
        status = 502 if error.code == "git_unavailable" else 422 if error.code.startswith("invalid_") else 409
        raise HTTPException(status_code=status, detail=str(error)) from error


@app.get("/api/repo/compare")
async def compare_repo_commits(path: str, base: str, target: str, mode: str) -> dict[str, Any]:
    return await _compare_repo(path, base, target, mode, compare.get_comparison)


@app.get("/api/repo/compare-files")
async def compare_repo_files(path: str, base: str, target: str, mode: str) -> dict[str, Any]:
    return await _compare_repo(path, base, target, mode, compare.get_comparison_files)


@app.get("/api/repo/file-history")
async def read_repo_file_history(path: str, revision: str, file: str, follow: bool, offset: int = Query(..., ge=0)) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _file_history_sync, path, repo, revision, file, follow, offset)
    except file_history.FileHistoryInputError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="ファイル履歴を取得できませんでした。参照先と接続状態を確認してください")
    return result


@app.get("/api/repo/tags")
async def list_repo_tags(path: str) -> dict[str, Any]:
    repo = _known_repo(path)
    result = await asyncio.get_running_loop().run_in_executor(pool, _tags_sync, path, repo)
    if result is None:
        raise HTTPException(status_code=502, detail="タグ一覧を取得できませんでした")
    return result


@app.get("/api/repo/tag")
async def read_repo_tag(path: str, name: str) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _tag_sync, path, repo, name)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="タグの内容を取得できませんでした")
    return result


@app.get("/api/repo/reflog")
async def read_repo_reflog(path: str, ref: str) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _reflog_sync, path, repo, ref)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="参照の移動履歴を取得できませんでした")
    return result


@app.get("/api/repo/files")
async def list_repo_files(path: str, revision: str) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _repository_files_sync, path, repo, revision)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="ファイル一覧を取得できませんでした。版と接続状態を確認してください")
    return result


@app.get("/api/repo/file")
async def read_repo_file(path: str, revision: str, file: str) -> dict[str, Any]:
    return await _read_repo_file(path, revision, file, text_only=False)


@app.get("/api/repo/file-text")
async def read_repo_file_text(path: str, revision: str, file: str) -> dict[str, Any]:
    return await _read_repo_file(path, revision, file, text_only=True)


async def _read_repo_file(path: str, revision: str, file: str, *, text_only: bool) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _repository_file_sync, path, repo, revision, file, text_only)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="ファイル内容を取得できませんでした")
    return result


@app.get("/api/repo/blame")
async def read_repo_blame(path: str, revision: str, file: str, start: int, end: int) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _blame_sync, path, repo, revision, file, start, end)
    except blame.BlameGitError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="行ごとの変更元を取得できませんでした")
    return result


@app.get("/api/repo/worktree-diff")
async def read_repo_worktree_diff(path: str, stage: str, file: str, ignore_whitespace: bool = Query(..., alias="ignoreWhitespace")) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        return await asyncio.get_running_loop().run_in_executor(pool, _worktree_diff_sync, path, repo, stage, None if file == "" else file, ignore_whitespace)
    except worktree_diff.WorktreeDiffError as error:
        status = 422 if error.code.startswith("invalid_") else 502
        raise HTTPException(status_code=status, detail=str(error)) from error

class IgnoreCheckRequest(BaseModel):
    path: str
    paths: list[str]


class AttributesRequest(BaseModel):
    path: str
    paths: list[str]
    mode: str


@app.get("/api/repo/content-search")
async def search_repo_content(
    path: str, revision: str, query: str, directory: str,
    case_sensitive: bool = Query(..., alias="caseSensitive"),
    comparison: bool = False,
) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(
            pool, _content_search_sync, path, repo, revision, query, case_sensitive, directory, comparison,
        )
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="内容を検索できませんでした。版と接続状態を確認してください")
    return result


@app.get("/api/repo/ignored")
async def list_repo_ignored(path: str) -> dict[str, Any]:
    repo = _known_repo(path)
    result = await asyncio.get_running_loop().run_in_executor(pool, _ignored_sync, path, repo)
    if result is None:
        raise HTTPException(status_code=502, detail="無視されたファイルを取得できませんでした")
    return result


@app.post("/api/repo/check-ignore")
async def check_repo_ignore(request: IgnoreCheckRequest) -> dict[str, Any]:
    repo = _known_repo(request.path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _check_ignore_sync, request.path, repo, request.paths)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="無視ルールを診断できませんでした")
    return result


@app.get("/api/repo/eol")
async def list_repo_eol(path: str) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _eol_sync, path, repo)
    except file_attributes.FileAttributesError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="改行の状態を取得できませんでした")
    return result


@app.post("/api/repo/attributes")
async def inspect_repo_attributes(request: AttributesRequest) -> dict[str, Any]:
    repo = _known_repo(request.path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _attributes_sync, request.path, repo, request.paths, request.mode)
    except file_attributes.FileAttributesError as error:
        status = 502 if error.code == "attributes_output_too_large" else 422
        raise HTTPException(status_code=status, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="Git属性を取得できませんでした")
    return result


@app.get("/api/repo/conflicts")
async def list_repo_conflicts(path: str) -> dict[str, Any]:
    repo = _known_repo(path)
    result = await asyncio.get_running_loop().run_in_executor(pool, _conflicts_sync, path, repo)
    if result is None:
        raise HTTPException(status_code=502, detail="競合ファイルを取得できませんでした")
    return result


@app.get("/api/repo/conflict-stage")
async def read_repo_conflict_stage(path: str, file: str, stage: int, expected_hash: str = Query(..., alias="expectedHash")) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _conflict_stage_sync, path, repo, file, stage, expected_hash)
    except conflict_inspector.ConflictChangedError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="競合ステージの内容を取得できませんでした")
    return result


@app.get("/api/repo/conflict-comparison")
async def compare_repo_conflict(
    path: str,
    file: str,
    from_stage: int = Query(..., alias="fromStage"),
    to_stage: int = Query(..., alias="toStage"),
    from_hash: str = Query(..., alias="fromHash"),
    to_hash: str = Query(..., alias="toHash"),
) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(
            pool, _conflict_comparison_sync, path, repo, file, from_stage, to_stage, from_hash, to_hash,
        )
    except conflict_inspector.ConflictChangedError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="競合する内容を比較できませんでした")
    return result


@app.get("/api/repo/containment")
async def read_repo_containment(
    path: str, revision: str, ref_type: commit_containment.ContainmentRefType,
) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _containment_sync, path, repo, revision, ref_type)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="コミットを含む参照を取得できませんでした")
    return result


@app.get("/api/repo/tree-sizes")
async def read_repo_tree_sizes(path: str, revision: str) -> dict[str, Any]:
    repo = _known_repo(path)
    try:
        result = await asyncio.get_running_loop().run_in_executor(pool, _tree_sizes_sync, path, repo, revision)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if result is None:
        raise HTTPException(status_code=502, detail="版のファイル容量を取得できませんでした")
    return result


@app.get("/api/stream")
async def stream() -> StreamingResponse:
    async def gen():
        queue = bus.subscribe()
        try:
            with STATE_LOCK:
                snapshot = list(STATE.values())
            snapshot.sort(key=lambda r: r.get("activity", 0), reverse=True)
            yield f"event: snapshot\ndata: {json.dumps(snapshot, ensure_ascii=False)}\n\n"
            # Reconnecting clients may have missed the completion events.
            yield f"event: scan\ndata: {json.dumps(scanning)}\n\n"
            yield f"event: fetch\ndata: {json.dumps(fetching)}\n\n"
            while True:
                try:
                    event, data = await asyncio.wait_for(queue.get(), timeout=20)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue
                yield f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"
        finally:
            bus.unsubscribe(queue)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


class RefreshRequest(BaseModel):
    paths: list[str]
    fetch: bool = False


@app.post("/api/refresh")
async def refresh(req: RefreshRequest) -> dict[str, Any]:
    """可視領域の優先取得に使う。フロントの IntersectionObserver から呼ばれる。"""
    with STATE_LOCK:
        known = [p for p in req.paths if p in STATE]
        project_ids = {STATE[p]["common_dir"] if isinstance(STATE[p].get("common_dir"), str) else p for p in known}
    project_snapshots.retry_failed(project_ids)
    asyncio.create_task(_refresh_many(known, fetch=req.fetch))
    return {"queued": len(known)}


@app.post("/api/rescan")
async def rescan() -> dict[str, Any]:
    if scanning["active"]:
        return {"started": False, "reason": "既に走査中です"}
    with STATE_LOCK:
        project_ids = {row["common_dir"] if isinstance(row.get("common_dir"), str) else path for path, row in STATE.items()}
    project_snapshots.retry_failed(project_ids)
    asyncio.create_task(_discover())
    return {"started": True}


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "repos": len(STATE),
        "scanning": scanning["active"],
        "watching": watcher is not None and watcher.available,
        "fetch": config.FETCH_ENABLED,
    }


from app.investigation_routes import create_router as create_investigation_router
app.include_router(create_investigation_router(_known_repo, _repo_lock, pool))
