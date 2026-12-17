import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { encodeActivityAuthor, encodeActivityBranch, localCalendarDate } from "../app/activity-explorer-tools.mjs";

const source = new URL("../app/project-control.tsx", import.meta.url);
const require = createRequire(source);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8") + "\nexport { dialogFocusables };", {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const fixture = {
  id: "alpha", name: "Alpha", main_path: "/alpha", events: [], lanes: [], worktrees: [],
  agent_priority_counts: { waiting_for_user: 0, blocked: null, active: null, review_required: null, merge_ready: 1 },
};

function navigation() {
  const exports = {};
  const state = [];
  const effects = [];
  const timers = new Map();
  const requests = [];
  const history = [];
  const replacements = [];
  const document = { getElementById: (id) => ({ focus: () => { document.focused = id; } }) };
  let cursor, effectIndex, timerId = 0;
  const window = {
    location: new URL("http://localhost/project?path=/alpha&tab=flow&range=7d"),
    history: { pushState(_state, _title, href) {
      window.location = new URL(href, window.location);
      history.push(window.location.href);
    }, replaceState(_state, _title, href) {
      window.location = new URL(href, window.location);
      replacements.push(window.location.href);
    } },
    addEventListener() {},
    removeEventListener() {},
    setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  };
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
      return [state[index], (value) => { state[index] = typeof value === "function" ? value(state[index]) : value; }];
    },
    useLayoutEffect() {},
    useRef: (current) => hooks.useState({ current })[0],
    useMemo: (compute) => compute(),
    useCallback: (callback) => callback,
    useEffect(effect, deps) {
      const index = effectIndex++;
      const previous = effects[index];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      effects[index] = { deps, run() { previous?.cleanup?.(); this.cleanup = effect(); delete this.run; } };
    },
  };
  const stream = { repos: new Map(), projectUpdates: new Map(), subscribeAgentEvents: () => () => {} };
  const fetch = (url, { signal }) => new Promise((resolve) => requests.push({
    params: new URL(url, window.location).searchParams,
    signal,
    respond: (value, status = 200) => resolve({ ok: status === 200, status, json: async () => value }),
  }));
  new Function("require", "exports", "window", "document", "fetch", outputText)((id) => {
    if (id === "react") return hooks;
    if (id === "next/navigation") return { useSearchParams: () => window.location.searchParams };
    if (id === "./repo-stream") return { useRepoStream: () => stream };
    if (id === "./ui-preferences") return { usePaneWidth: () => [380, () => {}], paneStyle: () => ({}), PaneSeparator: () => null };
    if (id === "./repository-investigations") return { WorktreeOverlaps: () => null };
    if (id.startsWith("react/") || id.endsWith(".mjs")) return require(id);
    return { default: () => null };
  }, exports, window, document, fetch);
  function render() {
    cursor = effectIndex = 0;
    return exports.default();
  }
  function runEffects() {
    render();
    effects.forEach((entry) => entry.run?.());
  }
  function startRequest() {
    runEffects();
    for (const [id, { callback }] of timers) {
      timers.delete(id);
      callback();
    }
    return requests.at(-1);
  }
  return {
    render, runEffects, startRequest, document, window, history, replacements, stream, requests,
    dialogFocusables: exports.dialogFocusables,
    scheduledDelays: () => [...timers.values()].map(({ delay }) => delay),
    unmount: () => effects.forEach((entry) => entry.cleanup?.()),
  };
}

function find(node, predicate) {
  if (!React.isValidElement(node)) return undefined;
  if (predicate(node)) return node;
  for (const child of React.Children.toArray(node.props.children)) {
    const found = find(child, predicate);
    if (found) return found;
  }
}

const byRole = (node, role) => find(node, (element) => element.props.role === role);
const byId = (node, id) => find(node, (element) => element.props.id === id);

test("取得中の worktree 更新を集約し、初回表示後に一度だけ再取得する", async () => {
  const ui = navigation();
  ui.runEffects();
  assert.deepEqual(ui.scheduledDelays(), [0]);
  const initial = ui.startRequest();
  for (const head of ["a", "b", "c"]) {
    ui.stream.repos = new Map([["/alpha", { path: "/alpha", head }]]);
    ui.startRequest();
  }
  assert.deepEqual(ui.requests, [initial]);
  assert.equal(initial.signal.aborted, false);
  assert.deepEqual(ui.scheduledDelays(), []);

  initial.respond(fixture);
  await setImmediate();
  assert.ok(byId(ui.render(), "project-panel-flow"));
  assert.deepEqual(ui.scheduledDelays(), [180]);
  const refresh = ui.startRequest();
  assert.deepEqual(ui.requests, [initial, refresh]);
  assert.notEqual(refresh, initial);
  refresh.respond(fixture);
  await setImmediate();
  assert.deepEqual(ui.scheduledDelays(), []);
});

test("期間やパスの変更とアンマウントで取得を中断し、予約した再取得を取り消す", async () => {
  const ui = navigation();
  const initial = ui.startRequest();
  ui.stream.repos = new Map([["/alpha", { path: "/alpha", head: "new" }]]);
  ui.runEffects();

  ui.window.location.searchParams.set("tab", "activity");
  // The URL sync effect updates the state for the next render.
  ui.runEffects();
  ui.runEffects();
  assert.equal(initial.signal.aborted, true);
  assert.deepEqual(ui.scheduledDelays(), [0]);
  const activity = ui.startRequest();
  assert.equal(activity.params.get("range"), "7d");
  initial.respond(fixture);
  await setImmediate();
  assert.deepEqual(ui.scheduledDelays(), []);

  ui.window.location.searchParams.set("path", "/beta");
  ui.runEffects();
  ui.runEffects();
  assert.equal(activity.signal.aborted, true);
  assert.deepEqual(ui.scheduledDelays(), [0]);
  const other = ui.startRequest();
  assert.equal(other.params.get("path"), "/beta");
  ui.unmount();
  assert.equal(other.signal.aborted, true);
});

test("空の path は path 未指定と同じエラーを表示する", () => {
  const alerts = [null, ""].map((path) => {
    const ui = navigation();
    if (path === null) ui.window.location.searchParams.delete("path");
    else ui.window.location.searchParams.set("path", path);

    assert.equal(ui.startRequest(), undefined);
    const alert = byRole(ui.render(), "alert");
    assert.match(alert.props.children[1].props.children, /プロジェクトが指定されていません/);
    return renderToStaticMarkup(alert);
  });
  assert.equal(alerts[0], alerts[1]);
});

test("空の lane で詳細ペインを開かない", async () => {
  const ui = navigation();
  ui.window.location.searchParams.set("lane", "");
  ui.startRequest().respond(fixture);
  await setImmediate();

  const selection = () => find(ui.render(), (element) => element.type.name === "SelectionPane");
  assert.ok(byId(ui.render(), "project-panel-flow"));
  assert.equal(selection(), undefined);
  ui.window.location.searchParams.set("lane", "branch:main");
  ui.startRequest();
  assert.equal(selection().props.selectedLane, "branch:main");
});

test("Git詳細から同じ絶対パスのレーンが一意のときだけ履歴を追加して遷移する", async () => {
  const path = "/alpha-worktrees/feature";
  const lane = { id: "branch:feature", branch: "feature", path };
  const other = { ...lane, id: "branch:other", path: `${path}-other` };
  for (const matches of [[], [lane], [lane, { ...lane, id: "branch:duplicate" }]]) {
    const ui = navigation();
    const params = ui.window.location.searchParams;
    for (const [key, value] of Object.entries({
      range: "current", gitPath: path, gitTab: "status", event: "old", branchRow: "old", relationRef: "old",
    })) params.set(key, value);
    ui.stream.repos.set(path, { path, branch: "feature" });
    ui.startRequest().respond({ ...fixture, worktrees: [{ path }], lanes: [other, ...matches] });
    await setImmediate();

    const modal = find(ui.render(), (element) => element.type.name === "LegacyGitModal");
    const action = find(modal.type(modal.props), (element) =>
      element.type === "button" && element.props.children === "このworktreeの作業レーンを開く");
    if (matches.length !== 1) {
      assert.equal(action, undefined);
      continue;
    }
    action.props.onClick();
    assert.equal(ui.history.length, 1);
    const next = ui.window.location.searchParams;
    assert.equal(next.get("tab"), "lanes");
    assert.equal(next.get("lane"), lane.id);
    assert.equal(next.get("path"), fixture.main_path);
    for (const key of ["gitPath", "gitTab", "event", "branchRow", "relationRef"]) {
      assert.equal(next.has(key), false);
    }
    const selection = find(ui.render(), (element) => element.type.name === "SelectionPane");
    assert.equal(selection.props.selectedLane, lane.id);
  }
});

test("タブを維持して対象パネルに取得中・エラー・再試行を表示する", async () => {
  const ui = navigation();
  const initial = ui.startRequest();
  assert.equal(initial.params.get("range"), "current");
  initial.respond(fixture);
  await setImmediate();

  byId(ui.render(), "project-tab-flow").props.onKeyDown({ key: "ArrowRight", preventDefault() {} });
  assert.equal(ui.document.focused, "project-tab-lanes");
  const loading = ui.render();
  assert.equal(byId(loading, "project-tab-lanes").props["aria-selected"], true);
  const panel = byId(loading, "project-panel-lanes");
  assert.equal(panel.props.tabIndex, 0);
  assert.match(byRole(panel, "status").props.children, /読み込み中/);

  const request = ui.startRequest();
  assert.equal(request.params.get("range"), "7d");
  request.respond(null, 503);
  await setImmediate();
  const alert = byRole(byId(ui.render(), "project-panel-lanes"), "alert");
  find(alert, (element) => element.type === "button").props.onClick();
  const retry = ui.startRequest();
  assert.notEqual(retry, request);
  retry.respond(fixture);
  await setImmediate();
  assert.ok(find(byId(ui.render(), "project-panel-lanes"), (element) => element.type.name === "WorkLanes"));

  ui.window.location.searchParams.set("path", "/beta");
  ui.startRequest();
  const newProject = ui.render();
  assert.equal(byRole(newProject, "tablist"), undefined);
  assert.equal(byId(newProject, "project-title"), undefined);
  assert.match(byRole(newProject, "status").props.children, /読み込み中/);
});

test("選択中のタブへのクリックとキー操作は履歴を追加しない", async () => {
  const ui = navigation();
  ui.startRequest().respond(fixture);
  await setImmediate();
  byId(ui.render(), "project-tab-info").props.onClick();
  const selected = byId(ui.render(), "project-tab-info");
  selected.props.onClick();
  selected.props.onClick();
  selected.props.onKeyDown({ key: "End", preventDefault() {} });
  assert.deepEqual(ui.history.map((href) => new URL(href).searchParams.get("tab")), ["info"]);
});

test("接頭辞なしのアクティビティ条件は既存の候補を選択する", async () => {
  const ui = navigation();
  ui.window.location.search += "&activityAuthorFilter=Alice&activityBranchFilter=feat/ui";
  ui.window.location.searchParams.set("tab", "activity");
  ui.startRequest().respond({ ...fixture, events: [{ author: "Alice", branch: "feat/ui", type: "commit" }] });
  await setImmediate();
  const activity = find(ui.render(), (element) => element.type.name === "ActivityView");
  const view = activity.type(activity.props);
  for (const [label, value] of [["作成者", "Alice"], ["関連ブランチ", "feat/ui"]]) {
    const select = find(view, (element) => element.props["aria-label"] === `${label}で完全一致の絞り込み`);
    const options = React.Children.toArray(select.props.children);
    assert.equal(options.length, 2);
    assert.equal(options[1].props.children, value);
    assert.equal(options[1].props.value, select.props.value);
  }
});

test("アクティビティの共有条件を復元し、「今日」と一括解除は各1件だけ履歴を追加する", async () => {
  const ui = navigation();
  const { searchParams } = ui.window.location;
  for (const [key, value] of Object.entries({
    tab: "activity", activityQuery: "fix", activityFilter: "commit", activityOrder: "oldest", event: "abc123",
    activityAuthorFilter: encodeActivityAuthor("A & B"), activityBranchFilter: encodeActivityBranch("feat/日本語"),
    activityStartDate: "2024-01-01", activityEndDate: "2024-01-31",
  })) searchParams.set(key, value);
  ui.startRequest().respond(fixture);
  await setImmediate();

  const renderActivity = () => {
    const activity = find(ui.render(), (element) => element.type.name === "ActivityView");
    return activity.type(activity.props);
  };
  const button = (label) => find(renderActivity(), (element) => element.type === "button" && element.props.children === label);
  const dates = () => ["開始日", "終了日"].map((label) =>
    find(renderActivity(), (element) => element.props["aria-label"] === `アクティビティの${label}`).props.value);
  for (const [label, key] of [["作成者", "activityAuthorFilter"], ["関連ブランチ", "activityBranchFilter"]]) {
    assert.equal(find(renderActivity(), (element) => element.props["aria-label"] === `${label}で完全一致の絞り込み`).props.value, searchParams.get(key));
  }
  assert.deepEqual(dates(), ["2024-01-01", "2024-01-31"]);
  const beforeClick = localCalendarDate(new Date().toISOString());
  button("今日").props.onClick();
  const afterClick = localCalendarDate(new Date().toISOString());
  const [start, end] = dates();
  assert.ok([beforeClick, afterClick].includes(start));
  assert.equal(end, start);
  searchParams.set("activityStartDate", start);
  searchParams.set("activityEndDate", end);
  assert.equal(ui.window.location.search, `?${searchParams}`);
  assert.equal(ui.history.length, 1);

  button("条件をすべて解除").props.onClick();
  assert.equal(ui.history.length, 2);
  assert.deepEqual(ui.replacements, []);
  for (const key of ["activityQuery", "activityFilter", "activityOrder", "activityAuthorFilter", "activityBranchFilter", "activityStartDate", "activityEndDate", "event"]) {
    assert.equal(ui.window.location.searchParams.has(key), false);
  }
  assert.deepEqual(dates(), ["", ""]);
});

test("フォーカス候補に閉じた詳細の見出しを含め、内容と負のタブ順を除く", () => {
  const ui = navigation();
  ui.window.getComputedStyle = () => ({ visibility: "visible" });
  const details = { parentElement: null, querySelector: () => summary };
  const candidate = (container = null, tabIndex = 0, visible = true) => ({
    tabIndex,
    closest: (selector) => selector === "details:not([open])" ? container : null,
    hasAttribute: () => tabIndex < 0,
    matches: () => false,
    getClientRects: () => ({ length: visible ? 1 : 0 }),
  });
  const first = candidate();
  const summary = { ...candidate(details), contains: (element) => element === summary };
  const hiddenContent = candidate(details);
  const skippedTab = candidate(null, -1);
  const hiddenSummary = candidate(null, 0, false);
  const root = {
    querySelectorAll(selector) {
      return [first, hiddenContent, skippedTab, hiddenSummary, ...(selector.includes("summary") ? [summary] : [])];
    },
  };
  assert.deepEqual(ui.dialogFocusables(root), [first, summary]);
});

test("プロジェクト集計で未取得・ゼロ・取得済みの件数を表示する", async () => {
  const ui = navigation();
  ui.startRequest().respond(fixture);
  await setImmediate();
  const metrics = find(ui.render(), (element) => element.props["aria-label"] === "プロジェクト集計");
  assert.deepEqual(metrics.props.children.slice(0, 5).map((metric) => metric.props.children[0].props.children),
    [0, "未取得", "未取得", "未取得", 1]);
});
