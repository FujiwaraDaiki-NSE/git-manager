import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

test("patch equivalence displays the compared refs and copies range-diff with the full SHAs and repository path", async () => {
  const left = "1234567890abcdef1234567890abcdef12345678";
  const right = "abcdef1234567890abcdef1234567890abcdef12";
  const command = `git log --cherry-mark --left-right ${left}...${right}`;
  const result = { left: "topic-a", right: "topic-b", left_sha: left, right_sha: right, command, commits: [] };
  const h = await investigationHarness("PatchEquivalence", [{ ...searchFields, left: "topic-a", right: "topic-b" }, result], undefined, { path: "/it's a repo" });
  const html = h.html();
  assert.match(html, /A: topic-a @ 1234567890ab ／ B: topic-b @ abcdef123456/);
  assert.ok(html.includes(command));
  assert.match(html, /パッチ同等＝安全な重複とは限りません/);
  assert.match(html, /<code>!<\/code> は、Gitが対応候補としたコミット間に内容の差がある/);
  const copy = h.nodes(h.render(), "p").flatMap(p => React.Children.toArray(p.props.children))
    .find(node => node.props?.label === "range-diff コマンドをコピー");
  assert.equal(copy.props.value, `git -C '/it'\\''s a repo' range-diff ${left}...${right}`);
});

test("commit search pages send large SHA arrays in POST bodies and refresh with GET", async () => {
  const shas = Array.from({ length: 1800 }, (_, i) => i.toString(16).padStart(40, "0"));
  const fields = { scope: "--all", mode: "message", grep: "needle", author: "", since: "", until: "", file: "" };
  const submitted = { ...fields, mode: "diff-regex", since_at: "", until_at: "" };
  const result = { commits: [], offset: 0, has_more: true, fixed_shas: shas };
  const source = readFileSync(new URL("../app/repository-investigations.tsx", import.meta.url), "utf8").replace(/^import .*\.css";$/gm, "");
  const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS } });
  const module = { exports: {} };
  const baseRequire = createRequire(import.meta.url);
  const calls = [];
  let state = 0;
  runInNewContext(compiled.outputText, {
    exports: module.exports, URLSearchParams, AbortController,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => result }; },
    require: id => id === "react" ? { ...React, useId: () => "test", useEffect: () => {}, useRef: () => ({ current: null }),
      useState: initial => {
        const values = [fields, result, submitted, null, false, null];
        const index = state++;
        return [index < values.length ? values[index] : initial, () => {}];
      } }
      : id.startsWith("./") ? { __esModule: true, default: () => null } : baseRequire(id),
  });
  const outer = module.exports.CommitSearch({ path: "/repo" });
  const tree = outer.type(outer.props);
  const buttons = [];
  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (node.type === "button") buttons.push(node);
    React.Children.forEach(node.props?.children, visit);
  }
  visit(tree);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /option value="content".*git log -S/);
  assert.match(html, /option value="diff-regex".*git log -G/);
  assert.match(html, /適用した条件: 追加・削除行を正規表現で検索（git log -G）「needle」/);
  buttons.find(button => button.props.children === "次の50件").props.onClick();
  await Promise.resolve();
  assert.equal(calls[0].url, "/api/repo/commit-search");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.fixed_shas, shas);
  assert.equal(body.offset, 50);
  assert.equal(body.grep, "needle");
  assert.equal(body.mode, "diff-regex");
  buttons.find(button => button.props.children === "最新状態で検索し直す").props.onClick();
  await Promise.resolve();
  assert.match(calls[1].url, /^\/api\/repo\/commit-search\?/);
  assert.ok(!calls[1].url.includes("fixed_shas"));
  const params = new URLSearchParams(calls[1].url.split("?")[1]);
  assert.equal(params.get("offset"), "0");
  assert.equal(params.get("mode"), "diff-regex");
  assert.equal(calls[1].init.method, undefined);
});

async function investigationHarness(kind, initial, fetchResult, props = {}) {
  const { fileStatusDescription } = await import("../app/file-status.mjs");
  const agentOverview = await import("../app/agent-overview.mjs");
  const worktreeOverlapTools = await import("../app/worktree-overlap-tools.mjs");
  const { shellQuote } = await import("../app/status-file-tools.mjs");
  const source = readFileSync(new URL("../app/repository-investigations.tsx", import.meta.url), "utf8").replace(/^import .*\.css";$/gm, "");
  const compiled = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const module = { exports: {} };
  const baseRequire = createRequire(import.meta.url);
  const states = [...initial];
  const calls = [];
  let cursor = 0;
  runInNewContext(compiled.outputText, {
    exports: module.exports, URLSearchParams, AbortController,
    fetch: async (...args) => { calls.push(args); return fetchResult(); },
    require: id => id === "react" ? { ...React, useId: () => "test", useEffect: () => {}, useRef: () => ({ current: null }),
      useState: value => { const index = cursor++; if (!(index in states)) states[index] = value; return [states[index], next => { states[index] = next; }]; } }
      : id === "./file-status.mjs" ? { fileStatusDescription }
      : id === "./agent-overview.mjs" ? agentOverview
      : id === "./worktree-overlap-tools.mjs" ? worktreeOverlapTools
      : id === "./status-file-tools.mjs" ? { shellQuote }
      : id.startsWith("./") ? { __esModule: true, default: () => null } : baseRequire(id),
  });
  function render() {
    cursor = 0;
    const outer = module.exports[kind]({ path: "/repo", ...props });
    return outer.type(outer.props);
  }
  function nodes(tree, type) {
    const found = [];
    function visit(node) {
      if (!node || typeof node !== "object") return;
      if (node.type === type) found.push(node);
      React.Children.forEach(node.props?.children, visit);
    }
    visit(tree);
    return found;
  }
  return { render, nodes, calls, states, html: () => renderToStaticMarkup(render()) };
}
const searchFields = { scope: "--all", mode: "message", grep: "", author: "", since: "", until: "", file: "" };

test("fixed string search is an explicit mode and remains applied while paging", async () => {
  const sha = "a".repeat(40);
  const result = { commits: [], offset: 0, has_more: true, fixed_shas: [sha], command: "git log --fixed-strings" };
  const h = await investigationHarness("CommitSearch", [{ ...searchFields, grep: "[codex]" }],
    async () => ({ ok: true, json: async () => result }));
  const mode = h.nodes(h.render(), "select")[0];
  assert.equal(mode.props.value, "message");
  assert.match(h.html(), /option value="message-fixed">件名・本文・作成者を固定文字列で検索/u);
  mode.props.onChange({ target: { value: "message-fixed" } });
  h.nodes(h.render(), "form")[0].props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  const params = new URLSearchParams(h.calls[0][0].split("?")[1]);
  assert.equal(params.get("mode"), "message-fixed");
  assert.equal(params.get("grep"), "[codex]");
  assert.match(h.html(), /適用した条件: 件名・本文・作成者を固定文字列で検索「\[codex\]」.*git log --fixed-strings/u);
  h.nodes(h.render(), "button").find(node => node.props.children === "次の50件").props.onClick();
  const body = JSON.parse(h.calls[1][1].body);
  assert.equal(body.mode, "message-fixed");
  assert.deepEqual(body.fixed_shas, [sha]);
});

test("only the selected commit detail uses the submitted pickaxe filters for matching paths", async () => {
  const submitted = { ...searchFields, mode: "diff-regex", grep: "containmentTypeLabel", file: "frontend" };
  const commit = { hash: "a".repeat(40), subject: "検索結果", date: "2026-01-01", author: "author" };
  const result = { commits: [commit], offset: 0 };
  const h = await investigationHarness("CommitSearch", [searchFields], async () => ({ ok: true, json: async () => result }));
  const change = (id, value) => h.nodes(h.render(), id === "mode" ? "select" : "input")
    .find(node => node.props.id === `test-${id}`).props.onChange({ target: { value } });
  for (const field of ["mode", "grep", "file"]) change(field, submitted[field]);
  h.nodes(h.render(), "form")[0].props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  for (const field of ["mode", "grep", "file"]) change(field, searchFields[field]);
  assert.equal(h.calls.length, 1);
  assert.doesNotMatch(h.html(), /検索に一致した変更パス/u);

  h.nodes(h.render(), "button").find(node => node.props.className === "tag-explorer-select").props.onClick();
  assert.match(h.html(), /検索に一致した変更パス/u);
  const selectedDetail = h.nodes(h.render(), React.Fragment).flatMap(fragment => React.Children.toArray(fragment.props.children))
    .find(node => node.props?.matchingPathsUrl);
  const url = new URL(selectedDetail.props.matchingPathsUrl, "http://localhost");
  assert.equal(url.pathname, "/api/repo/commit-search-matching-paths");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    path: "/repo", hash: commit.hash, mode: submitted.mode, grep: submitted.grep, file: submitted.file,
  });
});

test("selecting a recovery tip lists its transitive candidate ancestors with the tips-only filter on", async () => {
  const candidate = (hash, subject, parents, is_tip = false) => ({ hash, subject, parents, is_tip, date: "2026-01-01", author: "author" });
  const commits = [
    candidate("tip", "選択する先端", ["parent", "grandparent"], true),
    candidate("parent", "親候補", ["grandparent"]),
    candidate("grandparent", "祖父母候補", ["earlier"]),
    candidate("earlier", "さらに前の祖先候補", []),
    candidate("other", "別系列の先端", [], true),
  ];
  const h = await investigationHarness("RecoveryCandidates", [searchFields, { commits }]);
  h.nodes(h.render(), "input")[0].props.onChange({ target: { checked: true } });
  assert.doesNotMatch(h.html(), /親候補|祖父母候補|さらに前の祖先候補/u);
  h.nodes(h.render(), "button").find(node => node.props.className === "tag-explorer-select").props.onClick();
  const [preserved] = h.html().match(/<h4>この先端にブランチを付けると一緒に保全される候補<\/h4>.*?<\/section>/u);
  assert.match(preserved, /親候補.*祖父母候補.*さらに前の祖先候補/u);
  assert.equal((preserved.match(/祖父母候補/gu)).length, 1);
  assert.doesNotMatch(preserved, /選択する先端|別系列の先端/u);
});

test("diff regex input errors appear in the existing search alert", async () => {
  const detail = "正規表現を確認してください";
  const h = await investigationHarness("CommitSearch", [{ ...searchFields, mode: "diff-regex", grep: "[" }],
    async () => ({ ok: false, status: 422, json: async () => ({ detail }) }));
  h.nodes(h.render(), "form")[0].props.onSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.html(), /role="alert">[^<]*正規表現を確認してください/);
});

test("search results display both timestamps in the browser timezone and preserve their ISO values", async () => {
  const originalZone = process.env.TZ;
  try {
    process.env.TZ = "Asia/Tokyo";
    const date = "2026-01-02T10:33:43+00:00";
    const committer_date = "2026-01-02T05:40:38-05:00";
    const result = { commits: [{ hash: "abc", subject: "commit", date, committer_date, author: "author" }], offset: 0 };
    const h = await investigationHarness("CommitSearch", [searchFields, result, searchFields, null, false, "abc"]);
    const times = h.nodes(h.render(), "time");
    assert.deepEqual(times.map(t => [t.props.dateTime, t.props.children]), [
      [committer_date, "2026/1/2 19:40:38 JST"],
      [date, "2026/1/2 19:33:43 JST"],
    ]);
    const html = h.html();
    assert.match(html, /期間判定に使うコミッター日時 <time/);
    assert.ok(html.includes(`>${committer_date}</time>`));
    assert.ok(html.includes(`>${date}</time>`));
  } finally {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  }
});

test("selected message search result shows the full body only when it has text", async () => {
  const body = "背景の段落\n\n検索語を含む段落\n  続き";
  for (const value of [body, ""]) {
    const commit = { hash: "abc", subject: "件名", date: "2026-01-01", author: "author", body: value };
    const h = await investigationHarness("CommitSearch", [searchFields, { commits: [commit], offset: 0 }, searchFields, null, false, "abc"]);
    const html = h.html();
    assert.equal(html.includes("repository-investigation-commit-body"), value !== "");
    if (value !== "") assert.ok(html.includes(`>${body}</p>`));
  }
});

test("date validation describes both date inputs and blocks only reversed ranges", async () => {
  for (const [since, until, invalid] of [["2026-02-02", "2026-02-01", true], ["2026-02-01", "2026-02-01", false], ["2026-02-01", "", false], ["", "2026-02-01", false], ["", "", false]]) {
    const h = await investigationHarness("CommitSearch", [{ ...searchFields, since, until }, null, null, null, false, null], async () => ({ ok: true, json: async () => ({ commits: [], offset: 0 }) }));
    const tree = h.render();
    assert.equal(h.html().includes("開始日は終了日以前の日付にしてください"), invalid);
    for (const input of h.nodes(tree, "input").filter(n => n.props.type === "date")) {
      assert.equal(input.props["aria-invalid"], invalid ? true : undefined);
      assert.equal(input.props["aria-describedby"], invalid ? "test-date-error" : undefined);
    }
    h.nodes(tree, "form")[0].props.onSubmit({ preventDefault() {} });
    assert.equal(h.calls.length, invalid ? 0 : 1);
  }
});

test("search uses local date boundaries and keeps the submitted instants when paging", async () => {
  const originalZone = process.env.TZ;
  try {
    for (const [zone, date, since, until] of [
      ["America/New_York", "2026-07-01", "2026-07-01T04:00:00.000Z", "2026-07-02T03:59:59.000Z"],
      ["America/New_York", "2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T03:59:59.000Z"],
      ["America/New_York", "2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T04:59:59.000Z"],
      ["Asia/Tokyo", "2026-01-02", "2026-01-01T15:00:00.000Z", "2026-01-02T14:59:59.000Z"],
    ]) {
      process.env.TZ = zone;
      const fields = { ...searchFields, since: date, until: date };
      const result = { commits: [], offset: 0, has_more: true, fixed_shas: [] };
      const h = await investigationHarness("CommitSearch", [fields], async () => ({ ok: true, json: async () => result }));
      h.nodes(h.render(), "form")[0].props.onSubmit({ preventDefault() {} });
      await new Promise(resolve => setImmediate(resolve));
      const params = new URLSearchParams(h.calls[0][0].split("?")[1]);
      assert.equal(params.get("since_at"), since);
      assert.equal(params.get("until_at"), until);

      process.env.TZ = "UTC";
      h.nodes(h.render(), "button").find(n => n.props.children === "次の50件").props.onClick();
      const body = JSON.parse(h.calls[1][1].body);
      assert.equal(body.since_at, since);
      assert.equal(body.until_at, until);
    }
  } finally {
    if (originalZone === undefined) delete process.env.TZ;
    else process.env.TZ = originalZone;
  }
});

test("paging preserves results and controls while busy and after failure; new search clears them", async () => {
  let reject;
  const h = await investigationHarness("CommitSearch", [searchFields, { commits: [{ hash: "abc", subject: "表示中", date: "2026-01-01", author: "author" }], offset: 50, has_more: true, fixed_shas: [] }, searchFields, null, false, null], () => new Promise((_, fail) => { reject = fail; }));
  for (const label of ["次の50件", "前の50件"]) {
    h.nodes(h.render(), "button").find(n => n.props.children === label).props.onClick();
    assert.match(h.html(), /表示中/);
    assert.match(h.html(), /aria-busy="true"/);
    assert.ok(h.html().includes(`${label}を取得中…`));
    assert.ok(h.nodes(h.render(), "button").filter(n => ["次の50件", "前の50件"].includes(n.props.children)).every(n => n.props.disabled));
    reject(new Error("ページ取得失敗"));
    await new Promise(resolve => setImmediate(resolve));
    assert.match(h.html(), /表示中/);
    assert.match(h.html(), /取得できませんでした。Error: ページ取得失敗/);
    assert.match(h.html(), /aria-busy="false"/);
  }
  h.nodes(h.render(), "form")[0].props.onSubmit({ preventDefault() {} });
  assert.ok(!h.html().includes("表示中"));
});

test("search ranges use returned length and distinguish empty first and later pages", async () => {
  for (const [offset, commits, expected] of [[50, Array.from({ length: 13 }, (_, i) => ({ hash: String(i), subject: "commit", date: "2026-01-01", author: "author" })), "51〜63件目を表示"], [0, [], "検索結果0件"], [50, [], "このページに該当するコミットはありません"]]) {
    const h = await investigationHarness("CommitSearch", [searchFields, { scope: "--all", commits, offset }, searchFields, null, false, null]);
    assert.ok(h.html().includes(expected));
    assert.ok(!h.html().includes("件目から"));
  }
});

test("path search narrows overlaps while preserving worktrees and the unavailable notice", async () => {
  const worktrees = Array.from({ length: 5 }, (_, index) => ({ worktree: `/repo/tree-${index}`, xy: [" M"] }));
  const overlaps = ["navigationGuard.ts", "useNavigationGuard.ts", "useNavigationRouter.ts"].map(name => ({ path: `src/${name}`, worktrees }));
  const unavailable = Array.from({ length: 19 }, (_, index) => `/repo/unavailable-${index}`);
  const h = await investigationHarness("WorktreeOverlaps", [searchFields, { overlaps, complete: false, unavailable }], undefined, { agentTasks: null, onOpenWorktree() {} });
  const pathSection = () => h.nodes(h.render(), "section").find(section =>
    h.nodes(section, "h3").some(heading => heading.props.children === "パス別"));
  const search = value => h.nodes(pathSection(), "input")[0].props.onChange({ target: { value } });
  const paths = () => h.nodes(pathSection(), "strong").map(node => node.props.children.props.children);

  search(" USENAVIGATIONROUTER.TS ");
  assert.deepEqual(paths(), [overlaps[2].path]);
  assert.equal(h.nodes(pathSection(), "button").length, 5);
  assert.match(h.html(), /未取得のworktree（19件）/u);
  search("no match");
  assert.match(renderToStaticMarkup(pathSection()), /条件に一致する重複パスはありません。/u);
  search("");
  assert.deepEqual(paths(), overlaps.map(item => item.path));
});

test("overlaps retain XY codes and caution alongside shared Japanese status descriptions", async () => {
  const worktrees = [
    { worktree: "/repo0", branch: "refs/heads/topic", xy: ["M ", " M", "??"] },
    { worktree: "/repo1", branch: "refs/heads/topic", xy: ["UU"] },
  ];
  const opened = [];
  const h = await investigationHarness("WorktreeOverlaps", [searchFields, { overlaps: [{ path: "file", worktrees }] }], undefined, { agentTasks: null, onOpenWorktree: path => opened.push(path) });
  const html = h.html();
  for (const text of ["M ", " M", "??", "UU", "ステージ: 変更", "作業: 変更", "未追跡", "双方で変更", "同じパスを変更中でも、競合するとは限りません。各worktreeの状態を最大4件ずつ並列に取得します。"]) assert.ok(html.includes(text));
  const rows = h.nodes(h.render(), "li").filter(node => node.props.className === "tag-explorer-commit-meta");
  assert.equal(rows.length, 2);
  assert.match(renderToStaticMarkup(rows[0]), /\/repo0.*ステージ: 変更.*作業: 変更.*未追跡/);
  for (const row of rows) {
    const openButton = h.nodes(row, "button").find(node => node.props.children === "このworktreeの状態を開く");
    openButton.props.onClick();
  }
  assert.deepEqual(opened, ["/repo0", "/repo1"]);
});

test("overlaps display the partial aggregation scope and shared paths in each pair", async () => {
  const a = { worktree: "/repo/a", branch: "refs/heads/topic-a", xy: ["??"] };
  const b = { worktree: "/repo/b", branch: "refs/heads/topic-b", xy: ["??"] };
  const c = { worktree: "/repo/c", branch: "refs/heads/topic-c", xy: ["??"] };
  const h = await investigationHarness("WorktreeOverlaps", [searchFields, {
    complete: false, unavailable: ["/repo/unavailable"],
    overlaps: [{ path: "src/one.ts", worktrees: [a, b, c] }, { path: "src/two.ts", worktrees: [b, a] }],
  }], undefined, { agentTasks: null, onOpenWorktree() {} });
  const html = h.html();
  assert.match(html, /2ファイル・3 worktree・3組（取得できたworktreeのみを集計）.*worktreeの組別/);
  assert.match(html, /topic-a ／ topic-b<\/strong>（2件）/);
  assert.match(html, /aria-pressed="false"><code>src\/one.ts<\/code>/);
  assert.match(html, /aria-pressed="false"><code>src\/two.ts<\/code>/);
  h.nodes(h.render(), "select")[0].props.onChange({ target: { value: "/repo/c" } });
  assert.match(h.html(), /1ファイル・3 worktree・2組（取得できたworktreeのみを集計）/);
});

test("overlaps can hide paths that are untracked in every reporting worktree", async () => {
  const a = { worktree: "/repo/a", branch: "refs/heads/topic-a", xy: ["??"] };
  const b = { worktree: "/repo/b", branch: "refs/heads/topic-b", xy: ["??"] };
  const c = { worktree: "/repo/c", branch: "refs/heads/topic-c", xy: ["??"] };
  const overlaps = [
    { path: "backend/uv.lock", worktrees: [a, b, c] },
    { path: "src/tracked.ts", worktrees: [a, { ...b, xy: [" M"] }] },
  ];
  const h = await investigationHarness("WorktreeOverlaps", [searchFields, { complete: true, overlaps }], undefined, { agentTasks: null, onOpenWorktree() {} });
  const toggle = () => h.nodes(h.render(), "input").find(input => input.props.type === "checkbox");
  assert.match(h.html(), /2ファイル・3 worktree・3組/);
  assert.match(h.html(), /backend\/uv\.lock/);
  const pairDetails = () => {
    const [section] = h.nodes(h.render(), "section");
    return React.Children.toArray(section.props.children[1]).map(detail => detail.type(detail.props));
  };
  const hiddenPathButton = h.nodes(pairDetails().find(detail => renderToStaticMarkup(detail).includes("backend/uv.lock")), "button")[0];
  hiddenPathButton.props.onClick();
  assert.match(h.html(), /git diff --no-index/);
  toggle().props.onChange({ target: { checked: true } });
  assert.match(h.html(), /1ファイル・2 worktree・1組/);
  assert.doesNotMatch(h.html(), /backend\/uv\.lock/);
  assert.doesNotMatch(h.html(), /git diff --no-index/);
  assert.match(h.html(), /src\/tracked\.ts/);
  const worktreeOptions = React.Children.toArray(h.nodes(h.render(), "select")[0].props.children).map(option => option.props.value);
  assert.ok(worktreeOptions.includes("/repo/c"));
  toggle().props.onChange({ target: { checked: false } });
  assert.match(h.html(), /2ファイル・3 worktree・3組/);
  assert.match(h.html(), /backend\/uv\.lock/);
});

test("unavailable worktrees each offer a status command for their own shell-quoted path", async () => {
  const h = await investigationHarness("WorktreeOverlaps", [searchFields, {
    complete: false, unavailable: ["/repo/bva", "/repo/it's missing"], overlaps: [],
  }], undefined, { agentTasks: null, onOpenWorktree() {} });
  const rows = h.nodes(h.render(), "li");
  assert.deepEqual(rows.map(row => [
    h.nodes(row, "code")[0].props.children,
    React.Children.toArray(row.props.children).find(node => node.props?.label === "状態確認コマンドをコピー").props.value,
  ]), [
    ["/repo/bva", "git -C '/repo/bva' status --short"],
    ["/repo/it's missing", "git -C '/repo/it'\\''s missing' status --short"],
  ]);
});

test("selecting a shared path shows a comparison command and its exit code guidance", async () => {
  const h = await investigationHarness("WorktreeOverlaps", [searchFields, {
    complete: true, unavailable: [], overlaps: [{ path: "src/file", worktrees: [
      { worktree: "/repo/a", xy: [" M"] }, { worktree: "/repo/b", xy: [" M"] },
    ] }],
  }], undefined, { agentTasks: null, onOpenWorktree() {} });
  const pairDetails = () => {
    const [section] = h.nodes(h.render(), "section");
    const [detail] = section.props.children[1];
    return detail.type(detail.props);
  };
  const guidance = "出力なし・終了0なら同じ内容です。差分が表示されて終了1なら、Gitが内容またはファイルモード（実行権限など）の違いを検出しています。";
  const details = pairDetails();
  assert.ok(!renderToStaticMarkup(details).includes(guidance));
  h.nodes(details, "button")[0].props.onClick();
  const html = renderToStaticMarkup(pairDetails());
  assert.match(html, /git diff --no-index -- &#x27;\/repo\/a\/src\/file&#x27; &#x27;\/repo\/b\/src\/file&#x27;/);
  assert.ok(html.includes(guidance));
});

test("overlaps show each explicit report by exact branch name, including its own question and time", async () => {
  const worktrees = [
    { worktree: "/repo", branch: "refs/heads/main", xy: [" M"] },
    { worktree: "/topic", branch: "refs/heads/feature/topic", xy: [" M"] },
    { worktree: "/no-report", branch: "refs/heads/feature", xy: [" M"] },
    { worktree: "/detached", branch: null, xy: [" M"] },
  ];
  const agentTasks = [
    { branch: "main", worktree: "/old-checkout", kind: "status", status: "implementing", summary: "実装作業", decision: null, occurred_at: "2026-01-01T01:00:00Z" },
    { branch: "feature/topic", kind: "status", status: "waiting_for_user", summary: "確認作業", decision: { question: "仕様を確定しますか？" }, occurred_at: "2026-01-01T02:00:00Z" },
    { branch: "feature", kind: "lifecycle", summary: "ライフサイクル" },
    { branch: null, kind: "status", status: "testing", summary: "紐付けなし" },
  ];
  const h = await investigationHarness("WorktreeOverlaps", [searchFields, { overlaps: [{ path: "file", worktrees }] }], undefined, { agentTasks, onOpenWorktree() {} });
  const rows = h.nodes(h.render(), "li").filter(node => node.props.className === "tag-explorer-commit-meta").map(renderToStaticMarkup);
  assert.match(rows[0], /実装中.*実装作業.*dateTime="2026-01-01T01:00:00Z"/);
  assert.doesNotMatch(rows[0], /仕様を確定しますか/);
  assert.match(rows[1], /feature\/topic.*入力待ち.*確認作業.*仕様を確定しますか.*dateTime="2026-01-01T02:00:00Z"/);
  assert.doesNotMatch(rows[2], /agent報告|ライフサイクル/);
  assert.match(rows[3], /detached HEAD/);
  assert.doesNotMatch(rows[3], /agent報告|紐付けなし/);
});
