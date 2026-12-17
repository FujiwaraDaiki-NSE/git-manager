import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { isAcknowledged, updateAcknowledgements } from "../app/agent-acknowledgements.mjs";
import { classifyCurrentAgentRows } from "../app/agent-timeline-tools.mjs";

import {
  TIMELINE_KIND_ALL,
  TIMELINE_KIND_LIFECYCLE,
  TIMELINE_KIND_STATUS,
  TIMELINE_SORT_NEWEST,
  TIMELINE_SORT_OLDEST,
  TIMELINE_STATUS_ALL,
  TIMELINE_STATUS_UNKNOWN,
  filterTimelineCurrentRows,
  filterTimelineHistoryEvents,
  filterTimelineSnapshot,
  localTimelineCalendarDate,
  parseTimelineReadPositions,
  sortTimelineBySequence,
  timelineDateRangeError,
  timelineDecisionChanges,
  timelineHistoryCsv,
  timelineHistoryDetails,
  timelineHistoryPage,
  timelineLifecycleActions,
  timelinePreviousStatuses,
  timelineReadPosition,
  timelineSessionIntervals,
  timelineStatusComparisons,
  timelineWaitingIntervals,
  timelineWorktreeOptions,
  sortTimelineHistory,
} from "../app/agent-timeline-investigation-tools.mjs";

const projectA = { id: "/workspace/alpha", name: "Alpha", main_path: "/workspace/alpha" };
const projectB = { id: "/workspace/beta", name: "Beta", main_path: "/workspace/beta" };

const event = (event_id, occurred_at, extra = {}) => ({
  event_id,
  sequence: extra.sequence ?? 1,
  project_id: extra.project_id ?? projectA.id,
  worktree: extra.worktree ?? "/workspace/alpha",
  branch: extra.branch ?? "feature/one",
  kind: extra.kind ?? "status",
  status: extra.status ?? "implementing",
  run_state: extra.run_state ?? "active",
  phase: null,
  attention: null,
  outcome: null,
  action: extra.action ?? null,
  summary: extra.summary ?? null,
  occurred_at,
  observed_at: extra.observed_at ?? 1,
});

const filters = (overrides = {}) => ({
  query: "",
  projectId: "",
  historyBranch: null,
  historyWorktree: null,
  historySession: null,
  status: TIMELINE_STATUS_ALL,
  kind: TIMELINE_KIND_ALL,
  lifecycleAction: null,
  startDate: "",
  endDate: "",
  sort: TIMELINE_SORT_NEWEST,
  ...overrides,
});

test("a read position requires the report's project, worktree and sequence", () => {
  const report = event("review", "2026-11-27T08:32:30+09:00", { sequence: 3665, status: "reviewing" });
  const position = { projectId: report.project_id, worktree: report.worktree, sequence: 3665 };
  assert.deepEqual(timelineReadPosition(report), position);
  assert.equal(timelineReadPosition({ ...report, sequence: undefined }), null);
  assert.equal(timelineReadPosition({ ...report, worktree: null }), null);
  assert.deepEqual(parseTimelineReadPositions(JSON.stringify([position])), [position]);
  assert.throws(() => parseTimelineReadPositions(JSON.stringify([{ ...position, projectId: null }])));
});

test("waiting time starts at the first consecutive waiting report only when its boundary is loaded", () => {
  const row = (sequence, seconds, status) => event(String(sequence), `2026-11-21T08:58:${seconds}+09:00`, { sequence, status });
  const working = row(1, "02", "implementing");
  const start = row(2, "15", "review_required");
  const unrelated = { ...row(3, "16", "implementing"), worktree: "/workspace/another" };
  const waiting = row(5, "22", "waiting_for_user");
  const resume = row(6, "28", "testing");
  const history = [resume, unrelated, waiting, start];
  assert.deepEqual(timelineWaitingIntervals([...history, working]).get("6"), { start, seconds: 13 });
  assert.deepEqual(timelineWaitingIntervals(history).get("6"), { start: null, seconds: null });
  assert.deepEqual(timelineWaitingIntervals([...history, { ...working, status: null }]).get("6"), { start: null, seconds: null });
  assert.equal(timelineWaitingIntervals([...history, working].map((row) =>
    row === start ? { ...row, occurred_at: null } : row)).get("6")?.seconds, null);
});

test("worktree options use current branches and keep history-only paths", () => {
  const reports = [
    event("switched", null, { worktree: "/workspace/alpha", branch: "old-topic" }),
    event("detached", null, { worktree: "/workspace/detached", branch: "old-detached-topic" }),
    event("removed", null, { worktree: "/workspace/removed", branch: "removed-topic" }),
  ];
  const repos = [
    { common_dir: projectA.id, path: "/workspace/alpha", branch: "current-topic" },
    { common_dir: projectA.id, path: "/workspace/detached", branch: null },
  ];
  assert.deepEqual(timelineWorktreeOptions(projectA.id, reports, repos), [
    ["/workspace/alpha", "current-topic"],
    ["/workspace/detached", null],
    ["/workspace/removed", "removed-topic"],
  ]);
});

test("two worktree pages use sequence order and retain the older rows for the next page", () => {
  const row = (sequence, occurred_at) => event(String(sequence), occurred_at, { sequence });
  const a = [row(3529, "2026-11-26T19:00:00+09:00"), row(3537, "2026-11-26T18:00:00+09:00")];
  const b = [row(3528, null), row(3530, "2026-11-26T18:30:00+09:00"), row(3534, "2026-11-26T18:40:00+09:00")];
  const page = timelineHistoryPage([a, b], 2);
  assert.equal(page.before, 3530);
  assert.deepEqual(sortTimelineBySequence(page.events, TIMELINE_SORT_OLDEST).map((row) => row.sequence), [3530, 3534, 3537]);
  const older = timelineHistoryPage([[a[0]], [b[0]]], 2);
  assert.equal(older.before, null);
  assert.deepEqual(sortTimelineBySequence([...page.events, ...older.events], TIMELINE_SORT_OLDEST).map((row) => row.sequence), [3528, 3529, 3530, 3534, 3537]);
});

function loadTimeline(projectsError = null) {
  const source = new URL("../app/agent-timeline.tsx", import.meta.url);
  const require = createRequire(source);
  const code = ts.transpileModule(readFileSync(source, "utf8") + "\nexport { HistoryList };", {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  runInNewContext(code, {
    exports,
    Map,
    URLSearchParams,
    require: (name) => {
      if (name === "./agent-decision") return {
        AgentDecisionDetails: ({ decision }) => decision && createElement("strong", null, decision.question),
      };
      if (name === "./repo-stream") return {
        useRepoStream: () => ({ projectsError, projectsLoading: false, repos: new Map() }),
      };
      if (name === "next/navigation") return {
        usePathname: () => "/", useSearchParams: () => new URLSearchParams(),
      };
      if (name === "next/link") return { default: ({ children }) => createElement("span", null, children) };
      if (name === "./desktop-notifications" || name === "./copy-button") return { default: () => null };
      return name.endsWith(".mjs") || !name.startsWith(".") ? require(name) : {};
    },
  });
  return exports;
}

test("current reports and event history show retrieval failures independently", () => {
  const render = (projectsError, error = null, agentEvents = []) => renderToStaticMarkup(createElement(loadTimeline(projectsError).default, {
    agentEvents, projectSummaries: [{ ...projectA, agent_tasks: null }], connected: true, error,
  }));
  const success = render(null);
  assert.match(success, /role="status">agent報告なし</);
  assert.doesNotMatch(success, /role="alert"/);
  const failure = render("HTTP 503");
  assert.match(failure, /role="alert">現在の状態を取得できませんでした。HTTP 503/);
  assert.doesNotMatch(failure, /agent報告なし|履歴を取得できませんでした/);
  assert.match(failure, /保存されたagentイベントはありません/);
  const partial = render(null, "HTTP 502", [event("live", new Date().toISOString())]);
  assert.match(partial, /agent報告なし/);
  assert.match(partial, /履歴を取得できませんでした。HTTP 502/);
  assert.match(partial, />再取得<\/button>/);
});

test("current cards show missing-question notes and history buttons for the applicable reports", () => {
  const waiting = event("waiting", new Date().toISOString(), { status: "waiting_for_user", summary: "確認結果を保存済み" });
  const report = (branch, decision, status = "waiting_for_user") => ({ ...waiting, branch, decision, status });
  const tasks = [
    report("missing", null),
    report("blank", { question: "　 ", options: [], links: [] }),
    report("asked", { question: "確認しますか？", options: [], links: [] }),
    report("testing", null, "testing"),
  ];
  const html = renderToStaticMarkup(createElement(loadTimeline().default, {
    agentEvents: [], projectSummaries: [{ ...projectA, agent_tasks: tasks }, { ...projectB, agent_tasks: null }], connected: true,
  }));
  const cards = [...html.matchAll(/<li class="agent-timeline-current-row[^]*?<\/li>/g)].map(([card]) => card);
  const card = (branch) => cards.find((value) => value.includes(`<span>${branch}</span>`));
  assert.match(card("missing"), /確認結果を保存済み[^]*質問の記載なし/);
  assert.match(card("blank"), /質問の記載なし/);
  assert.match(card("asked"), /<strong>確認しますか？<\/strong>/);
  assert.match(card("asked"), /このブランチの履歴[^]*このworktreeの履歴/);
  assert.doesNotMatch(card("asked"), /質問の記載なし/);
  assert.match(card("testing"), /このブランチの履歴/);
  assert.doesNotMatch(card("testing"), /このworktreeの履歴/);
  assert.doesNotMatch(card("testing"), /質問の記載なし/);
  assert.doesNotMatch(html, /現在状態未取得/);
});

test("history rows show the saved worktree name and expand to its full path when available", () => {
  const { HistoryList } = loadTimeline();
  const timestamp = "2026-10-01T10:00:00+09:00";
  const linked = event("linked", timestamp, { worktree: "/worktrees/feature one" });
  const withoutWorktree = { ...event("missing", timestamp), worktree: null };
  const html = renderToStaticMarkup(createElement(HistoryList, {
    events: [linked, withoutWorktree], projectById: new Map(), repos: null,
    decisionChanges: new Map(), previousStatuses: new Map(), previousReports: new Map(),
  }));
  const rows = [...html.matchAll(/<li class="agent-timeline-history-row[^]*?<\/li>/g)].map(([row]) => row);
  assert.match(rows[0], /<details class="agent-timeline-history-worktree"><summary>worktree <code>feature one<\/code><\/summary><code>\/worktrees\/feature one<\/code><\/details>/);
  assert.doesNotMatch(rows[1], /agent-timeline-history-worktree/);
});

test("displayed history groups local days across pages and preserves the exported order", () => {
  const { HistoryList } = loadTimeline();
  const projectById = new Map();
  const input = [
    event("morning", new Date(2026, 9, 2, 0, 5).toISOString(), { summary: "morning report" }),
    event("evening", new Date(2026, 9, 1, 23, 55).toISOString(), { summary: "evening report" }),
    event("ignored", new Date(2026, 9, 3, 12).toISOString()),
  ];
  const olderPage = event("afternoon", new Date(2026, 9, 1, 17).toISOString(), { summary: "afternoon report" });
  const render = (events, sort) => {
    const { filtered } = timelineHistoryDetails(events, filters({ sort, query: "report" }), projectById);
    const html = renderToStaticMarkup(createElement(HistoryList, { events: filtered, projectById, decisionChanges: timelineDecisionChanges(events), ...timelineStatusComparisons(events) }));
    return {
      days: Array.from(html.matchAll(/<details open=""><summary[^>]*><time dateTime="([^"]+)">[^<]+<\/time> <span>· (\d+)件<\/span><\/summary>/g),
        ([, date, count]) => [date, Number(count)]),
      rows: Array.from(html.matchAll(/>(morning|evening|afternoon) report</g), ([, id]) => id),
      csv: timelineHistoryCsv(filtered).split("\r\n").slice(1, -1).map((row) => row.split('"')[1]),
    };
  };
  const before = render(input, TIMELINE_SORT_NEWEST);
  assert.deepEqual(before.days, [["2026-10-02", 1], ["2026-10-01", 1]]);
  assert.deepEqual(before.rows, ["morning", "evening"]);
  const newest = render([...input, olderPage], TIMELINE_SORT_NEWEST);
  assert.deepEqual(newest.days, [["2026-10-02", 1], ["2026-10-01", 2]]);
  assert.deepEqual(newest.rows, ["morning", "evening", "afternoon"]);
  assert.deepEqual(newest.csv, newest.rows);
  const oldest = render([...input, olderPage], TIMELINE_SORT_OLDEST);
  assert.deepEqual(oldest.days, newest.days.toReversed());
  assert.deepEqual(oldest.rows, newest.rows.toReversed());
  assert.deepEqual(oldest.csv, oldest.rows);
});

test("decision comparison uses the previous loaded status of the same project and branch", () => {
  const timestamp = "2026-10-01T10:00:00+09:00";
  const before = { question: "続けますか？", options: ["保留"], links: ["https://example.com/decision"] };
  const after = { question: "進めますか？", options: ["続行", "中断"], links: ["https://example.com/updated"] };
  const report = (id, sequence, decision, extra = {}) => ({ ...event(id, timestamp, { branch: "main", sequence, ...extra }), decision });
  const first = report("first", 1, before);
  const start = report("start", 2, null, { kind: "lifecycle", action: "session_start" });
  const otherProject = report("other-project", 3, null, { project_id: projectB.id });
  const otherBranch = report("other-branch", 4, null, { branch: "feature/one" });
  const end = report("end", 5, null, { kind: "lifecycle", action: "session_end" });
  const updated = report("updated", 6, after, { summary: "更新後の報告" });
  const unchanged = report("unchanged", 7, { ...after, options: [...after.options], links: [...after.links] });
  const cleared = report("cleared", 8, null, { summary: "解除の報告" });
  const clearedAgain = report("cleared-again", 9, null);
  const missing = report("missing", 10, undefined);
  const afterMissing = report("after-missing", 11, before);
  const events = [cleared, updated, otherBranch, end, otherProject, start, first, unchanged, clearedAgain, missing, afterMissing];
  const decisionChanges = timelineDecisionChanges(events);

  assert.deepEqual([...decisionChanges], [
    ["updated", [
      { field: "question", before: before.question, after: after.question },
      { field: "options", before: before.options, after: after.options },
      { field: "links", before: before.links, after: after.links },
    ]],
    ["cleared", [
      { field: "question", before: after.question, after: null },
      { field: "options", before: after.options, after: null },
      { field: "links", before: after.links, after: null },
    ]],
  ]);

  const { HistoryList } = loadTimeline();
  const projectById = new Map();
  for (const sort of [TIMELINE_SORT_NEWEST, TIMELINE_SORT_OLDEST]) {
    const { filtered } = timelineHistoryDetails(events, filters({ query: "の報告", sort }), projectById);
    assert.deepEqual(filtered, sort === TIMELINE_SORT_NEWEST ? [cleared, updated] : [updated, cleared]);
    const html = renderToStaticMarkup(createElement(HistoryList, { events: filtered, projectById, decisionChanges, ...timelineStatusComparisons(events) }));
    assert.equal((html.match(/前回の報告と比較/g) ?? []).length, 2);
    assert.match(html, /<strong>選択肢<\/strong><dl><dt>前回<\/dt><dd><ul><li>保留<\/li><\/ul><\/dd><dt>今回<\/dt><dd><ul><li>続行<\/li><li>中断<\/li>/);
    assert.match(html, /<dt>今回<\/dt><dd>判断依頼なし<\/dd>/);
  }
});

test("detached decision changes require the same complete worktree path", () => {
  const detached = (eventId, sequence, worktree, question) => ({
    ...event(eventId, "2026-10-01T10:00:00+09:00", { branch: "(detached)", sequence, status: "waiting_for_user" }),
    worktree,
    decision: { question, options: [], links: [] },
  });
  const events = [
    detached("first-a", 1, "/workspace/a/feature", "質問A"),
    detached("first-b", 2, "/workspace/b/feature", "質問B"),
    detached("unknown-1", 3, null, "パスなし"),
    detached("unknown-2", 4, null, "パスなし・更新"),
    detached("second-a", 5, "/workspace/a/feature", "質問A・更新"),
  ];
  assert.deepEqual([...timelineDecisionChanges(events)], [
    ["second-a", [{ field: "question", before: "質問A", after: "質問A・更新" }]],
  ]);
});

test("history shows explicit status changes within each project and branch, including across pages and filters", () => {
  const timestamp = "2026-10-01T10:00:00+09:00";
  const older = event("older", timestamp, { sequence: 1, status: "implementing" });
  const page = [
    event("question-update", timestamp, { sequence: 7, status: "waiting_for_user" }),
    event("waiting", timestamp, { sequence: 6, status: "waiting_for_user" }),
    event("unknown", timestamp, { sequence: 5, status: "unknown" }),
    event("hook", timestamp, { sequence: 4, kind: "lifecycle", status: "completed" }),
    event("other-project", timestamp, { sequence: 3, project_id: projectB.id, status: "reviewing" }),
    event("other-branch", timestamp, { sequence: 2, branch: "feature/other", status: "testing" }),
  ];
  const events = [...page, older];
  assert.equal(timelinePreviousStatuses(page).size, 0);
  assert.deepEqual([...timelinePreviousStatuses(events)], [["waiting", "implementing"]]);
  assert.equal(timelineStatusComparisons(page).previousReports.has("waiting"), false);
  assert.deepEqual(
    [...timelineStatusComparisons(events).previousReports].map(([id, previous]) => [id, previous.event_id]),
    [["waiting", "older"], ["question-update", "waiting"]],
  );

  const { HistoryList } = loadTimeline();
  const projectById = new Map();
  const { filtered } = timelineHistoryDetails(events, filters({
    status: "waiting_for_user",
    historyBranch: { projectId: projectA.id, branch: older.branch },
  }), projectById);
  const html = renderToStaticMarkup(createElement(HistoryList, {
    events: filtered, projectById, decisionChanges: timelineDecisionChanges(events),
    ...timelineStatusComparisons(events),
  }));
  assert.equal((html.match(/実装中 → 入力待ち/g) ?? []).length, 1);
  assert.match(html, /class="agent-timeline-status">入力待ち<\/span>/);
});

test("project counts use only the unacknowledged decision rows under current filters", () => {
  const timestamp = "2026-10-01T10:00:00+09:00";
  const row = (project, branch, status, summary) => ({
    project: { ...project, name: "同名のプロジェクト" },
    task: event(branch, timestamp, { project_id: project.id, branch, status, summary }),
  });
  const waiting = row(projectA, "first", "waiting_for_user", "対象");
  const rows = [
    waiting,
    row(projectA, "second", "review_required", "対象"),
    row(projectA, "third", "blocked", "除外"),
    row(projectA, "fourth", "testing", "対象"),
    row(projectB, "first", "merge_ready", "対象"),
  ];
  const counts = (options, acknowledged) => [...classifyCurrentAgentRows(
    filterTimelineCurrentRows(rows, options).filter(({ task }) => !isAcknowledged(task, acknowledged)),
    Date.parse(timestamp),
  ).decisionCountsByProject];
  const query = { query: "対象" };
  const acknowledged = updateAcknowledgements([waiting.task], {}, true);
  assert.deepEqual(counts(filters(query), {}), [[projectA.id, 2], [projectB.id, 1]]);
  assert.deepEqual(counts(filters({ ...query, projectId: projectA.id }), {}), [[projectA.id, 2]]);
  assert.deepEqual(counts(filters(query), acknowledged), [[projectA.id, 1], [projectB.id, 1]]);
});

test("work resumption requires a transition from a decision status to explicit progress", () => {
  const timestamp = "2026-11-21T08:55:00+09:00";
  const report = (eventId, sequence, status, extra = {}) => event(eventId, timestamp, { sequence, status, ...extra });
  const waiting = report("waiting", 2733, "waiting_for_user");
  const questionUpdate = { ...report("question-update", 2734, "waiting_for_user"), decision: { question: "更新" } };
  const resumed = report("resumed", 2735, "testing");
  const events = [
    waiting,
    questionUpdate,
    report("lifecycle", 2735, "testing", { kind: "lifecycle" }),
    report("different-branch", 2735, "investigating", { branch: "other" }),
    report("different-project", 2735, "implementing", { project_id: projectB.id }),
    resumed,
    report("still-working", 2736, "reviewing"),
    report("blocked", 2737, "blocked"),
    report("stopped", 2738, "stopped"),
  ];
  const comparisons = timelineStatusComparisons(events);
  assert.deepEqual([...comparisons.workResumptions], [resumed.event_id]);
  assert.equal(comparisons.previousReports.get(resumed.event_id), questionUpdate);
  assert.equal(timelineStatusComparisons([resumed]).workResumptions.size, 0);
});

test("detached status changes require the same reported worktree", () => {
  const detached = (id, sequence, status, worktree) => ({
    ...event(id, "2026-10-01T10:00:00+09:00", { branch: "(detached)", sequence, status }), worktree,
  });
  const events = [
    detached("first-a", 1, "implementing", "/workspace/a"),
    detached("first-b", 2, "blocked", "/workspace/b"),
    detached("unknown-1", 3, "waiting_for_user", null),
    detached("unknown-2", 4, "implementing", null),
    detached("second-a", 5, "testing", "/workspace/a"),
    detached("second-b", 6, "reviewing", "/workspace/b"),
  ];
  assert.deepEqual([...timelinePreviousStatuses(events)], [["second-a", "implementing"], ["second-b", "blocked"]]);
});

test("session intervals pair loaded hooks once within the project and task", () => {
  const hook = (id, time, action, project_id = projectA.id, task_id = "session-a") => ({
    ...event(id, `2026-11-27T${time}+09:00`, { kind: TIMELINE_KIND_LIFECYCLE, action, project_id }),
    task_id,
  });
  const events = [
    hook("second-end", "08:25:00", "session_end"),
    hook("end", "08:21:11", "session_end"),
    hook("start", "08:13:06", "session_start"),
    hook("other-task", "08:14:00", "session_end", projectA.id, "session-b"),
    hook("other-project", "08:15:00", "session_end", projectB.id),
    hook("interrupted-start", "08:10:00", "session_start"),
    hook("last-start", "08:30:00", "session_start"),
  ];
  const intervals = timelineSessionIntervals(events, { projectId: projectA.id, taskId: "session-a" });
  assert.deepEqual(intervals.map(({ start, end, seconds }) => [
    start === null ? null : start.event_id, end === null ? null : end.event_id, seconds,
  ]), [
    ["interrupted-start", null, null],
    ["start", "end", 485],
    [null, "second-end", null],
    ["last-start", null, null],
  ]);
});

test("search covers project, branch, summary, and worktree while project selection stays exact", () => {
  const current = [
    { project: projectA, task: event("current-a", "2026-10-01T10:00:00+09:00", { summary: "worker handoff" }) },
    { project: projectB, task: event("current-b", "2026-10-01T11:00:00+09:00", { project_id: projectB.id, worktree: "/workspace/beta-worktree", branch: "main", summary: "release" }) },
  ];
  assert.equal(filterTimelineCurrentRows(current, filters({ query: "handoff", projectId: projectA.id })).length, 1);
  assert.equal(filterTimelineCurrentRows(current, filters({ query: "beta-worktree", projectId: projectB.id })).length, 1);
  assert.equal(filterTimelineCurrentRows(current, filters({ projectId: projectB.id, query: "alpha" })).length, 0);

  const history = [
    event("alpha", "2026-10-01T10:00:00+09:00", { summary: "Alpha report" }),
    event("beta", "2026-10-01T11:00:00+09:00", { project_id: projectB.id, worktree: "/workspace/beta-worktree" }),
  ];
  assert.deepEqual(
    filterTimelineHistoryEvents(history, filters({ query: "beta-worktree", projectId: projectB.id }), new Map([[projectA.id, projectA], [projectB.id, projectB]])).map((item) => item.event_id),
    ["beta"],
  );
});

test("history search finds both lifecycle events by task ID within the selected project", () => {
  const taskId = "01a21a22-476b-7723-889f-34651ca1fb88";
  const start = { ...event("start", "2026-12-02T10:00:00+09:00", { kind: "lifecycle", action: "session_start" }), task_id: taskId };
  const end = { ...event("end", "2026-12-02T11:00:00+09:00", { kind: "lifecycle", action: "session_end" }), task_id: taskId };
  const history = [start, end, { ...start, project_id: projectB.id }, { ...end, task_id: "other-session" }];
  const projectById = new Map([[projectA.id, projectA], [projectB.id, projectB]]);
  assert.deepEqual(filterTimelineHistoryEvents(history, filters({ query: taskId, projectId: projectA.id }), projectById), [start, end]);
});

test("status filtering uses explicit status only and lifecycle never becomes current", () => {
  const lifecycle = event("life", "2026-10-01T12:00:00+09:00", { kind: "lifecycle", status: null, action: "session_start" });
  const waiting = event("waiting", "2026-10-01T11:00:00+09:00", { status: "waiting_for_user" });
  const current = [{ project: projectA, task: waiting }, { project: projectA, task: lifecycle }];
  assert.deepEqual(filterTimelineCurrentRows(current, filters({ status: "waiting_for_user" })).map(({ task }) => task.event_id), ["waiting"]);
  assert.deepEqual(filterTimelineCurrentRows(current, filters({ status: TIMELINE_STATUS_UNKNOWN })), []);
  assert.deepEqual(filterTimelineHistoryEvents([waiting, lifecycle], filters({ status: "waiting_for_user" }), new Map([[projectA.id, projectA]])).map((item) => item.event_id), ["waiting"]);
  assert.deepEqual(filterTimelineHistoryEvents([waiting, lifecycle], filters({ status: TIMELINE_STATUS_UNKNOWN }), new Map([[projectA.id, projectA]])).map((item) => item.event_id), ["life"]);
});

test("branch history matches the exact project and branch across additional pages", () => {
  const first = event("first", "2026-10-01T11:00:00+09:00", { branch: "fix/a" });
  const prefix = event("prefix", "2026-10-01T11:00:00+09:00", { branch: "fix/ab" });
  const otherProject = event("other-project", "2026-10-01T11:00:00+09:00", { project_id: projectB.id, branch: "fix/a" });
  const older = event("older", "2026-09-30T11:00:00+09:00", { branch: "fix/a" });
  const map = new Map([[projectA.id, projectA], [projectB.id, projectB]]);
  const options = filters({ historyBranch: { projectId: projectA.id, branch: "fix/a" } });
  const history = [prefix, first, otherProject];
  assert.deepEqual(timelineHistoryDetails(history, options, map).filtered, [first]);
  assert.deepEqual(timelineHistoryDetails([...history, older], options, map).filtered, [first, older]);
  assert.deepEqual(filterTimelineHistoryEvents(history, filters(), map), history);
});

test("worktree history matches the exact project and reported path across branches", () => {
  const worktree = "/workspace/alpha/worktree";
  const report = event("reported", "2026-10-01T10:00:00+09:00", { worktree, branch: "development" });
  const detached = { ...report, event_id: "detached", branch: "(detached)" };
  const input = [
    report,
    detached,
    { ...report, worktree: `${worktree}-other` },
    { ...report, worktree: null },
    { ...report, project_id: projectB.id },
  ];
  const currentRows = [{ project: projectB, task: input[4] }];
  const options = filters({ historyWorktree: { projectId: projectA.id, worktree } });
  const map = new Map([[projectA.id, projectA], [projectB.id, projectB]]);
  assert.deepEqual(filterTimelineHistoryEvents(input, options, map), [report, detached]);
  assert.deepEqual(filterTimelineCurrentRows(currentRows, options), currentRows);
});

test("lifecycle operations come from loaded lifecycle entries and filter history only", () => {
  const report = event("report", "2026-10-01T10:00:00+09:00", { action: "session_start" });
  const start = { ...report, event_id: "start", kind: "lifecycle" };
  const end = { ...start, event_id: "end", action: "session_end" };
  const input = [report, start, end, { ...start, event_id: "another-start" }, { ...start, action: null },
    { ...report, action: "status-only" }];
  const currentRows = [{ project: projectA, task: report }];
  const options = filters({ lifecycleAction: "session_start" });
  assert.deepEqual(timelineLifecycleActions(input), ["session_start", "session_end"]);
  assert.deepEqual(filterTimelineHistoryEvents(input, options, new Map()), [start, input[3]]);
  assert.deepEqual(filterTimelineCurrentRows(currentRows, options), currentRows);
});

test("session history includes only hooks with the exact project and task ID", () => {
  const start = {
    ...event("start", "2026-10-01T10:00:00+09:00", { kind: "lifecycle", action: "session_start" }),
    task_id: "session-1",
  };
  const end = { ...start, event_id: "end", action: "session_end" };
  const events = [
    start,
    { ...start, event_id: "different-task", task_id: "session-10" },
    { ...start, event_id: "missing-task", task_id: null },
    { ...start, event_id: "different-project", project_id: projectB.id },
    { ...start, event_id: "explicit-status", kind: "status" },
    end,
  ];
  const options = filters({ historySession: { projectId: projectA.id, taskId: "session-1" } });
  const rows = filterTimelineHistoryEvents(events, options, new Map());
  assert.deepEqual(rows, [start, end]);
  assert.match(timelineHistoryCsv(rows), /"task_id"\r\n.*,"session-1"\r\n.*,"session-1"\r\n$/);
});

test("kind and local calendar filters include boundaries and reject invalid ranges", () => {
  const status = event("status", "2026-10-01T00:00:00+09:00");
  const lifecycle = event("lifecycle", "2026-10-02T23:59:59+09:00", { kind: "lifecycle", status: null });
  const unknown = event("unknown", null, { kind: "lifecycle", status: null });
  const all = [status, lifecycle, unknown];
  const map = new Map([[projectA.id, projectA]]);
  assert.equal(localTimelineCalendarDate("2026-02-30T00:00:00+09:00"), null);
  assert.deepEqual(filterTimelineHistoryEvents(all, filters({ kind: TIMELINE_KIND_STATUS, startDate: "2026-10-01", endDate: "2026-10-02" }), map).map((item) => item.event_id), ["status"]);
  assert.deepEqual(filterTimelineHistoryEvents(all, filters({ kind: TIMELINE_KIND_LIFECYCLE, startDate: "2026-10-01", endDate: "2026-10-02" }), map).map((item) => item.event_id), ["lifecycle"]);
  assert.match(timelineDateRangeError("2026-10-03", "2026-10-02"), /以前/);
  assert.match(timelineDateRangeError("2026-02-30", null), /有効な日付/);
  assert.deepEqual(filterTimelineHistoryEvents(all, filters({ startDate: "2026-10-03", endDate: "2026-10-02" }), map), []);
  const details = timelineHistoryDetails(all, filters({ startDate: "2026-10-01", endDate: "2026-10-02" }), map);
  assert.equal(details.unknownDates, 1);
  assert.equal(details.finiteRangeUnknownDatesExcluded, true);
});

test("history sorting preserves the supplied snapshot and supports newest and oldest", () => {
  const older = event("older", "2026-10-01T10:00:00+09:00");
  const newer = event("newer", "2026-10-03T10:00:00+09:00");
  const input = [older, newer];
  assert.deepEqual(sortTimelineHistory(input, TIMELINE_SORT_NEWEST).map((item) => item.event_id), ["newer", "older"]);
  assert.deepEqual(sortTimelineHistory(input, TIMELINE_SORT_OLDEST).map((item) => item.event_id), ["older", "newer"]);
  assert.deepEqual(input.map((item) => item.event_id), ["older", "newer"]);
});

test("CSV exports only supplied filtered history and protects spreadsheet formulas", () => {
  const csv = timelineHistoryCsv([event("one", "2026-10-01T10:00:00+09:00", {
    summary: " =SUM(1,2)\n\"quoted\"",
    branch: "@branch",
  })]);
  assert.match(csv, /^\uFEFF"event_id","occurred_at","project_id"/u);
  assert.match(csv, /"' =SUM\(1,2\)\n""quoted"""/u);
  assert.match(csv, /"'@branch"/u);
  assert.equal(timelineHistoryCsv([]).endsWith("\r\n"), true);
});

test("CSV appends each event's decision as JSON and preserves an explicit clear", () => {
  const decision = {
    question: '「案A,B」で進めますか？\n確認事項は "対象範囲" です。',
    options: ["案A", "案B"],
    links: ["https://example.com/review"],
  };
  const rows = [
    { ...event("requested", "2026-10-01T10:00:00+09:00"), decision },
    { ...event("cleared", "2026-10-01T11:00:00+09:00"), decision: null },
    event("legacy", "2026-10-01T12:00:00+09:00"),
  ];
  const [header, request, clear, legacy] = timelineHistoryCsv(rows).split("\r\n");
  assert.equal(header, '\uFEFF"event_id","occurred_at","project_id","branch","worktree","kind","status","run_state","action","summary","decision","task_id"');
  const decisionCell = request.match(/,"((?:""|[^"])*)",""$/u)[1];
  assert.deepEqual(JSON.parse(decisionCell.replaceAll('""', '"')), decision);
  assert.ok(clear.endsWith(',"null",""'));
  assert.ok(legacy.endsWith(',"",""'));
});

test("filter parameters and project map are explicit, while invalid values never broaden the result", () => {
  assert.throws(() => filterTimelineCurrentRows([], { query: "" }), /provided explicitly/);
  assert.throws(() => filterTimelineHistoryEvents([], filters()), /projectById/);
  assert.throws(() => timelineHistoryDetails([], filters({ sort: undefined }), new Map()), /provided explicitly/);
  assert.throws(() => timelineDateRangeError(null, undefined), /provided explicitly/);
  const row = event("row", "2026-10-01T10:00:00+09:00");
  const map = new Map([[projectA.id, projectA]]);
  assert.deepEqual(filterTimelineHistoryEvents([row], filters({ status: "made-up" }), map), []);
  assert.deepEqual(filterTimelineSnapshot({ currentRows: [{ project: projectA, task: row }], history: [row] }, filters(), map).history.map((item) => item.event_id), ["row"]);
});

test("current and history search include decision question, options and links and accept null", () => {
  const url = "https://github.com/example/project/pull/42";
  const reports = [
    { ...event("question", "2026-10-01T10:00:00+09:00"), decision: { question: "質問専用語", options: [], links: [] } },
    { ...event("option", "2026-10-01T10:00:00+09:00"), decision: { question: "判断内容", options: ["選択肢専用語"], links: [] } },
    { ...event("link", "2026-10-01T10:00:00+09:00"), decision: { question: "判断内容", options: [], links: ["https://example.com", url] } },
    { ...event("null", "2026-10-01T10:00:00+09:00"), decision: null },
  ];
  const rows = reports.map((task) => ({ project: projectA, task }));
  const map = new Map([[projectA.id, projectA]]);
  for (const [query, expected] of [["質問専用語", ["question"]], ["選択肢専用語", ["option"]], [url, ["link"]], ["存在しない語", []], ["", ["question", "option", "link", "null"]]]) {
    assert.deepEqual(filterTimelineCurrentRows(rows, filters({ query })).map(({ task }) => task.event_id), expected);
    assert.deepEqual(filterTimelineHistoryEvents(reports, filters({ query }), map).map((item) => item.event_id), expected);
  }
});
