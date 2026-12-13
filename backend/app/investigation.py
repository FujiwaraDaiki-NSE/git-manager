"""Read-only repository investigation, with explicit failures and request scopes."""
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import shlex
import json
import re
import os
import subprocess

from app import compare, file_history, gitinfo, ignore_inspector, paths

PAGE_SIZE = 50
FORMAT = "%H%x00%s%x00%aI%x00%an%x00"
COMMIT_FIELDS = ("hash", "subject", "date", "author")
OVERLAP_STATUS_WORKERS = 4
PICKAXE_OPTIONS = {"content": "-S", "diff-regex": "-G"}


def run(repo, args):
    value = gitinfo._run(repo, args)
    if value is None:
        raise RuntimeError("Gitの調査結果を取得できませんでした")
    return value


def untracked_paths(repo, candidates: list[str]) -> dict[str, list[str]]:
    # Keep each batch comfortably below Linux's argv budget, including pointers and NULs.
    batch_limit = 64 * 1024
    batches: list[list[str]] = [[]]
    batch_size = 0
    for candidate in dict.fromkeys(candidates):
        file_history.validate_file_path(candidate)
        arg_size = len(candidate.encode("utf-8")) + 9
        if arg_size > batch_limit or any(part in {"", "."} for part in candidate.split("/")):
            raise ValueError("ファイルの相対パスを指定してください")
        if batch_size + arg_size > batch_limit:
            batches.append([])
            batch_size = 0
        batches[-1].append(candidate)
        batch_size += arg_size

    matches: set[str] = set()
    for batch in batches:
        if not batch:
            continue
        response = ignore_inspector._read_bounded(
            [gitinfo.GIT, "-C", repo, "--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", *batch],
            max_bytes=1024 * 1024,
        )
        if response is None:
            raise RuntimeError("未追跡ファイルを取得できませんでした")
        raw, _ = response
        if raw and not raw.endswith(b"\0"):
            raise RuntimeError("Gitの応答形式が不正です")
        returned = set(raw.split(b"\0"))
        matches.update(candidate for candidate in batch if candidate.encode("utf-8") in returned)
    return {"paths": sorted(matches)}


def _validate_diff_regex(repo, pattern):
    # diff and log share Git's -G implementation. An empty diff still compiles
    # the pattern, even when the actual log search would walk no commits.
    try:
        result = subprocess.run(
            [gitinfo.GIT, "-C", repo, "diff", "--no-index", "--quiet", f"-G{pattern}", "--", os.devnull, os.devnull],
            capture_output=True,
            timeout=gitinfo.config.GIT_TIMEOUT_SEC,
            env={**os.environ, **gitinfo.NON_INTERACTIVE_ENV, "LANGUAGE": "C"},
        )
    except (subprocess.TimeoutExpired, OSError) as error:
        raise RuntimeError("Gitの調査結果を取得できませんでした") from error
    if result.returncode == 0:
        return
    if any(line.startswith(b"fatal: invalid regex: ") for line in result.stderr.splitlines()):
        raise ValueError("正規表現を確認してください")
    raise RuntimeError("Gitの調査結果を取得できませんでした")


def records(raw, columns):
    fields = raw.split("\0")
    if fields[-1].strip():
        raise RuntimeError("Gitの応答形式が不正です")
    fields.pop()
    width = len(columns)
    if len(fields) % width:
        raise RuntimeError("Gitの応答形式が不正です")
    return [dict(zip(columns, [fields[i].lstrip("\n"), *fields[i + 1:i + width]])) for i in range(0, len(fields), width)]


def overlaps(repo):
    inventory = run(repo, ["worktree", "list", "--porcelain", "-z"])
    worktrees = []
    for block in inventory.split("\0\0"):
        fields = block.split("\0")
        if not fields[0]:
            continue
        worktree = fields[0].removeprefix("worktree ")
        if "bare" in fields:
            continue
        host_path = paths.to_host(worktree)
        branch = next((v.removeprefix("branch ") for v in fields if v.startswith("branch ")), None)
        worktrees.append((worktree, host_path, branch))

    groups = defaultdict(dict)
    unavailable = []
    status_args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
    with ThreadPoolExecutor(max_workers=OVERLAP_STATUS_WORKERS) as executor:
        statuses = executor.map(lambda item: gitinfo._run(item[0], status_args), worktrees)
        for (_, host_path, branch), raw in zip(worktrees, statuses, strict=True):
            if raw is None:
                unavailable.append(host_path)
                continue
            entries = raw.split("\0")
            index = 0
            while index < len(entries) and entries[index]:
                entry = entries[index]
                xy, file = entry[:2], entry[3:]
                changed_paths = [file]
                if "R" in xy or "C" in xy:
                    index += 1
                    changed_paths.append(entries[index])
                for file in set(changed_paths):
                    change = groups[file].setdefault(host_path, {"worktree": host_path, "branch": branch, "xy": []})
                    if xy not in change["xy"]:
                        change["xy"].append(xy)
                index += 1
    return {"overlaps": [{"path": file, "worktrees": list(values.values())} for file, values in sorted(groups.items()) if len(values) > 1], "unavailable": unavailable, "complete": not unavailable}


class InvalidSearchSnapshot(ValueError):
    pass


def _search_boundary(value: str) -> datetime | None:
    if value == "":
        return None
    try:
        boundary = datetime.fromisoformat(value)
    except ValueError as error:
        raise ValueError("検索期間はタイムゾーン付きのISO 8601日時で指定してください") from error
    if boundary.utcoffset() is None or boundary.microsecond:
        raise ValueError("検索期間はタイムゾーン付きのISO 8601日時を秒単位で指定してください")
    return boundary


def _pickaxe_args(repo, mode, pattern):
    if mode == "diff-regex":
        _validate_diff_regex(repo, pattern)
    return ["--no-textconv", f"{PICKAXE_OPTIONS[mode]}{pattern}"]


def search(repo, scope, grep, author, since_at, until_at, file, offset, mode, fixed_shas=None):
    if offset < 0:
        raise ValueError("offset は0以上で指定してください")
    since = _search_boundary(since_at)
    until = _search_boundary(until_at)
    if since is not None and until is not None and since > until:
        raise ValueError("開始日時は終了日時以前にしてください")
    if fixed_shas is None:
        if scope == "--all":
            revision = sorted(set(run(repo, ["log", "--all", "--no-walk", "--format=%H", "--"]).splitlines()))
        else:
            revision = [compare._resolve_commit(repo, scope, "検索範囲")]
    else:
        try:
            revision = json.loads(fixed_shas) if isinstance(fixed_shas, str) else fixed_shas
        except (ValueError, TypeError) as error:
            raise InvalidSearchSnapshot("fixed_shas はコミットSHAのJSON配列で指定してください") from error
        if not isinstance(revision, list):
            raise InvalidSearchSnapshot("fixed_shas はコミットSHAのJSON配列で指定してください")
        for sha in revision:
            if not isinstance(sha, str) or re.fullmatch(r"[0-9a-fA-F]{40}|[0-9a-fA-F]{64}", sha) is None:
                raise InvalidSearchSnapshot("fixed_shas に不正なコミットSHAがあります")
        if revision:
            try:
                checked = subprocess.run(
                    [gitinfo.GIT, "-C", repo, "cat-file", "--batch-check=%(objecttype)"],
                    input="\n".join(revision) + "\n", text=True, capture_output=True,
                    timeout=gitinfo.config.GIT_TIMEOUT_SEC,
                    env={**os.environ, **gitinfo.NON_INTERACTIVE_ENV},
                )
            except (subprocess.TimeoutExpired, OSError) as error:
                raise RuntimeError("固定SHAを検証できませんでした") from error
            if checked.returncode != 0:
                raise RuntimeError("固定SHAを検証できませんでした")
            if checked.stdout.splitlines() != ["commit"] * len(revision):
                raise InvalidSearchSnapshot("fixed_shas に存在しない、またはcommitではないSHAがあります")
    args = ["log", *revision]
    if mode == "message-fixed":
        args.append("--fixed-strings")
    pickaxe = mode in PICKAXE_OPTIONS and grep != ""
    if pickaxe:
        args.extend(_pickaxe_args(repo, mode, grep))
    elif grep:
        args.append(f"--grep={grep}")
    if author:
        args.append(f"--author={author}")
    if since is not None:
        args.append(f"--since-as-filter={since.isoformat()}")
    if until is not None:
        args.append(f"--until={until.isoformat()}")
    # Git applies --skip before pickaxe filters the history. Slice the matches instead.
    limit = PAGE_SIZE + offset if pickaxe else PAGE_SIZE
    if not pickaxe:
        args.append(f"--skip={offset}")
    paths_filter = ["--", file] if file else ["--"]
    values = []
    command = None
    if revision:
        log_format = f"{FORMAT}%cI%x00"
        columns = (*COMMIT_FIELDS, "committer_date")
        if mode in ("message", "message-fixed"):
            log_format += "%b%x00"
            columns += ("body",)
        raw = run(repo, [*args, f"--format={log_format}", f"--max-count={limit + 1}", *paths_filter])
        values = records(raw, columns)
        command = shlex.join(["git", *args, "--oneline", f"--max-count={limit}", *paths_filter])
        if pickaxe and offset:
            values = values[offset:]
            command += f" | tail -n +{offset + 1}"
    return {"scope": scope, "fixed_shas": revision, "offset": offset, "has_more": len(values) > PAGE_SIZE,
            "commits": values[:PAGE_SIZE], "command": command}


def search_matching_paths(repo, commit_hash, mode, grep, file):
    sha = compare._resolve_commit(repo, commit_hash, "コミット")
    paths_filter = ["--", file] if file else ["--"]
    raw = run(repo, ["log", "--no-walk", "--format=", "--name-only", "-z",
                     *_pickaxe_args(repo, mode, grep), sha, *paths_filter])
    return {"paths": raw.split("\0")[:-1]}


def recovery(repo):
    reachable_args = ["rev-list", "--all"]
    head_ref = gitinfo._run(repo, ["symbolic-ref", "--quiet", "HEAD"])
    unborn = False
    if head_ref is not None:
        _, status = gitinfo._run_with_status(repo, ["show-ref", "--verify", "--quiet", head_ref.strip()])
        unborn = status == 1
    if not unborn:
        reachable_args.append("HEAD")
    candidates = set(run(repo, ["rev-list", "--reflog", "--all"]).splitlines()) - set(run(repo, reachable_args).splitlines())
    sources = defaultdict(list)
    raw = run(repo, ["log", "-g", "--all", "--format=%H%x00%gD%x00%gs%x00"])
    fields = raw.split("\0")
    for i in range(0, len(fields) - 1, 3):
        sources[fields[i].lstrip("\n")].append({"selector": fields[i + 1], "message": fields[i + 2]})
    commits = []
    parent_shas = set()
    for sha in sorted(candidates):
        raw = run(repo, ["show", "-s", f"--format={FORMAT}%P%x00", sha])
        item = records(raw, (*COMMIT_FIELDS, "parents"))[0]
        item["parents"] = [parent for parent in item["parents"].split() if parent in candidates]
        parent_shas.update(item["parents"])
        item["sources"] = sources[sha]
        item["command"] = f"git branch recover/{sha[:12]} {sha}"
        commits.append(item)
    for item in commits:
        item["is_tip"] = item["hash"] not in parent_shas
    commits.sort(key=lambda item: (item["date"], item["hash"]), reverse=True)
    return {"commits": commits}


def cherry(repo, left, right):
    a = compare._resolve_commit(repo, left, "A")
    b = compare._resolve_commit(repo, right, "B")
    raw = run(repo, ["log", "--cherry-mark", "--left-right", f"--format=%m%x00{FORMAT}", f"{a}...{b}", "--"])
    fields = raw.split("\0")
    commits = []
    for i in range(0, len(fields) - 1, 5):
        commits.append({"mark": fields[i].strip(), **dict(zip(COMMIT_FIELDS, fields[i + 1:i + 5]))})
    return {"left": left, "right": right, "left_sha": a, "right_sha": b, "commits": commits, "command": shlex.join(["git", "log", "--cherry-mark", "--left-right", f"{a}...{b}"])}
