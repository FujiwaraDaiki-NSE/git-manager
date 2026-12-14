import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as branchRelation from "../app/branch-relation.mjs";
import * as graphAncestry from "../app/graph-ancestry.mjs";
import * as investigationPresets from "../app/investigation-presets-tools.mjs";
import * as reflogTools from "../app/reflog-explorer-tools.mjs";
import * as reflogInvestigation from "../app/reflog-investigation-tools.mjs";
import * as tagTools from "../app/tag-explorer-tools.mjs";
import * as tagInvestigation from "../app/tag-investigation-tools.mjs";

function componentHarness(filename, dependencies, fetch, window) {
  const source = new URL(`../app/${filename}`, import.meta.url);
  const require = createRequire(source);
  const compiled = ts.transpileModule(readFileSync(source, "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  const state = [];
  let cursor = 0;
  const hooks = {
    Fragment: React.Fragment,
    useId: () => "test",
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], (value) => { state[index] = typeof value === "function" ? value(state[index]) : value; }];
    },
    useEffect() {},
    useMemo: (compute) => compute(),
    useCallback: (callback) => callback,
    useRef(current) {
      const index = cursor++;
      if (!(index in state)) state[index] = { current };
      return state[index];
    },
  };
  new Function("require", "exports", "fetch", "window", compiled.outputText)((id) => {
    if (id === "react") return hooks;
    if (id === "./graph-ancestry.mjs") return graphAncestry;
    if (id === "./investigation-presets-tools.mjs") return investigationPresets;
    if (filename === "worktree-explorer.tsx" && id === "./repo-detail") {
      return dependencies[id] ?? { CommitPane: () => null };
    }
    if (id.endsWith(".css")) return {};
    return dependencies[id] ?? require(id);
  }, exports, fetch, window);
  return (props) => {
    cursor = 0;
    return exports.default(props);
  };
}

function findNode(tree, predicate) {
  let found;
  function visit(node) {
    if (found || !React.isValidElement(node)) return;
    if (predicate(node)) found = node;
    else React.Children.forEach(node.props.children, visit);
  }
  visit(tree);
  return found;
}

test("worktree row actions share the HEAD comparison selection across filters", () => {
  const worktree = (path, branch, head) => ({ path, branch, head, state: "ok", is_main: branch === "main" });
  const main = worktree("/repo", "main", "a".repeat(40));
  const feature = worktree("/worktrees/feature", "feature", "b".repeat(40));
  const unborn = worktree("/worktrees/unborn", "unborn", "0".repeat(40));
  const window = { location: { href: "http://localhost/project?path=%2Frepo&tab=info&range=30d" } };
  const explorer = componentHarness("worktree-explorer.tsx", { "./copy-button": { default: () => null } }, undefined, window);
  const project = { name: "repo", main_path: main.path, lanes: [], worktrees: [main, feature, unborn] };
  const render = () => explorer({ project });
  const action = (row, label) => {
    const card = findNode(render(), (node) => node.type === "article" && node.key === row.path);
    return findNode(card, (node) => node.type === "button" && node.props.children === label);
  };
  const compare = () => {
    const view = findNode(render(), (node) => node.type.name === "WorktreeHeadComparison");
    return view.type(view.props);
  };
  const compareAction = () => findNode(compare(), (node) => node.props.children === "HEADの差分を開く");
  const dropdown = (label) => {
    const field = findNode(compare(), (node) => node.type === "label" && node.props.children[0] === label);
    return findNode(field, (node) => node.type === "select");
  };

  assert.equal(action(unborn, "比較元にする").props.disabled, true);
  assert.equal(action(unborn, "比較先にする").props.disabled, true);
  action(feature, "比較元にする").props.onClick();
  assert.equal(action(feature, "比較元にする").props["aria-pressed"], true);
  assert.equal(dropdown("比較元").props.value, feature.path);
  assert.equal(compareAction().props.disabled, true);

  findNode(render(), (node) => node.props.type === "search").props.onChange({ target: { value: "main" } });
  assert.equal(action(feature, "比較元にする"), undefined);
  action(main, "比較先にする").props.onClick();
  assert.equal(dropdown("比較先").props.value, main.path);
  const url = new URL(compareAction().props.href, window.location.href);
  assert.equal(url.hash, "#commit-compare");
  assert.deepEqual(investigationPresets.parseInvestigationUrl(url.search).values, {
    base: feature.head, target: main.head, mode: "direct",
  });

  dropdown("比較元").props.onChange({ target: { value: main.path } });
  assert.equal(action(main, "比較元にする").props["aria-pressed"], true);
  assert.equal(compareAction().props.disabled, true);
});

test("worktree cards offer the exact branch name for copying only on named branches", () => {
  const CopyButton = () => null;
  const explorer = componentHarness("worktree-explorer.tsx", { "./copy-button": { default: CopyButton } });
  const worktrees = [
    { path: "/repo/named", branch: "feature/topic", detached: false },
    { path: "/repo/detached", branch: null, detached: true },
    { path: "/repo/unknown", branch: null, detached: false },
    { path: "/repo/empty", branch: "", detached: false },
  ];
  const view = explorer({ project: { name: "repo", main_path: "/repo", lanes: [], worktrees } });
  const copy = ({ path }) => {
    const card = findNode(view, (node) => node.type === "article" && node.key === path);
    assert.ok(card);
    return findNode(card, (node) => node.type === CopyButton && node.props.label === "ブランチ名をコピー");
  };

  assert.equal(copy(worktrees[0])?.props.value, "feature/topic");
  for (const row of worktrees.slice(1)) assert.equal(copy(row), undefined);
});

test("clearing worktree filters with the keyboard returns focus to the search field", () => {
  const explorer = componentHarness("worktree-explorer.tsx", { "./copy-button": { default: () => null } });
  const project = { name: "repo", main_path: "/repo", lanes: [], worktrees: [] };
  const search = () => findNode(explorer({ project }), (node) => node.props.type === "search");
  const clear = () => findNode(explorer({ project }), (node) => node.props.children === "絞り込みを解除");
  let focusCount = 0;
  search().ref.current = { focus: () => { focusCount++; } };

  search().props.onChange({ target: { value: "main" } });
  clear().props.onClick({ detail: 0 });

  assert.equal(search().props.value, "");
  assert.equal(clear(), undefined);
  assert.equal(focusCount, 1);
});

test("worktree only mounts commit detail for the selected unpushed SHA", () => {
  const CommitPane = () => null;
  const explorer = componentHarness("worktree-explorer.tsx", {
    "./copy-button": { default: () => null },
    "./repo-detail": { CommitPane },
  });
  const path = "/worktrees/feature";
  const hashes = ["a".repeat(40), "b".repeat(40)];
  const project = {
    name: "repo", main_path: "/repo",
    worktrees: [{ path, branch: "feature", state: "ok" }],
    lanes: [{ path, branch: "feature", upstream: "origin/feature", unpushed_commits: hashes }],
  };
  const list = () => {
    const node = findNode(explorer({ project }), (element) => element.type.name === "WorktreeUnpushedCommits");
    return node.type(node.props);
  };
  const pane = (tree) => findNode(tree, (element) => element.type === CommitPane);
  assert.equal(pane(list()), undefined);
  list().props.onToggle({ currentTarget: { open: true } });
  assert.equal(pane(list()), undefined);

  const row = findNode(list(), (element) => element.type === "li" && element.key === hashes[1]);
  findNode(row, (element) => element.props.children === "変更を見る").props.onClick();
  assert.deepEqual(pane(list()).props, { repoPath: project.main_path, hash: hashes[1], fromArrow: false, onCopy: null });
});

test("graph marks the visible first-parent history in place and extends it when more rows arrive", () => {
  const graphView = componentHarness("graph-view.tsx", { "./branch-relation.mjs": branchRelation });
  const row = (hash, parents, is_head = false) => ({
    hash, parents, is_head, short: hash, subject: hash, refs: [], lane: 0,
    through: [], in_lanes: [], out_lanes: [], is_merge: parents.length > 1,
  });
  const rows = [row("side", []), row("head", ["first", "side"], true), row("first", ["root"])];
  const render = (visible) => graphView({ rows: visible, maxLane: 1, virtualNode: { lane: 1, label: "未コミット" } });
  const marked = (html) => Array.from(html.matchAll(/class="[^"]*graph-row-first-parent[^"]*" id="graph-row-([^"]+)"/g), (match) => match[1]);
  assert.deepEqual(marked(renderToStaticMarkup(render(rows))), []);

  const toggle = findNode(render(rows), (node) => node.type === "input");
  toggle.props.onChange({ target: { checked: true } });
  const limited = renderToStaticMarkup(render(rows));
  assert.deepEqual(marked(limited), ["head", "first"]);
  assert.match(limited, /2件（取得範囲の端）/);
  assert.deepEqual(Array.from(limited.matchAll(/id="graph-row-([^"]+)"/g), (match) => match[1]), ["virtual", "side", "head", "first"]);

  const expanded = renderToStaticMarkup(render([...rows, row("root", [])]));
  assert.deepEqual(marked(expanded), ["head", "first", "root"]);
  assert.doesNotMatch(expanded, /取得範囲の端/);
  assert.match(renderToStaticMarkup(render([rows[0]])), /取得範囲にHEADがありません/);
});

test("graph pins the selected endpoint and compares the first two parents in the selected repository", () => {
  const graph = componentHarness("graph-view.tsx", { "./branch-relation.mjs": branchRelation });
  const repoPath = "/worktrees/feature & review";
  const row = (hash, parents, lane, in_lanes, through, out_lanes) => ({
    hash, short: hash.slice(0, 7), subject: hash, refs: [], is_merge: parents.length > 1,
    parents, lane, in_lanes, through, out_lanes,
  });
  const base = "b".repeat(40);
  const side = "c".repeat(40);
  const merge = row("d".repeat(40), [base, side], 0, [], [], [0, 1]);
  const baseRow = row(base, [], 0, [0], [1], []);
  const render = (selectedHash, rows = [merge, baseRow], path = repoPath) =>
    graph({ rows, maxLane: 1, selectedHash, repoPath: path, onSelect() {} });
  const start = findNode(render(base), (node) => node.type === "button" && node.props.children === "選択中のコミットを祖先経路の起点にする");
  start.props.onClick();
  const tree = render(merge.hash);
  const markup = renderToStaticMarkup(tree);
  assert.match(markup, /この経路を確認。ほかの経路は取得範囲外の可能性あり/);
  assert.equal((markup.match(/graph-node-ancestry/g) ?? []).length, 2);
  assert.doesNotMatch(markup, /取得範囲では確認できず/);
  assert.match(markup, /graph-row-ancestry-start/);
  assert.match(renderToStaticMarkup(render(merge.hash, [{ ...merge, parents: [side], is_merge: false }, baseRow])), /取得範囲では確認できず/);
  for (const [label, target] of [["親同士を比較", side], ["第1親 → マージ結果", merge.hash]]) {
    const link = findNode(tree, (node) => node.props.children === label);
    const url = new URL(link.props.href, "http://localhost");
    assert.equal(url.pathname, "/project");
    assert.equal(url.hash, "#commit-compare");
    assert.equal(url.searchParams.get("path"), repoPath);
    assert.equal(url.searchParams.get("tab"), "info");
    assert.deepEqual(investigationPresets.parseInvestigationUrl(url.search).values, { base, target, mode: "direct" });
  }

  const missingParent = render(merge.hash, [{ ...merge, parents: [base], out_lanes: [0] }, baseRow]);
  assert.match(renderToStaticMarkup(missingParent), /第2親 <code>未取得<\/code>/);
  assert.equal(findNode(missingParent, (node) => node.props.children === "親同士を比較"), undefined);
  assert.match(renderToStaticMarkup(render(merge.hash, [merge, baseRow], null)), /リポジトリのパス未取得/);
});

test("graph navigates to loaded children and HEAD, and explains when HEAD is outside the loaded rows", (t) => {
  const graphView = componentHarness("graph-view.tsx", { "./branch-relation.mjs": branchRelation });
  const row = (hash, short, subject, parents) => ({
    hash, short, subject, parents, refs: [], lane: 0,
    through: [], in_lanes: [], out_lanes: [], is_merge: parents.length > 1,
  });
  const parent = row("parent-full", "parent", "Root commit", []);
  const first = row("first-full", "first", "Change on first branch", [parent.hash]);
  const merge = { ...row("merge-full", "merge", "Merge another branch", ["outside", parent.hash]), is_head: true };
  const unrelated = row("other-full", "other", "Unrelated commit", ["outside"]);
  const rows = [first, merge, unrelated, parent];
  const selected = [];
  const focused = [];
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    getElementById: (id) => ({ focus: () => focused.push(id) }),
  } });
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else delete globalThis.document;
  });

  const render = (selectedHash, visible = rows) => graphView({ rows: visible, maxLane: 0, selectedHash, onSelect: (selection) => selected.push(selection) });
  const childGroup = (hash) => findNode(render(hash), (node) => node.props["aria-label"] === "子コミットへ移動");
  const buttons = React.Children.toArray(childGroup(parent.hash).props.children);
  assert.deepEqual(buttons.map((button) => button.props.children.join("")), [
    "子（first）Change on first branch へ移動",
    "子（merge）Merge another branch へ移動",
  ]);
  for (const button of buttons) button.props.onClick();
  assert.deepEqual(selected, [first, merge].map(({ hash }) => ({ hash, fromArrow: false })));
  assert.deepEqual(focused, [`graph-row-${first.hash}`, `graph-row-${merge.hash}`]);
  assert.match(renderToStaticMarkup(childGroup(first.hash)), /取得範囲内に子コミットはありません/);

  const rowElement = (item) => {
    const row = findNode(render(first.hash), (node) => node.props.item === item);
    return row.type(row.props);
  };
  rowElement(first).props.onKeyDown({ key: "ArrowDown", preventDefault() {} });
  rowElement(merge).props.onKeyDown({ key: "Enter", preventDefault() {} });
  rowElement(merge).props.onKeyDown({ key: " ", preventDefault() {} });
  assert.deepEqual(selected.slice(2), [true, false, false].map((fromArrow) => ({ hash: merge.hash, fromArrow })));

  const button = (tree, label) => findNode(tree, (node) => node.type === "button" && node.props.children === label);
  const jump = button(render(parent.hash), "HEADへ移動");
  assert.equal(jump.props.disabled, false);
  jump.props.onClick();
  assert.deepEqual(selected.at(-1), { hash: merge.hash, fromArrow: false });
  assert.equal(focused.at(-1), `graph-row-${merge.hash}`);
  rowElement(unrelated).props.onClick();
  assert.deepEqual(selected.at(-1), { hash: unrelated.hash, fromArrow: false });
  button(render(unrelated.hash), "直前のジャンプ元へ戻る").props.onClick();
  assert.deepEqual(selected.at(-1), { hash: parent.hash, fromArrow: false });
  assert.equal(focused.at(-1), `graph-row-${parent.hash}`);

  const withoutHead = render(parent.hash, [first, parent]);
  const disabledJump = button(withoutHead, "HEADへ移動");
  assert.equal(disabledJump.props.disabled, true);
  const reason = findNode(withoutHead, (node) => node.props.id === disabledJump.props["aria-describedby"]);
  assert.equal(reason.props.children, "取得範囲にHEADがありません");
});

test("graph jumps by SHA prefix, subject, ref, or author", (t) => {
  const graphView = componentHarness("graph-view.tsx", { "./branch-relation.mjs": branchRelation });
  const row = (hash) => ({
    hash, short: hash.slice(0, 7), subject: hash, author: "Other author", parents: [], refs: [], lane: 0,
    through: [], in_lanes: [], out_lanes: [], is_merge: false,
  });
  const rows = [row("c154700" + "a".repeat(33)), row("c156911" + "b".repeat(33))];
  const selected = [];
  const focused = [];
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    getElementById: (id) => ({ focus: () => focused.push(id) }),
  } });
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
    else delete globalThis.document;
  });
  const render = () => graphView({ rows, maxLane: 0, onSelect: ({ hash }) => selected.push(hash) });
  const search = (value) => {
    findNode(render(), (node) => node.props.type === "search").props.onChange({ target: { value } });
    findNode(render(), (node) => node.type === "form").props.onSubmit({ preventDefault() {} });
  };

  search(" C154700 ");
  assert.deepEqual(selected, [rows[0].hash]);
  search("c15");
  const choices = findNode(render(), (node) => node.props["aria-label"] === "SHAの移動先候補");
  assert.equal(choices.props.children.length, 2);
  assert.deepEqual(selected, [rows[0].hash]);
  choices.props.children[1].props.children.props.onClick();
  assert.deepEqual(selected, rows.map((item) => item.hash));
  assert.deepEqual(focused, rows.map((item) => `graph-row-${item.hash}`));

  search("e1fc8b8");
  assert.match(renderToStaticMarkup(render()), /現在の取得範囲（2件）にありません/);
  assert.equal(selected.length, 2);

  const refName = "origin/feat/plant-level-model-p10-finish";
  rows[1].refs = [{ name: refName, kind: "remote" }, { name: "other-ref", kind: "tag" }];
  rows[0].author = "Satohi Miyazaki";
  const textSearch = () => findNode(render(), (node) => node.type === "form" && node.props.children[0].props.children[0] === "件名・参照名・作成者");
  const submitText = (value) => {
    findNode(textSearch(), (node) => node.props.type === "search").props.onChange({ target: { value } });
    textSearch().props.onSubmit({ preventDefault() {} });
  };
  const textChoices = () => findNode(render(), (node) => node.props["aria-label"] === "件名・参照名・作成者の移動先候補");
  submitText(rows[0].short);
  assert.match(renderToStaticMarkup(textChoices()), new RegExp(rows[0].short));

  submitText(` ${refName.toUpperCase()} `);
  const candidates = textChoices();
  assert.equal(candidates.props.children.length, 1);
  assert.match(renderToStaticMarkup(candidates), new RegExp(refName));
  assert.doesNotMatch(renderToStaticMarkup(candidates), /other-ref/);
  candidates.props.children[0].props.children.props.onClick();
  assert.equal(selected.at(-1), rows[1].hash);
  assert.equal(focused.at(-1), `graph-row-${rows[1].hash}`);

  submitText(" SATOHI MIYAZAKI ");
  const authorCandidates = textChoices();
  assert.equal(authorCandidates.props.children.length, 1);
  assert.match(renderToStaticMarkup(authorCandidates), /Satohi Miyazaki/u);
  authorCandidates.props.children[0].props.children.props.onClick();
  assert.equal(selected.at(-1), rows[0].hash);
  assert.equal(focused.at(-1), `graph-row-${rows[0].hash}`);
});

test("reflog comparison uses the explicitly chosen rows across filters and clears on ref change", async () => {
  const path = "/repos/gitdash";
  const current = new URL("http://localhost/project?tab=info&range=30d&home=%2F%3Fq%3Dgit&investigation=compare&investigationBase=old#reflog");
  current.searchParams.set("path", path);
  const base = { hash: "a".repeat(40), selector: "HEAD@{1}", message: "commit: change", actor: null, date: null };
  const target = { ...base, hash: "b".repeat(40), selector: "HEAD@{0}", message: "reset: moving to HEAD~1" };
  const reflogExplorer = componentHarness("reflog-explorer.tsx", {
    "./commit-files": { default: () => null },
    "./commit-containment": { default: () => null },
    "./copy-button": { default: () => null },
    "./patch-view": { default: () => null },
    "./reflog-explorer-tools.mjs": reflogTools,
    "./reflog-investigation-tools.mjs": reflogInvestigation,
  }, async () => ({ ok: true, json: async () => ({ ref: "HEAD", records: [target, base], available: true, unavailable_reason: null, truncated: true }) }), { location: current });
  const find = (predicate) => findNode(reflogExplorer({ path }), predicate);
  const change = (label, value) => find((node) => node.props["aria-label"] === label).props.onChange({ target: { value } });
  const button = (label) => find((node) => node.type === "button" && node.props.children === label);
  const link = () => find((node) => node.type === "a" && node.props.children === "直接比較を開く");
  const olderLink = () => find((node) => node.type === "a" && node.props.children === "ひとつ前の記録との差分を開く");
  change("reflogを調べるref", "HEAD");
  button("このrefを調査").props.onClick();
  await setImmediate();

  change("reflogを検索", base.hash);
  button("比較元").props.onClick();
  button("操作を表示").props.onClick();
  assert.equal(olderLink(), undefined);
  assert.ok(find((node) => node.type === "p" && node.props.children === "ひとつ前の記録は取得範囲外です。"));
  assert.equal(button("比較先").props.disabled, true);
  assert.equal(link(), undefined);
  change("reflogを検索", target.hash);
  button("カード").props.onClick();
  button("比較先").props.onClick();
  button("操作を表示").props.onClick();
  assert.equal(olderLink().props.href, link().props.href);

  const url = new URL(link().props.href, "http://localhost");
  assert.equal(url.pathname, "/project");
  assert.equal(url.hash, "#commit-compare");
  assert.equal(url.searchParams.get("path"), path);
  assert.equal(url.searchParams.get("tab"), "info");
  assert.equal(url.searchParams.get("range"), "30d");
  assert.equal(url.searchParams.get("home"), "/?q=git");
  assert.deepEqual(investigationPresets.parseInvestigationUrl(url.search).values, {
    base: base.hash, target: target.hash, mode: "direct",
  });
  change("reflogを調べるref", "refs/heads/main");
  assert.equal(link(), undefined);
  assert.equal(olderLink(), undefined);
});

test("tag comparison preserves explicit order across searches and retains unchanged tags independently on refresh", async () => {
  const Compare = () => null;
  const Copy = () => null;
  const old = { name: "v0.6.130", type: "annotated", hash: "a".repeat(40), peeled_hash: "b".repeat(40), peeled_type: "commit" };
  const next = { name: "v0.6.131", type: "lightweight", hash: "c".repeat(40), peeled_hash: "c".repeat(40), peeled_type: "commit" };
  const blob = { ...old, name: "blob", peeled_type: "blob" };
  let tags = [old, next, blob];
  const tagExplorer = componentHarness("tag-explorer.tsx", {
    "./commit-compare": { default: Compare },
    "./commit-containment": { default: () => null },
    "./copy-button": { default: Copy },
    "./tag-explorer-tools.mjs": tagTools,
    "./tag-investigation-tools.mjs": tagInvestigation,
  }, async () => ({ ok: true, json: async () => ({ tags }) }));
  const path = "/repos/thinkplatform lib";
  const render = () => tagExplorer({ path, projectWorktrees: [] });
  const refresh = () => findNode(render(), (node) => node.props.className === "tag-explorer-refresh").props.onClick();
  const select = (tag) => findNode(render(), (node) => node.props["aria-label"] === `${tag.name}の詳細を表示`).props.onClick();
  const compare = () => findNode(render(), (node) => node.type === Compare);
  const copyRangeLog = () => findNode(render(), (node) => node.type === Copy && node.props.label === "タグ間のコミット一覧コマンドをコピー");
  const setBase = (tag) => findNode(render(), (node) => node.props["aria-label"] === `${tag.name} を比較元にする`);

  refresh();
  await setImmediate();
  select(old);
  setBase(old).props.onClick();
  assert.equal(compare(), undefined);
  select(blob);
  assert.equal(setBase(blob), undefined);
  assert.equal(compare(), undefined);
  assert.equal(copyRangeLog(), undefined);

  findNode(render(), (node) => node.props.type === "search").props.onChange({ target: { value: next.name } });
  select(next);
  assert.deepEqual(compare().props.laneComparison, {
    base: old.peeled_hash, target: next.peeled_hash, baseLabel: `${old.name} → ${next.name}`,
    directLabel: "このタグまで比較", supportsMergeBase: false,
  });
  const command = `git -C '${path}' log --oneline ${old.peeled_hash}..${next.peeled_hash}`;
  assert.equal(copyRangeLog().props.value, command);
  assert.ok(findNode(render(), (node) => node.type === "code" && node.props.children === command));

  tags = tags.map((tag) => ({ ...tag }));
  refresh();
  await setImmediate();
  assert.equal(copyRangeLog().props.value, command);

  tags = [old, { ...next, peeled_hash: "d".repeat(40) }, blob];
  refresh();
  await setImmediate();
  assert.equal(compare(), undefined);
  assert.equal(copyRangeLog(), undefined);
  assert.ok(findNode(render(), (node) => node.props.children === "比較元を解除"));
  select(next);
  assert.equal(compare().props.laneComparison.target, tags[1].peeled_hash);

  tags = [{ ...old, hash: "e".repeat(40) }, tags[1], blob];
  refresh();
  await setImmediate();
  assert.equal(compare(), undefined);
  assert.equal(findNode(render(), (node) => node.props.children === "比較元を解除"), undefined);
  assert.ok(setBase(next));
});

test("main worktree HEAD lists all matching commit tags and their selection shows a zero-commit comparison for aliases", async () => {
  const release = { name: "v2", type: "lightweight", hash: "commit-2", peeled_hash: "commit-2", peeled_type: "commit" };
  const alias = { ...release, name: "v2-rc.3", type: "annotated", hash: "tag-object" };
  const previous = { ...release, name: "v1", hash: "commit-1", peeled_hash: "commit-1" };
  const nonCommit = { ...alias, name: "tree", peeled_type: "tree" };
  const tagExplorer = componentHarness("tag-explorer.tsx", {
    "./commit-compare": { default: () => null },
    "./commit-containment": { default: () => null },
    "./copy-button": { default: () => null },
    "./tag-explorer-tools.mjs": tagTools,
    "./tag-investigation-tools.mjs": tagInvestigation,
  }, async () => ({ ok: true, json: async () => ({ tags: [release, alias, previous, nonCommit] }) }));
  const render = () => tagExplorer({ path: "/repo", projectWorktrees: [
    { is_main: false, head: previous.peeled_hash },
    { is_main: true, head: release.peeled_hash },
  ] });
  const find = (predicate) => findNode(render(), predicate);
  const headButton = (name) => findNode(find((node) => node.props.className === "tag-explorer-head"),
    (node) => node.type === "button" && node.props.children === name);

  find((node) => node.props.className === "tag-explorer-refresh").props.onClick();
  await setImmediate();
  assert.equal(headButton(previous.name), undefined);
  assert.equal(headButton(nonCommit.name), undefined);
  headButton(release.name).props.onClick();
  assert.equal(headButton(release.name).props["aria-pressed"], true);
  find((node) => node.props["aria-label"] === `${release.name} を比較元にする`).props.onClick();
  headButton(alias.name).props.onClick();
  assert.equal(headButton(alias.name).props["aria-pressed"], true);
  const zeroMessage = "両タグは同じコミットを指しています。コミット差分は0件です";
  assert.ok(find((node) => node.props.children === zeroMessage));
  find((node) => node.props["aria-label"] === `${previous.name}の詳細を表示`).props.onClick();
  assert.equal(find((node) => node.props.children === zeroMessage), undefined);
  assert.ok(find((node) => node.props.children === "タグ間のコミット一覧"));
});

test("tag representatives expose selectable aliases and timestamps identify their source", async () => {
  const lightweight = {
    name: "release-a", type: "lightweight", hash: "commit", peeled_type: "commit", peeled_hash: "commit",
    creator: "Committer <commit@example.test>", creator_date: "2024-05-01T13:10:22-07:00",
  };
  const annotated = {
    ...lightweight, name: "release-b", type: "annotated", hash: "tag",
    creator: "Tagger <tag@example.test>", creator_date: "2025-03-20T15:48:19-04:00",
  };
  const previous = { ...lightweight, name: "before-release", hash: "before", peeled_hash: "before" };
  const next = { ...lightweight, name: "z-after-release", hash: "after", peeled_hash: "after" };
  const tagExplorer = componentHarness("tag-explorer.tsx", {
    "./commit-compare": { default: () => null },
    "./commit-containment": { default: () => null },
    "./copy-button": { default: () => null },
    "./tag-explorer-tools.mjs": tagTools,
    "./tag-investigation-tools.mjs": tagInvestigation,
  }, async () => ({ ok: true, json: async () => ({ tags: [lightweight, annotated, previous, next] }) }));
  const render = () => tagExplorer({ path: "/repos/example", projectWorktrees: [] });
  const aliasDetails = () => findNode(render(), (node) => node.type === "details" && node.props.className === "tag-explorer-aliases");
  const aliasButton = (tree) => findNode(tree, (node) => node.props["aria-label"] === "release-bの詳細を表示");

  findNode(render(), (node) => node.props.className === "tag-explorer-refresh").props.onClick();
  await setImmediate();
  const expandedRows = renderToStaticMarkup(render());
  assert.match(expandedRows, /参照先のコミッター・日時.*2024-05-01T13:10:22-07:00/u);
  assert.match(expandedRows, /タグ作成者・日時.*2025-03-20T15:48:19-04:00/u);
  assert.equal(aliasDetails(), undefined);

  findNode(render(), (node) => node.props.type === "checkbox").props.onChange({ target: { checked: true } });
  assert.match(renderToStaticMarkup(render()), /3 \/ 条件一致 4 \/ 全体 4 件.*同一対象 2件/u);
  aliasButton(aliasDetails()).props.onClick();
  assert.equal(aliasButton(aliasDetails()).props["aria-pressed"], true);

  for (const [label, neighbor] of [["前", previous], ["次", next]]) {
    const button = findNode(render(), (node) => node.props["aria-label"] === `${label}の表示中タグを選択`);
    assert.equal(button.props.disabled, false);
    button.props.onClick();
    assert.equal(findNode(render(), (node) => node.type === "button" && node.props.children?.props?.children === neighbor.name).props["aria-pressed"], true);
    aliasButton(aliasDetails()).props.onClick();
  }

  findNode(render(), (node) => node.props.type === "search").props.onChange({ target: { value: lightweight.name } });
  assert.equal(aliasDetails(), undefined);
  assert.match(renderToStaticMarkup(render()), /選択中タグは現在の条件外/u);
});

test("commit file history keeps the project list return query", () => {
  const home = "?q=team+repo&agent=waiting";
  const commitFiles = componentHarness("commit-files.tsx", {
    "next/navigation": { useSearchParams: () => new URLSearchParams({ home }) },
    "./ui-preferences": { usePreference: (_, initial) => [initial, () => {}] },
    "./scroll-shadow": { default: ({ children }) => children },
    "./copy-button": { default: () => null },
  });
  const hash = "a".repeat(40);
  const path = "docs/file name.md";
  const tree = commitFiles({
    files: [{ path, additions: 1, deletions: 0, binary: false }],
    downloadName: "files.tsv",
    fileHistoryContext: { repoPath: "/repos/example", hash },
  });
  const link = findNode(tree, (node) => node.type === "a" && node.props.children === "この版までの履歴");
  const url = new URL(link.props.href, "http://localhost");
  assert.equal(url.pathname, "/project");
  assert.equal(url.searchParams.get("home"), home);
  assert.equal(url.searchParams.get("investigationRevision"), hash);
  assert.equal(url.searchParams.get("investigationFile"), path);
});

test("commit file selection totals include hidden selections and exclude binary line counts", () => {
  const commitFiles = componentHarness("commit-files.tsx", {
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "./ui-preferences": { usePreference: (_, initial) => [initial, () => {}] },
    "./scroll-shadow": { default: ({ children }) => children },
    "./copy-button": { default: () => null },
  });
  const files = [
    { path: "app.tsx", additions: 41, deletions: 25, binary: false },
    { path: "app.css", additions: 7, deletions: 1, binary: false },
    { path: "image.png", additions: "-", deletions: "-", binary: true },
  ];
  const render = () => commitFiles({ files, downloadName: "files.tsv" });
  const selectable = (path) => findNode(render(), (node) => node.props["aria-label"] === path + " を選択");
  selectable("app.tsx").props.onChange();
  selectable("app.css").props.onChange();
  assert.match(renderToStaticMarkup(render()), /2 件選択中（追加 48 行、削除 26 行）/u);

  selectable("image.png").props.onChange();
  findNode(render(), (node) => node.props["aria-label"] === "コミットの変更パスを検索").props.onChange({ target: { value: ".tsx" } });
  assert.equal(selectable("app.css"), undefined);
  assert.equal(selectable("image.png"), undefined);
  assert.match(renderToStaticMarkup(render()), /3 件選択中（追加 48 行・不明あり、削除 26 行・不明あり、バイナリ 1 件）/u);
});

test("bulk selection adds all matching pages to the existing diff command selection", () => {
  const CopyButton = () => null;
  const commitFiles = componentHarness("commit-files.tsx", {
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "./ui-preferences": { usePreference: (_, initial) => [initial, () => {}] },
    "./scroll-shadow": { default: ({ children }) => children },
    "./copy-button": { default: CopyButton },
  });
  const paths = Array.from({ length: 26 }, (_, index) => `tests/test-${String(index).padStart(2, "0")}.ts`);
  const files = ["README.md", "other.md", ...paths].map(path => ({ path, additions: 1, deletions: 0, binary: false }));
  const render = () => commitFiles({
    files, downloadName: "files.tsv", selectedFileDiffContext: { repoPath: "/repo", hash: "a".repeat(40) },
  });
  const find = predicate => findNode(render(), predicate);
  const checkbox = path => find(node => node.props["aria-label"] === `${path} を選択`);
  const search = value => find(node => node.props["aria-label"] === "コミットの変更パスを検索").props.onChange({ target: { value } });
  const selectMatches = () => find(node => node.type === "button" && node.props.children === "絞り込み結果をすべて選択");
  checkbox("README.md").props.onChange();
  search("tests/");
  assert.equal(checkbox(paths.at(-1)), undefined);
  selectMatches().props.onClick();
  assert.match(renderToStaticMarkup(render()), /27 件選択中/u);
  const command = find(node => node.type === CopyButton && node.props.label === "選択したファイルの差分コマンドをコピー").props.value;
  assert.ok(command.endsWith(["README.md", ...paths].map(path => `'${path}'`).join(" ")));
  assert.equal(selectMatches().props.disabled, true);
  search("no match");
  assert.equal(selectMatches().props.disabled, true);
});
