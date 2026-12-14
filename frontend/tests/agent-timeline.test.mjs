import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { Children, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import { ACKNOWLEDGEMENTS_STORAGE_KEY, updateAcknowledgements } from "../app/agent-acknowledgements.mjs";
import { agentReportKey } from "../app/agent-overview.mjs";
import {
  agentReportLaneId,
  applyBufferedAgentEvents,
  createTimelineProjectLabel,
  currentAgentTasks,
  hasNoCurrentReports,
  mergeAgentEvents,
  timelineDecisionCopy,
  timelineProjectId,
  timelineWorktreeChanges,
  timelineWorktreeLocation,
  timelineWorktreeStatusHref,
} from "../app/agent-timeline-tools.mjs";

test("detached reports select a worktree lane only for a matching detached worktree in the current project", () => {
  const project = "/workspace/project/.git";
  const worktree = "/worktrees/feature copy";
  const repos = new Map([
    [worktree, { common_dir: project, detached: true }],
    ["/worktrees/reused", { common_dir: "/workspace/other/.git", detached: true }],
    ["/worktrees/attached", { common_dir: project, detached: false }],
  ]);

  for (const branch of ["(detached)", "", null]) {
    assert.equal(agentReportLaneId(project, { branch, worktree }, repos), `worktree:${worktree}`);
  }
  for (const path of ["/worktrees/removed", "/worktrees/reused", "/worktrees/attached", null]) {
    assert.equal(agentReportLaneId(project, { branch: "(detached)", worktree: path }, repos), null);
  }
  assert.equal(agentReportLaneId(project, { branch: "(detached)", worktree }, null), null);
  assert.equal(agentReportLaneId(project, { branch: "feature", worktree }, repos), "branch:feature");
});

test("decision cards use Git changes only from the report's exact project and worktree", () => {
  const worktree = "/worktrees/feature";
  const report = { project_id: "/workspace/project", worktree, branch: "reported-branch" };
  const entries = [{ xy: " M", path: "file.txt", original_path: null }];
  const repo = { path: worktree, common_dir: report.project_id, branch: "current-branch", entries, checked_at: 1 };
  const changes = (snapshot) => timelineWorktreeChanges(report, new Map([[worktree, snapshot]]));

  assert.deepEqual(changes(repo), { entries, observedAt: "1970-01-01T00:00:01.000Z" });
  assert.deepEqual(changes({ ...repo, entries: [], checked_at: undefined }), { entries: [], observedAt: null });
  assert.match(timelineWorktreeChanges(report, new Map()).note, /台帳に報告時のworktreeがありません/);
  assert.match(timelineWorktreeChanges({ ...report, project_id: null }, new Map([[worktree, repo]])).note, /未取得/);
  assert.equal(changes({ ...repo, common_dir: "/workspace/other" }).entries, null);
  assert.equal(changes({ ...repo, path: worktree + "-other" }).entries, null);
  assert.match(changes({ ...repo, worktree_state: "prunable" }).note, /存在しません/);
  assert.match(changes({ ...repo, pending: true }).note, /取得中/);
  assert.match(changes({ ...repo, entries: [], error: "timeout" }).note, /取得できませんでした/);
  assert.match(changes({ ...repo, entries: undefined }).note, /未取得/);
});

test("decision cards link only to the exact registered worktree in the report's project", () => {
  const project = { id: "/workspace/project", main_path: "/workspace/project/main" };
  const worktree = "/worktrees/feature & review";
  const report = { project_id: project.id, worktree };
  const repo = { path: worktree, common_dir: project.id, worktree_state: "locked" };
  const repos = new Map([[worktree, repo]]);

  const url = new URL(timelineWorktreeStatusHref(project, report, repos), "https://example.test");
  assert.equal(url.pathname, "/project");
  assert.equal(url.searchParams.get("path"), project.main_path);
  assert.equal(url.searchParams.get("gitPath"), worktree);
  assert.equal(url.searchParams.get("gitTab"), "status");
  assert.equal(timelineWorktreeStatusHref(project, { ...report, worktree: null }, repos), null);
  assert.equal(timelineWorktreeStatusHref(project, { ...report, project_id: null }, repos), null);
  assert.equal(timelineWorktreeStatusHref({ ...project, main_path: null }, report, repos), null);
  assert.equal(timelineWorktreeStatusHref(project, report, null), null);
  assert.equal(timelineWorktreeStatusHref(project, report, new Map()), null);
  for (const override of [{ path: project.main_path }, { common_dir: "/other" }, { worktree_state: "prunable" }]) {
    assert.equal(timelineWorktreeStatusHref(project, report, new Map([[worktree, { ...repo, ...override }]])), null);
  }
});

const event = (event_id, occurred_at, extra = {}) => ({
  event_id,
  sequence: extra.sequence ?? 1,
  project_id: extra.project_id ?? "/workspace/project",
  worktree: extra.worktree ?? "/workspace/project",
  branch: extra.branch ?? "feature",
  kind: extra.kind ?? "status",
  status: extra.status ?? "implementing",
  run_state: extra.run_state ?? "active",
  phase: null,
  attention: null,
  outcome: null,
  summary: extra.summary ?? null,
  occurred_at,
  observed_at: extra.observed_at ?? 1,
});

test("history replay and SSE delivery merge by event id and stay newest first", () => {
  const replay = event("one", "2026-10-19T01:00:00Z", { sequence: 1 });
  const latest = event("two", "2026-10-19T03:00:00Z", { sequence: 2 });
  const duplicate = { ...latest, summary: "同じイベントの再配信" };
  const merged = mergeAgentEvents([latest, replay], [duplicate, replay]);
  assert.deepEqual(merged.map((item) => item.event_id), ["two", "one"]);
  assert.equal(merged[0].summary, "同じイベントの再配信");
});

test("current rows come from explicit project snapshots, never lifecycle history", () => {
  const project = {
    id: "/workspace/project",
    name: "project",
    main_path: "/workspace/project",
    agent_tasks: [
      event("status", "2026-10-19T02:00:00Z", { status: "testing", summary: "テスト中" }),
      event("done", "2026-10-19T03:00:00Z", { branch: "done", status: "completed" }),
      event("lifecycle", "2026-10-19T04:00:00Z", { kind: "lifecycle", status: null, run_state: "ended" }),
    ],
  };
  const current = currentAgentTasks([project]);
  assert.equal(current.length, 2);
  assert.deepEqual(current.map(({ task }) => task.status), ["testing", "completed"]);
  assert.equal(current.some(({ task }) => task.kind === "lifecycle"), false);
});

test("replay reconciles a stale project snapshot with a missed attention event", () => {
  const old = event("old", "2026-10-19T01:00:00Z");
  const waiting = event("waiting", "2026-10-19T02:00:00Z", { status: "waiting_for_user", sequence: 2 });
  const ended = event("hook", "2026-10-19T03:00:00Z", { kind: "lifecycle", status: null, sequence: 3 });
  const projects = [{ id: old.project_id, agent_tasks: [old], agent_state: "implementing" }];
  const restored = applyBufferedAgentEvents(projects, [waiting, ended]);
  assert.equal(currentAgentTasks(restored)[0].task.status, "waiting_for_user");
});

test("an explicit null means no reports only within the selected project scope", () => {
  const empty = { id: "empty", agent_tasks: null };
  const reported = { id: "reported", agent_tasks: [event("status", null)] };
  const projects = [empty, reported];

  assert.equal(hasNoCurrentReports(projects, empty.id), true);
  assert.equal(hasNoCurrentReports(projects, reported.id), false);
  assert.equal(hasNoCurrentReports(projects, "missing"), false);
  assert.equal(hasNoCurrentReports(projects, null), false);
  assert.equal(hasNoCurrentReports([empty], null), true);
  assert.equal(hasNoCurrentReports([], null), false);
});

test("late replay cannot replace a live completed report with older attention", () => {
  const waiting = event("waiting", "2026-10-19T02:00:00Z", { status: "waiting_for_user", sequence: 2 });
  const done = event("done", "2026-10-19T03:00:00Z", { status: "completed", sequence: 3 });
  const projects = [{ id: done.project_id, agent_tasks: [done], agent_state: "completed" }];
  const restored = applyBufferedAgentEvents(projects, [waiting]);
  assert.equal(currentAgentTasks(restored)[0].task.status, "completed");
});

test("freshness partitions explicit reports at 24h without changing status", async () => {
  const { AGENT_REPORT_RECENT_MS, AGENT_DECISION_STATUSES, classifyCurrentAgentRows, agentReportFreshness } = await import("../app/agent-timeline-tools.mjs");
  const now = Date.parse("2026-11-13T12:00:00Z");
  const row = (status, age) => ({ project: { id: "project" }, task: event(status, new Date(now - age).toISOString(), { status }) });
  const recent = AGENT_DECISION_STATUSES.map((status) => row(status, AGENT_REPORT_RECENT_MS - 1));
  const old = AGENT_DECISION_STATUSES.map((status) => row(status, AGENT_REPORT_RECENT_MS));
  const active = ["investigating", "implementing", "testing", "reviewing"].map((status) => row(status, 0));
  const finished = [row("completed", 0), row("stopped", 0)];
  const oldActive = row("implementing", AGENT_REPORT_RECENT_MS);
  const rows = [...recent, ...old, ...active, ...finished, oldActive];
  const before = structuredClone(rows);
  const groups = classifyCurrentAgentRows(rows, now);
  assert.deepEqual(groups.decision.recent, recent);
  assert.equal(agentReportFreshness(recent[0].task.occurred_at, now), "recent");
  assert.equal(agentReportFreshness(old[0].task.occurred_at, now), "old");
  assert.equal(agentReportFreshness(null, now), "unknown");
  assert.deepEqual(groups.decision.old, old);
  assert.deepEqual(groups.decisionCounts, Object.fromEntries(AGENT_DECISION_STATUSES.map((status) => [status, 2])));
  assert.deepEqual(groups.active, active);
  assert.deepEqual(groups.finished, finished);
  assert.deepEqual(groups.old, [oldActive]);
  assert.deepEqual(rows, before);
});

function loadTimeline(react, browser, repoStream) {
  const source = new URL("../app/agent-timeline.tsx", import.meta.url);
  const require = createRequire(source);
  const exports = {};
  const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  runInNewContext(`${outputText}\nexports.HistoryRow = HistoryRow;`, {
    exports,
    Map,
    ...browser,
    require(name) {
      if (name === "react" && react !== null) return { ...require(name), ...react };
      if (name === "./agent-decision") return { AgentDecisionDetails: () => null };
      if (name === "./repo-stream") return { useRepoStream: () => repoStream };
      if (name === "next/navigation") return { usePathname: () => "/", useSearchParams: () => new URLSearchParams() };
      if (name === "./copy-button" || name === "./desktop-notifications") return { default: () => null };
      if (name.endsWith(".css")) return {};
      return require(name);
    },
  });
  return exports;
}

function renderTimeline(tasks) {
  const exports = loadTimeline(null, {}, { repos: new Map(), reposLoading: false });
  return renderToStaticMarkup(createElement(exports.default, {
    agentEvents: [],
    projectSummaries: [{ id: tasks[0].project_id, name: "project", main_path: null, agent_tasks: tasks }],
    connected: true,
  }));
}

test("a closed old decision group shows its count without rendering its cards", () => {
  const recent = event("recent", new Date().toISOString(), { branch: "recent", status: "waiting_for_user" });
  const old = event("old", "2020-01-01T00:00:00Z", { branch: "old", status: "waiting_for_user" });
  const html = renderTimeline([recent, old]);

  assert.match(html, /<summary id="agent-old-decisions-summary">古い判断待ち · 1件（最終報告から24時間以上）<\/summary><\/details>/);
  assert.equal((html.match(/<li class="agent-timeline-current-row/g) || []).length, 1);
  assert.match(html, /<span>recent<\/span>/);
});

function mountTimeline(tasks, acknowledgements = {}, repoStream = { repos: new Map(), reposLoading: false }) {
  const props = {
    agentEvents: [],
    projectSummaries: [{ id: tasks[0].project_id, name: "project", main_path: null, agent_tasks: tasks }],
    connected: true,
  };
  const state = [];
  const effects = [];
  const window = new EventTarget();
  window.setInterval = () => 1;
  let cursor, frame, focusedId;
  window.requestAnimationFrame = (callback) => { frame = callback; };
  const storage = new Map([[ACKNOWLEDGEMENTS_STORAGE_KEY, JSON.stringify(acknowledgements)]]);
  const { default: Timeline } = loadTimeline({
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
      return [state[index], (value) => { state[index] = value; }];
    },
    useEffect(callback) { effects.push(callback); },
    useMemo(callback) { return callback(); },
    useRef: (current) => ({ current }),
  }, {
    window, Event,
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    document: { getElementById: (id) => ({ focus() { focusedId = id; } }) },
  }, repoStream);
  const render = () => { cursor = 0; return Timeline(props); };
  render();
  for (const effect of effects) effect();
  return {
    render,
    storedAcknowledgements: () => JSON.parse(storage.get(ACKNOWLEDGEMENTS_STORAGE_KEY)),
    runFocus: () => { frame(); return focusedId; },
  };
}

function find(node, predicate) {
  if (node?.props === undefined) return undefined;
  if (predicate(node)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const match = find(child, predicate);
    if (match !== undefined) return match;
  }
}

function toggleDetails(details, open) {
  const target = { open };
  details.props.onToggle({ target, currentTarget: target });
}

test("判断待ちの報告先をプロジェクトIDと絶対パスで絞り込み、読込中は判定を保留する", () => {
  const now = new Date().toISOString();
  const report = (branch, worktree) => event(branch, now, { branch, worktree, status: "waiting_for_user" });
  const registered = report("registered", "/worktrees/registered");
  const removed = report("removed", "/worktrees/removed");
  const reused = report("reused", "/worktrees/reused");
  const inconsistent = report("inconsistent", "/worktrees/inconsistent");
  const repoStream = {
    reposLoading: true,
    repos: new Map([
      [registered.worktree, { path: registered.worktree, common_dir: registered.project_id }],
      [reused.worktree, { path: reused.worktree, common_dir: "/other/.git" }],
      [inconsistent.worktree, { path: "/another", common_dir: inconsistent.project_id }],
    ]),
  };
  const { render } = mountTimeline([registered, removed, reused, inconsistent], {}, repoStream);
  const filter = (value) => find(render(), (node) => node.type === "select" && node.props.value === value
    && Children.toArray(node.props.children).some((option) => option.props.value === "registered"));
  const checkVisible = (expected) => {
    const tree = render();
    assert.match(find(tree, (node) => node.type === "h4").props.children.at(-1).props.children, new RegExp(`入力待ち ${expected.length}件`));
    for (const task of [registered, removed, reused, inconsistent]) {
      assert.equal(Boolean(find(tree, (node) => node.props.task === task)), expected.includes(task));
    }
  };

  assert.equal(filter("all").props.disabled, true);
  repoStream.reposLoading = false;
  filter("all").props.onChange({ target: { value: "registered" } });
  checkVisible([registered]);
  repoStream.reposLoading = true;
  assert.ok(find(render(), (node) => node.props.children === "現在の台帳を取得中です。報告先の判定を保留しています。"));
  assert.equal(find(render(), (node) => node.props.task === registered), undefined);
  repoStream.reposLoading = false;
  filter("registered").props.onChange({ target: { value: "missing" } });
  checkVisible([removed, reused, inconsistent]);
});

test("restoring an old decision focuses the closed group heading or the open card", () => {
  const old = event("old", "2020-01-01T00:00:00Z", { branch: "old", status: "waiting_for_user" });
  const other = { ...old, event_id: "other", branch: "other" };
  const { render, runFocus } = mountTimeline([old, other], updateAcknowledgements([old], {}, true));
  const toggleOldGroup = (open) => {
    const details = find(render(), (node) => node.props.className === "agent-timeline-old-reports");
    toggleDetails(details, open);
  };
  const restore = () => {
    const row = find(render(), (node) => node.props.task === old && node.props.acknowledged);
    row.props.onAcknowledge(old, false);
    return runFocus();
  };
  const acknowledge = () => {
    const row = find(render(), (node) => node.props.task === old);
    row.props.onAcknowledge(old, true);
  };

  assert.equal(restore(), "agent-old-decisions-summary");
  toggleOldGroup(true);
  acknowledge();
  assert.equal(restore(), `agent-ack-${encodeURIComponent(agentReportKey(old))}`);
  acknowledge();
  toggleOldGroup(false);
  assert.equal(restore(), "agent-old-decisions-summary");
});

test("検索の最後の文字を消しても絞り込み欄を開いたまま入力を続けられる", () => {
  const { render } = mountTimeline([event("waiting", new Date().toISOString(), { status: "waiting_for_user" })]);
  const filters = () => find(render(), (node) => node.props.className === "agent-timeline-filters");
  const search = (value) => find(filters(), (node) => node.props.type === "search").props.onChange({ target: { value } });
  const filterLabel = () => find(filters(), (node) => node.type === "summary").props.children[1].props.children;

  assert.equal(filters().props.open, false);
  toggleDetails(filters(), true);
  search("g");
  assert.equal(filterLabel(), "条件あり");
  search("");
  assert.equal(filters().props.open, true);
  assert.equal(filterLabel(), "条件なし");
  search("design_db");
  assert.equal(filters().props.open, true);
  assert.equal(filterLabel(), "条件あり");
  toggleDetails(filters(), false);
  assert.equal(filters().props.open, false);
});

test("確認済みにして次へは表示順の次の未確認カードにフォーカスし、操作した報告だけを保存する", () => {
  const recent = event("recent", new Date().toISOString(), { branch: "design_db-recent", status: "waiting_for_user" });
  const oldest = { ...recent, event_id: "oldest", branch: "design_db-oldest", occurred_at: "2020-01-01T00:00:00Z" };
  const older = { ...oldest, event_id: "older", branch: "design_db-older", occurred_at: "2020-01-03T00:00:00Z" };
  const excluded = { ...oldest, event_id: "excluded", branch: "excluded", occurred_at: "2020-01-02T00:00:00Z" };
  const { render, storedAcknowledgements, runFocus } = mountTimeline([recent, oldest, older, excluded]);
  const row = (task) => find(render(), (node) => node.props.task === task);
  const nextButton = (task) => {
    const card = row(task);
    return find(card.type(card.props), (node) => node.type === "button" && node.props.children === "確認済みにして次へ");
  };
  const tree = render();
  find(tree, (node) => node.props.type === "search").props.onChange({ target: { value: "design_db" } });
  find(tree, (node) => node.props.className === "agent-timeline-decision-controls").props.children[0].props.children[1].props.onChange({ target: { value: "oldest" } });
  assert.equal(nextButton(recent), undefined);
  toggleDetails(find(render(), (node) => node.props.className === "agent-timeline-old-reports"), true);
  assert.equal(nextButton(older), undefined);

  nextButton(oldest).props.onClick();
  assert.deepEqual(storedAcknowledgements(), updateAcknowledgements([oldest], {}, true));
  assert.equal(row(oldest).props.acknowledged, true);
  const next = row(older);
  const heading = next.type(next.props).props.children[0];
  assert.equal(runFocus(), heading.type(heading.props).props.id);
  assert.equal(heading.props.report, older);
  assert.equal(nextButton(oldest), undefined);
});

test("a decision card with a report identity offers a memo even without a question", () => {
  const now = new Date().toISOString();
  const waiting = event("waiting", now, { branch: "development", status: "waiting_for_user", sequence: 2124 });
  const unidentified = { ...waiting, branch: "unidentified", event_id: null, sequence: null };
  const active = event("active", now, { branch: "active" });
  const html = renderTimeline([waiting, unidentified, active]);

  assert.match(html, /<span>development<\/span>.*?質問の記載なし<\/p><details class="agent-timeline-memo"><summary>自分用メモ<\/summary>/);
  assert.equal((html.match(/<summary>自分用メモ<\/summary>/g) || []).length, 1);
  assert.match(html, /未確認の判断待ち · 2件/);
});

test("報告ごとに履歴のメモを別タブの保存・削除と同期し、編集中の下書きを保持する", () => {
  const report = event("previous", "2026-10-19T01:00:00Z", { status: "waiting_for_user" });
  const storageKey = `gitdash.agent-timeline-memo:${JSON.stringify([report.project_id, { eventId: report.event_id, sequence: report.sequence }])}`;
  const storage = new Map([[storageKey, "前の報告のメモ"]]);
  const window = new EventTarget();
  const sync = (key) => window.dispatchEvent(Object.assign(new Event("storage"), { key }));
  let state;
  let cursor;
  let effect;
  const { HistoryRow } = loadTimeline({
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => { state[index] = typeof value === "function" ? value(state[index]) : value; }];
    },
    useEffect(callback) { effect = callback; },
  }, {
    window, Event,
    localStorage: {
      getItem: (key) => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  });
  function memoFor(event) {
    state = [];
    cursor = 0;
    const row = HistoryRow({ event, project: null, repos: null, showWorktree: false });
    const memo = Children.toArray(row.props.children).find((child) => child.type?.name === "ReportMemo");
    state = [];
    const render = () => { cursor = 0; return memo.type(memo.props); };
    render();
    return { render, cleanup: effect() };
  }
  const other = memoFor({ ...report, event_id: "next", sequence: 2 });
  assert.equal(other.render(), null);
  other.cleanup();

  const historical = memoFor(report);
  const textarea = () => find(historical.render(), (node) => node.type === "textarea").props;
  assert.equal(textarea().value, "前の報告のメモ");
  storage.set(storageKey, "別タブで更新");
  sync("other");
  assert.equal(textarea().value, "前の報告のメモ");
  sync(storageKey);
  assert.equal(textarea().value, "別タブで更新");
  storage.delete(storageKey);
  sync(storageKey);
  assert.equal(historical.render(), null);
  storage.set(storageKey, "別タブで再保存");
  sync(storageKey);
  textarea().onChange({ currentTarget: { value: "編集したメモ" } });
  storage.set(storageKey, "編集中に別タブで更新");
  sync(storageKey);
  assert.equal(textarea().value, "編集したメモ");
  storage.delete(storageKey);
  sync(storageKey);
  assert.equal(textarea().value, "編集したメモ");
  const [, actions] = historical.render().props.children[1].props.children;
  const [save, remove] = actions.props.children;
  assert.equal(remove.props.disabled, true);
  save.props.onClick();
  assert.equal(storage.get(storageKey), "編集したメモ");
  find(historical.render(), (node) => node.props.children === "削除").props.onClick();
  assert.equal(storage.has(storageKey), false);
  assert.equal(historical.render(), null);
  historical.cleanup();
});

test("missing and invalid report timestamps remain unknown rather than recent or old", async () => {
  const { classifyCurrentAgentRows } = await import("../app/agent-timeline-tools.mjs");
  const rows = [
    { project: { id: "project" }, task: event("waiting", null, { status: "waiting_for_user" }) },
    { project: { id: "project" }, task: event("active", "invalid", { status: "implementing" }) },
  ];
  const groups = classifyCurrentAgentRows(rows, Date.now());
  assert.deepEqual(groups.decision.unknown, [rows[0]]);
  assert.deepEqual(groups.unknown, [rows[1]]);
  assert.deepEqual(groups.active, []);
  assert.deepEqual(groups.old, []);
});

test("main and linked worktree URLs resolve to the same canonical project scope", () => {
  const main = "/workspace/thinkplatform";
  const linked = "/worktrees/thinkplatform-feature";
  const repos = new Map([[main, { common_dir: main }], [linked, { common_dir: main }]]);

  assert.equal(timelineProjectId(main, repos), main);
  assert.equal(timelineProjectId(linked, repos), main);
  assert.equal(timelineProjectId("/workspace/unknown", repos), null);
});

test("only duplicate project names include the canonical parent path", () => {
  const names = new Map([
    ["/workspace/thinkplatform", "thinkplatform"],
    ["/archives/thinkplatform", "thinkplatform"],
    ["/workspace/design_db", "design_db"],
  ]);
  const label = createTimelineProjectLabel(names);

  assert.equal(label("/workspace/thinkplatform", "thinkplatform"), "thinkplatform（/workspace）");
  assert.equal(label("/archives/thinkplatform", "thinkplatform"), "thinkplatform（/archives）");
  assert.equal(label("/workspace/design_db", "design_db"), "design_db");
});

test("decision copy preserves the summary and includes only explicit questions", () => {
  const header = "design_db / feature · 入力待ち";
  const summary = "確認結果を保存済み\n次の報告を待機中";
  const withSummary = `${header}\n報告要約: ${summary}`;

  assert.equal(timelineDecisionCopy(header, { summary, decision: null }), withSummary);
  assert.equal(timelineDecisionCopy(header, { summary, decision: { question: " " } }), withSummary);
  assert.equal(timelineDecisionCopy(header, { summary, decision: { question: "承認しますか？" } }),
    `${withSummary}\n質問: 承認しますか？`);
  assert.equal(timelineDecisionCopy(header, { summary: null, decision: null }), header);
});

test("worktree copy requires the exact reported path in the current project registry", () => {
  const project = "/workspace/design_db";
  const path = "/worktrees/design_db feature";
  const repos = new Map([
    [path, { common_dir: project, worktree_state: "ok" }],
    ["/worktrees/reused", { common_dir: "/archives/design_db", worktree_state: "ok" }],
    ["/worktrees/gone", { common_dir: project, worktree_state: "prunable" }],
  ]);

  assert.deepEqual(timelineWorktreeLocation(path, project, "feature", null), { command: null, note: "現在の台帳を取得中…", checkout: null });
  const missing = { command: null, note: "現在の台帳にない", checkout: null };
  assert.deepEqual(timelineWorktreeLocation(path, project, "feature", new Map()), missing);
  assert.deepEqual(timelineWorktreeLocation("/worktrees/removed", project, "feature", repos), missing);
  assert.deepEqual(timelineWorktreeLocation("/worktrees/reused", project, "feature", repos), missing);
  assert.deepEqual(timelineWorktreeLocation("/worktrees/gone", project, "feature", repos), {
    command: null, note: "作業ディレクトリが存在しないため移動できません", checkout: null,
  });
  assert.deepEqual(timelineWorktreeLocation(path, project, "feature", repos), { command: "cd '/worktrees/design_db feature'", note: null, checkout: null });
});

test("worktree copy includes a checkout only when the reported and observed branches differ", () => {
  const project = "/workspace/design_db";
  const path = project;
  const repo = { common_dir: project, worktree_state: null, branch: "main", detached: false };
  const location = (reportedBranch, state) => timelineWorktreeLocation(path, project, reportedBranch, new Map([[path, { ...repo, ...state }]]));
  const detached = { detached: true, branch: "(detached)", head: "68b02e6b26caca38282480ae5e43056697856a60" };
  assert.deepEqual(location("development", detached), {
    command: "cd '/workspace/design_db'", note: null, checkout: { branch: "(detached)", head: detached.head },
  });
  assert.deepEqual(location("development", {}).checkout, { branch: "main", head: null });
  assert.deepEqual(location("(detached)", {}).checkout, { branch: "main", head: null });
  assert.equal(location("(detached)", detached).checkout, null);
  assert.equal(location("main", {}).checkout, null);
  assert.equal(location(null, detached).checkout, null);
  assert.equal(location("development", { ...detached, pending: true }).checkout, null);
  assert.equal(location("development", { ...detached, error: "Gitエラー" }).checkout, null);
});
