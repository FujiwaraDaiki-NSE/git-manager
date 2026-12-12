import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import React from "react";
import ts from "typescript";
import * as stashTools from "../app/stash-explorer-tools.mjs";

const source = new URL("../app/stash-explorer.tsx", import.meta.url);
const require = createRequire(source);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8") + "\nexport { StashStagePathResult };", {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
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
    "./repo-stream": { useRepoStream: () => ({ repos: new Map(), reposLoading: false }) },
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
  return { exports, mount };
}

test("opening a saved-path result after a list row returns focus to that result", async () => {
  const requests = [];
  const { exports, mount } = explorer(async (input, options) => {
    const url = new URL(input, "http://localhost");
    if (url.pathname === "/api/repo/stashes") return Response.json({ stashes });
    requests.push([url.pathname, options.method, JSON.parse(options.body)]);
    return Response.json({ matches: [stashes[1].hash], missing: [], unavailable: [] });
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
    return request.file === "../README.md"
      ? Response.json({ detail: message }, { status: 422 })
      : Response.json({ matches: [stashes[0].hash], missing: [], unavailable: [] });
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
  assert.deepEqual(requests, ["../README.md", "README.md"].map((file) => ({ path, file, hashes: [stashes[0].hash] })));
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
