import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { Children, createElement, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as agentOverview from "../app/agent-overview.mjs";
import * as projectFlow from "../app/project-flow.mjs";
import * as prTools from "../app/pr-tools.mjs";
import * as prFilePatch from "../app/pr-file-patch.mjs";
import * as investigationPresetsTools from "../app/investigation-presets-tools.mjs";
import * as commitCompareTools from "../app/commit-compare-tools.mjs";

const source = readFileSync(new URL("../app/pr-explorer.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
});
const exports = {};
const require = createRequire(import.meta.url);
let openState = null;
let worktreeFixture = null;
runInNewContext(compiled.outputText, {
  exports,
  URLSearchParams,
  AbortController,
  fetch: (...args) => worktreeFixture.fetch(...args),
  require(id) {
    if (id === "react") {
      const react = require(id);
      return {
        ...react,
        useState: (initial) => openState === null ? useState(initial) : openState.shift(),
        useMemo: (create, deps) => {
          if (openState === null) return react.useMemo(create, deps);
          if (worktreeFixture === null) return create();
          const memo = worktreeFixture.memo;
          if (memo !== undefined && deps.every((dep, index) => Object.is(dep, memo.deps[index]))) return memo.value;
          const value = create();
          worktreeFixture.memo = { deps, value };
          return value;
        },
        useRef: (initial) => {
          if (worktreeFixture !== null) return worktreeFixture.useRef();
          return openState === null ? react.useRef(initial) : { current: initial };
        },
        useEffect: (effect, deps) => worktreeFixture === null ? react.useEffect(effect, deps) : undefined,
      };
    }
    if (id === "./repo-stream") return { useRepoStream: () => ({ repos: worktreeFixture.repos, reposLoading: false }) };
    if (id === "./agent-overview.mjs") return agentOverview;
    if (id === "./pr-tools.mjs") return prTools;
    if (id === "./pr-file-patch.mjs") return prFilePatch;
    if (id === "./patch-view") return () => null;
    if (id === "./investigation-presets-tools.mjs") return investigationPresetsTools;
    if (id === "./commit-compare-tools.mjs") return commitCompareTools;
    if (id === "./project-flow.mjs") return projectFlow;
    if (id === "next/navigation") return { useSearchParams: () => new URLSearchParams("path=%2Frepo&tab=info&event=old") };
    if (id === "./repo-detail") return {};
    if (id === "./scroll-shadow") return ({ children }) => children;
    if (id === "./copy-button") return () => null;
    return require(id);
  },
});

function findPrElement(node, predicate) {
  if (predicate(node)) return node;
  return Children.toArray(node?.props?.children).map((child) => findPrElement(child, predicate)).find(Boolean);
}

function renderWithState(node, state) {
  openState = state.map((value, index) => [value, (next) => { state[index] = next; }]);
  try { return node.type(node.props); }
  finally { openState = null; }
}

test("PR比較を閉じても選択と結果を保ち、ファイルを開いたときだけ差分本文をペア単位で取得する", async () => {
  const path = "/repo";
  const first = { number: 1, title: "変更1", baseRefName: "main", baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40) };
  const second = { ...first, number: 2, title: "変更2", headRefOid: "c".repeat(40) };
  const open = { status: "available", checked_at: null, pulls: [first, second] };
  const calls = [];
  const refs = [{ current: null }, { current: null }];
  let refIndex = 0;
  const files = [{ path: "one.txt", additions: 1, deletions: 0 }, { path: "two.txt" }];
  worktreeFixture = {
    useRef: () => refs[refIndex++],
    fetch(url) {
      const request = new URL(url, "http://localhost");
      calls.push(request);
      return { ok: true, json: async () => request.pathname.endsWith("/compare-files") ? { files } : {
        files, patch: "diff --git a/one.txt b/one.txt\n--- a/one.txt\n+++ b/one.txt\n@@ -0,0 +1 @@\n+line\n",
        patch_truncated: true, command: "git diff",
      } };
    },
  };
  const detailsState = [false];
  const selection = ["1", "2"];
  const comparisonState = [null, null];
  const toggle = (details, open) => details.props.onToggle({ currentTarget: { open } });
  const component = (node, name) => findPrElement(node, (child) => child?.type?.name === name);
  try {
    const [attention] = exports.default({ project: { main_path: path, github: { open }, lanes: [], branch_rows: [], worktrees: [] } }).props.children;
    const comparison = component(renderWithState(attention, ["", "", false, false, "", "", "", "", "newest", false, false]), "OpenPullRequestCommonFiles");
    const renderDetails = () => renderWithState(comparison, detailsState);
    const body = () => component(renderDetails(), "OpenPullRequestFileComparison");
    assert.equal(body(), undefined);
    toggle(renderDetails(), true);
    const result = () => component(renderWithState(body(), selection), "OpenPullRequestFileResult");
    const renderResult = () => {
      refIndex = 0;
      return renderWithState(result(), comparisonState);
    };
    assert.equal(calls.length, 0);
    await findPrElement(renderResult(), (node) => node?.type === "button").props.onClick();
    assert.deepEqual(calls.map(({ pathname }) => pathname), ["/api/repo/compare-files", "/api/repo/compare-files"]);
    const key = result().key;
    toggle(renderDetails(), false);
    assert.ok(body());
    toggle(renderDetails(), true);
    assert.equal(result().key, key);
    assert.match(renderToStaticMarkup(renderResult()), /共通ファイル 2件.*one\.txt.*two\.txt/);
    assert.equal(calls.length, 2);

    const rowState = [false];
    const row = (file, state) => {
      const item = findPrElement(renderResult(), (node) => node?.props?.file === file);
      return findPrElement(renderWithState(item, state), (node) => node?.type === "details");
    };
    toggle(row("one.txt", rowState), true);
    assert.match(renderToStaticMarkup(row("one.txt", rowState)), /差分本文を取得中/);
    const otherRowState = [false];
    toggle(row("two.txt", otherRowState), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls.slice(2).map(({ pathname, searchParams }) => [pathname, Object.fromEntries(searchParams)]),
      [first, second].map((pr) => ["/api/repo/compare", { path, base: pr.baseRefOid, target: pr.headRefOid, mode: "merge-base" }]));
    assert.match(renderToStaticMarkup(row("one.txt", rowState)), /PR #1.*差分本文は一部のみ.*PR #2/);
    toggle(row("one.txt", rowState), false);
    toggle(row("one.txt", rowState), true);
    toggle(row("two.txt", otherRowState), false);
    toggle(row("two.txt", otherRowState), true);
    assert.equal(calls.length, 4);

    second.headRefOid = "d".repeat(40);
    assert.notEqual(result().key, key);
  } finally {
    worktreeFixture = null;
  }
});

test("オープンPRの検索解除は検索語だけを消し、一括解除は表示順を保って全件に戻す", () => {
  const pull = {
    number: 1, title: "新しいPR", baseRefName: "main",
    updatedAt: "2026-12-09T00:00:00Z", ciState: "SUCCESS", reviewDecision: "APPROVED",
  };
  const older = { ...pull, number: 2, title: "古いPR", updatedAt: "2026-12-08T00:00:00Z" };
  const open = { status: "available", checked_at: null, pulls: [pull, older] };
  const [attention] = exports.default({ project: { main_path: "/repo", github: { open }, lanes: [], branch_rows: [], worktrees: [] } }).props.children;
  const filters = ["検索語", "main", true, true, "APPROVED", "SUCCESS", "same", "alice", "oldest", true, true];
  const render = () => renderWithState(attention, filters);
  const button = (label) => findPrElement(render(), (node) => node?.type === "button" && node.props.children === label);
  button("検索を解除").props.onClick();
  assert.deepEqual(filters, ["", "main", true, true, "APPROVED", "SUCCESS", "same", "alice", "oldest", true, true]);
  filters[0] = "検索語";
  button("絞り込みをすべて解除").props.onClick();
  assert.deepEqual(filters, ["", "", false, false, "", "", "", "", "oldest", false, false]);
  assert.match(renderToStaticMarkup(render()), /2 \/ 2 件表示.*PR #2.*PR #1/);
});

test("選んだworktreeの未コミット変更を、操作時に取得したPR差分と改名前後のパスで照合する", async () => {
  const path = "/repo";
  const worktree = { path: "/selected", branch: "topic", head: "c".repeat(40), git_dir_missing: false };
  const pr = { number: 1514, title: "変更", baseRefName: "main", baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40) };
  const open = { status: "available", checked_at: null, pulls: [pr] };
  let hasOpened = false;
  let selectedPath = "";
  let result = null;
  let lookupOk = true;
  let lookupResponse = null;
  const entries = [
    { path: "local-new", original_path: "before" },
    { path: "after", original_path: null },
    { path: "worktree-only", original_path: null },
    { xy: "D.", path: "newdir/deleted", original_path: null },
    { xy: "??", path: "newdir/", original_path: null },
  ];
  const calls = [];
  const request = { current: null };
  worktreeFixture = {
    repos: new Map([[worktree.path, { entries, error: null, checked_at: 1 }], [path, { entries: [{ path: "pr-only" }] }]]),
    useRef: () => request,
    fetch(url, options) {
      calls.push({ url: new URL(url, "http://localhost"), options });
      if (url === "/api/repo/untracked-paths") {
        if (lookupResponse !== null) return lookupResponse;
        return { ok: lookupOk, json: async () => ({ paths: ["newdir/nested/file"] }) };
      }
      return { ok: true, json: async () => ({
        files: [{ path: "after", old_path: "before" }, { path: "pr-only" },
          { path: "newdir/nested/file", old_path: "newdir/old-file" }, { path: "newdir/deleted" }, { path: "newdir-other/file" }],
      }) };
    },
  };
  function find(node, predicate) {
    if (predicate(node)) return node;
    return Children.toArray(node?.props?.children).map((child) => find(child, predicate)).find(Boolean);
  }
  function render(node, ...state) {
    openState = state;
    try { return node.type(node.props); }
    finally { openState = null; }
  }
  try {
    const [attention] = exports.default({ project: { main_path: path, github: { open }, lanes: [], branch_rows: [], worktrees: [worktree] } }).props.children;
    const list = render(attention, ...["", "", false, false, "", "", "", "", "newest", false, false].map((value) => [value]));
    const comparison = find(list, (node) => node?.type?.name === "OpenPullRequestWorktreeComparison");
    const renderDetails = () => render(comparison, [hasOpened, (value) => { hasOpened = value; }]);
    assert.equal(find(renderDetails(), (node) => node?.type?.name === "OpenPullRequestWorktreeComparisonBody"), undefined);
    renderDetails().props.onToggle({ currentTarget: { open: true } });
    const findBody = () => find(renderDetails(), (node) => node?.type?.name === "OpenPullRequestWorktreeComparisonBody");
    const renderComparison = () => render(findBody(), [selectedPath, (value) => { selectedPath = value; }]);
    find(renderComparison(), (node) => node?.type === "select").props.onChange({ target: { value: worktree.path } });
    const overlap = find(renderComparison(), (node) => node?.type?.name === "OpenPullRequestWorktreeOverlap");
    const renderOverlap = () => render(overlap, [result, (value) => { result = value; }]);
    const button = find(renderOverlap(), (node) => node?.type === "button");
    assert.equal(button.props.disabled, false);
    assert.equal(calls.length, 0);
    await button.props.onClick();
    assert.deepEqual(calls.map(({ url: { pathname, searchParams } }) => [pathname, Object.fromEntries(searchParams)]), [
      ["/api/repo/compare-files", { path, base: pr.baseRefOid, target: pr.headRefOid, mode: "merge-base" }],
      ["/api/repo/untracked-paths", {}],
    ]);
    assert.equal(calls[1].options.method, "POST");
    assert.deepEqual(JSON.parse(calls[1].options.body), { path: worktree.path, paths: ["newdir/nested/file", "newdir/old-file"] });
    const matched = renderToStaticMarkup(renderOverlap());
    assert.match(matched, /共通パス 4件.*<code>after<\/code>.*<code>before<\/code>.*<code>newdir\/deleted<\/code>.*<code>newdir\/nested\/file<\/code>/);
    assert.doesNotMatch(matched, /個別ファイルを照合できない|newdir\/old-file|newdir-other/);
    renderDetails().props.onToggle({ currentTarget: { open: false } });
    assert.ok(findBody());
    renderDetails().props.onToggle({ currentTarget: { open: true } });
    assert.equal(find(renderComparison(), (node) => node?.type === "select").props.value, worktree.path);
    assert.equal(renderToStaticMarkup(renderOverlap()), matched);

    worktreeFixture.repos.set(worktree.path, { entries, error: null, checked_at: 2 });
    const stale = renderToStaticMarkup(renderOverlap());
    assert.match(stale, /共通パス 3件.*<code>newdir\/deleted<\/code>.*個別ファイルを照合できないPRのパス 2件/);
    assert.equal(calls.length, 2);

    let resolveLookup;
    lookupResponse = new Promise((resolve) => { resolveLookup = resolve; });
    const comparisonInFlight = find(renderOverlap(), (node) => node?.type === "button").props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.at(-1).url.pathname, "/api/repo/untracked-paths");
    worktreeFixture.repos.set(worktree.path, { entries: [...entries, { xy: "??", path: "another" }], error: null, checked_at: 2 });
    renderOverlap();
    resolveLookup({ ok: true, json: async () => ({ paths: ["newdir/nested/file"] }) });
    await comparisonInFlight;
    assert.equal(renderToStaticMarkup(renderOverlap()), stale);

    lookupResponse = null;
    lookupOk = false;
    await find(renderOverlap(), (node) => node?.type === "button").props.onClick();
    const html = renderToStaticMarkup(renderOverlap());
    assert.match(html, /共通パス 3件<\/p><ul><li><code>after<\/code><\/li><li><code>before<\/code><\/li><li><code>newdir\/deleted<\/code><\/li><\/ul>/);
    assert.match(html, /未追跡ディレクトリ配下のため個別ファイルを照合できないPRのパス 2件.*<code>newdir\/nested\/file<\/code>.*<code>newdir\/old-file<\/code>/);
    assert.doesNotMatch(html, /local-new|worktree-only|pr-only|newdir-other/);

    worktreeFixture.repos.set(worktree.path, { entries: [], error: "git status failed" });
    assert.match(renderToStaticMarkup(renderOverlap()), /disabled="".*照合できません/);
    assert.doesNotMatch(renderToStaticMarkup(renderOverlap()), /共通パス/);
    worktreeFixture.repos.set(worktree.path, { entries: [], error: null });
    const empty = renderToStaticMarkup(renderOverlap());
    assert.match(empty, /共通パス 0件/);
    assert.doesNotMatch(empty, /未追跡ディレクトリ配下/);
    const count = calls.length;
    await find(renderOverlap(), (node) => node?.type === "button").props.onClick();
    assert.deepEqual(calls.slice(count).map(({ url }) => url.pathname), ["/api/repo/compare-files"]);
  } finally {
    worktreeFixture = null;
  }
});

test("ローカル追跡ブランチの絞り込みはPR番号を使い、追跡情報が戻るまで結果を保留する", () => {
  const pull = {
    number: 1, url: "https://github.com/example/repo/pull/1", title: "追跡あり",
    headRefName: "topic", headRepository: "example/repo", baseRefName: "main",
    isDraft: false, ciState: "SUCCESS", reviewDecision: "APPROVED",
  };
  const pulls = [
    pull,
    { ...pull, number: 2, title: "同名fork", headRepository: "fork/repo" },
    { ...pull, number: 3, title: "リモートのみ" },
    { ...pull, number: 4, title: "ローカルのみ" },
  ];
  const lane = { id: "local:topic", branch: "topic" };
  const rows = [
    { remote_ref: "origin/topic", locals: [lane], open_pull_requests: [pull] },
    { remote_ref: "origin/other", locals: [], open_pull_requests: [pulls[2]] },
    { remote_ref: null, locals: [lane], open_pull_requests: [pulls[3]] },
  ];
  const open = { status: "available", checked_at: null, pulls };
  let trackedOnly = false;
  function render(branchRows, query = "") {
    openState = [[query, () => {}], ["main", () => {}], [true, () => {}], [trackedOnly, (checked) => { trackedOnly = checked; }], ["", () => {}], ["", () => {}], ["", () => {}], ["", () => {}], ["newest", () => {}], [false, () => {}], [false, () => {}]];
    try {
      const [component] = exports.default({ project: { github: { open, repository: "example/repo" }, branch_rows: branchRows, lanes: [lane], worktrees: [] } }).props.children;
      return component.type(component.props);
    } finally {
      openState = null;
    }
  }
  function checkboxes(node) {
    if (node?.type === "input" && node.props.type === "checkbox") return [node];
    return Children.toArray(node?.props?.children).flatMap(checkboxes);
  }
  const all = render(rows);
  assert.match(renderToStaticMarkup(all), /4 \/ 4 件表示/);
  const unavailableUnchecked = render(null);
  assert.equal(checkboxes(unavailableUnchecked)[1].props.disabled, true);
  assert.match(renderToStaticMarkup(unavailableUnchecked), /判定できません.*4 \/ 4 件表示/);
  checkboxes(all)[1].props.onChange({ target: { checked: true } });
  const filtered = renderToStaticMarkup(render(rows));
  assert.match(filtered, /1 \/ 4 件表示.*PR #1/);
  assert.doesNotMatch(filtered, /PR #[234]/);
  assert.match(renderToStaticMarkup(render(rows, "#2")), /0 \/ 4 件表示/);

  const unavailable = render(null);
  assert.equal(checkboxes(unavailable)[1].props.disabled, false);
  assert.equal(checkboxes(unavailable)[1].props.checked, true);
  const pending = renderToStaticMarkup(unavailable);
  assert.match(pending, /追跡情報を確認中/);
  assert.match(pending, /disabled="">表示中のPRをMarkdownでコピー/);
  assert.doesNotMatch(pending, /件表示|PR #[1-4]|検索条件に一致するオープンPRはありません/);
  assert.match(renderToStaticMarkup(render(rows)), /1 \/ 4 件表示.*PR #1/);
  checkboxes(unavailable)[1].props.onChange({ target: { checked: false } });
  assert.match(renderToStaticMarkup(render(null)), /判定できません.*4 \/ 4 件表示/);
});

test("agent報告ありはPR番号に対応する各レーンの最新の明示報告を表示し、未取得時は保留する", () => {
  const pull = { number: 1, title: "対象", headRefName: "topic", baseRefName: "main", headRefOid: "a".repeat(40) };
  const fork = { ...pull, number: 2, title: "同名fork", isCrossRepository: true };
  const agent = { kind: "status", status: "testing", summary: "動作確認", occurred_at: "2026-10-02T00:00:00Z" };
  const lanes = [
    { id: "a", branch: "topic", agent },
    { id: "b", branch: "other", agent: { ...agent, status: "completed", summary: "修正済み" } },
    { id: "c", branch: "hook", agent: { ...agent, kind: "lifecycle" } },
  ];
  const rows = [
    { locals: [{ ...lanes[0], agent: null }, lanes[1]], open_pull_requests: [pull] },
    { locals: [lanes[2]], open_pull_requests: [fork] },
  ];
  const open = { status: "available", checked_at: null, pulls: [pull, fork] };
  const render = (branch_rows) => {
    const [attention] = exports.default({ project: { github: { open }, lanes, branch_rows, worktrees: [] } }).props.children;
    return renderToStaticMarkup(renderWithState(attention, ["", "", false, false, "", "", "", "", "newest", false, true]));
  };
  assert.match(render(null), /追跡情報を確認中/);
  const html = render(rows);
  assert.match(html, /1 \/ 2 件表示.*topic.*テスト中.*動作確認.*2026-10-02T00:00:00Z.*other.*完了.*修正済み/);
  assert.doesNotMatch(html, /同名fork/);
});

test("オープンPRの取得結果から件数と照会時刻を表示する", () => {
  const checkedAt = Date.parse("2026-10-02T00:00:00Z") / 1000;
  const render = (open) => renderToStaticMarkup(createElement(exports.default, {
    project: {
      lanes: [],
      main_path: "/repo",
      worktrees: [],
      branch_rows: [{
        locals: [{ id: "local:ready", branch: "ready" }],
        pull_requests: [],
        open_pull_requests: [{ number: 2 }],
      }],
      observed_at: checkedAt + 7200,
      github: { status: "available", repository: "example/repo", checked_at: checkedAt + 3600, open },
    },
  }));
  const open = { status: "available", reason: null, checked_at: checkedAt };
  const passingPr = {
    number: 1, url: "https://github.com/example/repo/pull/1", title: "確認済み",
    headRefName: "ready", headRepository: "example/renamed", isCrossRepository: false, baseRefName: "main", isDraft: false,
    reviewRequests: { reviewers: ["alice"], complete: false },
    ciState: "SUCCESS", reviewDecision: "APPROVED",
  };
  const failingPr = { ...passingPr, number: 2, url: "https://github.com/example/repo/pull/2", title: "CI修正", ciState: "FAILURE" };
  const reviewPr = { ...passingPr, number: 3, url: "https://github.com/example/repo/pull/3", title: "レビュー依頼", reviewDecision: "REVIEW_REQUIRED" };
  const draftPr = { ...passingPr, number: 4, url: "https://github.com/example/repo/pull/4", title: "下書き", headRepository: null, isCrossRepository: null, isDraft: true, reviewDecision: null, ciState: null };

  const empty = render({ ...open, pulls: [] });
  assert.match(empty, /オープンPR 0件中、CI失敗・変更要求 0件/);
  assert.match(empty, /すべてのオープンPR（0件）.*オープンPRはありません/);
  const withNoMatches = render({ ...open, pulls: [passingPr, reviewPr] });
  assert.match(withNoMatches, /オープンPR 2件中、CI失敗・変更要求 0件 · 照会時刻 <time dateTime="2026-10-02T00:00:00.000Z">/);
  const withMatch = render({ ...open, pulls: [passingPr, failingPr, reviewPr, draftPr, draftPr] });
  assert.match(withMatch, /オープンPR 4件中、CI失敗・変更要求 1件/);
  const [attention, all] = withMatch.split("<details>");
  const prNumbers = (html) => html.match(/PR #\d+/g);
  assert.deepEqual(prNumbers(attention), ["PR #2"]);
  assert.match(attention, /PR #2.*<strong>CI修正<\/strong>.*CI 失敗/);
  assert.match(attention, /href="\/project\?path=%2Frepo&amp;tab=lanes&amp;lane=local%3Aready"><code>ready<\/code>/);
  assert.deepEqual(prNumbers(all), ["PR #1", "PR #2", "PR #3", "PR #4"]);
  assert.match(all, /すべてのオープンPR（4件）.*オープンPRを検索.*placeholder="番号・題名・作成元・URL・先端SHA".*4 \/ 4 件表示/);
  assert.match(all, /取り込み先.*<option value="main">main<\/option>.*type="checkbox".*Draftを除く/);
  assert.equal(all.match(/<option value="main">/g).length, 1);
  assert.match(all, /確認済み.*同一リポジトリ · <code>example\/renamed:ready<\/code> → <code>main<\/code>.*レビュー依頼先 alice · 一部未取得.*<dt>レビュー<\/dt><dd>レビュー承認<\/dd>.*<dt>CI<\/dt><dd>CI 成功<\/dd>/);
  assert.match(all, /レビュー依頼先のユーザー名.*placeholder="ユーザー名"/);
  assert.match(all, /PR #2.*<strong>CI修正<\/strong>/);
  assert.match(all, /下書き.*作成元リポジトリ未取得 · <code>ready<\/code>/);
  assert.match(all, /レビュー待ち.*下書き<\/strong> <span>Draft<\/span>.*<dt>CI<\/dt><dd>CI なし<\/dd>/);

  const unavailable = render({ status: "unavailable", reason: "取得失敗", checked_at: null, pulls: [] });
  assert.match(unavailable, /オープンPRを取得できませんでした/);
  assert.doesNotMatch(unavailable, /すべてのオープンPR|オープンPRはありません/);

  const notApplicable = render({ status: "not_applicable", reason: "GitHubのoriginがありません", checked_at: null, pulls: [] });
  assert.match(notApplicable, /オープンPR情報は対象外です/);
  assert.doesNotMatch(notApplicable.split("</section>")[0], /件中|照会時刻/);
});

test("照会中のオープンPRとマージ済みPRは進行中の表示を使い、取得失敗と区別する", () => {
  const render = (status, reason) => renderToStaticMarkup(createElement(exports.default, {
    project: {
      lanes: [],
      branch_rows: [],
      observed_at: 0,
      github: { status, reason, repository: null, open: { status, reason, checked_at: null, pulls: [] } },
    },
  }));
  const pending = render("pending", "GitHubに照会中です。完了すると自動で反映します");
  assert.equal(pending.match(/<strong>GitHubに照会中<\/strong>/g)?.length, 2);
  assert.equal(pending.match(/完了すると自動で反映します/g)?.length, 2);
  assert.doesNotMatch(pending, /オープンPR情報は未取得です|GitHubのPR履歴を確認できません/);
  const unavailable = render("unavailable", "取得失敗");
  assert.match(unavailable, /オープンPRを取得できませんでした/);
  assert.match(unavailable, /GitHubのPR履歴を確認できません/);
  assert.doesNotMatch(unavailable, /GitHubに照会中/);
});

test("マージ済みPRの件数は照会状況・取得済みの記録・検索結果を区別する", () => {
  const record = {
    number: 49, url: "https://github.com/example/repo/pull/49", title: "検索を改善",
    source: "topic", target: "main", commit_hash: null, head_hash: null, merged_at: null,
  };
  const rows = [{ pull_requests: [record] }];
  function render(status, branchRows, query) {
    const project = { main_path: "/repo", branch_rows: branchRows, observed_at: 0, github: { status } };
    const [, history] = exports.default({ project }).props.children;
    const state = [query, "all", "all", "all", "", "", "newest", "cards", null, { base: null, target: null }, 50];
    return renderToStaticMarkup(renderWithState(history, state));
  }
  for (const [status, branchRows, expected] of [["pending", [], "照会中"], ["unavailable", [], "未取得"], ["available", null, "未取得"]]) {
    const html = render(status, branchRows, "");
    assert.match(html, new RegExp(`マージ済みPR件数"><span>${expected}</span>`));
    assert.match(html, new RegExp(`pr-explorer-result-count" role="status">${expected}</span>`));
    assert.doesNotMatch(html, /件の記録|該当0件中0件を表示/);
  }
  assert.match(render("pending", rows, ""), /<strong>1<\/strong><span>件取得済み<\/span>.*取得済みの記録で該当1件中1件を表示/);
  assert.match(render("available", rows, ""), /<strong>1<\/strong><span>件の記録<\/span>.*該当1件中1件を表示/);
  assert.match(render("available", rows, "absent"), /<strong>1<\/strong><span>件の記録<\/span>.*該当0件中0件を表示.*条件に一致するPRはありません/);
});

test("オープンPRを番号・題名・作成元・完全一致のURLで絞り込み、検索を空にすると全件に戻る", () => {
  const pulls = [
    { number: 12, url: "https://github.com/example/tool/pull/12", title: "Fix timeout", headRepository: "alice/tool", headRefName: "shared" },
    { number: 34, title: "設定を追加", headRepository: "bob/tool", headRefName: "shared" },
    { number: 56, title: "README", headRepository: null, headRefName: "docs" },
  ];
  const find = (query) => prTools.filterOpenPullRequests(pulls, { query, target: "", excludeDraft: false, review: "", ci: "", source: "", reviewer: "", withoutReviewRequests: false }).map(({ number }) => number);
  assert.deepEqual(find("12"), [12]);
  assert.deepEqual(find("#34"), [34]);
  assert.deepEqual(find(" FIX "), [12]);
  assert.deepEqual(find("BOB/tool:shared"), [34]);
  assert.deepEqual(find("alice"), [12]);
  assert.deepEqual(find("shared"), [12, 34]);
  assert.deepEqual(find("docs"), [56]);
  assert.deepEqual(find(pulls[0].url), [12]);
  assert.deepEqual(find("https://github.com/other/tool/pull/12"), []);
  assert.deepEqual(find("https://github.com/example/tool/pull/1"), []);
  assert.deepEqual(find("absent"), []);
  assert.deepEqual(find(""), [12, 34, 56]);
});

test("オープンPRの取り込み先は完全一致で判定し、Draft除外と文字検索を併用する", () => {
  const ready = { number: 1, title: "Fix timeout", headRepository: "alice/tool", headRefName: "fix", baseRefName: "develop", isDraft: false };
  const pulls = [
    ready,
    { ...ready, number: 2, isDraft: true },
    { ...ready, number: 3, baseRefName: "develop-next" },
    { ...ready, number: 4, baseRefName: "Develop" },
    { ...ready, number: 5, title: "README", headRefName: "docs" },
  ];
  const find = (options) => prTools.filterOpenPullRequests(pulls, { review: "", ci: "", source: "", reviewer: "", withoutReviewRequests: false, ...options }).map(({ number }) => number);
  assert.deepEqual(find({ query: "", target: "develop", excludeDraft: false }), [1, 2, 5]);
  assert.deepEqual(find({ query: "", target: "", excludeDraft: true }), [1, 3, 4, 5]);
  assert.deepEqual(find({ query: "timeout", target: "develop", excludeDraft: true }), [1]);
  assert.deepEqual(find({ query: "#2", target: "develop", excludeDraft: true }), []);
});

test("マージ済みPRのカードと表から取り込みSHAを渡す", () => {
  const hash = "12ca410b22791d4e91d505d9e3e85e5caa9be190";
  const record = { number: 137, url: "https://github.com/example/repo/pull/137", source: "feature", target: "main", commit_hash: hash, merged_at: null };
  const opened = [];
  const onOpenCommit = (value) => opened.push(value);
  const comparison = { path: "/repo", selection: { base: null, target: null }, select: () => {} };
  const renderCard = (entry) => exports.PullRequestCard({ record: entry, onOpenCommit, comparison });
  const renderTable = (entry) => exports.PullRequestTable({ records: [entry], onOpenCommit, comparison });
  function findAction(element) {
    if (Array.isArray(element)) return element.map(findAction).find(Boolean);
    if (element?.type === "button" && element.props.children === "取り込みコミットを開く") return element;
    if (typeof element?.type === "function") return findAction(element.type(element.props));
    return element?.props ? findAction(element.props.children) : undefined;
  }
  for (const render of [renderCard, renderTable]) {
    findAction(render(record)).props.onClick();
    assert.equal(findAction(render({ ...record, commit_hash: null })), undefined);
    const head = "a".repeat(40);
    const html = renderToStaticMarkup(render({ ...record, head_hash: head }));
    const href = /class="subtle-button pr-explorer-compare-merged" href="([^"]+)"/u.exec(html)[1];
    const params = new URL(href.replaceAll("&amp;", "&"), "https://gitdash.test").searchParams;
    assert.equal(params.get("path"), "/repo");
    assert.equal(params.get("investigationBase"), head);
    assert.equal(params.get("investigationTarget"), hash);
    assert.equal(params.get("investigationMode"), "direct");
    assert.doesNotMatch(renderToStaticMarkup(render({ ...record, head_hash: null })), /pr-explorer-compare-merged/);
  }
  assert.deepEqual(opened, [hash, hash]);
});

test("上限に達したPR履歴は照会件数を表示し、空の結果も照会範囲に限定する", () => {
  const render = (complete) => renderToStaticMarkup(createElement(exports.default, {
    project: { lanes: [], branch_rows: [], observed_at: 0, github: { status: "available", repository: null, complete, merged_count: 2000 } },
  }));
  assert.match(render(false), /PR作成日時.*マージ済みPR 2000件までを照会/);
  assert.match(render(false), /照会範囲内にマージ済みPRの記録はありません/);
  assert.doesNotMatch(render(true), /一部取得|マージ済みPR 2000件/);
  assert.match(render(true), /マージ済みPRはありません/);
});

test("マージ済みPRの表示を50件ずつ増やし、初期表示外のPRも検索できる", () => {
  const records = Array.from({ length: 101 }, (_, index) => {
    const number = 101 - index;
    return { number, url: `https://github.com/example/repo/pull/${number}`,
      title: `変更 ${number}`, source: "topic", target: "main",
      commit_hash: null, head_hash: null,
      merged_at: index < 20 ? "2026-12-07T00:00:00Z" : "2026-12-06T00:00:00Z" };
  });
  const project = { main_path: "/repo", observed_at: 0, github: { status: "available" },
    branch_rows: [{ pull_requests: records }] };
  const [, history] = exports.default({ project }).props.children;
  const state = ["", "all", "all", "all", "", "", "newest", "cards", null, { base: null, target: null }, 50];
  function render() {
    openState = state.map((value, index) => [value, (next) => {
      state[index] = typeof next === "function" ? next(state[index]) : next;
    }]);
    try { return history.type(history.props); }
    finally { openState = null; }
  }
  function find(node, predicate) {
    if (predicate(node)) return node;
    return Children.toArray(node?.props?.children).map((child) => find(child, predicate)).find(Boolean);
  }
  const nextPage = (node) => find(node, (child) => child?.type === "button" && child.props.children === "次の50件を表示");
  const input = (node, label) => find(node, (child) => child?.type === "input" && child.props["aria-label"] === label);
  const change = (element, value) => element.props.onChange({ target: { value } });
  const initial = renderToStaticMarkup(history);
  assert.equal([...initial.matchAll(/class="pr-explorer-card"/g)].length, 50);
  assert.match(initial, /該当101件中50件を表示/);
  assert.match(initial, /<\/time><span>20件<\/span><\/h5>/);
  assert.match(initial, /<\/time><span>81件中30件を表示<\/span><\/h5>/);
  assert.doesNotMatch(initial, /PR #51 /);
  nextPage(render()).props.onClick();
  const secondPage = renderToStaticMarkup(render());
  assert.match(secondPage, /該当101件中100件を表示/);
  assert.match(secondPage, /<\/time><span>81件中80件を表示<\/span><\/h5>/);
  nextPage(render()).props.onClick();
  const allPages = renderToStaticMarkup(render());
  assert.match(allPages, /該当101件中101件を表示/);
  assert.match(allPages, /<\/time><span>81件<\/span><\/h5>/);
  assert.equal(nextPage(render()), undefined);

  const search = () => input(render(), "マージ済みPRを検索（提出側・取り込み側SHAに対応）");
  change(search(), "#51");
  const searched = renderToStaticMarkup(render());
  assert.match(searched, /該当1件中1件を表示.*PR #51 /);
  assert.match(searched, /<\/time><span>1件<\/span><\/h5>/);
  change(search(), "");
  assert.match(renderToStaticMarkup(render()), /該当101件中50件を表示/);

  change(input(render(), "マージ日の開始日"), "2026-12-08");
  change(input(render(), "マージ日の終了日"), "2026-12-01");
  const invalid = renderToStaticMarkup(render());
  assert.match(invalid, /value="2026-12-08".*value="2026-12-01".*role="alert">期間を適用できません/);
  assert.doesNotMatch(invalid, /件を表示|件の記録|件をコピー対象|class="pr-explorer-empty"|class="pr-explorer-card"|次の50件を表示/);
  change(input(render(), "マージ日の終了日"), "2026-12-08");
  const empty = renderToStaticMarkup(render());
  assert.match(empty, /該当0件中0件を表示.*条件に一致するPRはありません/);
  assert.doesNotMatch(empty, /role="alert"/);
  change(input(render(), "マージ日の開始日"), "2026-12-05");
  assert.match(renderToStaticMarkup(render()), /該当101件中50件を表示/);
});
