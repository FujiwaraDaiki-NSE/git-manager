"""コミット詳細とブランチ一覧の git 出力を API 用に変換する。"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from app import gitinfo, paths

PATCH_MAX_BYTES = 200_000
HASH_RE = re.compile(r"^[0-9a-fA-F]{4,64}$")
REF_SEPARATOR = "\x1f"
# refname:short だけでは slash 付き local branch と remote を区別できない。
# full ref は分類と既定ブランチの照合に使い、レスポンスには含めない。
REF_FORMAT = (
    "%(refname:short)%1f%(objectname:short)%1f%(upstream:short)"
    "%1f%(upstream:track)%1f%(committerdate:iso-strict)%1f%(HEAD)"
    "%1f%(refname)%1f%(worktreepath)"
)
# Keep the same row layout for parsing. Object type preserves Git's error
# on missing ref targets without reading commit metadata for the count.
COUNT_REF_FORMAT = (
    "%(refname)%1f%(objecttype)%1f%(upstream:short)"
    "%1f%1f%1f%1f%(refname)%1f%(worktreepath)"
)


def valid_hash(value: str) -> bool:
    return HASH_RE.fullmatch(value) is not None


def _parse_numstat_files(raw: str) -> list[dict[str, Any]] | None:
    records = iter(raw.removeprefix("\n").split("\0"))
    files: list[dict[str, Any]] = []
    for record in records:
        if not record:
            continue
        fields = record.split("\t", 2)
        if len(fields) != 3:
            return None
        additions, deletions, path = fields
        old_path = None
        if not path:
            old_path = next(records, None)
            path = next(records, None)
            if old_path is None or path is None:
                return None
        if additions != "-" and not additions.isdecimal():
            return None
        if deletions != "-" and not deletions.isdecimal():
            return None
        file = {
            "additions": additions if additions == "-" else int(additions),
            "deletions": deletions if deletions == "-" else int(deletions),
            "path": path,
            "binary": additions == "-" and deletions == "-",
        }
        if old_path is not None:
            file["old_path"] = old_path
        files.append(file)
    return files


def _parse_numstat(raw: str) -> dict[str, Any] | None:
    header = raw.split("\0", 7)
    if len(header) != 8 or not header[0]:
        return None
    commit_hash, subject, author, author_date, date, parents, body, numstat = header
    files = _parse_numstat_files(numstat)
    if files is None:
        return None
    return {
        "hash": commit_hash,
        "subject": subject,
        "body": body,
        "author": author,
        "author_date": author_date,
        "date": date,
        "parents": parents.split() if parents else [],
        "files": files,
    }


def _truncate_patch(patch: str) -> tuple[str, bool]:
    encoded = patch.encode("utf-8")
    if len(encoded) <= PATCH_MAX_BYTES:
        return patch, False
    truncated = encoded[:PATCH_MAX_BYTES].decode("utf-8", errors="ignore")
    return truncated, True


def get_commit(repo: str, commit_hash: str) -> dict[str, Any] | None:
    """指定コミットのメタデータ、numstat、patch を取得する。"""
    if gitinfo._run(repo, ["cat-file", "-t", commit_hash]) != "commit\n":
        return None
    numstat = gitinfo._run(
        repo,
        [
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "-z",
            "--format=%H%x00%s%x00%an%x00%aI%x00%cI%x00%P%x00%b",
            commit_hash,
        ],
    )
    if numstat is None:
        return None
    result = _parse_numstat(numstat)
    if result is None:
        return None

    patch = gitinfo._run_limited(
        repo,
        [
            "-c",
            "core.quotepath=false",
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--format=",
            "--patch",
            "--unified=3",
            "--cc",
            commit_hash,
        ],
        PATCH_MAX_BYTES,
    )
    if patch is None:
        return None
    result["patch"], result["patch_truncated"] = _truncate_patch(patch)
    result["command"] = f"git -c core.quotepath=false show {commit_hash}"
    return result


def _parse_ref_line(line: str) -> dict[str, Any] | None:
    fields = line.split(REF_SEPARATOR)
    if len(fields) not in {7, 8} or not fields[0]:
        return None
    name, commit_hash, upstream, track, date, head, refname = fields[:7]
    worktree_path = fields[7] if len(fields) == 8 else ""
    if refname.startswith("refs/remotes/") and refname.endswith("/HEAD"):
        return None
    is_remote = refname.startswith("refs/remotes/")
    return {
        "name": name,
        "hash": commit_hash,
        "upstream": upstream or None,
        "track": track or None,
        "date": date,
        "current": head.strip() == "*",
        "merged": False,
        "remote": is_remote,
        "refname": refname,
        "worktree": paths.to_host(worktree_path.strip()) if worktree_path.strip() else None,
    }


def count_local_branches(repo: str) -> int | None:
    """Count the same local rows as get_branches without merge-status reads."""
    refs = gitinfo._run(repo, ["for-each-ref", f"--format={COUNT_REF_FORMAT}", "refs/heads", "refs/remotes"])
    if refs is None:
        return None
    # Retain the exact parser, including malformed-row and remote exclusions.
    return sum(
        1 for line in refs.splitlines()
        if (branch := _parse_ref_line(line)) is not None and not branch["remote"]
    )


def get_branches(repo: str) -> dict[str, Any] | None:
    """ローカル/リモート ref と origin/HEAD 基準の既定・統合状態を返す。"""
    refs = gitinfo._run(repo, ["for-each-ref", f"--format={REF_FORMAT}", "refs/heads", "refs/remotes"])
    if refs is None:
        return None
    default_branch = gitinfo.default_branch(repo)
    default_local_ref = f"refs/heads/{default_branch}" if default_branch is not None else None
    merge_target = f"refs/remotes/origin/{default_branch}" if default_branch else None
    merged: set[str] | None = None
    if merge_target is not None:
        merged_raw = gitinfo._run(
            repo,
            [
                "branch",
                "--merged",
                merge_target,
                "--format=%(refname:short)",
            ],
        )
        if merged_raw is not None:
            merged = {line.strip() for line in merged_raw.splitlines() if line.strip()}
    local: list[dict[str, Any]] = []
    remotes: list[dict[str, Any]] = []
    for line in refs.splitlines():
        branch = _parse_ref_line(line)
        if branch is None:
            continue
        # Without origin/HEAD Git has not supplied a trustworthy merge target;
        # keep the fact unavailable instead of treating the current checkout's
        # reachability as project completion.
        branch["merged"] = branch["name"] in merged if merged is not None and not branch["remote"] else None
        branch["is_default"] = branch.pop("refname") == default_local_ref
        if branch.pop("remote"):
            remotes.append(branch)
        else:
            local.append(branch)

    return {
        "local": local,
        "remotes": remotes,
        "merge_target": merge_target,
        "command": "git branch -vv",
    }


def parse_submodule_status(raw: str, index_raw: str) -> list[dict[str, Any]] | None:
    """status の先頭記号と、NUL区切りのindexのgitlinkを対応させる。"""
    recorded: dict[str, str | None] = {}
    for entry in index_raw.split("\0"):
        if not entry:
            continue
        metadata, path = entry.split("\t", 1)
        mode, commit, stage = metadata.split()
        if mode == "160000":
            recorded[path] = commit if stage == "0" else None
    states = {"-": "uninitialized", "+": "different", " ": "same", "U": "conflict"}
    result = []
    for line in raw.splitlines():
        match = re.fullmatch(r"([-+ U])([0-9a-f]{40}|[0-9a-f]{64}) (.*)", line)
        if match is None:
            return None
        marker, checkout, tail = match.groups()
        candidates = [path for path in recorded if tail == path or tail.startswith(path + " (")]
        if not candidates:
            return None
        path = max(candidates, key=len)
        result.append({
            "path": path,
            "recorded_commit": recorded[path],
            "checkout_commit": checkout if marker in (" ", "+") else None,
            "status": states[marker],
        })
    return result


def get_submodules(repo: str) -> dict[str, Any] | None:
    """詳細表示専用。定義がなければGitを呼び出さない。"""
    if not (Path(repo) / ".gitmodules").is_file():
        return {"submodules": []}
    raw = gitinfo._run(repo, ["submodule", "status"])
    if raw is None:
        return None
    index = gitinfo._run(repo, ["ls-files", "--stage", "-z"])
    if index is None:
        return None
    entries = parse_submodule_status(raw, index)
    return {"submodules": entries} if entries is not None else None


def _recorded_submodule_path(repo: str, path: str, recorded_commit: str) -> str | None:
    """親のindexの記録と初期化済みの子の作業パスを照合する。"""
    result = get_submodules(repo)
    if result is None or not any(
        entry["path"] == path
        and entry["recorded_commit"] == recorded_commit
        and entry["status"] in ("same", "different")
        for entry in result["submodules"]
    ):
        return None
    child = Path(repo).resolve() / path
    # Gitが親リポジトリを探索した場合や、別パスへのリンクは対象外。
    if child.resolve() != child or gitinfo._run(str(child), ["rev-parse", "--show-prefix"]) != "\n":
        return None
    return str(child)


def get_submodule_subject(repo: str, path: str, recorded_commit: str) -> str | None:
    child = _recorded_submodule_path(repo, path, recorded_commit)
    if child is None:
        return None
    raw = gitinfo._run(
        child, ["--no-replace-objects", "log", "-1", "--format=%H%x00%s", recorded_commit, "--"],
    )
    if raw is None:
        return None
    commit, separator, subject = raw.removesuffix("\n").partition("\0")
    return subject if separator and commit == recorded_commit else None


def get_submodule_files(repo: str, path: str, recorded_commit: str) -> list[dict[str, Any]] | None:
    child = _recorded_submodule_path(repo, path, recorded_commit)
    if child is None:
        return None
    raw = gitinfo._run(child, [
        "--no-replace-objects", "log", "-1", "--format=%H", "--numstat", "-z", "--root",
        "--no-ext-diff", "--no-textconv", "--diff-merges=first-parent", recorded_commit, "--",
    ])
    if raw is None:
        return None
    commit, separator, numstat = raw.partition("\0")
    return _parse_numstat_files(numstat) if separator and commit == recorded_commit else None
