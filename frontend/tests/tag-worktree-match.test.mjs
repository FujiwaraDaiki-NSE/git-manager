import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as commitCompareTools from "../app/commit-compare-tools.mjs";
import * as tagTools from "../app/tag-explorer-tools.mjs";
import * as tagInvestigation from "../app/tag-investigation-tools.mjs";
import * as worktreeTools from "../app/worktree-tools.mjs";

const source = new URL("../app/tag-explorer.tsx", import.meta.url);
const require = createRequire(source);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
});
const dependencies = {
  "./commit-compare": {},
  "./commit-containment": { default: () => null },
  "./copy-button": {},
  "./commit-compare-tools.mjs": commitCompareTools,
  "./tag-explorer-tools.mjs": tagTools,
  "./tag-investigation-tools.mjs": tagInvestigation,
  "./worktree-tools.mjs": worktreeTools,
  "./tag-explorer.css": {},
};
const { TagWorktreeMatches } = new Function("require", "exports", `${outputText}\nreturn { TagWorktreeMatches };`)(
  (id) => Object.hasOwn(dependencies, id) ? dependencies[id] : require(id),
  {},
);

const hash = "a".repeat(40);
const detail = { peeled_type: "commit", peeled_hash: hash, hash: "b".repeat(40) };
const worktree = (path, head, branch) => ({
  path, head, branch, detached: branch === null, state: "ok", git_dir_missing: false,
});

test("含有ブランチ調査はコミットのタグでのみ開け、操作後に対象SHAを渡す", () => {
  let open = false;
  const Containment = () => null;
  const { TagCommitContainment } = new Function("require", "exports", `${outputText}\nreturn { TagCommitContainment };`)(
    (id) => {
      if (id === "react") return { useState: () => [open, (value) => { open = value; }] };
      if (id === "./commit-containment") return { default: Containment };
      return Object.hasOwn(dependencies, id) ? dependencies[id] : require(id);
    },
    {},
  );
  const path = "/repo/main";
  assert.equal(TagCommitContainment({ detail: { ...detail, peeled_type: "tree" }, path }), null);
  const [button, unopened] = TagCommitContainment({ detail, path }).props.children;
  assert.equal(unopened, false);
  button.props.onClick();
  const mounted = TagCommitContainment({ detail, path }).props.children[1];
  assert.equal(mounted.type, Containment);
  assert.deepEqual(mounted.props, { path, initialRevision: hash });
});
const render = (detail, worktrees, lanes) =>
  renderToStaticMarkup(createElement(TagWorktreeMatches, { detail, worktrees, lanes }));

test("タグの参照先と登録HEADが完全一致したworktreeにパス単位のGit状態を表示する", () => {
  const html = render(detail, [
    worktree("/repo/main", hash, "main"),
    worktree("/repo/rzr", hash, null),
    worktree("/repo/ypw", hash, null),
    worktree("/repo/object", detail.hash, "tag-object"),
    worktree("/repo/prefix", hash.slice(0, 10), "prefix"),
    worktree("/repo/lane-only", null, "lane-only"),
  ], [
    { path: "/repo/main", error: null, dirty: false },
    { path: "/repo/rzr", error: "git status failed", dirty: null },
    { path: "/repo/ypw", error: "git status failed", dirty: null },
    { path: "/repo/lane-only", head: hash, error: null, dirty: false },
  ]);

  const rows = html.match(/<li\b.*?<\/li>/g);
  assert.equal(rows.length, 3);
  assert.match(html, /登録上のHEADが一致するworktree 3件/);
  assert.match(rows[0], /main<\/strong><code>\/repo\/main<\/code>.*Git状態を取得済み/);
  assert.match(rows[1], /detached HEAD<\/strong><code>\/repo\/rzr<\/code>.*Git状態の取得に失敗/);
  assert.match(rows[2], /detached HEAD<\/strong><code>\/repo\/ypw<\/code>.*Git状態の取得に失敗/);
});

test("参照先がコミットのときだけ照合し、一致なしや状態未取得を区別する", () => {
  const main = worktree("/repo/main", hash, "main");
  assert.equal(render({ ...detail, peeled_type: "tree" }, [main], []), "");
  assert.equal(render({ ...detail, peeled_hash: null }, [worktree("/repo/unknown", null, null)], []), "");
  const unavailable = render(detail, [], []);
  assert.match(unavailable, /worktree一覧を取得できていないため照合できません/);
  assert.doesNotMatch(unavailable, /一致するworktreeはありません/);
  assert.match(render(detail, [worktree("/repo/other", detail.hash, "other")], []), /登録上のHEADが一致するworktreeはありません/);
  const prunable = { ...main, state: "prunable" };
  assert.match(render(detail, [prunable], []), /\/repo\/main.*参照先なし.*Git状態は未取得/);
});

test("タグ対象コミットと選択したworktreeの固定HEADを直接比較できる", () => {
  const target = { name: "v0.2.101", peeled_type: "commit", peeled_hash: "a".repeat(40), hash: "b".repeat(40) };
  const main = worktree("/repo/main", "c".repeat(40), "main");
  const unborn = worktree("/repo/unborn", "0".repeat(40), "unborn");
  let comparisonPath = "";
  const comparisonReact = {
    useState: () => [comparisonPath, (value) => { comparisonPath = value; }],
  };
  const Compare = () => null;
  const { TagWorktreeComparison } = new Function("require", "exports", `${outputText}\nreturn { TagWorktreeComparison };`)(
    (id) => {
      if (id === "react") return comparisonReact;
      if (id === "./commit-compare") return { default: Compare };
      return Object.hasOwn(dependencies, id) ? dependencies[id] : require(id);
    },
    {},
  );
  const render = () => {
    return TagWorktreeComparison({ detail: target, worktrees: [main, unborn], path: "/repo" });
  };
  const findNode = (tree, predicate) => {
    let found;
    const visit = (node) => {
      if (found || !node || typeof node !== "object") return;
      if (predicate(node)) {
        found = node;
        return;
      }
      if (node.props) {
        const children = Array.isArray(node.props.children) ? node.props.children : [node.props.children];
        children.forEach(visit);
      }
    };
    visit(tree);
    return found;
  };
  const first = render();
  const select = findNode(first, (node) => node.type === "select" && node.props["aria-label"] === "タグ対象コミットと比較するworktree");
  assert.equal(select.props.value, "");
  select.props.onChange({ target: { value: main.path } });
  const selected = render();
  const compare = findNode(selected, (node) => node.type === Compare);
  assert.deepEqual(compare.props.laneComparison, {
    base: target.peeled_hash,
    target: main.head,
    baseLabel: "v0.2.101 → mainのHEAD",
    directLabel: "タグ対象コミット → worktree HEADを比較",
    supportsMergeBase: false,
  });
  assert.match(renderToStaticMarkup(selected), /比較対象はコミット済みの内容です/);
  const unbornSelect = findNode(selected, (node) => node.type === "select" && node.props["aria-label"] === "タグ対象コミットと比較するworktree");
  unbornSelect.props.onChange({ target: { value: unborn.path } });
  const unavailable = render();
  assert.equal(findNode(unavailable, (node) => node.type === Compare), undefined);
  assert.match(renderToStaticMarkup(unavailable), /完全なコミットSHAを取得できないため比較できません/);
});
