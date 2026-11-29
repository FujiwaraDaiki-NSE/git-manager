"""Acceptance coverage for the Phase 2 agent integration contract."""
from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import subprocess
import sys
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import httpx
import pytest
from fastapi import HTTPException

from app import agent_events, main, mcp_server, project


def ts(day: int = 1) -> datetime:
    return datetime(2026, 1, day, tzinfo=timezone.utc)


@pytest.fixture
def event_context(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[str, dict[str, dict[str, object]]]:
    data = tmp_path / "data"
    monkeypatch.setenv("GITDASH_DATA_DIR", str(data))
    worktree = tmp_path / "repo"
    worktree.mkdir()
    subprocess.run(["git", "-C", str(worktree), "init", "-q", "-b", "main"], check=True)
    subprocess.run(["git", "-C", str(worktree), "config", "user.name", "Test"], check=True)
    subprocess.run(["git", "-C", str(worktree), "config", "user.email", "test@example.com"], check=True)
    subprocess.run(["git", "-C", str(worktree), "commit", "--allow-empty", "-qm", "base"], check=True)
    state = {
        str(worktree): {
            "path": str(worktree),
            "common_dir": str(worktree),
            "is_worktree": False,
            "branch": "main",
        }
    }
    main.STATE.clear()
    main.STATE.update(state)
    agent_events.initialize()
    return str(worktree), state


def status_payload(worktree: str, event_id: str = "e1", **changes: object) -> dict[str, object]:
    payload: dict[str, object] = {
        "event_id": event_id,
        "task_id": "task-1",
        "worktree": worktree,
        "occurred_at": ts().isoformat(),
        "kind": "status",
        "run_state": "active",
        "phase": "implementing",
        "attention": None,
        "outcome": None,
        "summary": "working",
    }
    payload.update(changes)
    return payload


def post(path: str, body: dict[str, object], headers: dict[str, str] | None = None) -> httpx.Response:
    async def run() -> httpx.Response:
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.post(path, json=body, headers=headers or {})

    return asyncio.run(run())


def get(path: str, params: dict[str, object] | None = None) -> httpx.Response:
    async def run() -> httpx.Response:
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.get(path, params=params)

    return asyncio.run(run())


def test_rest_agent_events_are_available_without_authorization(
    event_context: tuple[str, dict[str, dict[str, object]]],
) -> None:
    worktree, _ = event_context
    body = status_payload(worktree)
    response = post("/api/agent-events", body)
    assert response.status_code == 200
    assert get("/api/agent-events").status_code == 200
    assert get("/api/agent-events").json()["events"][0]["event_id"] == "e1"


def test_missing_invalid_timezone_and_unknown_path_validation(event_context: tuple[str, dict[str, dict[str, object]]]) -> None:
    worktree, _ = event_context
    missing = status_payload(worktree)
    del missing["task_id"]
    assert post("/api/agent-events", missing).status_code == 422
    invalid_kind = status_payload(worktree, kind="bogus")
    assert post("/api/agent-events", invalid_kind).status_code == 422
    naive = status_payload(worktree, occurred_at="2026-01-01T00:00:00")
    assert post("/api/agent-events", naive).status_code == 422
    unknown = status_payload("/tmp/not-a-known-worktree")
    assert post("/api/agent-events", unknown).status_code == 422


def test_status_requires_explicit_semantic_fields_and_lifecycle_rejects_them(event_context: tuple[str, dict[str, dict[str, object]]]) -> None:
    worktree, state = event_context
    missing = status_payload(worktree)
    del missing["summary"]
    with pytest.raises(ValueError):
        agent_events.AgentEventRequest.model_validate(missing)
    lifecycle = {
        "event_id": "life",
        "task_id": "task-1",
        "worktree": worktree,
        "occurred_at": ts().isoformat(),
        "kind": "lifecycle",
        "run_state": "active",
        "action": "session_start",
        "phase": None,
    }
    with pytest.raises(ValueError):
        agent_events.AgentEventRequest.model_validate(lifecycle)
    bad_lifecycle = {key: value for key, value in lifecycle.items() if key != "phase"}
    bad_lifecycle["run_state"] = "ended"
    with pytest.raises(ValueError):
        agent_events.append(agent_events.AgentEventRequest.model_validate(bad_lifecycle), state)


def test_idempotency_out_of_order_null_clearing_and_lifecycle_projection(event_context: tuple[str, dict[str, dict[str, object]]]) -> None:
    worktree, state = event_context
    first = agent_events.AgentEventRequest.model_validate(status_payload(worktree, "first", occurred_at=ts(2).isoformat(), attention="blocked"))
    second = agent_events.AgentEventRequest.model_validate(status_payload(worktree, "second", occurred_at=ts(3).isoformat(), phase=None, attention=None, summary=None))
    old = agent_events.AgentEventRequest.model_validate(status_payload(worktree, "old", occurred_at=ts(1).isoformat(), phase="investigating", summary="old"))
    r1 = agent_events.append(first, state)
    duplicate = agent_events.append(first, state)
    assert r1.idempotent is False and duplicate.idempotent is True and duplicate.sequence == r1.sequence
    agent_events.append(second, state)
    agent_events.append(old, state)
    projection = agent_events.projection(worktree)
    assert projection is not None
    assert projection["phase"] is None and projection["attention"] is None and projection["summary"] is None
    lifecycle = agent_events.AgentEventRequest.model_validate({
        "event_id": "end", "task_id": "task-1", "worktree": worktree,
        "occurred_at": ts(4).isoformat(), "kind": "lifecycle", "run_state": "ended", "action": "session_end",
    })
    agent_events.append(lifecycle, state)
    projection = agent_events.projection(worktree)
    assert projection is not None and projection["run_state"] == "ended"
    assert projection["phase"] is None and projection["summary"] is None


def test_same_event_id_with_different_payload_is_conflict(event_context: tuple[str, dict[str, dict[str, object]]]) -> None:
    worktree, state = event_context
    original = agent_events.AgentEventRequest.model_validate(status_payload(worktree, "same"))
    changed = agent_events.AgentEventRequest.model_validate(status_payload(worktree, "same", summary="changed"))
    agent_events.append(original, state)
    with pytest.raises(agent_events.DuplicateEventConflict):
        agent_events.append(changed, state)
    assert len(agent_events.events(worktree=worktree)) == 1
    assert post(
        "/api/agent-events",
        changed.model_dump(mode="json"),
    ).status_code == 409


def test_multiple_agents_have_mutually_exclusive_priority_counts(event_context: tuple[str, dict[str, dict[str, object]]]) -> None:
    worktree, state = event_context
    events = [
        ("wait", "waiting_for_user", "active"),
        ("block", "blocked", "active"),
        ("review", "review_required", "active"),
        ("merge", "merge_ready", "active"),
        ("active", None, "active"),
        ("done", None, "ended"),
    ]
    paths = [worktree]
    for index in range(1, len(events)):
        path = str(Path(worktree).parent / f"worktree-{index}")
        state[path] = {"path": path, "common_dir": worktree, "is_worktree": True, "branch": f"feature-{index}"}
        paths.append(path)
    for index, (event_id, attention, run_state) in enumerate(events):
        path = paths[index]
        body = status_payload(path, event_id, task_id=event_id, attention=attention, run_state=run_state, outcome="completed" if event_id == "done" else None)
        agent_events.append(agent_events.AgentEventRequest.model_validate(body), state)
    summary = project.summary_rows(state)[0]
    counts = summary["agent_priority_counts"]
    assert counts == {"waiting_for_user": 1, "blocked": 1, "review_required": 1, "merge_ready": 1, "active": 1, "completed": 1}


def test_same_repo_branch_collapses_distinct_tasks_to_latest_snapshot(event_context: tuple[str, dict[str, dict[str, object]]]) -> None:
    worktree, state = event_context
    responses = []
    for task_id, agent_id, summary in (("task-a", None, "root"), ("task-b", "subagent-b", "subagent")):
        body = status_payload(worktree, task_id, task_id=task_id, agent_id=agent_id, summary=summary)
        responses.append(agent_events.append(agent_events.AgentEventRequest.model_validate(body), state))
    assert responses[0].snapshot is not None and responses[0].snapshot["task_id"] == "task-a"
    assert responses[1].snapshot is not None and responses[1].snapshot["task_id"] == "task-b"
    snapshots = agent_events.snapshots(project_id=worktree, state=state)
    assert len(snapshots) == 1
    snapshot = next(iter(snapshots.values()))
    assert snapshot["task_id"] == agent_events.task_key(worktree, "main")
    assert snapshot["agent_id"] is None
    assert snapshot["summary"] == "subagent"


def test_close_reopen_persistence_and_as_of(event_context: tuple[str, dict[str, dict[str, object]]]) -> None:
    worktree, state = event_context
    for event_id, day in (("a", 1), ("b", 2)):
        body = status_payload(worktree, event_id, occurred_at=ts(day).isoformat(), summary=event_id)
        agent_events.append(agent_events.AgentEventRequest.model_validate(body), state)
    db = agent_events.db_path()
    assert db.exists()
    as_of = agent_events.projection(worktree, as_of=ts(1))
    assert as_of is not None and as_of["summary"] == "a"
    # A fresh connection after the first connection has been closed sees all rows.
    assert [row["event_id"] for row in agent_events.events(worktree=worktree)] == ["a", "b"]
    assert [row["event_id"] for row in agent_events.events(worktree=worktree, as_of=ts(1))] == ["a"]


def test_project_detail_joins_exact_worktree_and_summary(event_context: tuple[str, dict[str, dict[str, object]]]) -> None:
    worktree, state = event_context
    body = status_payload(worktree, attention="waiting_for_user", summary="need input")
    agent_events.append(agent_events.AgentEventRequest.model_validate(body), state)
    result = project.build(worktree, worktree, state)
    assert result is not None
    lane = next(item for item in result["lanes"] if item["path"] == worktree)
    assert lane["agent"]["attention"] == "waiting_for_user"
    assert any(item["event_id"] == "e1" for item in result["agent_events"])
    assert result["agent_counts"]["waiting_for_user"] == 1
    assert project.summary_rows(state)[0]["latest_summary"] == "need input"


def test_sse_publish_observes_committed_row(event_context: tuple[str, dict[str, dict[str, object]]], monkeypatch: pytest.MonkeyPatch) -> None:
    worktree, _ = event_context
    seen: list[bool] = []

    def publish(_event: str, data: object) -> None:
        assert isinstance(data, dict)
        seen.append(any(row["event_id"] == "e1" for row in agent_events.events()))

    monkeypatch.setattr(main.bus, "publish", publish)
    assert post("/api/agent-events", status_payload(worktree)).status_code == 200
    assert seen == [True]


def test_sse_is_not_published_when_commit_fails(event_context: tuple[str, dict[str, dict[str, object]]], monkeypatch: pytest.MonkeyPatch) -> None:
    worktree, _ = event_context
    published: list[object] = []
    monkeypatch.setattr(main.agent_events, "append", lambda *_args: (_ for _ in ()).throw(sqlite3.OperationalError("disk full")))
    monkeypatch.setattr(main.bus, "publish", lambda *_args: published.append(True))
    assert post("/api/agent-events", status_payload(worktree)).status_code == 503
    assert published == []


def mcp_status_payload(worktree: str, **changes: object) -> dict[str, object]:
    payload: dict[str, object] = {
        "worktree": worktree,
        "status": "implementing",
        "summary": "working",
    }
    payload.update(changes)
    return payload


def init_test_repo(path: Path, branch: str = "main") -> None:
    path.mkdir()
    subprocess.run(["git", "-C", str(path), "init", "-q", "-b", branch], check=True)
    subprocess.run(["git", "-C", str(path), "config", "user.name", "Test"], check=True)
    subprocess.run(["git", "-C", str(path), "config", "user.email", "test@example.com"], check=True)
    subprocess.run(["git", "-C", str(path), "commit", "--allow-empty", "-qm", "base"], check=True)


def test_fastmcp_compact_status_persists_and_publishes(
    event_context: tuple[str, dict[str, dict[str, object]]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    worktree, state = event_context
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)
    published: list[dict[str, object]] = []
    monkeypatch.setattr(mcp_server, "_event_publisher", published.append)
    tools = asyncio.run(mcp_server.mcp.list_tools())
    assert [tool.name for tool in tools] == ["report_agent_status"]
    schema = tools[0].inputSchema
    assert set(schema["properties"]) == {"worktree", "status", "summary", "decision"}
    assert set(schema["required"]) == {"worktree", "status", "summary"}
    assert tools[0].outputSchema is None
    before = datetime.now(timezone.utc)
    result = asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(worktree)))
    assert len(result) == 1 and result[0].text == "ok"
    rows = agent_events.events()
    assert len(rows) == 1
    row = rows[0]
    assert row["kind"] == "status" and row["task_id"] == agent_events.task_key(worktree, "main")
    assert row["status"] == "implementing" and row["phase"] == "implementing" and row["summary"] == "working"
    assert before <= datetime.fromisoformat(row["occurred_at"]) <= datetime.now(timezone.utc)
    assert len(published) == 1 and published[0]["event_id"] == row["event_id"]
    assert published[0]["snapshot"]["summary"] == "working"

    asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(
        worktree, status="completed", summary=None,
    )))
    rows = agent_events.events()
    assert len({item["event_id"] for item in rows}) == 2
    snapshot = agent_events.projection(worktree, task_id=agent_events.task_key(worktree, "main"), state=state)
    assert snapshot["outcome"] == "completed"
    assert snapshot["phase"] is None and snapshot["summary"] is None


@pytest.mark.parametrize("field", ["worktree", "status", "summary"])
def test_mcp_rejects_missing_status_fields(event_context, monkeypatch, field):
    worktree, state = event_context
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)
    payload = mcp_status_payload(worktree)
    del payload[field]
    with pytest.raises(Exception):
        asyncio.run(mcp_server.mcp.call_tool("report_agent_status", payload))
    assert agent_events.events() == []


@pytest.mark.parametrize("changes", [
    {"status": "unknown"}, {"worktree": "/unknown/worktree"}, {"worktree": "relative/repo"},
])
def test_mcp_rejects_invalid_status_without_publishing(event_context, monkeypatch, changes):
    worktree, state = event_context
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)
    published = []
    monkeypatch.setattr(mcp_server, "_event_publisher", published.append)
    with pytest.raises(Exception):
        asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(worktree, **changes)))
    assert agent_events.events() == [] and published == []


def test_mcp_storage_failure_does_not_publish(event_context, monkeypatch):
    worktree, state = event_context
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)
    monkeypatch.setattr(agent_events, "append", lambda *_: (_ for _ in ()).throw(sqlite3.OperationalError("disk full")))
    published = []
    monkeypatch.setattr(mcp_server, "_event_publisher", published.append)
    with pytest.raises(Exception):
        asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(worktree)))
    assert published == []


def test_mcp_resolves_current_git_branch_instead_of_cached_branch(
    event_context: tuple[str, dict[str, dict[str, object]]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    worktree, state = event_context
    subprocess.run(["git", "-C", worktree, "switch", "-q", "-c", "feature"], check=True)
    state[worktree]["branch"] = "main"
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)

    result = asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(worktree)))

    assert result[0].text == "ok"
    row = agent_events.events()[0]
    assert row["branch"] == "feature"
    assert row["task_id"] == agent_events.task_key(worktree, "feature")
    assert list(agent_events.snapshots(project_id=worktree, state=state).values())[0]["branch"] == "feature"


def test_mcp_rejects_unknown_detached_and_non_root_paths(
    event_context: tuple[str, dict[str, dict[str, object]]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    worktree, state = event_context
    nested = str(Path(worktree) / "nested")
    Path(nested).mkdir()
    state[nested] = {"path": nested, "common_dir": worktree, "is_worktree": True, "branch": "main"}
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)
    payload = mcp_status_payload(worktree)

    with pytest.raises(Exception):
        asyncio.run(mcp_server.mcp.call_tool("report_agent_status", {**payload, "worktree": "/tmp/unknown"}))
    with pytest.raises(Exception):
        asyncio.run(mcp_server.mcp.call_tool("report_agent_status", {**payload, "worktree": nested}))

    subprocess.run(["git", "-C", worktree, "switch", "--detach", "-q", "HEAD"], check=True)
    with pytest.raises(Exception):
        asyncio.run(mcp_server.mcp.call_tool("report_agent_status", payload))
    assert agent_events.events() == []


def test_same_repo_branch_across_worktrees_keeps_one_latest_snapshot(
    event_context: tuple[str, dict[str, dict[str, object]]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    worktree, state = event_context
    subprocess.run(["git", "-C", worktree, "switch", "-q", "-c", "feature"], check=True)
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)
    asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(
        worktree, status="implementing", summary="first checkout",
    )))
    subprocess.run(["git", "-C", worktree, "switch", "-q", "main"], check=True)
    linked = str(Path(worktree).parent / "linked-feature")
    subprocess.run(["git", "-C", worktree, "worktree", "add", "-q", linked, "feature"], check=True)
    state[linked] = {"path": linked, "common_dir": worktree, "is_worktree": True, "branch": "stale"}
    asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(
        linked, status="review_required", summary="latest checkout",
    )))

    snapshots = agent_events.snapshots(project_id=worktree, state=state)
    assert len(snapshots) == 1
    snapshot = next(iter(snapshots.values()))
    assert snapshot["branch"] == "feature"
    assert snapshot["worktree"] == linked
    assert snapshot["summary"] == "latest checkout"
    assert snapshot["task_id"] == agent_events.task_key(worktree, "feature")


def test_same_branch_name_in_different_repositories_stays_separate(
    event_context: tuple[str, dict[str, dict[str, object]]], monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    worktree, state = event_context
    other = tmp_path / "other"
    init_test_repo(other)
    state[str(other)] = {"path": str(other), "common_dir": str(other), "is_worktree": False, "branch": "stale"}
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)

    asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(
        worktree, status="implementing", summary="repo one",
    )))
    asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(
        str(other), status="testing", summary="repo two",
    )))

    first = agent_events.snapshots(project_id=worktree, state=state)
    second = agent_events.snapshots(project_id=str(other), state=state)
    assert len(first) == 1 and len(second) == 1
    assert next(iter(first.values()))["branch"] == "main"
    assert next(iter(second.values()))["branch"] == "main"
    assert next(iter(first.values()))["task_id"] != next(iter(second.values()))["task_id"]


def test_lifecycle_history_does_not_replace_explicit_branch_state(
    event_context: tuple[str, dict[str, dict[str, object]]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    worktree, state = event_context
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)
    asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(
        worktree, status="review_required", summary="keep this state",
    )))
    lifecycle = agent_events.AgentEventRequest.model_validate({
        "event_id": "hook-session-end",
        "task_id": "hook-session",
        "worktree": worktree,
        "occurred_at": ts(2).isoformat(),
        "kind": "lifecycle",
        "run_state": "ended",
        "action": "session_end",
    })
    agent_events.append(lifecycle, state)

    snapshot = next(iter(agent_events.snapshots(project_id=worktree, state=state).values()))
    history = agent_events.project_events(worktree, state=state)
    assert snapshot["status"] == "review_required" and snapshot["summary"] == "keep this state"
    assert history[-1]["kind"] == "lifecycle" and history[-1]["status"] is None
    result = project.build(worktree, worktree, state)
    assert result is not None
    lane = next(item for item in result["lanes"] if item["branch"] == "main")
    assert lane["agent"]["status"] == "review_required"


def test_as_of_ignores_future_status_and_newer_noncanonical_rest_clear(
    event_context: tuple[str, dict[str, dict[str, object]]],
) -> None:
    worktree, state = event_context
    first = agent_events.AgentEventRequest.model_validate(status_payload(
        worktree, "first", occurred_at=ts(1).isoformat(), phase="implementing", summary="first",
    ))
    second = agent_events.AgentEventRequest.model_validate(status_payload(
        worktree, "second", occurred_at=ts(2).isoformat(), run_state="ended",
        phase=None, attention=None, outcome="completed", summary="done",
    ))
    clear = agent_events.AgentEventRequest.model_validate(status_payload(
        worktree, "clear", occurred_at=ts(3).isoformat(), run_state="idle",
        phase=None, attention=None, outcome=None, summary=None,
    ))
    agent_events.append(first, state)
    agent_events.append(second, state)
    agent_events.append(clear, state)

    current = next(iter(agent_events.snapshots(project_id=worktree, state=state).values()))
    historical = next(iter(agent_events.snapshots(project_id=worktree, state=state, as_of=ts(1)).values()))
    assert current["status"] == "completed" and current["summary"] == "done"
    assert historical["status"] == "implementing" and historical["summary"] == "first"
    assert agent_events.events()[-1]["status"] is None


def test_legacy_status_derivation_prioritizes_attention_over_outcome(
    event_context: tuple[str, dict[str, dict[str, object]]],
) -> None:
    worktree, state = event_context
    body = status_payload(
        worktree,
        run_state="ended",
        phase=None,
        attention="blocked",
        outcome="completed",
    )
    agent_events.append(agent_events.AgentEventRequest.model_validate(body), state)
    assert agent_events.events()[0]["status"] == "blocked"


def test_project_summary_prioritizes_completed_over_stopped(
    event_context: tuple[str, dict[str, dict[str, object]]],
) -> None:
    worktree, state = event_context
    feature = str(Path(worktree).parent / "feature-status")
    state[feature] = {"path": feature, "common_dir": worktree, "is_worktree": True, "branch": "feature"}
    completed = status_payload(
        worktree, "completed", run_state="ended", phase=None, attention=None,
        outcome="completed", summary="done",
    )
    stopped = status_payload(
        feature, "stopped", task_id="feature-task", run_state="ended", phase=None,
        attention=None, outcome="stopped", summary="stopped",
    )
    agent_events.append(agent_events.AgentEventRequest.model_validate(completed), state)
    agent_events.append(agent_events.AgentEventRequest.model_validate(stopped), state)

    summary = project.summary_rows(state)[0]
    assert summary["agent_state"] == "completed"
    assert summary["agent_priority_counts"]["completed"] == 1
    assert {item["status"] for item in summary["agent_tasks"]} == {"completed", "stopped"}


def test_mcp_http_is_available_without_authorization(
    event_context: tuple[str, dict[str, dict[str, object]]],
) -> None:
    worktree, _ = event_context

    async def run() -> tuple[httpx.Response, httpx.Response]:
        async with main.mcp_http_app.router.lifespan_context(main.mcp_http_app):
            transport = httpx.ASGITransport(app=main.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
                headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
                initialize = await client.post(
                    "/mcp/",
                    headers=headers,
                    json={
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": {"name": "test", "version": "1.0"},
                        },
                    },
                )
                tools = await client.post(
                    "/mcp/",
                    headers=headers,
                    json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                )
                return initialize, tools

    initialize, tools = asyncio.run(run())
    assert initialize.status_code == 200
    assert tools.status_code == 200
    assert "report_agent_status" in tools.text


class _CaptureHandler(BaseHTTPRequestHandler):
    payloads: list[dict[str, object]] = []
    headers_seen: list[dict[str, str]] = []

    def do_POST(self) -> None:  # noqa: N802
        size = int(self.headers["Content-Length"])
        self.payloads.append(json.loads(self.rfile.read(size)))
        self.headers_seen.append({key.lower(): value for key, value in self.headers.items()})
        self.send_response(200)
        self.end_headers()

    def log_message(self, *_args: object) -> None:
        return


def run_hook(script: Path, cwd: Path, hook: str, **env: str) -> subprocess.CompletedProcess[str]:
    merged = os.environ.copy()
    merged.update(env)
    hook_input: dict[str, object] = {
        "session_id": "task-hook",
        "cwd": str(cwd),
        "hook_event_name": hook,
        "model": "test-model",
    }
    if hook == "SubagentStart":
        hook_input["agent_id"] = "agent-hook"
    return subprocess.run(
        [sys.executable, str(script)],
        cwd=cwd,
        env=merged,
        input=json.dumps(hook_input),
        capture_output=True,
        text=True,
        check=False,
    )


def test_hook_mapping_failure_modes_and_real_git_worktree(tmp_path: Path) -> None:
    script = Path(__file__).parents[2] / ".codex/hooks/report_agent_event.py"
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "-C", str(repo), "init", "-q", "-b", "main"], check=True)
    _CaptureHandler.payloads = []
    _CaptureHandler.headers_seen = []
    server = HTTPServer(("127.0.0.1", 0), _CaptureHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    endpoint = f"http://127.0.0.1:{server.server_port}/api/agent-events"
    common = {"GITDASH_AGENT_ENDPOINT": endpoint}
    try:
        for hook, run_state, action in (
            ("SessionStart", "active", "session_start"),
            ("SubagentStart", "active", "subagent_start"),
            ("Interrupt", "interrupted", "interrupt"),
            ("SubagentStop", "idle", "subagent_stop"),
            ("SessionEnd", "ended", "session_end"),
        ):
            result = run_hook(script, repo, hook, **common)
            assert result.returncode == 0
            assert _CaptureHandler.payloads[-1]["run_state"] == run_state
            assert _CaptureHandler.payloads[-1]["action"] == action
            assert _CaptureHandler.payloads[-1]["task_id"] == "task-hook"
        assert _CaptureHandler.payloads[1]["agent_id"] == "agent-hook"
        assert all(payload["kind"] == "lifecycle" for payload in _CaptureHandler.payloads)
        assert all("authorization" not in headers for headers in _CaptureHandler.headers_seen)
        count = len(_CaptureHandler.payloads)
        assert run_hook(script, repo, "SessionStart", GITDASH_AGENT_ENDPOINT="").returncode == 0
        assert len(_CaptureHandler.payloads) == count
        assert run_hook(script, tmp_path, "SessionStart", **common).returncode == 0
        assert run_hook(script, repo, "SessionStart", **common).returncode == 0
        # Endpoint failure is intentionally non-fatal to the hook process.
        assert run_hook(script, repo, "SessionStart", GITDASH_AGENT_ENDPOINT="http://127.0.0.1:1").returncode == 0
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_project_local_mcp_config_and_hooks_shape() -> None:
    root = Path(__file__).parents[2]
    hooks = json.loads((root / ".codex/hooks.json").read_text())
    assert set(hooks["hooks"]) == {"SessionStart", "SubagentStart", "Interrupt", "SubagentStop", "SessionEnd"}
    for groups in hooks["hooks"].values():
        assert len(groups) == 1
        assert set(groups[0]) == {"hooks"}
        assert len(groups[0]["hooks"]) == 1
        handler = groups[0]["hooks"][0]
        assert set(handler) == {"type", "command", "timeout"}
        assert handler["type"] == "command" and handler["timeout"] == 3
        assert "git rev-parse --show-toplevel" in handler["command"]
    import tomllib

    config = tomllib.loads((root / ".codex/config.toml").read_text())
    server = config["mcp_servers"]["gitdash-agent-events"]
    assert set(server) == {"url", "enabled"}
    assert server["url"] == "http://127.0.0.1:8762/mcp"
    assert server["enabled"] is False


def test_history_sequence_cursors_and_legacy_unpaged_response(event_context):
    worktree, _ = event_context
    # Append order differs from occurrence order: the late event must be replayed.
    for event_id, day in (("first", 2), ("second", 3), ("late", 1)):
        assert post("/api/agent-events", status_payload(worktree, event_id, occurred_at=ts(day).isoformat())).status_code == 200
    all_rows = get("/api/agent-events").json()["events"]
    assert [row["event_id"] for row in all_rows] == ["first", "second", "late"]
    boundary = all_rows[1]["sequence"]
    assert [row["event_id"] for row in get("/api/agent-events", {"after_sequence": boundary}).json()["events"]] == ["late"]
    assert [row["event_id"] for row in get("/api/agent-events", {"before_sequence": boundary, "limit": 2}).json()["events"]] == ["first"]
    assert [row["event_id"] for row in get("/api/agent-events", {"limit": 2}).json()["events"]] == ["second", "late"]
    assert get("/api/agent-events", {"after_sequence": all_rows[-1]["sequence"]}).json()["events"] == []
    assert get("/api/agent-events", {"limit": 0}).status_code == 422


def test_history_filters_saved_project_and_location_before_paging(event_context):
    worktree, state = event_context
    other_worktree = worktree + "-linked"
    other_project = worktree + "-other"
    for event_id, path, project_id, branch in (
        ("old", worktree, worktree, "fix/history"),
        ("other-branch", worktree, worktree, "fix/history-more"),
        ("linked", other_worktree, worktree, "fix/history"),
        ("other-project", worktree, other_project, "fix/history"),
        ("main-history", worktree, worktree, "fix/history"),
        ("case-variant", other_worktree, worktree, "Fix/History"),
    ):
        state[path] = {"path": path, "common_dir": project_id, "branch": branch}
        request = agent_events.AgentEventRequest(**status_payload(path, event_id))
        agent_events.append(request, state)

    def page(**params):
        return get("/api/agent-events", {"project_id": worktree, "limit": 2, **params}).json()["events"]

    branch_page = page(branch="fix/history")
    assert [row["event_id"] for row in branch_page] == ["linked", "main-history"]
    assert [row["event_id"] for row in page(branch="fix/history", before_sequence=branch_page[0]["sequence"])] == ["old"]
    worktree_page = page(worktree=worktree)
    assert [row["event_id"] for row in worktree_page] == ["other-branch", "main-history"]
    assert [row["event_id"] for row in page(worktree=worktree, before_sequence=worktree_page[0]["sequence"])] == ["old"]


def test_decision_roundtrip_clear_and_legacy_retry(event_context):
    worktree, state = event_context
    decision = {"question": "進めますか？", "options": ["進める", "見送る"], "links": ["https://example.com"]}
    body = status_payload(worktree, decision=decision)
    response = post("/api/agent-events", body)
    assert response.status_code == 200
    assert response.json()["snapshot"]["decision"] == decision
    assert agent_events.events()[0]["decision"] == decision
    assert next(iter(agent_events.snapshots(project_id=worktree, state=state).values()))["decision"] == decision
    assert post("/api/agent-events", body).json()["idempotent"] is True
    assert post("/api/agent-events", {**body, "decision": None}).status_code == 409
    clear = status_payload(worktree, "clear", occurred_at=ts(2).isoformat(), decision=None)
    assert post("/api/agent-events", clear).status_code == 200
    assert agent_events.projection(worktree)["decision"] is None
    assert next(iter(agent_events.snapshots(project_id=worktree, state=state).values()))["decision"] is None
    legacy = status_payload(worktree, "legacy", occurred_at=ts(3).isoformat())
    assert post("/api/agent-events", legacy).status_code == 200
    with sqlite3.connect(agent_events.db_path()) as db:
        payload = json.loads(db.execute("SELECT payload FROM agent_events WHERE event_id = 'legacy'").fetchone()[0])
        del payload["decision"]
        db.execute("UPDATE agent_events SET payload = ? WHERE event_id = 'legacy'", (json.dumps(payload),))
    assert agent_events.events()[-1]["decision"] is None
    assert post("/api/agent-events", legacy).json()["idempotent"] is True


def test_mcp_decision_and_strict_contract(event_context, monkeypatch):
    worktree, state = event_context
    monkeypatch.setattr(mcp_server, "_state_provider", lambda: state)
    monkeypatch.setattr(mcp_server, "_event_publisher", lambda _: None)
    decision = {"question": "確認してください", "options": [], "links": []}
    asyncio.run(mcp_server.mcp.call_tool("report_agent_status", mcp_status_payload(worktree, decision=decision)))
    assert agent_events.events()[0]["decision"] == decision
    for invalid in [{"question": "質問"}, {**decision, "options": [1]}, {**decision, "extra": True}]:
        assert post("/api/agent-events", status_payload(worktree, decision=invalid)).status_code == 422
