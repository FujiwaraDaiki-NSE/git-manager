"""プロジェクト管制画面向けの Git 事実集約。

Gitと明示されたagent情報を集約し、PRはghが取得した観測値だけを受け取る。
従来の合流詳細はローカルref/reflogの証拠を保持し、branch_rowsは現在の
リモート/ローカル参照からブランチ単位のログを再構成する。独自の開発履歴は保存しない。
コミットのpatchは詳細APIに任せる。
"""
from __future__ import annotations

import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from html.parser import HTMLParser
from typing import Any, Mapping

from app import agent_events, branch_rows, branch_relation_events, detail, github, gitinfo, graph, paths, scanner, project_facts, project_git_batch

MAX_PROJECT_COMMITS = 200
GRAPH_OBSERVATION_KEY = "project.graph.v2"
README_MAX_CHARS = 280
PROJECT_RANGES = {"current", "24h", "7d", "all"}
_COMMIT_HASH_LINE = re.compile(r"^[0-9a-fA-F]{40}$")


def _key(path: str) -> str:
    return os.path.normcase(os.path.realpath(os.path.abspath(path)))


def _iso_epoch(value: Any) -> float | None:
    """Parse an ISO timestamp as an absolute epoch only when it has an offset."""
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        return None
    return parsed.astimezone(timezone.utc).timestamp()


@project_facts.cached
def _unpushed_commits(repo: str, branch_ref: str) -> list[str] | None:
    batch = project_git_batch.current(repo)
    if batch is not None:
        return batch.unpushed_commits(branch_ref)
    branch_name = branch_ref.removeprefix("refs/heads/")
    raw = gitinfo._run(repo, ["rev-list", f"{branch_name}@{{upstream}}..{branch_ref}", "--"])
    return sorted(raw.splitlines()) if raw is not None else None


@project_facts.cached
def _commit_metadata(repo: str, commit_hash: str | None) -> dict[str, Any] | None:
    if not commit_hash:
        return None
    batch = project_git_batch.current(repo)
    if batch is not None and batch.commits is not None and commit_hash in batch.commits:
        return {key: batch.commits[commit_hash][key] for key in ("hash", "short", "subject", "author", "date")}
    raw = gitinfo._run(
        repo,
        ["show", "-s", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI", commit_hash],
    )
    if not raw:
        return None
    fields = raw.rstrip("\n").split("\x1f")
    if len(fields) != 5 or not fields[0] or not fields[1] or not fields[4]:
        return None
    return {
        "hash": fields[0],
        "short": fields[1],
        "subject": fields[2],
        "author": fields[3],
        "date": fields[4],
    }


def _commit_stats(repo: str, commit_hash: str | None) -> dict[str, Any] | None:
    """Return lightweight file counts using the same parser as batched graphs."""
    if not commit_hash:
        return None
    return _commit_stats_many(repo, [commit_hash]).get(commit_hash)


def _commit_stats_many(repo: str, commit_hashes: list[str]) -> dict[str, dict[str, Any] | None]:
    """Fetch numstat for the requested commits with one bounded Git process.

    The project endpoint needs lightweight hover data, but it must not start a
    separate ``git show`` process for every graph row.  A single multi-object
    ``git show`` keeps the initial request bounded while retaining exact
    per-commit facts.  Empty or failed output stays explicitly unavailable.
    """
    hashes = [value for value in dict.fromkeys(commit_hashes) if _COMMIT_HASH_LINE.fullmatch(value)]
    result: dict[str, dict[str, Any] | None] = {value: None for value in hashes}
    if not hashes:
        return result
    raw = gitinfo._run(
        repo,
        [
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--numstat",
            "-z",
            "--format=%H",
            *hashes,
        ],
    )
    if raw is None:
        return result
    current: str | None = None
    by_hash: dict[str, dict[str, Any]] = {}
    records = iter(raw.split("\0"))
    for record in records:
        line = record.removeprefix("\n")
        if not line:
            continue
        if _COMMIT_HASH_LINE.fullmatch(line) and line in result:
            current = line
            by_hash[current] = {"files": 0, "additions": 0, "deletions": 0, "paths": []}
            continue
        if current is None:
            continue
        fields = line.split("\t", 2)
        if len(fields) != 3:
            return result
        added, deleted, path = fields
        if not path:
            old_path = next(records, None)
            path = next(records, None)
            if old_path is None or path is None:
                return result
        if (added != "-" and not added.isdecimal()) or (deleted != "-" and not deleted.isdecimal()):
            return result
        entry = by_hash[current]
        entry["files"] += 1
        if len(entry["paths"]) < 3:
            entry["paths"].append(path)
        if added.isdecimal() and entry["additions"] is not None:
            entry["additions"] += int(added)
        elif not added.isdecimal():
            entry["additions"] = None
        if deleted.isdecimal():
            if entry["deletions"] is not None:
                entry["deletions"] += int(deleted)
        else:
            entry["deletions"] = None
    result.update(by_hash)
    return result


@project_facts.cached
def _count_against_default(
    repo: str,
    default_ref: str | None,
    branch_ref: str,
) -> tuple[int | None, int | None]:
    """Return ahead/behind relative to the explicit default ref.

    There is deliberately no local ``main``/``master`` fallback. If Git cannot
    identify the default branch, both values stay ``None`` in the response.
    """
    if not default_ref:
        return None, None
    batch = project_git_batch.current(repo)
    if batch is not None:
        return batch.counts(default_ref, branch_ref)
    raw = gitinfo._run(repo, ["rev-list", "--left-right", "--count", f"{default_ref}...{branch_ref}"])
    if not raw:
        return None, None
    parts = raw.split()
    if len(parts) != 2 or not all(part.isdecimal() for part in parts):
        return None, None
    # left is default-only (behind), right is branch-only (ahead).
    return int(parts[1]), int(parts[0])


@project_facts.cached
def _merge_base(repo: str, default_ref: str | None, branch_ref: str) -> str | None:
    if not default_ref:
        return None
    batch = project_git_batch.current(repo)
    if batch is not None:
        bases = batch.bases(default_ref, branch_ref)
        if len(bases) <= 1:
            return bases[0] if bases else None
    raw = gitinfo._run(repo, ["merge-base", default_ref, branch_ref])
    return raw.strip() if raw and raw.strip() else None


@project_facts.cached
def _ref_hash(repo: str, ref: str) -> str | None:
    """Resolve a local/ref name to its full Git object id when available."""
    batch = project_git_batch.current(repo)
    if batch is not None:
        return batch.resolve(ref)
    raw = gitinfo._run(repo, ["rev-parse", "--verify", "--quiet", ref])
    value = raw.strip() if raw else ""
    return value or None


class _ReadmeText(HTMLParser):
    """Extract prose from README HTML without rendering markup or fetching assets."""

    _blocks = {"p", "div", "section", "article", "br", "li"}
    _omit = {"h1", "h2", "h3", "h4", "h5", "h6", "script", "style", "pre"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.omitted: list[str] = []

    def handle_starttag(self, tag: str, attrs: list) -> None:
        if tag in self._omit:
            self.omitted.append(tag)
        if not self.omitted and tag in self._blocks:
            self.parts.append("\n\n")

    def handle_endtag(self, tag: str) -> None:
        if self.omitted:
            if tag == self.omitted[-1]:
                self.omitted.pop()
            return
        if tag in self._blocks:
            self.parts.append("\n\n")

    def handle_data(self, data: str) -> None:
        if not self.omitted:
            self.parts.append(data)


def _readme_description(repo: str) -> str | None:
    """Read only the conventional README.md; missing/empty means unavailable."""
    readme = os.path.join(repo, "README.md")
    try:
        with open(readme, encoding="utf-8", errors="replace") as handle:
            text = handle.read()
    except OSError:
        return None
    # README introductions often use HTML layout and badge images. Extract
    # their text before selecting a paragraph, while retaining plain Markdown.
    if re.search(r"<(?:p|div|h[1-6]|img|a|strong|section|article|script|style|pre)(?:\s|>)", text, re.IGNORECASE):
        parser = _ReadmeText()
        parser.feed(text)
        text = "".join(parser.parts)
    paragraphs: list[str] = []
    current: list[str] = []
    fenced = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if line.startswith(("```", "~~~")):
            fenced = not fenced
            continue
        if fenced:
            continue
        if not line:
            if current:
                paragraphs.append(" ".join(current))
                current = []
            continue
        if line.startswith("#") and not current:
            continue
        current.append(line)
    if current:
        paragraphs.append(" ".join(current))
    if not paragraphs:
        return None
    value = paragraphs[0].strip()
    if not value:
        return None
    if len(value) > README_MAX_CHARS:
        return f"{value[:README_MAX_CHARS - 1].rstrip()}…"
    return value


def _repo_status(row: Mapping[str, Any] | None) -> dict[str, Any]:
    """Copy status facts from the existing snapshot without inventing values."""
    if row is None:
        return {
            "dirty": None,
            "conflict": None,
            "upstream": None,
            "upstream_ahead": None,
            "upstream_behind": None,
            "detached": None,
            "branch_line": None,
            "next_command": None,
            "error": "未取得",
        }
    entries = row.get("entries") if row.get("error") is None else None
    dirty = len(entries) > 0 if isinstance(entries, list) else None
    conflict_codes = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}
    conflict = (
        any(isinstance(entry, dict) and entry.get("xy") in conflict_codes for entry in entries)
        if isinstance(entries, list)
        else None
    )
    return {
        "dirty": dirty,
        "conflict": conflict,
        "upstream": row.get("upstream"),
        "upstream_ahead": row.get("ahead"),
        "upstream_behind": row.get("behind"),
        "detached": row.get("detached"),
        "branch_line": row.get("branch_line") or None,
        "next_command": row.get("next_command"),
        "error": row.get("error"),
    }


def _worktree_rows(
    repo: str,
    project_id: str,
    state_rows: Mapping[str, Mapping[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], str]:
    """Return Git worktrees and lookup maps, preserving prunable/locked rows."""
    raw = gitinfo.list_worktrees(repo) or []
    result: list[dict[str, Any]] = []
    by_branch: dict[str, dict[str, Any]] = {}
    by_path: dict[str, dict[str, Any]] = {}
    for item in raw:
        raw_path = item.get("path")
        if not raw_path:
            continue
        container_path = os.path.abspath(str(raw_path))
        host_path = paths.to_host(container_path)
        if item.get("administrative_candidate") is True:
            # An administration directory is not a checkout. A matching state
            # row is the only explicit evidence that it is a real main path.
            candidate = state_rows.get(host_path)
            if not candidate or candidate.get("is_worktree") is not False:
                continue
        state = item.get("state")
        record = {
            "path": host_path,
            "branch": item.get("branch"),
            "head": item.get("head"),
            "state": state,
            "git_dir_missing": state != "prunable" and scanner.has_missing_git_dir(container_path),
            "lock_reason": item["lock_reason"],
            "prunable_reason": item["prunable_reason"],
            "detached": bool(item.get("detached", False)),
            "is_main": _key(host_path) == _key(project_id),
        }
        result.append(record)
        by_path[_key(host_path)] = record
        branch = record.get("branch")
        if isinstance(branch, str) and branch:
            by_branch[branch] = record

    # ``project_id`` is normally the main checkout. If it is outside the scan,
    # keep the concrete selected checkout as the API's main path.
    main_path = next(
        (row["path"] for row in result if row["is_main"]),
        next((row["path"] for row in result if row.get("state") not in {"prunable", "locked"}), project_id),
    )
    return result, by_branch, main_path


def _lane_status(
    branch: Mapping[str, Any],
    worktree: Mapping[str, Any] | None,
    state_rows: Mapping[str, Mapping[str, Any]],
) -> dict[str, Any]:
    path = worktree.get("path") if worktree else branch.get("worktree")
    row = state_rows.get(str(path)) if isinstance(path, str) else None
    status = _repo_status(row)
    # A local branch that is not checked out has no Repo snapshot.  Its
    # upstream and tracking counts are nevertheless concrete facts from
    # ``for-each-ref`` and must not disappear just because there is no
    # worktree row to join.
    branch_upstream = branch.get("upstream")
    branch_track = branch.get("track")
    if row is None:
        status["upstream"] = branch_upstream
        status["upstream_ahead"], status["upstream_behind"] = _parse_track(branch_track)
    else:
        status["upstream"] = status["upstream"] or branch_upstream
        if status["upstream_ahead"] is None or status["upstream_behind"] is None:
            tracked_ahead, tracked_behind = _parse_track(branch_track)
            if tracked_ahead is not None and tracked_behind is not None:
                status["upstream_ahead"] = tracked_ahead
                status["upstream_behind"] = tracked_behind
    return {
        **status,
        "path": path,
        "worktree_state": worktree.get("state") if worktree else None,
        "worktree": path if worktree else None,
    }


def _agent_counts(snapshots: list[Mapping[str, Any]]) -> dict[str, int | None]:
    """Count explicit agent projections; no snapshot means unavailable."""
    if not snapshots:
        return {
            "running": None,
            "waiting_for_user": None,
            "problem": None,
            "reviewing": None,
            "integratable": None,
        }
    categories = _agent_priority_categories(snapshots)
    return {
        "running": categories["active"],
        "waiting_for_user": categories["waiting_for_user"],
        "problem": categories["blocked"],
        "reviewing": categories["review_required"],
        "integratable": categories["merge_ready"],
    }


def _agents_for_branch(
    snapshots: Mapping[str, Mapping[str, Any]], branch: str | None
) -> list[Mapping[str, Any]]:
    """Join agent state to a Git lane by branch identity.

    A branch may move between linked worktrees or be reported from a different
    checkout during one session.  The repository/branch snapshot therefore
    remains authoritative over the event's worktree path.
    """
    if not isinstance(branch, str) or not branch:
        return []
    result = [item for item in snapshots.values() if item.get("branch") == branch]
    result.sort(key=lambda item: (item.get("occurred_at") or "", item.get("sequence") or 0))
    return result


_AGENT_ATTENTION_ORDER = ("waiting_for_user", "blocked", "review_required", "merge_ready")
_AGENT_PHASE_STATES = ("investigating", "implementing", "testing", "reviewing")


def _agent_priority_categories(snapshots: list[Mapping[str, Any]]) -> dict[str, int | None]:
    """Classify each task into exactly one explicit priority bucket."""
    if not snapshots:
        return {name: None for name in ("waiting_for_user", "blocked", "review_required", "merge_ready", "active", "completed")}
    result = {name: 0 for name in ("waiting_for_user", "blocked", "review_required", "merge_ready", "active", "completed")}
    for item in snapshots:
        status = item.get("status")
        if status in {"waiting_for_user", "blocked", "review_required", "merge_ready"}:
            result[status] += 1
        elif status in _AGENT_PHASE_STATES:
            result["active"] += 1
        elif status == "completed":
            result["completed"] += 1
    return result


def _agent_state(snapshots: list[Mapping[str, Any]]) -> str | None:
    """Select one precise status for a project summary from branch snapshots."""
    if not snapshots:
        return None

    def latest(items: list[Mapping[str, Any]]) -> Mapping[str, Any] | None:
        return max(
            items,
            key=lambda item: (_iso_epoch(item.get("occurred_at")) or 0, item.get("sequence") or 0),
            default=None,
        )

    for status in _AGENT_ATTENTION_ORDER:
        item = latest([item for item in snapshots if item.get("status") == status])
        if item is not None:
            return status
    item = latest([item for item in snapshots if item.get("status") in _AGENT_PHASE_STATES])
    if item is not None:
        return str(item.get("status"))
    item = latest([item for item in snapshots if item.get("status") == "completed"])
    if item is not None:
        return "completed"
    item = latest([item for item in snapshots if item.get("status") == "stopped"])
    if item is not None:
        return str(item.get("status"))
    return None


def _parse_track(track: str | None) -> tuple[int | None, int | None]:
    """Parse Git's explicit ``[ahead N, behind M]`` tracking fact."""
    if not track:
        return None, None
    if track.strip() == "[up to date]":
        return 0, 0
    ahead_match = re.search(r"ahead (\d+)", track)
    behind_match = re.search(r"behind (\d+)", track)
    if ahead_match is None and behind_match is None:
        # ``[up to date]`` and ``[gone]`` do not expose counts.
        return None, None
    return (
        int(ahead_match.group(1)) if ahead_match else 0,
        int(behind_match.group(1)) if behind_match else 0,
    )


ReflogEntry = tuple[str, int, str]


def _branch_reflog(
    repo: str,
    branch: str,
    cache: dict[str, list[ReflogEntry]],
) -> list[ReflogEntry]:
    """Return a current local branch's complete observable ref history."""
    if branch in cache:
        return cache[branch]
    if project_git_batch.current(repo) is not None:
        records, status = branch_relation_events._read_reflog(repo, f"refs/heads/{branch}")
        if status == "failed":
            raise RuntimeError("ブランチのreflogを取得できませんでした")
        entries = [(item["after"], int(_iso_epoch(item["occurred_at"])), item["action"])
                   for item in records or [] if _iso_epoch(item["occurred_at"]) is not None]
        cache[branch] = entries
        return entries
    raw = gitinfo._run(
        repo,
        ["reflog", "show", "--date=unix", "--format=%H%x1f%gD%x1f%gs", f"refs/heads/{branch}"],
    )
    entries: list[ReflogEntry] = []
    for line in raw.splitlines() if raw else []:
        fields = line.split("\x1f", 2)
        selector_time = re.search(r"@\{(\d+)(?: [+-]\d{4})?\}$", fields[1]) if len(fields) == 3 else None
        if selector_time:
            entries.append((fields[0], int(selector_time.group(1)), fields[2]))
    cache[branch] = entries
    return entries


def _history_action(action: str) -> bool:
    return action.startswith(("commit", "merge ", "pull", "fetch", "rebase", "cherry-pick"))


def _tracks_remote_branch(repo: str, branch: str, commit_hash: str) -> bool:
    """Confirm that a fast-forwarded local branch tracks a ref containing the merge."""
    batch = project_git_batch.current(repo)
    if batch is not None:
        record = batch.refs.get(f"refs/heads/{branch}") if batch.refs is not None else None
        upstream = record["upstream"] if record is not None else None
    else:
        upstream = gitinfo._run(repo, ["for-each-ref", "--format=%(upstream)", f"refs/heads/{branch}"])
    upstream_ref = upstream.strip() if upstream else ""
    if not upstream_ref:
        return False
    if batch is not None:
        contains = batch.contains(commit_hash, upstream_ref)
        if contains is not None:
            return contains
    return gitinfo._run(repo, ["merge-base", "--is-ancestor", commit_hash, upstream_ref]) is not None


def _unique_merge_target(
    repo: str,
    branches: Mapping[str, str],
    target_parent: str,
    commit_hash: str,
    occurred_at: Any,
    cache: dict[str, list[ReflogEntry]],
) -> tuple[str, int] | None:
    """Resolve the one local ref observed moving from first parent to merge."""
    merge_epoch = _iso_epoch(occurred_at)
    matches: list[tuple[str, int]] = []
    for branch in branches:
        entries = _branch_reflog(repo, branch, cache)
        for index, (new_hash, pointed_at, action) in enumerate(entries[:-1]):
            old_hash, old_pointed_at, old_action = entries[index + 1]
            if new_hash != commit_hash or old_hash != target_parent:
                continue
            local_merge = (
                action.startswith("commit (merge)")
                or (action.startswith("merge ") and "Fast-forward" not in action)
                or (action.startswith("pull") and "Fast-forward" not in action)
            )
            remote_update = action.startswith("fetch") or (
                action.startswith("pull") and "Fast-forward" in action
            ) or (
                action.startswith("merge ") and "Fast-forward" in action
            )
            target_parent_predates_merge = merge_epoch is not None and (
                old_pointed_at < merge_epoch
                or (old_pointed_at == merge_epoch and _history_action(old_action))
            )
            if local_merge or (
                remote_update
                and target_parent_predates_merge
                and _tracks_remote_branch(repo, branch, commit_hash)
            ):
                matches.append((branch, pointed_at))
            break
    return matches[0] if len(matches) == 1 else None


def _unique_source_branch(
    repo: str,
    branches: Mapping[str, str],
    source_parent: str,
    cutoff: int | None,
    cache: dict[str, list[ReflogEntry]],
) -> str | None:
    """Resolve one extant branch that formed the source tip before target update."""
    if cutoff is None:
        return None
    matches: list[str] = []
    for branch in branches:
        entries = _branch_reflog(repo, branch, cache)
        matched = False
        for index, (commit_hash, pointed_at, action) in enumerate(entries):
            if commit_hash != source_parent or not _history_action(action):
                continue
            local_formation = action.startswith(("commit", "cherry-pick", "rebase")) or (
                action.startswith("merge ") and "Fast-forward" not in action
            )
            prior_history = any(
                older_at < pointed_at for _older_hash, older_at, _older_action in entries[index + 1:]
            )
            if (local_formation and pointed_at <= cutoff) or (
                not local_formation and prior_history and pointed_at < cutoff
            ):
                matched = True
                break
        if matched:
            matches.append(branch)
    return matches[0] if len(matches) == 1 else None


@project_facts.cached
def _merge_relations(
    repo: str,
    graph_rows: list[Mapping[str, Any]],
    branch_heads: Mapping[str, str],
    lane_ids: Mapping[str, str],
) -> list[dict[str, Any]]:
    """Build one relation for every second-or-later parent of each merge row."""
    merge_rows = [
        row
        for row in graph_rows
        if isinstance(row.get("hash"), str)
        and row.get("hash")
        and isinstance(row.get("parents"), list)
        and len(row["parents"]) >= 2
    ]
    if not merge_rows:
        return []

    evidence_cache: dict[str, list[ReflogEntry]] = {}
    relations: list[dict[str, Any]] = []
    for row in merge_rows:
        commit_hash = row["hash"]
        parents = row["parents"]
        occurred_at = row.get("date") if isinstance(row.get("date"), str) else None
        target_parent = parents[0]
        if not isinstance(target_parent, str) or not target_parent:
            continue
        target = _unique_merge_target(
            repo, branch_heads, target_parent, commit_hash, occurred_at, evidence_cache
        )
        target_branch = target[0] if target else None
        target_observed_at = target[1] if target else None
        for source_parent in parents[1:]:
            if not isinstance(source_parent, str) or not source_parent:
                continue
            source_branch = _unique_source_branch(
                repo, branch_heads, source_parent, target_observed_at, evidence_cache
            )
            relations.append(
                {
                    "commit_hash": commit_hash,
                    "occurred_at": occurred_at,
                    "target_parent": target_parent,
                    "source_parent": source_parent,
                    "source_branch": source_branch,
                    "source_lane_id": lane_ids.get(source_branch) if source_branch else None,
                    "target_branch": target_branch,
                    "target_lane_id": lane_ids.get(target_branch) if target_branch else None,
                }
            )
    return relations


def _latest_unique_merge_target(relations: list[Mapping[str, Any]]) -> str | None:
    """Return a source lane's legacy target only when the latest fact is unique."""
    if not relations:
        return None
    dated: list[tuple[float, Mapping[str, Any]]] = []
    for relation in relations:
        occurred_at = _iso_epoch(relation.get("occurred_at"))
        if occurred_at is None:
            # Without a comparable date, selecting a latest relation would be
            # an unsupported fallback.
            return None
        dated.append((occurred_at, relation))
    latest_time = max(occurred_at for occurred_at, _relation in dated)
    latest = [relation for occurred_at, relation in dated if occurred_at == latest_time]
    if len(latest) != 1:
        return None
    target_branch = latest[0].get("target_branch")
    return target_branch if isinstance(target_branch, str) and target_branch else None


def _attach_merge_relations(
    lanes: list[dict[str, Any]],
    relations: list[dict[str, Any]],
) -> None:
    """Attach full relation facts to their resolved source/target lanes."""
    lanes_by_id = {
        lane["id"]: lane
        for lane in lanes
        if isinstance(lane.get("id"), str)
    }
    for relation in relations:
        source_lane_id = relation.get("source_lane_id")
        if isinstance(source_lane_id, str) and source_lane_id in lanes_by_id:
            lanes_by_id[source_lane_id]["merge_sources"].append(dict(relation))
        target_lane_id = relation.get("target_lane_id")
        if isinstance(target_lane_id, str) and target_lane_id in lanes_by_id:
            lanes_by_id[target_lane_id]["merge_targets"].append(dict(relation))
    for lane in lanes:
        lane["merge_target"] = _latest_unique_merge_target(lane["merge_sources"])


def _event_from_row(
    row: Mapping[str, Any],
    lane_names: list[str],
    observed_at: float,
) -> dict[str, Any]:
    hash_value = str(row.get("hash"))
    return {
        "id": f"commit:{hash_value}",
        "occurred_at": row.get("date"),
        "observed_at": observed_at,
        "type": "commit",
        "source": "git",
        "project_id": None,
        "worktree": None,
        "branch": lane_names[0] if lane_names else None,
        "lane_id": f"branch:{lane_names[0]}" if lane_names else None,
        "lane_names": lane_names,
        "commit_hash": hash_value,
        "subject": row.get("subject") or "",
        "author": row.get("author") or "",
        "parents": row.get("parents") or [],
        "stats": row.get("stats"),
    }


@project_git_batch.scoped
def build(
    repo: str,
    project_id: str,
    state_rows: Mapping[str, Mapping[str, Any]] | None = None,
    *,
    limit: int = MAX_PROJECT_COMMITS,
    range_name: str = "current",
    as_of: datetime | None = None,
    github_data: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Build the project control payload from one concrete Git checkout."""
    if range_name not in PROJECT_RANGES:
        raise ValueError(f"unknown project range: {range_name}")
    github_data = github.unavailable("PR情報は未取得です") if github_data is None else github_data
    state_rows = state_rows or {}
    # State keys are host paths. Keep a normalized lookup for callers that
    # supplied equivalent path spellings.
    normalized_state: dict[str, Mapping[str, Any]] = {
        _key(path): row for path, row in state_rows.items()
    }

    layout = scanner.repo_layout(repo)
    common_host = paths.to_host(layout.common_root) if layout is not None else project_id
    # Include exact and normalized keys. This is deliberately a lookup, not a
    # value fallback: unavailable fields remain None in _repo_status.
    exact_rows = dict(state_rows)
    for path, row in normalized_state.items():
        exact_rows.setdefault(path, row)

    agent_snapshots = agent_events.snapshots(project_id=project_id, state=state_rows, as_of=as_of)
    agent_history = agent_events.project_events(project_id, state=state_rows, as_of=as_of)

    worktrees, worktree_by_branch, main_path = _worktree_rows(repo, common_host, exact_rows)
    branch_data = detail.get_branches(repo)
    if branch_data is None:
        # Branch facts are required to build a trustworthy lane register. Do
        # not turn an acquisition failure into an empty project (or a false
        # zero-lane result); let the API surface the unavailable project.
        return None
    local = branch_data.get("local")
    remotes = branch_data.get("remotes")
    if not isinstance(local, list) or not isinstance(remotes, list):
        return None

    default_branch = gitinfo.default_branch(repo)
    default_ref = f"refs/remotes/origin/{default_branch}" if default_branch else None
    default_hash = _ref_hash(repo, default_ref) if default_ref else None

    destinations = gitinfo.branch_destinations_many(repo, [
        name for name in [*(row.get("name") for row in local), *(row.get("branch") for row in worktrees)]
        if isinstance(name, str) and name
    ])
    lanes: list[dict[str, Any]] = []
    branch_heads: dict[str, str] = {}
    for branch in local:
        name = branch.get("name")
        if not isinstance(name, str) or not name:
            continue
        worktree = worktree_by_branch.get(name)
        branch_ref = f"refs/heads/{name}"
        # detail.get_branches intentionally returns a short hash for the
        # existing branch UI. Resolve the same ref here so graph ancestry can
        # join it to graph rows without treating an abbreviated value as a
        # different commit.
        head = _ref_hash(repo, branch_ref)
        if head is None and isinstance(branch.get("hash"), str):
            head = branch["hash"]
        branch_heads[name] = head or ""
        ahead, behind = _count_against_default(repo, default_ref, branch_ref)
        base = _merge_base(repo, default_ref, branch_ref)
        commit = _commit_metadata(repo, head if isinstance(head, str) else None)
        status = _lane_status(branch, worktree, exact_rows)
        lane_id = f"branch:{name}"
        lane_agents = _agents_for_branch(agent_snapshots, name)
        lanes.append(
            {
                "id": lane_id,
                "name": name,
                "branch": name,
                "path": status["path"],
                "operations": gitinfo.operations(paths.to_container(status["path"])) if status["path"] else None,
                "destinations": destinations[name],
                "is_worktree": worktree is not None,
                "worktree_state": status["worktree_state"],
                "head": head,
                "merge_base": base,
                "default_ahead": ahead,
                "default_behind": behind,
                "merged": branch.get("merged"),
                "dirty": status["dirty"],
                "conflict": status["conflict"],
                "detached": status["detached"],
                "upstream": status["upstream"],
                "upstream_ahead": status["upstream_ahead"],
                "unpushed_commits": _unpushed_commits(repo, branch_ref),
                "upstream_behind": status["upstream_behind"],
                "branch_line": status["branch_line"],
                "last_commit": commit,
                "next_command": status["next_command"],
                "error": status["error"],
                "agent": lane_agents[-1] if lane_agents else None,
                "agents": lane_agents or None,
                "merge_target": None,
                "merge_sources": [],
                "merge_targets": [],
                "next_phase": None,
            }
        )

    known_worktree_paths = {
        _key(lane["path"])
        for lane in lanes
        if isinstance(lane.get("path"), str)
    }
    # Detached and unborn worktrees have no local branch ref row. Preserve
    # the branch reported by Git instead of assuming every missing ref is detached.
    for worktree in worktrees:
        if _key(worktree["path"]) in known_worktree_paths:
            continue
        path = worktree["path"]
        state_row = exact_rows.get(path)
        if state_row is None:
            state_row = normalized_state.get(_key(path))
        status = _repo_status(state_row)
        head = worktree.get("head")
        branch_name = worktree.get("branch")
        unborn = isinstance(branch_name, str) and isinstance(head, str) and bool(head) and set(head) == {"0"}
        if unborn:
            head = None
        ahead, behind = _count_against_default(repo, default_ref, head) if head else (None, None)
        base = _merge_base(repo, default_ref, head) if head else None
        commit = _commit_metadata(repo, head)
        lane_agents = _agents_for_branch(agent_snapshots, branch_name)
        lanes.append(
            {
                "id": f"branch:{branch_name}" if branch_name is not None else f"worktree:{path}",
                "name": branch_name if branch_name is not None else "detached HEAD",
                "branch": branch_name,
                "unborn": unborn,
                "path": path,
                "operations": gitinfo.operations(paths.to_container(path)),
                "destinations": destinations[branch_name] if branch_name else None,
                "is_worktree": not worktree.get("is_main", False),
                "worktree_state": worktree.get("state"),
                "head": head,
                "merge_base": base,
                "default_ahead": ahead,
                "default_behind": behind,
                "merged": None,
                "dirty": status["dirty"],
                "conflict": status["conflict"],
                "detached": worktree["detached"],
                "upstream": status["upstream"],
                "upstream_ahead": status["upstream_ahead"],
                "unpushed_commits": None,
                "upstream_behind": status["upstream_behind"],
                "branch_line": status["branch_line"],
                "last_commit": commit,
                "next_command": status["next_command"],
                "error": status["error"],
                "agent": lane_agents[-1] if lane_agents else None,
                "agents": lane_agents or None,
                "merge_target": None,
                "merge_sources": [],
                "merge_targets": [],
                "next_phase": None,
            }
        )
        known_worktree_paths.add(_key(path))

    # A project can have no local branch refs but still expose an empty graph.
    graph_limit = None if range_name == "all" else limit
    graph_data = project_facts.observe(GRAPH_OBSERVATION_KEY, [repo, graph_limit], lambda: graph.build(repo, all_refs=True, limit=graph_limit))
    observed_at = time.time()
    merge_relations: list[dict[str, Any]] = []
    events: list[dict[str, Any]] = []
    known_events: list[dict[str, Any]] = []
    latest_event: dict[str, Any] | None = None
    if graph_data is not None:
        graph_rows = graph_data.get("rows", [])
        if isinstance(graph_rows, list):
            lane_ids = {
                lane["branch"]: lane["id"]
                for lane in lanes
                if isinstance(lane.get("branch"), str)
                and isinstance(lane.get("id"), str)
            }
            merge_relations = _merge_relations(repo, graph_rows, branch_heads, lane_ids)
            _attach_merge_relations(lanes, merge_relations)
        parents_by_hash = {
            row.get("hash"): row.get("parents") or []
            for row in graph_rows
            if isinstance(row.get("hash"), str)
        }
        lane_hashes: dict[str, set[str]] = {}
        for lane in lanes:
            head = lane.get("head")
            if not isinstance(head, str) or not head:
                continue
            pending = [head]
            seen: set[str] = set()
            while pending:
                current = pending.pop()
                if current in seen or current not in parents_by_hash:
                    continue
                seen.add(current)
                pending.extend(
                    parent
                    for parent in parents_by_hash[current]
                    if isinstance(parent, str)
                )
            lane_hashes[lane["id"]] = seen
        head_hashes = {
            lane.get("head")
            for lane in lanes
            if isinstance(lane.get("head"), str) and lane.get("head")
        }
        range_cutoff = (
            observed_at - 86_400
            if range_name == "24h"
            else observed_at - 604_800
            if range_name == "7d"
            else None
        )

        def in_range(row: Mapping[str, Any]) -> bool:
            if range_name == "current":
                return row.get("hash") in head_hashes
            if range_cutoff is None:
                return True
            date = row.get("date")
            if not isinstance(date, str):
                return False
            occurred = _iso_epoch(date)
            if occurred is None:
                return False
            return occurred >= range_cutoff

        stats_hashes = [
            row["hash"]
            for row in graph_rows
            if isinstance(row.get("hash"), str) and in_range(row)
        ]
        # Keep the snapshot key independent of the display range so ranges
        # reuse stats for overlapping commits, including existing snapshots.
        graph_hashes = [str(row.get("hash")) for row in graph_rows if row.get("hash")]
        stats_by_hash = project_facts.observe_subset(
            "project.stats", [repo, graph_hashes], stats_hashes,
            lambda hashes: _commit_stats_many(repo, hashes),
        )
        for row in graph_rows:
            # Graph rows are intentionally metadata-only; numstat is the
            # bounded summary needed by a hover card, while the existing
            # commit endpoint remains the sole source of full patch data.
            hash_value = row.get("hash")
            row["stats"] = stats_by_hash.get(hash_value)
            names = [
                lane["branch"]
                for lane in lanes
                if isinstance(lane.get("branch"), str)
                and row.get("hash") in lane_hashes.get(lane["id"], set())
            ]
            event = _event_from_row(row, names, observed_at)
            event["project_id"] = project_id
            # Keep the latest Git fact independent from the requested display
            # range. The range limits event cards/map points, while the
            # project header must retain the last known commit even when the
            # selected window contains no events.
            known_events.append(event)
            if in_range(row):
                events.append(event)

    latest_event = max(
        (event for event in known_events if _iso_epoch(event.get("occurred_at")) is not None),
        key=lambda event: _iso_epoch(event.get("occurred_at")),
        default=None,
    )
    merged_count = sum(
        1
        for lane in lanes
        if lane.get("merged") is True
        and (default_branch is None or lane.get("branch") != default_branch)
    )
    prunable_count = sum(1 for item in worktrees if item.get("state") == "prunable")
    locked_count = sum(1 for item in worktrees if item.get("state") == "locked")
    main_row = exact_rows.get(main_path) or normalized_state.get(_key(main_path))
    fetched_at = main_row.get("fetched_at") if main_row else None

    agent_history.sort(key=lambda event: (_iso_epoch(event.get("occurred_at")) or 0, event.get("sequence", 0)))
    agent_latest_event = next(
        (
            event
            for event in reversed(agent_history)
            if event.get("kind") == "status" and event.get("status") is not None
        ),
        None,
    )
    # The activity feed contains both explicit agent events and Git facts. The
    # legacy latest_event field remains the latest Git commit for compatibility.
    events.extend(agent_history)
    events.sort(key=lambda event: (_iso_epoch(event.get("occurred_at")) or 0, event.get("sequence", 0)))
    agent_counts = _agent_counts(list(agent_snapshots.values()))
    agent_priority_counts = _agent_priority_categories(list(agent_snapshots.values()))
    branch_row_data = branch_rows.build(
        repo,
        branch_data,
        lanes,
        github_data,
        default_branch,
    )
    branch_connections = branch_rows.connections(
        repo,
        branch_row_data,
        default_branch=default_branch,
        github_data=github_data,
        include_pairs=False,
    )
    branch_commit_data = shared_branch_commits(branch_row_data)
    return {
        "id": project_id,
        "name": os.path.basename(project_id.rstrip("/")) or project_id,
        "description": _readme_description(repo),
        "remote": (main_row or {}).get("remote") if main_row else None,
        "default_branch": default_branch,
        "default_hash": default_hash,
        "main_path": main_path,
        "fetched_at": fetched_at,
        "fetch_status": main_row.get("fetch_status") if main_row else None,
        "observed_at": observed_at,
        "range": range_name,
        "graph": graph_data,
        "lanes": lanes,
        "merge_relations": merge_relations,
        "branch_rows": branch_row_data,
        "branch_commits": branch_commit_data,
        "branch_connections": branch_connections,
        "github": {key: value for key, value in github_data.items() if key != "pulls"},
        "events": events,
        "latest_event": latest_event,
        "agent_events": agent_history,
        "agent_latest_event": agent_latest_event,
        "agent_snapshots": list(agent_snapshots.values()),
        "branch_counts": {"local": len(local), "remote": len(remotes)},
        "worktrees": worktrees,
        "maintenance": {
            "merged": merged_count,
            "prunable": prunable_count,
            "locked": locked_count,
        },
        # Metadata not observed from Git / Phase 2 / Phase 3 remains explicit.
        "languages": None,
        "directories": None,
        "test_commands": None,
        "agent_tasks": sorted(list(agent_snapshots.values()), key=lambda item: (item.get("worktree") or "", item.get("task_id") or "")) or None,
        "agent_counts": agent_counts,
        "agent_priority_counts": agent_priority_counts,
        "ci": None,
        "reviews": None,
        "merge_target": None,
    }


def summary_rows(state: Mapping[str, Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Build home cards from one observation snapshot and bounded Git reads."""
    groups: dict[str, list[Mapping[str, Any]]] = {}
    for row in state.values():
        common = row.get("common_dir")
        if not isinstance(common, str) or not common:
            continue
        groups.setdefault(common, []).append(row)

    # Bound parallel Git reads per request. Each result still uses the same
    # copied observation snapshot and retains the previous deterministic order.
    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="project-summary") as executor:
        summaries = list(executor.map(lambda item: _summary_row(item[0], item[1], state), groups.items()))
    summaries.sort(
        key=lambda item: (
            item.get("priority", 99),
            -(item.get("latest_observed_at") or 0),
            item.get("name", ""),
        )
    )
    return summaries


def _summary_counts(repo: str, default_ref: str, branches: list[str]) -> list[tuple[int | None, int | None]]:
    """Walk shared history once, propagating a bit per requested tip."""
    if not branches:
        return []
    refs = [default_ref, *(f"refs/heads/{branch}" for branch in branches)]
    raw = gitinfo._run(repo, ["for-each-ref", "--format=%(refname)%09%(objectname)", *refs])
    hashes = dict(line.split("\t") for line in raw.splitlines()) if raw is not None else {}
    tips = [hashes.get(ref) for ref in refs]
    if tips[0] is None:
        return [(None, None)] * len(branches)
    raw = gitinfo._run(repo, ["rev-list", "--topo-order", "--parents", *dict.fromkeys(tip for tip in tips if tip), "--"])
    if raw is None:
        return [(None, None)] * len(branches)
    masks: dict[str, int] = {}
    # Bit zero is the default; each other bit identifies one input branch.
    for index, tip in enumerate(tips):
        if tip is not None:
            masks[tip] = masks.get(tip, 0) | (1 << index)
    frequencies: dict[int, int] = {}
    # Topological order visits all children before their parents, so each
    # commit's mask is complete when counted. Discard processed frontier nodes.
    for line in raw.splitlines():
        commit, *parents = line.split()
        mask = masks.pop(commit, 0)
        frequencies[mask] = frequencies.get(mask, 0) + 1
        for parent in parents:
            masks[parent] = masks.get(parent, 0) | mask
    result = []
    for index, tip in enumerate(tips[1:], 1):
        bit = 1 << index
        ahead = sum(count for mask, count in frequencies.items() if mask & bit and not mask & 1)
        behind = sum(count for mask, count in frequencies.items() if mask & 1 and not mask & bit)
        result.append((ahead, behind) if tip is not None else (None, None))
    return result


def _summary_row(project_id: str, rows: list[Mapping[str, Any]], state: Mapping[str, Mapping[str, Any]]) -> dict[str, Any]:
    agent_snapshots = agent_events.snapshots(project_id=project_id, state=state)
    snapshot_values = list(agent_snapshots.values())
    agent_counts = _agent_counts(snapshot_values)
    agent_priority_counts = _agent_priority_categories(snapshot_values)
    agent_history = agent_events.project_events(project_id, state=state)
    agent_history.sort(key=lambda event: (_iso_epoch(event.get("occurred_at")) or 0, event.get("sequence", 0)))
    latest_agent = next(
        (
            event
            for event in reversed(agent_history)
            if event.get("kind") == "status" and event.get("status") is not None
        ),
        None,
    )
    main = next((row for row in rows if row.get("is_worktree") is False), rows[0])
    commits = [
        row.get("last_commit")
        for row in rows
        if isinstance(row.get("last_commit"), dict)
        and isinstance(row.get("last_commit", {}).get("date"), str)
    ]
    latest = max(
        (commit for commit in commits if _iso_epoch(commit.get("date")) is not None),
        key=lambda commit: _iso_epoch(commit.get("date")),
        default=None,
    )
    valid_rows = []
    git_status_failed = git_status_pending = 0
    for row in rows:
        if row.get("error"):
            git_status_failed += 1
        elif row.get("pending") and not isinstance(row.get("entries"), list):
            # A rescan keeps the previous entries, including [] for a clean checkout.
            git_status_pending += 1
        else:
            valid_rows.append(row)
    conflicts = sum(
        1
        for row in valid_rows
        if any(
            isinstance(entry, dict)
            and entry.get("xy") in {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}
            for entry in (row.get("entries") or [])
        )
    )
    dirty = sum(1 for row in valid_rows if isinstance(row.get("entries"), list) and row["entries"])
    ahead = sum(1 for row in valid_rows if isinstance(row.get("ahead"), int) and row["ahead"] > 0)
    behind = sum(1 for row in valid_rows if isinstance(row.get("behind"), int) and row["behind"] > 0)
    attention_row = next(
        (
            row
            for row in valid_rows
            if any(
                isinstance(entry, dict)
                and entry.get("xy") in {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}
                for entry in (row.get("entries") or [])
            )
            or (isinstance(row.get("entries"), list) and bool(row["entries"]))
            or (isinstance(row.get("behind"), int) and row["behind"] > 0)
            or (isinstance(row.get("ahead"), int) and row["ahead"] > 0)
        ),
        None,
    )
    next_lane = (
        attention_row.get("branch")
        or attention_row.get("path")
        if attention_row
        else None
    )
    next_lane_id = None
    if attention_row is not None:
        branch = attention_row.get("branch")
        path = attention_row.get("path")
        if attention_row.get("detached") or branch == "(detached)":
            if isinstance(path, str) and path:
                next_lane_id = f"worktree:{path}"
        elif isinstance(branch, str) and branch:
            next_lane_id = f"branch:{branch}"
    merged = len(main.get("merged_branches") or [])
    prunable = sum(1 for row in rows if row.get("worktree_state") == "prunable")
    locked = sum(1 for row in rows if row.get("worktree_state") == "locked")
    lane_count: int | None = None
    checkout = main.get("path") if isinstance(main.get("path"), str) else None
    if checkout:
        lane_count = detail.count_local_branches(paths.to_container(checkout))
    largest_difference_lane: str | None = None
    largest_difference = -1
    if checkout:
        repo = paths.to_container(checkout)
        default_branch = gitinfo.default_branch(repo)
        default_ref = f"refs/remotes/origin/{default_branch}" if default_branch else None
        if default_ref:
            branches = [
                row["branch"] for row in rows
                if isinstance(row.get("branch"), str) and row["branch"]
                and row["branch"] != default_branch
            ]
            counts = _summary_counts(repo, default_ref, branches)
            for branch, (ahead_count, behind_count) in zip(branches, counts):
                if ahead_count is None or behind_count is None:
                    continue
                difference = ahead_count + behind_count
                if difference > largest_difference:
                    largest_difference = difference
                    largest_difference_lane = branch
    agent_state = _agent_state(snapshot_values)
    state_priority = {
        "waiting_for_user": 0,
        "blocked": 1,
        "review_required": 2,
        "merge_ready": 3,
        "investigating": 4,
        "implementing": 4,
        "testing": 4,
        "reviewing": 4,
        "completed": 5,
        "stopped": 6,
    }
    issue_rank = (
        state_priority[agent_state]
        if agent_state in state_priority
        else 0 if conflicts else 1 if dirty else 2 if behind else 3
    )
    latest_summary = latest_agent.get("summary") if latest_agent else None
    return {
            "id": project_id,
            "name": os.path.basename(project_id.rstrip("/")) or project_id,
            "remote": main.get("remote"),
            "remote_status": main.get("remote_status"),
            "git_status_failed": git_status_failed,
            "git_status_pending": git_status_pending,
            "git_status_available": bool(valid_rows),
            "main_path": main.get("path"),
            "fetched_at": main.get("fetched_at"),
            "fetch_status": main.get("fetch_status"),
            # A worktree is a checkout, not a branch lane. Match the
            # project endpoint's local-branch lane count instead of
            # counting snapshot rows.
            "lane_count": lane_count,
            "worktree_count": sum(1 for row in rows if row.get("is_worktree")),
            "git": {
                "dirty": dirty,
                "conflict": conflicts,
                "ahead": ahead,
                "behind": behind,
                "merged": merged,
                "prunable": prunable,
                "locked": locked,
            },
            "latest_event": latest,
            "latest_agent_event": latest_agent,
            "latest_summary": latest_summary,
            "agent_tasks": sorted(snapshot_values, key=lambda item: (item.get("worktree") or "", item.get("task_id") or "")) or None,
            "latest_observed_at": max(
                (row.get("activity", 0) for row in rows if isinstance(row.get("activity", 0), (int, float))),
                default=0,
            ),
            "priority": issue_rank,
            "next_lane": next_lane,
            "next_lane_id": next_lane_id,
            "largest_difference_lane": largest_difference_lane,
            # Never interpret a worktree as an agent being active.
            "agent_counts": agent_counts,
            "agent_priority_counts": agent_priority_counts,
            "agent_state": agent_state,
    }


def shared_branch_commits(rows: list[dict[str, Any]] | None) -> list[dict[str, Any]] | None:
    """Replace each response row's history with ordered indexes into one commit list."""
    if rows is None:
        return None
    commits = []
    indexes_by_hash: dict[str, int] = {}
    for row in rows:
        indexes = []
        for commit in row.pop("commits"):
            index = indexes_by_hash.setdefault(commit["hash"], len(commits))
            if index == len(commits):
                commits.append(commit)
            else:
                commits[index] = commit
            indexes.append(index)
        del row["commit_hashes"]
        row["commit_indices"] = indexes
    return commits
