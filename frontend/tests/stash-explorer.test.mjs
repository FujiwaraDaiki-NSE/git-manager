import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import React from "react";
import ts from "typescript";
import * as fileStatus from "../app/file-status.mjs";
import * as stashTools from "../app/stash-explorer-tools.mjs";

const source = new URL("../app/stash-explorer.tsx", import.meta.url);
const require = createRequire(source);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8") + "\nexport { StashPartView, StashStagePathResult, StashCommittedPathResult, StashComparisonResult };", {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const path = "/repos/stash + project";
const stashes = ["a", "b"].map((letter, index) => ({
  hash: letter.repeat(40), selector: `stash@{${index}}`, subject: letter, date: "2026-12-10T00:00:00Z",
}));

function find(node, predicate) {
  if (!React.isValidElement(node)) return undefined;
  if (predicate(node)) return node;
  return React.Children.toArray(node.props.children).map((child) => find(child, predicate)).find(Boolean);
}

function explorer(fetch, location = new URL("http://localhost/project")) {
  let frame;
  const repos = new Map();
  const hooks = {
    useState(initial) {
      const { state } = frame;
      const index = frame.cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => { state[index] = typeof value === "function" ? value(state[index]) : value; }];
    },
    useRef: (current) => hooks.useState({ current })[0],
    useEffect(effect) { frame.effects.push(effect); },
    useCallback: (callback) => callback,
    useMemo: (calculate) => calculate(),
  };
  const exports = {};
  const modules = {
    react: hooks,
    "react-dom": { flushSync: (callback) => callback() },
    "./repo-stream": { useRepoStream: () => ({ repos, reposLoading: false }) },
    "./file-status.mjs": fileStatus,
    "./stash-explorer-tools.mjs": stashTools,
  };
  new Function("require", "exports", "fetch", "window", outputText)(
    (id) => modules[id] ?? (id.startsWith("./") ? { default: () => null } : require(id)), exports, fetch, { location },
  );
  function mount(Component, props) {
    const state = [];
    const view = {
      render() {
        frame = { state, cursor: 0, effects: [] };
        const node = Component(props);
        view.effects = frame.effects;
        return node;
      },
      get(predicate) { return find(view.render(), predicate); },
    };
    return view;
  }
  return { exports, mount, repos };
}

test("opening a saved-path result after a list row returns focus to that result", async () => {
  const requests = [];
  const { exports, mount } = explorer(async (input, options) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/repo/stashes") return Response.json({ stashes });
    requests.push([url.pathname, options.method, JSON.parse(options.body)]);
    return Response.json({ tracked_matches: [], deleted_matches: [], untracked_matches: [stashes[1].hash], missing: [], unavailable: [] });
  });
  const view = mount(exports.default, { path, projectWorktrees: [] });
  const button = (label) => (node) => node.type === "button" && node.props.children === label;
  view.get(button("一覧を更新")).props.onClick();
  await setImmediate();

  const focus = [];
  const row = { isConnected: true, focus: () => focus.push("list") };
  const result = { isConnected: true, focus: () => focus.push("result") };
  view.get(button("調べる")).props.onClick({ currentTarget: row });
  view.get((node) => node.props.id === "stash-explorer-detail-title").ref.current = { focus: () => focus.push("heading") };

  const search = view.get((node) => node.type.name === "StashSavedPathSearch");
  const results = mount(search.type, search.props);
  const checkbox = results.get((node) => node.type === "label" && node.props.children[1]?.props.children?.includes(stashes[1].selector));
  checkbox.props.children[0].props.onChange({ target: { checked: true } });
  results.get((node) => node.type === "input" && node.props.type === "text").props.onChange({ target: { value: "match.txt" } });
  await results.get((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  assert.deepEqual(requests, [["/api/repo/stash-saved-path", "POST", { path, file: "match.txt", hashes: [stashes[1].hash] }]]);
  assert.ok(results.get((node) => node.type === "span" && node.props.children === "退避した未追跡ファイル"));
  results.get((node) => node.type === "button" && node.props.children[1]?.props?.children.includes(stashes[1].selector))
    .props.onClick({ currentTarget: result });
  assert.equal(view.get((node) => node.props.id === "stash-explorer-detail-title").props.children, stashes[1].subject);
  view.get(button("元の操作に戻る")).props.onClick();
  assert.deepEqual(focus, ["heading", "result"]);
});

test("stage path comparison requests only files for both direct SHA intervals", async () => {
  const requests = [];
  const { exports, mount } = explorer(async (input) => {
    const url = new URL(input, "http://localhost");
    requests.push([url.pathname, Object.fromEntries(url.searchParams)]);
    return Response.json({ files: url.searchParams.get("target") === "stash" ? [{ path: "saved.txt" }] : [] });
  });
  const view = mount(exports.StashStagePathResult, { path, head: "head", index: "index", hash: "stash" });
  view.render();
  const cleanup = view.effects[0]();
  await setImmediate();
  assert.deepEqual(requests, [
    ["/api/repo/compare-files", { path, base: "head", target: "index", mode: "direct" }],
    ["/api/repo/compare-files", { path, base: "index", target: "stash", mode: "direct" }],
  ]);
  assert.equal(view.get((node) => node.props.role === "status").props.children.join(""), "ステージ済み 0パス · 未ステージ 1パス");
  cleanup();
});

test("saved-path search replaces its selection with visible hashes and shows 422 beside the input", async () => {
  const requests = [];
  const message = "file に親ディレクトリ参照は指定できません";
  const { exports, mount } = explorer(async (input, options) => {
    if (input.startsWith("/api/repo/stashes?")) return Response.json({ stashes });
    const request = JSON.parse(options.body);
    requests.push(request);
    if (request.file === "../README.md") return Response.json({ detail: message }, { status: 422 });
    return Response.json({
      tracked_matches: [stashes[0].hash],
      deleted_matches: request.file === "deleted.txt" ? [stashes[0].hash] : [],
      untracked_matches: [],
      missing: [],
      unavailable: [],
    });
  });
  const view = mount(exports.default, { path, projectWorktrees: [] });
  view.get((node) => node.type === "button" && node.props.children === "一覧を更新").props.onClick();
  await setImmediate();
  view.get((node) => node.type === "input" && node.props.type === "search")
    .props.onChange({ target: { value: stashes[0].hash } });
  const search = view.get((node) => node.type.name === "StashSavedPathSearch");
  const form = mount(search.type, search.props);
  const hiddenStash = () => form.get((node) => node.type === "label" && node.props.children[1]?.props.children?.includes(stashes[1].selector)).props.children[0];
  hiddenStash().props.onChange({ target: { checked: true } });
  form.get((node) => node.type === "button" && node.props.className === "subtle-button").props.onClick();
  assert.equal(hiddenStash().props.checked, false);

  const input = () => form.get((node) => node.type === "input" && node.props.type === "text");
  const submit = () => form.get((node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  input().props.onChange({ target: { value: "../README.md" } });
  await submit();
  const alert = form.get((node) => node.props.role === "alert");
  assert.equal(alert.props.children, message);
  assert.equal(alert.props.id, input().props["aria-describedby"]);
  assert.equal(form.get((node) => node.props.className?.includes("stash-explorer-path-search-results")), undefined);

  input().props.onChange({ target: { value: "README.md" } });
  assert.equal(input().props["aria-invalid"], false);
  await submit();
  assert.equal(form.get((node) => node.props.role === "status").props.children.join(""), "一致 1件 · 不一致 0件");
  assert.ok(form.get((node) => node.type === "span" && node.props.children === "追跡ファイルの変更"));
  input().props.onChange({ target: { value: "deleted.txt" } });
  await submit();
  assert.equal(form.get((node) => node.props.role === "status").props.children.join(""), "一致 1件 · 不一致 0件");
  assert.ok(form.get((node) => node.type === "span" && node.props.children === "追跡ファイルの削除"));
  assert.deepEqual(requests, ["../README.md", "README.md", "deleted.txt"].map((file) => ({ path, file, hashes: [stashes[0].hash] })));
});

test("a tracked file keeps its path while switching between the stash and its two parents", () => {
  const { exports, mount } = explorer(() => assert.fail("the source viewer owns the request"));
  const hash = stashes[0].hash;
  const head = "c".repeat(40);
  const index = "d".repeat(40);
  const file = "deleted.tsv";
  const part = { available: true, files: [{ path: file, additions: 0, deletions: 1 }], command: null };
  const view = mount(exports.StashPartView, { hash, path, part, kind: "tracked", sourceRevision: hash, trackedParents: { head, index } });
  const selectFile = view.get((node) => node.type === "select");
  selectFile.props.onChange({ target: { value: file } });
  const viewer = () => view.get((node) => node.props.revision !== undefined);
  const savedKey = viewer().key;
  assert.equal(viewer().props.revision, hash);

  const selectVersion = () => view.get((node) => node.type === "select" && node.props.value !== file);
  selectVersion().props.onChange({ target: { value: "head" } });
  assert.equal(viewer().props.revision, head);
  assert.equal(viewer().props.file, file);
  assert.notEqual(viewer().key, savedKey);
  selectVersion().props.onChange({ target: { value: "index" } });
  assert.equal(viewer().props.label, "ステージ時点");
  assert.equal(viewer().props.revision, index);
});

test("selecting a matching HEAD row changes the application worktree and its overlap", async () => {
  const savedFile = "saved.txt";
  const head = "c".repeat(40);
  const matchingPath = `${path}.worktree/matching`;
  const worktree = { path: matchingPath, head, state: "ok", detached: true };
  const repo = { path, common_dir: `${path}/.git`, entries: [] };
  const detail = {
    ...stashes[0],
    head_parent: head,
    index_parent: "d".repeat(40),
    untracked_parent: null,
    tracked: { files: [{ path: savedFile }], command: null },
    untracked: { files: [], command: null },
  };
  const { exports, mount, repos } = explorer(
    async (input) => Response.json(input.startsWith("/api/repo/stashes?") ? { stashes } : detail),
  );
  repos.set(path, repo);
  repos.set(matchingPath, { ...repo, path: matchingPath, head, entries: [{ path: savedFile, xy: ".M" }] });
  const view = mount(exports.default, { path, projectWorktrees: [worktree] });
  const button = (label) => (node) => node.type === "button" && node.props.children === label;
  view.get(button("一覧を更新")).props.onClick();
  await setImmediate();
  view.get(button("調べる")).props.onClick({ currentTarget: null });
  view.render();
  const cleanup = view.effects[5]();
  await setImmediate();

  const matches = view.get((node) => node.type.name === "StashHeadWorktrees");
  const rows = mount(matches.type, matches.props);
  rows.get((node) => node.type === "details").props.onToggle({ currentTarget: { open: true } });
  assert.equal(view.get((node) => node.type === "select" && node.props.value === matchingPath), undefined);
  rows.get(button("適用先に指定")).props.onClick();
  assert.ok(view.get((node) => node.type === "select" && node.props.value === matchingPath));
  const overlap = view.get((node) => node.type === "section" && node.props["aria-labelledby"] === "stash-worktree-overlap-title");
  assert.ok(find(overlap, (node) => node.type === "code" && node.props.children === savedFile));
  cleanup();
});

test("committed-path comparison includes a path that was untracked when the stash was saved", async () => {
  const trackedFile = "committed.txt";
  const untrackedFile = "created-after-stash.txt";
  const requests = [];
  const { exports, mount } = explorer(async (input) => {
    assert.match(input, /\/api\/repo\/compare-files\?/);
    requests.push(input);
    return Response.json({ files: [{ path: trackedFile }, { path: untrackedFile }] });
  });
  const result = mount(exports.StashCommittedPathResult, {
    path,
    base: "b".repeat(40),
    head: "c".repeat(40),
    tracked: [{ path: trackedFile }],
    untracked: [{ path: untrackedFile }],
  });
  result.render();
  const cleanup = result.effects[0]();
  await setImmediate();
  const trackedPaths = result.get((node) => node.type.name === "StashPathList" && node.props.label.includes("追跡ファイル"));
  const untrackedPaths = result.get((node) => node.type.name === "StashPathList" && node.props.label.includes("未追跡"));
  assert.ok(trackedPaths.props.paths.includes(trackedFile));
  assert.ok(untrackedPaths.props.paths.includes(untrackedFile));
  assert.equal(requests.length, 1);
  cleanup();
});

test("stash pair comparison can retry the same two stashes after a fetch failure", async () => {
  const baseHash = stashes[0].hash;
  const targetHash = stashes[1].hash;
  const detail = (hash) => ({
    hash,
    head_parent: "c".repeat(40),
    untracked_parent: null,
    untracked: { files: [] },
  });
  const requests = [];
  const { exports, mount } = explorer(async (input) => {
    assert.match(input, /\/api\/repo\/stash\?/);
    const hash = new URL(input, "http://localhost").searchParams.get("hash");
    requests.push(hash);
    if (requests.length === 2) throw new Error("一時的な取得失敗");
    return Response.json(detail(hash));
  });
  const comparisonView = mount(exports.StashComparisonResult, { path, baseHash, targetHash });
  comparisonView.render();
  comparisonView.effects[0]();
  await setImmediate();
  const retry = comparisonView.get((node) => node.type === "button" && node.props.children === "この2件を再取得");
  assert.ok(retry);
  retry.props.onClick();
  comparisonView.render();
  comparisonView.effects.at(-1)();
  await setImmediate();
  assert.equal(comparisonView.get((node) => node.props.role === "alert"), undefined);
  assert.deepEqual(requests, [baseHash, targetHash, baseHash, targetHash]);
  const comparison = comparisonView.get((node) => node.props.laneComparison !== undefined);
  assert.deepEqual(comparison.props.laneComparison.base, baseHash);
  assert.deepEqual(comparison.props.laneComparison.target, targetHash);
});

test("a shared stash URL selects only the exact inventory hash", async () => {
  for (const hash of [stashes[1].hash, stashes[1].hash.slice(0, 10), "f".repeat(40)]) {
    const location = new URL(stashTools.stashShareUrl("http://localhost", path, hash));
    assert.equal(location.searchParams.get("path"), path);
    const { exports, mount } = explorer(async () => Response.json({ stashes }), location);
    const view = mount(exports.default, { path, projectWorktrees: [] });
    view.render();
    view.effects[0]();
    assert.equal(view.render().props.open, true);
    view.get((node) => node.type === "button" && node.props.children === "一覧を更新").props.onClick();
    await setImmediate();
    view.render();
    view.effects[1]();
    if (hash === stashes[1].hash) {
      assert.equal(view.get((node) => node.props.id === "stash-explorer-detail-title").props.children, stashes[1].subject);
      assert.equal(view.get((node) => node.props.label === "選択したstashの共有URLをコピー").props.value, location.href);
    } else {
      assert.equal(view.get((node) => node.props.id === "stash-explorer-detail-title"), undefined);
      assert.match(view.get((node) => node.props.role === "alert").props.children[0], /stashが一覧に見つかりません/);
    }
  }
});
