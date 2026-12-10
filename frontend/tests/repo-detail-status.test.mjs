import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { Children, createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const source = new URL("../app/repo-detail.tsx", import.meta.url);
const compiled = ts.transpileModule(readFileSync(source, "utf8") + "\nexport { StatusPane };", {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const requireApp = createRequire(source);

function loadComponents({ hooks, fetch } = {}) {
  const module = { exports: {} };
  new Function("require", "exports", "fetch", compiled.outputText)((id) => {
    if (id === "react" && hooks) return hooks;
    if (id === "./conflict-inspector") {
      return { default: ({ path }) => createElement("div", { "data-conflict-repo": path }) };
    }
    if (id === "./status") return { codeColor: () => undefined, stateBadges: () => [] };
    if (id === "./git-state-facts") return { OperationFacts: () => null };
    if (id === "./graph-view") return { GraphView: () => null };
    if (id.startsWith("./") && !id.endsWith(".mjs")) return { default: () => null };
    return requireApp(id);
  }, module.exports, fetch);
  return module.exports;
}

function interactiveRender(component, fetch) {
  const state = [];
  const effects = [];
  let stateIndex;
  let effectIndex;
  let pendingEffects;
  const components = loadComponents({ fetch, hooks: {
    useState(initial) {
      const index = stateIndex++;
      if (!(index in state)) state[index] = typeof initial === "function" ? initial() : initial;
      return [state[index], (next) => {
        state[index] = typeof next === "function" ? next(state[index]) : next;
      }];
    },
    useRef: (current) => ({ current }),
    useMemo: (compute) => compute(),
    useEffect(effect, deps) {
      const index = effectIndex++;
      const previous = effects[index];
      if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return;
      pendingEffects.push(() => {
        previous?.cleanup?.();
        effects[index] = { deps, cleanup: effect() };
      });
    },
  } });
  return (props) => {
    stateIndex = 0;
    effectIndex = 0;
    pendingEffects = [];
    const tree = components[component](props);
    pendingEffects.forEach((run) => run());
    return tree;
  };
}

function findElement(tree, predicate) {
  if (!isValidElement(tree)) return undefined;
  if (predicate(tree)) return tree;
  return Children.toArray(tree.props.children).map((child) => findElement(child, predicate)).find(Boolean);
}

test("Git detail exposes the conflict inspector for the selected worktree only when status confirms a conflict", () => {
  const { default: RepoDetail } = loadComponents();
  const repo = { path: "/linked", common_dir: "/main", entries: [{ xy: "UU", path: "file", original_path: null }] };
  const render = (repo) => renderToStaticMarkup(createElement(RepoDetail, { repo, activeTab: "status" }));
  assert.match(render(repo), /data-conflict-repo="\/linked"/);
  assert.doesNotMatch(render({ ...repo, entries: [] }), /data-conflict-repo/);
  assert.doesNotMatch(render({ ...repo, error: "git status を実行できませんでした" }), /data-conflict-repo/);
});

test("status refresh keeps the selected directory and extension when their last entry disappears", () => {
  const render = interactiveRender("StatusPane");
  const entry = (path) => ({ xy: ".M", path, original_path: null });
  const remaining = entry("lib/app.ts");
  const repo = { path: "/linked", entries: [entry("src/app.tsx"), remaining] };
  const field = (tree, name) => findElement(tree, (node) => node.props["aria-label"] === `変更項目を${name}で絞り込み`);
  field(render({ repo }), "ディレクトリ").props.onChange({ target: { value: "src" } });
  field(render({ repo }), "拡張子").props.onChange({ target: { value: ".tsx" } });

  const refreshedRepo = { ...repo, entries: [remaining] };
  const refreshed = render({ repo: refreshedRepo });
  const markup = renderToStaticMarkup(refreshed);
  assert.match(markup, /<option value="src" selected="">src（現在0件）<\/option>/);
  assert.match(markup, /<option value="\.tsx" selected="">\.tsx（現在0件）<\/option>/);
  assert.match(markup, /0 \/ 1 変更項目/);
  field(refreshed, "ディレクトリ").props.onChange({ target: { value: "/" } });
  field(refreshed, "拡張子").props.onChange({ target: { value: "all" } });
  assert.match(renderToStaticMarkup(render({ repo: refreshedRepo })), /1 \/ 1 変更項目/);
});

test("bulk stage selection adds only visible eligible rows and preserves hidden selections", () => {
  const renderPane = interactiveRender("StatusPane");
  const entries = [
    ["src/app.ts", ".M"], ["src/new.ts", "??"], ["src/cache/", "??"],
    ["lib/selected.ts", ".M"], ["lib/unselected.ts", ".M"],
  ].map(([path, xy]) => ({ xy, path, original_path: null }));
  const render = () => renderPane({ repo: { path: "/linked", entries } });
  const search = () => findElement(render(), (node) => node.props.type === "search");
  findElement(render(), (node) => node.props["aria-label"] === "lib/selected.ts をステージ対象に選択")
    .props.onChange({ currentTarget: { checked: true } });
  search().props.onChange({ target: { value: "src/" } });
  findElement(render(), (node) => node.props.children === "表示中のステージ対象をすべて選択").props.onClick();

  const command = (label) => findElement(render(), (node) => node.props.label === label).props.value;
  const expectedPaths = "':(literal)src/app.ts' ':(literal)src/new.ts'";
  assert.match(renderToStaticMarkup(render()), /表示中の選択 2 件/);
  assert.equal(command("ステージするコマンドをコピー"), `git -C '/linked' add -- ${expectedPaths}`);
  assert.equal(command("ステージの dry-run コマンドをコピー"), `git -C '/linked' add --dry-run -- ${expectedPaths}`);
  search().props.onChange({ target: { value: "" } });
  assert.equal(command("ステージするコマンドをコピー"),
    `git -C '/linked' add -- ':(literal)lib/selected.ts' ${expectedPaths}`);
});

test("空表示から絞り込みを解除すると変更項目が戻り、検索欄にフォーカスする", () => {
  const renderPane = interactiveRender("StatusPane");
  const repo = { path: "/linked", entries: [{ xy: "??", path: "backend/uv.lock", original_path: null }] };
  const render = () => renderPane({ repo });
  const staged = findElement(render(), (node) => node.type === "button" && node.props.children[0] === "ステージ済み");
  staged.props.onClick();

  const filtered = render();
  assert.match(renderToStaticMarkup(filtered), /0 \/ 1 変更項目/);
  const search = findElement(filtered, (node) => node.props["aria-label"] === "変更項目を検索");
  let focusCalls = 0;
  search.ref.current = { focus: () => { focusCalls++; } };
  const empty = findElement(filtered, (node) => node.props.className === "status-file-empty");
  findElement(empty, (node) => node.props.children === "絞り込みを解除").props.onClick();

  assert.equal(focusCalls, 1);
  assert.match(renderToStaticMarkup(render()), /1 \/ 1 変更項目/);
});

test("絞り込みで未ステージ差分コマンドが消えても差分表示の範囲は全体のまま", () => {
  const renderPane = interactiveRender("StatusPane");
  const entries = ["first.html", "second.html"].map((path) => ({ xy: ".M", path, original_path: null }));
  const render = () => renderPane({ repo: { path: "/linked", entries } });
  const command = (tree) => findElement(tree, (node) => node.props.label === "未ステージの差分コマンドをコピー");
  const all = render();
  assert.match(command(all).props.value, /first\.html.*second\.html/);
  findElement(all, (node) => node.type === "button" && node.props.children[0] === "ステージ済み").props.onClick();

  const filtered = render();
  const markup = renderToStaticMarkup(filtered);
  assert.match(markup, /0 \/ 2 変更項目/);
  assert.match(markup, /現在の絞り込みに、未ステージ差分コマンドの対象はありません。/);
  assert.equal(command(filtered), undefined);
  assert.ok(findElement(filtered, (node) => node.props.path === "/linked" && node.props.stage === "unstaged" && node.props.file === null));
});

test("未ステージのファイルだけに絞るとステージ済み差分コマンドの対象外を案内する", () => {
  const renderPane = interactiveRender("StatusPane");
  const repo = { path: "/linked", entries: [
    { xy: "M.", path: "staged.txt", original_path: null },
    { xy: ".M", path: "unstaged.txt", original_path: null },
  ] };
  const render = () => renderPane({ repo });
  const command = (tree) => findElement(tree, (node) => node.props.label === "ステージ済みの差分コマンドをコピー");
  const search = (tree) => findElement(tree, (node) => node.props["aria-label"] === "変更項目を検索");
  const all = render();
  assert.ok(command(all));
  search(all).props.onChange({ target: { value: "unstaged.txt" } });

  const filtered = render();
  assert.equal(command(filtered), undefined);
  assert.match(renderToStaticMarkup(filtered), /現在の絞り込みに、ステージ済み差分コマンドの対象はありません。/);
  search(filtered).props.onChange({ target: { value: "" } });
  assert.equal(command(render()).props.value, command(all).props.value);
});

test("changing --all after loading more requests the graph once at 200 rows", async () => {
  const requests = [];
  const renderDetail = interactiveRender("default", async (request) => {
    const url = new URL(request, "http://gitdash.test");
    assert.equal(url.pathname, "/api/repo/graph");
    const limit = url.searchParams.get("limit");
    requests.push([url.searchParams.get("all"), limit]);
    return { ok: true, json: async () => ({
      rows: Array.from({ length: Number(limit) }, (_, i) => ({ hash: String(i) })),
      branch_heads: [], truncated: true,
    }) };
  });
  const repo = { path: "/linked", common_dir: "/main" };
  const render = () => renderDetail({ repo, activeTab: "graph" });
  render();
  await setImmediate();
  findElement(render(), (node) => node.type === "button" && node.props.children[0] === "さらに表示（+").props.onClick();
  render();
  await setImmediate();
  assert.deepEqual(requests, [["false", "200"], ["false", "400"]]);

  findElement(render(), (node) => node.props.type === "checkbox").props.onChange({ target: { checked: true } });
  render();
  await setImmediate();
  render();
  assert.deepEqual(requests.slice(2), [["true", "200"]]);
});

test("refreshing the graph clears the selected commit only when it is missing from the response", async () => {
  const head = { hash: "head", is_head: true };
  const side = { hash: "side", is_head: false };
  const renderDetail = interactiveRender("default", async (request) => {
    const url = new URL(request, "http://gitdash.test");
    const rows = url.searchParams.get("all") === "true" ? [side, head] : [head];
    return { ok: true, json: async () => ({ rows, branch_heads: [], truncated: false }) };
  });
  const repo = { path: "/linked", common_dir: "/main" };
  const render = () => renderDetail({ repo, activeTab: "graph" });
  const toggleAll = async (checked) => {
    findElement(render(), (node) => node.props.type === "checkbox").props.onChange({ target: { checked } });
    render();
    await setImmediate();
  };
  const graph = () => findElement(render(), (node) => node.props.selectedHash !== undefined);
  const commitPane = () => findElement(render(), (node) => node.type.name === "CommitPane");

  await toggleAll(true);
  graph().props.onSelect({ hash: side.hash, fromArrow: false });
  assert.equal(commitPane().props.hash, side.hash);
  await toggleAll(false);
  assert.equal(graph().props.selectedHash, null);
  assert.equal(commitPane(), undefined);

  await toggleAll(true);
  graph().props.onSelect({ hash: head.hash, fromArrow: true });
  await toggleAll(false);
  assert.equal(graph().props.selectedHash, head.hash);
  assert.equal(commitPane().props.hash, head.hash);
  assert.equal(commitPane().props.fromArrow, true);
});

test("絞り込みなしで対象がない差分コマンドは絞り込みを理由にしない", () => {
  const renderPane = interactiveRender("StatusPane");
  const repo = { path: "/linked", entries: [{ xy: ".M", path: "unstaged.txt", original_path: null }] };
  const markup = renderToStaticMarkup(renderPane({ repo }));
  assert.match(markup, /ステージ済みの差分はありません。/);
  assert.doesNotMatch(markup, /現在の絞り込みに、ステージ済み/);
});
