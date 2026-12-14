import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as branchCommits from "../app/branch-commits.mjs";
import * as historyTools from "../app/branch-history-tools.mjs";
import * as projectFlow from "../app/project-flow.mjs";
import {
  commitHeader,
  encodeHistoryAuthor,
  filterHistory,
  hasUnknownAuthor,
  historyAuthors,
  historyCsv,
  historyDateRangeError,
  historyHashList,
  historyLogCommand,
  historyRequestKey,
  indexCommitEvents,
  localCalendarDate,
  sortHistory,
  UNKNOWN_AUTHOR_FILTER,
} from "../app/branch-history-tools.mjs";

const commits = [
  { hash: "abc123", subject: "Fix search", author: "Aki", date: "2026-10-01T10:00:00Z", isMerge: false },
  { hash: "def456", subject: "Merge feature", author: "Ren", date: "2026-09-30T10:00:00Z", isMerge: true },
  { hash: "ghi789", subject: null, author: null, date: null, isMerge: false },
];

test("commit event index keeps the first commit event for each SHA", () => {
  const first = { type: "commit", commit_hash: "abc123", id: "first" };
  const other = { type: "commit", commit_hash: "def456", id: "other" };
  const index = indexCommitEvents([
    { type: "agent", commit_hash: first.commit_hash },
    first,
    { ...first, id: "duplicate" },
    { type: "commit", commit_hash: null },
    other,
  ]);
  assert.deepEqual([...index], [[first.commit_hash, first], [other.commit_hash, other]]);
});

test("history search intersects words across subject, author and hash", () => {
  assert.deepEqual(filterHistory(commits, "FIX aki ABC", "all", null, null, null), [commits[0]]);
  assert.deepEqual(filterHistory(commits, "null", "all", null, null, null), []);
  assert.deepEqual(filterHistory(commits, "ren", "regular", null, null, null), []);
  assert.deepEqual(filterHistory(commits, "", "merge", null, null, null), [commits[1]]);
  assert.deepEqual(filterHistory([{ ...commits[2], isMerge: null }], "", "regular", null, null, null), []);
  assert.deepEqual(filterHistory([{ ...commits[2], isMerge: null }], "", "merge", null, null, null), []);
});

test("author filtering is exact and exposes missing authors separately", () => {
  assert.deepEqual(filterHistory(commits, "", "all", "Aki", null, null), [commits[0]]);
  assert.deepEqual(filterHistory(commits, "", "all", "aki", null, null), []);
  assert.deepEqual(filterHistory(commits, "", "all", UNKNOWN_AUTHOR_FILTER, null, null), [commits[2]]);
  const sentinelAuthor = { ...commits[0], author: UNKNOWN_AUTHOR_FILTER };
  assert.deepEqual(filterHistory([sentinelAuthor], "", "all", encodeHistoryAuthor(UNKNOWN_AUTHOR_FILTER), null, null), [sentinelAuthor]);
  assert.deepEqual(historyAuthors([{ author: "Ren" }, { author: "Aki" }, { author: "Ren" }, { author: null }]), ["Aki", "Ren"]);
  assert.equal(hasUnknownAuthor([{ author: "" }, { author: "Aki" }]), true);
});

test("new history filter parameters must be explicit", () => {
  assert.throws(() => filterHistory(commits, "", "all"), /provided explicitly/);
  assert.throws(() => filterHistory(commits, "", "all", null, null, undefined), /provided explicitly/);
  assert.throws(() => historyDateRangeError(null, undefined), /provided explicitly/);
});

test("calendar filters include both local boundaries and exclude unknown or malformed dates", () => {
  const boundaryStart = { ...commits[0], hash: "boundary-start", date: "2026-10-01T23:30:00-05:00" };
  const boundaryEnd = { ...commits[1], hash: "boundary-end", date: "2026-10-02T00:30:00+09:00" };
  const unknown = { ...commits[2], hash: "unknown-date", date: null };
  const malformed = { ...commits[2], hash: "malformed-date", date: "2026-02-30T10:00:00+09:00" };
  const rows = [boundaryStart, boundaryEnd, unknown, malformed];
  assert.deepEqual(filterHistory(rows, "", "all", null, "2026-10-02", "2026-10-02").map((commit) => commit.hash), ["boundary-start", "boundary-end"]);
  assert.equal(localCalendarDate("2026-10-01T23:30:00-05:00"), "2026-10-02");
  assert.equal(localCalendarDate("malformed"), null);
  assert.match(historyDateRangeError("2026-10-03", "2026-10-02"), /以前/);
  assert.deepEqual(filterHistory(rows, "", "all", null, "2026-10-03", "2026-10-02"), []);
  assert.match(historyDateRangeError("2026-02-30", null), /有効な日付/);
});
test("date ordering keeps unknown dates last without mutating Git order", () => {
  assert.deepEqual(sortHistory(commits, "oldest"), [commits[1], commits[0], commits[2]]);
  assert.deepEqual(sortHistory(commits, "newest"), commits);
  assert.deepEqual(sortHistory(commits, "git"), commits);
  assert.deepEqual(sortHistory([{...commits[0],date:"invalid"},commits[1]],"newest").map(c=>c.hash),["def456","abc123"]);
});
test("CSV preserves multiline and quotes, prevents spreadsheet formulas, and leaves unknown blank", () => {
  const csv = historyCsv([{...commits[0],subject:' =SUM(1,2)\n"quoted"',author:'@evil',date:null}]);
  assert.ok(csv.startsWith('\uFEFF"hash","subject"'));
  assert.ok(csv.includes('"\' =SUM(1,2)\n""quoted"""'));
  assert.ok(csv.includes('"\'@evil","","commit"'));
  assert.ok(historyCsv([{ ...commits[2], isMerge: null }]).includes('"ghi789","","","","unknown"'));
});

test("hash copying covers every filtered row and log commands quote path and immutable heads", () => {
  const sha = "a".repeat(40);
  const sha256 = "b".repeat(64);
  assert.equal(historyHashList([{ hash: sha }, { hash: sha256 }]), `${sha}\n${sha256}`);
  assert.equal(
    historyLogCommand("/tmp/it's repo", [sha, sha256]),
    `git -C '/tmp/it'\\''s repo' log --date-order '${sha}' '${sha256}'`,
  );
  assert.equal(historyLogCommand("/tmp/repo", ["short-hash"]), null);
  assert.equal(historyLogCommand("/tmp/repo", [sha, "--all"]), null);
  assert.equal(historyLogCommand("", [sha]), null);
});

test("request identity is stable across pagination but changes with project, row, heads, or seed", () => {
  const first = historyRequestKey("/repo", "row-a", ["head-a"], ["hash-a"]);
  assert.equal(first, historyRequestKey("/repo", "row-a", ["head-a"], ["hash-a"]));
  assert.notEqual(first, historyRequestKey("/repo", "row-a", ["head-b"], ["hash-a"]));
  assert.notEqual(first, historyRequestKey("/repo", "row-b", ["head-a"], ["hash-a"]));
  assert.notEqual(first, historyRequestKey("/other", "row-a", ["head-a"], ["hash-a"]));
  assert.notEqual(first, historyRequestKey("/repo", "row-a", ["head-a"], ["hash-b"]));
});

test("paginated commit detail uses fetched author and date only for the selected hash", () => {
  const event = { commit_hash: "page2", subject: null, author: null, occurred_at: null };
  const detail = { hash: "page2", subject: "Old change", author: "Aki", date: "2026-08-01T10:00:00Z" };
  assert.deepEqual(commitHeader(event, detail), { subject: "Old change", author: "Aki", date: "2026-08-01T10:00:00Z" });
  assert.deepEqual(commitHeader(event, { ...detail, hash: "different" }), { subject: null, author: null, date: null });
  assert.deepEqual(commitHeader(event, null), { subject: null, author: null, date: null });
});

function renderHistoryExplorer(rows, fetch) {
  const source = readFileSync(new URL("../app/branch-history-explorer.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const require = createRequire(import.meta.url);
  const states = [];
  const effects = [];
  let pendingEffects = [];
  let cursor = 0;
  const modules = {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in states)) states[index] = initial;
        return [states[index], (value) => { states[index] = typeof value === "function" ? value(states[index]) : value; }];
      },
      useEffect(effect, deps) {
        const index = cursor++;
        const previous = effects[index];
        if (previous && deps.every((dep, position) => Object.is(dep, previous.deps[position]))) return;
        pendingEffects.push(() => {
          previous?.cleanup?.();
          effects[index] = { deps, cleanup: effect() };
        });
      },
      useRef(current) {
        const index = cursor++;
        if (!(index in states)) states[index] = { current };
        return states[index];
      },
      useMemo: (compute) => compute(),
      useCallback: (callback) => callback,
    },
    "./branch-commits.mjs": branchCommits,
    "./branch-history-tools.mjs": historyTools,
    "./project-flow.mjs": projectFlow,
    "./copy-button": { default: () => null },
    "./investigation-presets-tools.mjs": {},
  };
  const exports = {};
  runInNewContext(outputText, { AbortController, URLSearchParams, fetch, exports, require: (id) => Object.hasOwn(modules, id) ? modules[id] : require(id) });
  const project = { id: "project", main_path: "/repo", branch_rows: rows, branch_commits: [], events: [] };
  let projectSelectedRowId = null;
  function render() {
    cursor = 0;
    const tree = exports.default({ project, projectSelectedRowId, onSelect() {} });
    if (!pendingEffects.length) return tree;
    const scheduled = pendingEffects;
    pendingEffects = [];
    scheduled.forEach((effect) => effect());
    return render();
  }
  function find(tree, matches) {
    if (Array.isArray(tree)) return tree.map((child) => find(child, matches)).find(Boolean);
    if (tree?.props && matches(tree)) return tree;
    if (tree?.props) return find(tree.props.children, matches);
  }
  return {
    markup: () => renderToStaticMarkup(render()),
    choose: (label, value) => find(render(), (node) => node.type === "select" && node.props["aria-label"] === label).props.onChange({ target: { value } }),
    search: (value) => find(render(), (node) => node.props.type === "search" && node.type === "input").props.onChange({ target: { value } }),
    click: (label) => find(render(), (node) => node.type === "button" && node.props.children === label).props.onClick(),
    selectProjectRow: (id) => { projectSelectedRowId = id; },
  };
}

test("project branch history shortcut requires the exact row and preserves manual selection until clicked", () => {
  const history = renderHistoryExplorer([
    historyRow("local:feature", "feature", commits[0], {}),
    historyRow("remote:origin/feature", "feature", commits[1], { remote_ref: "origin/feature" }),
  ]);
  const shortcut = "選択中のブランチの履歴を表示";
  assert.ok(!history.markup().includes(shortcut));
  history.choose("履歴を調べるブランチ", "local:feature");
  history.selectProjectRow("feature");
  assert.ok(!history.markup().includes(shortcut));
  history.selectProjectRow("remote:origin/feature");
  assert.ok(history.markup().includes(shortcut));
  assert.match(history.markup(), /value="local:feature" selected=""/);
  history.click(shortcut);
  assert.match(history.markup(), /value="remote:origin\/feature" selected=""/);
  assert.match(history.markup(), /aria-label="選択中ブランチの先端"><span>先端<\/span><code[^>]*>def456/);
});

test("branch history tips show remote and local references for each commit tip", () => {
  const history = renderHistoryExplorer([
    historyRow("remote:develop", "develop", commits[0], {
      remote_ref: "origin/develop",
      remote_hash: commits[1].hash,
      history_heads: [commits[0].hash, commits[1].hash],
      tip_commits: [
        { ...commits[0], parents: [] },
        { ...commits[1], parents: ["base", "feature"] },
      ],
      locals: [
        { branch: "feature", path: "/repo.worktree/feature", head: commits[0].hash },
        { branch: "develop", path: "/repo.worktree/develop", head: commits[1].hash },
      ],
    }),
  ]);
  history.choose("履歴を調べるブランチ", "remote:develop");
  const html = history.markup();
  assert.match(html, /abc123 · Fix search · feature · \/repo\.worktree\/feature/);
  assert.match(html, /def456 · Merge feature · origin\/develop, develop · \/repo\.worktree\/develop/);
});

test("branch history labels identify commit date filters and table column", () => {
  const history = renderHistoryExplorer([historyRow("local:main", "main", commits[0], {})]);
  history.choose("履歴を調べるブランチ", "local:main");
  const html = history.markup();
  assert.match(html, /コミット日時の開始日（ローカル）/);
  assert.match(html, /コミット日時の終了日（ローカル）/);
  assert.match(html, /aria-label="コミット日時の並び順"/);
  assert.match(html, /コミット日時が新しい順/);
  assert.match(html, /<th scope="col">コミット日時<\/th>/);
});

test("empty history search offers the next page and retains the query when the page arrives", async () => {
  const row = historyRow("local:main", "main", commits[0], { history_cursor: 200 });
  const requests = [];
  const history = renderHistoryExplorer([row], async (url) => {
    requests.push(new URL(url, "http://localhost").searchParams.get("offset"));
    return { ok: true, json: async () => ({ commits: [{ ...commits[1], parents: [] }], next_offset: null }) };
  });
  const more = "さらに表示（次のページを）";
  history.choose("履歴を調べるブランチ", row.id);
  history.search(commits[1].hash);
  assert.match(history.markup(), /表示 0 \/ 一致 0 \/ 取得済み 1件/);
  assert.match(history.markup(), /取得済み1件には一致しません。次のページを取得できます。/);

  history.click(more);
  await new Promise(setImmediate);
  const result = history.markup();
  assert.deepEqual(requests, ["200"]);
  assert.match(result, /type="search"[^>]*value="def456"/);
  assert.match(result, /表示 1 \/ 一致 1 \/ 取得済み 2件/);

  history.search("unmatched");
  assert.match(history.markup(), /取得済み履歴に一致するコミットはありません。条件を変えてください。/);
  assert.doesNotMatch(history.markup(), /次のページ/);
});

function historyRow(id, name, tip, details) {
  return {
    id, name, remote_ref: null, locals: [], pull_requests: [], commit_indices: [],
    tip_commits: [{ ...tip, parents: tip.isMerge ? ["first", "second"] : [] }],
    history_heads: [tip.hash], history_available: true, commit_metadata_available: true,
    ...details,
  };
}

test("history options identify duplicate worktree and PR rows and retain the selected row's tip", () => {
  const worktreeA = "/repo.worktree/verify/before-a";
  const worktreeB = "/repo.worktree/verify/before-b";
  const history = renderHistoryExplorer([
    historyRow("wt-a", "detached HEAD", commits[0], { locals: [{ is_worktree: true, path: worktreeA }] }),
    historyRow("wt-b", "detached HEAD", commits[1], { locals: [{ is_worktree: true, path: worktreeB }] }),
    historyRow("pr-116", "feature", commits[0], { pull_requests: [{ number: 116 }] }),
    historyRow("pr-117", "feature", commits[1], { pull_requests: [{ number: 117 }] }),
    historyRow("remote", "feature", commits[0], { remote_ref: "origin/feature", pull_requests: [{ number: 118 }] }),
  ]);
  const html = history.markup();
  assert.ok(html.includes(`<option value="wt-a">detached HEAD · ${worktreeA}</option>`));
  assert.ok(html.includes(`<option value="wt-b">detached HEAD · ${worktreeB}</option>`));
  assert.match(html, /<option value="pr-116">feature · PR #116<\/option>.*<option value="pr-117">feature · PR #117<\/option>/);
  assert.match(html, /<option value="remote">feature · origin\/feature<\/option>/);
  history.choose("履歴を調べるブランチ", "wt-b");
  assert.match(history.markup(), /aria-label="選択中ブランチの先端"><span>先端<\/span><code[^>]*>def456/);
});

test("switching branches keeps the unavailable author selected until only that filter is cleared", () => {
  const history = renderHistoryExplorer([
    historyRow("before", "claude/agent-panel", { ...commits[0], author: "藤原 Daiki" }, {}),
    historyRow("after", "main", commits[1], {}),
  ]);
  const branch = "履歴を調べるブランチ";
  const author = "作成者で絞り込み";
  history.choose(branch, "before");
  history.choose(author, encodeHistoryAuthor("藤原 Daiki"));
  history.choose("コミットの種類", "merge");
  history.choose(branch, "after");
  const unavailable = history.markup();
  assert.match(unavailable, /selected="">藤原 Daiki（選択中・この取得範囲に該当なし）<\/option>/);
  assert.match(unavailable, /表示 0 \/ 一致 0 \/ 取得済み 1件/);
  history.choose(author, "");
  const cleared = history.markup();
  assert.match(cleared, /value="merge" selected="">マージ/);
  assert.doesNotMatch(cleared, /この取得範囲に該当なし/);
  assert.match(cleared, /表示 1 \/ 一致 1 \/ 取得済み 1件/);
});
