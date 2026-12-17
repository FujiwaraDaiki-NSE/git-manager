import assert from "node:assert/strict";
import test from "node:test";
import {
  basename,
  buildWorktreeInventory,
  buildWorktreeShareUrl,
  escapeTsvCell,
  filterWorktreeInventory,
  groupWorktreesByDirectory,
  hasComparableWorktreeHead,
  worktreeAgentReport,
  worktreeAgentReportDate,
  worktreeBranchFilterValue,
  worktreeBranchKey,
  worktreeBranchLabel,
  worktreeCdCommands,
  shellQuote,
  sharedWorktreeUpstreams,
  sortWorktreeInventory,
  summarizeWorktreeDirectory,
  summarizeWorktreeInventory,
  worktreeCdCommand,
  worktreeHealth,
  worktreeHealthTokens,
  worktreeInventoryTsv,
  worktreeInventoryJson,
  worktreeInventoryMarkdown,
  worktreePathHeadJson,
  worktreePathsByUnpushedCommit,
  worktreePrunePreviewCommand,
  worktreeReportBeforeHead,
  summarizeWorktreeHeads,
  worktreeUpstreamKey,
  worktreeSyncThresholdsMatch,
  parseWorktreeSyncThreshold,
  parseWorktreeUrl,
  duplicateWorktreeHeadKeys,
  worktreeHeadMatches,
  worktreeHeadLabel,
  worktreeState,
  worktreeStateLabel,
  worktreeStateTokens,
  worktreeSync,
  worktreeSyncLabel,
  worktreeUnpushedCommits,
  WORKTREE_SYNC_LABELS,
  WORKTREE_DEFAULT_FILTERS,
} from "../app/worktree-tools.mjs";

function worktree(overrides = {}) {
  return {
    path: "/repo/main",
    branch: "main",
    head: "1111111111111111111111111111111111111111",
    state: "ok",
    git_dir_missing: false,
    detached: false,
    is_main: true,
    ...overrides,
  };
}

function lane(path, overrides = {}) {
  return {
    id: path,
    name: path,
    path,
    branch: "main",
    dirty: false,
    conflict: false,
    upstream: "origin/main",
    upstream_ahead: 0,
    upstream_behind: 0,
    ...overrides,
  };
}

function filterOptions(overrides = {}) {
  return {
    ...WORKTREE_DEFAULT_FILTERS,
    minAhead: null,
    minBehind: null,
    ...overrides,
  };
}

test("shared upstreams count distinct worktree paths with the same exact known upstream", () => {
  const rows = [
    ["/repo/main", "origin/main"], ["/repo/main", "origin/main"], ["/repo/fix", "origin/main"],
    ["/repo/other", "origin/Main"], ["/repo/solo", "origin/Main"],
    ["/repo/single", "origin/single"], ["/repo/single", "origin/single"],
    ["/repo/local-a", null], ["/repo/local-b", null],
  ].map(([path, upstream]) => ({ worktree: worktree({ path }), lane: lane(path, { upstream }) }));
  rows.push({ worktree: worktree({ path: "/repo/detached" }), lane: null });
  assert.deepEqual(sharedWorktreeUpstreams(rows).map(({ key, count }) => [key, count]).sort(), [
    ["upstream:origin/Main", 2], ["upstream:origin/main", 2],
  ]);
});

test("last commit order uses absolute dates and places unknown dates last", () => {
  const rows = [
    ["/repo/unknown", null],
    ["/repo/older", "2026-12-02T09:00:00+09:00"],
    ["/repo/newer", "2026-12-02T01:00:00Z"],
    ["/repo/invalid", "invalid"],
  ].map(([path, date]) => ({ worktree: worktree({ path }), lane: lane(path, { last_commit: { date } }) }));
  assert.deepEqual(sortWorktreeInventory(rows, "last-commit").map((row) => row.worktree.path), [
    "/repo/older", "/repo/newer", "/repo/invalid", "/repo/unknown",
  ]);
});

test("agent report order uses newest matching reports first and path order for ties", () => {
  const rows = [
    ["/repo/z", { worktree: "/repo/z", occurred_at: "2026-12-02T10:00:00+09:00" }],
    ["/repo/no-report", null],
    ["/repo/old", { worktree: "/repo/old", occurred_at: "2026-12-02T00:00:00Z" }],
    ["/repo/mismatch", { worktree: "/repo/other", occurred_at: "2026-12-03T00:00:00Z" }],
    ["/repo/a", { worktree: "/repo/a", occurred_at: "2026-12-02T01:00:00Z" }],
  ].map(([path, agent]) => ({ worktree: worktree({ path }), lane: lane(path, { agent }) }));
  assert.deepEqual(sortWorktreeInventory(rows, "agent-report").map((row) => row.worktree.path), [
    "/repo/a", "/repo/z", "/repo/old", "/repo/mismatch", "/repo/no-report",
  ]);
});

test("cleanup requires an available, merged and clean linked worktree", () => {
  const rows = [
    ["candidate", {}, {}],
    ["main", { is_main: true }, {}],
    ["locked", { state: "locked" }, {}],
    ["missing", { git_dir_missing: true }, {}],
    ["unmerged", {}, { merged: false }],
    ["dirty", {}, { dirty: true }],
    ["conflict", {}, { conflict: true }],
    ["unknown", {}, { conflict: null }],
  ].map(([name, worktreeOverrides, laneOverrides]) => ({
    worktree: worktree({ path: `/repo/${name}`, is_main: false, ...worktreeOverrides }),
    lane: lane(`/repo/${name}`, { merged: true, ...laneOverrides }),
  }));
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ cleanup: "merged-clean" })), [rows[0]]);
});

test("merged-dirty selects only additional worktrees with both flags confirmed on their exact lane", () => {
  const path = "/repo/feature";
  const additional = worktree({ path, is_main: false });
  const mergedDirty = lane(path, { merged: true, dirty: true });
  const [unlinked] = buildWorktreeInventory({ worktrees: [additional], lanes: [{ ...mergedDirty, path: "/repo/other" }] });
  const rows = [
    { worktree: additional, lane: mergedDirty },
    { worktree: { ...additional, is_main: true }, lane: mergedDirty },
    { worktree: { ...additional, is_main: undefined }, lane: mergedDirty },
    { worktree: additional, lane: { ...mergedDirty, merged: null } },
    { worktree: additional, lane: { ...mergedDirty, dirty: false } },
    { worktree: additional, lane: { ...mergedDirty, dirty: null } },
    unlinked,
  ];
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ cleanup: "merged-dirty" })), [rows[0]]);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ cleanup: "merged-dirty", query: "other" })), []);
});

test("directory groups use the full parent path and preserve filtered row order", () => {
  const rows = [
    "/outer/codex/z", "/other/codex/m", "/outer/codex/a", "/outer/codex/sub/a",
    "/outer/codex/hidden", "/top", "",
  ].map((path) => ({
    worktree: worktree({ path }),
    lane: path.endsWith("/hidden") ? lane(path, { dirty: true }) : lane(path),
  }));
  const visible = filterWorktreeInventory(rows, filterOptions({ health: "clean" }));
  assert.deepEqual([...groupWorktreesByDirectory(visible)], [
    ["/outer/codex", [rows[0], rows[2]]],
    ["/other/codex", [rows[1]]],
    ["/outer/codex/sub", [rows[3]]],
    ["/", [rows[5]]],
    [null, [rows[6]]],
  ]);
});

test("ディレクトリ見出しは絞り込み後の判断待ちと未コミット変更を数える", () => {
  const rows = [
    ["ready", "merge_ready", true, true],
    ["waiting", "waiting_for_user", false, false],
    ["active", "implementing", true, false],
    ["unknown", "blocked", null, null],
  ].map(([branch, status, dirty, conflict]) => {
    const path = `/repo/codex/${branch}`;
    const agent = { worktree: branch === "unknown" ? "/removed" : path, kind: "status", status };
    return { worktree: worktree({ path, branch }), lane: lane(path, { agent, dirty, conflict }) };
  });
  const summary = (filters) => summarizeWorktreeDirectory(
    groupWorktreesByDirectory(filterWorktreeInventory(rows, filterOptions(filters))).get("/repo/codex"),
  );
  assert.deepEqual(summary({}), { count: 4, decisionCount: 2, dirtyCount: 2 });
  assert.deepEqual(summary({ health: "dirty" }), { count: 2, decisionCount: 1, dirtyCount: 2 });
  assert.deepEqual(summary({ agent: "decision" }), { count: 2, decisionCount: 2, dirtyCount: 1 });
});

test("report dates require an exact path and the HEAD-newer filter compares both absolute times", () => {
  const path = "/repo/feature";
  const sameTime = "2026-11-13T13:58:05+09:00";
  const report = { worktree: path, occurred_at: sameTime };
  const rows = [
    ["2026-11-13T04:59:56Z", report],
    ["2026-11-13T04:58:05Z", report],
    ["2026-11-13T04:57:00Z", report],
    [null, report],
    ["invalid", report],
    ["2026-11-13T04:59:56Z", null],
    ["2026-11-13T04:59:56Z", { ...report, occurred_at: null }],
    ["2026-11-13T04:59:56Z", { ...report, occurred_at: "invalid" }],
    ["2026-11-13T04:59:56Z", { ...report, worktree: "/repo/other" }],
  ].map(([date, agent]) => ({
    worktree: worktree({ path }),
    lane: lane(path, { last_commit: { date }, agent }),
  }));
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ reportTime: "head-newer" })), [rows[0]]);
  const reportDate = new Date("2026-11-13T04:58:05Z");
  assert.deepEqual(rows.map(worktreeAgentReportDate), [
    reportDate, reportDate, reportDate, reportDate, reportDate, null, null, null, null,
  ]);
  assert.deepEqual(worktreeReportBeforeHead(rows[0]), reportDate);
});

test("inventory shows only explicit agent reports attributed to that exact worktree", () => {
  const agent = { worktree: "/repo/main", kind: "status", status: "implementing", summary: "実装しています" };
  const worktrees = [worktree(), worktree({ path: "/repo/other", is_main: false })];
  const lanes = [lane("/repo/main", { agent }), lane("/repo/other", { agent })];

  assert.deepEqual(buildWorktreeInventory({ worktrees, lanes }).map(worktreeAgentReport), [
    { status: "implementing", summary: "実装しています" },
    null,
  ]);
  for (const [overrides, expected] of [
    [{ summary: null }, { status: "implementing", summary: null }],
    [{ worktree: null }, null],
    [{ kind: "lifecycle" }, null],
  ]) {
    const row = { worktree: worktrees[0], lane: lane("/repo/main", { agent: { ...agent, ...overrides } }) };
    assert.deepEqual(worktreeAgentReport(row), expected);
  }
});

test("worktree search combines Git filters with summaries and questions from exact explicit reports", () => {
  const rows = ["/repo/main", "/repo/other", "/repo/hook", "/repo/clean"].map((path) => {
    const agent = {
      worktree: path === "/repo/other" ? "/repo/main" : path,
      kind: path === "/repo/hook" ? "lifecycle" : "status",
      status: "waiting_for_user", summary: "認証を修正", decision: { question: "公開しますか？" },
    };
    return { worktree: worktree({ path }), lane: lane(path, { agent, dirty: path !== "/repo/clean" }) };
  });
  for (const query of ["認証", "公開"]) {
    assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ query, health: "dirty" })), [rows[0]]);
  }
});

test("the decision filter uses timeline decision statuses only on the reported worktree path", () => {
  const statuses = ["waiting_for_user", "review_required", "merge_ready", "blocked", "implementing", "waiting_for_user"];
  const rows = statuses.map((status, index) => {
    const path = `/repo/worktree-${index}`;
    const agent = { worktree: index === 5 ? "/repo/other" : path, kind: "status", status, summary: null };
    return { worktree: worktree({ path }), lane: lane(path, { agent }) };
  });
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ agent: "decision" })), rows.slice(0, 4));
});

test("input waiting filters only explicit reports for the same worktree and survives a shared URL", () => {
  const rows = [
    ["/repo/input", "status", "waiting_for_user", "/repo/input"],
    ["/repo/review", "status", "review_required", "/repo/review"],
    ["/repo/merge", "status", "merge_ready", "/repo/merge"],
    ["/repo/blocked", "status", "blocked", "/repo/blocked"],
    ["/repo/mismatch", "status", "waiting_for_user", "/repo/another-path"],
    ["/repo/lifecycle", "lifecycle", "waiting_for_user", "/repo/lifecycle"],
    ["/repo/unreported", null, null, null],
  ].map(([path, kind, status, reportedPath]) => {
    const agent = kind === null ? null : { worktree: reportedPath, kind, status, summary: null };
    return { worktree: worktree({ path }), lane: lane(path, { agent }) };
  });
  const filters = { ...WORKTREE_DEFAULT_FILTERS, agent: "waiting_for_user" };
  const url = new URL(buildWorktreeShareUrl("https://gitdash.example/project", "/repo", filters, "status", "list"));
  const parsed = parseWorktreeUrl(url.search);
  assert.deepEqual(parsed, { filters, order: "status", view: "list", invalidParams: [] });
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ agent: parsed.filters.agent })), [rows[0]]);
});

test("worktree share URLs restore filters, order and view and identify invalid filters", () => {
  const filters = {
    ...WORKTREE_DEFAULT_FILTERS,
    query: "/参照先 +",
    state: "prunable",
    health: "unknown",
    sync: "behind",
    branch: "branch:feature/shared",
    upstream: "upstream:origin/main",
    head: "duplicate",
    agent: "decision",
    operation: "in-progress",
    cleanup: "merged-dirty",
    reportTime: "head-newer",
    minAhead: "0",
    minBehind: "2",
  };
  const url = new URL(buildWorktreeShareUrl("https://gitdash.example/project?range=30d&lane=old#old", "/repo", filters, "upstream-behind", "directory"));
  assert.equal(url.searchParams.get("path"), "/repo");
  assert.equal(url.searchParams.get("tab"), "info");
  assert.equal(url.searchParams.has("range"), false);
  assert.equal(url.searchParams.has("lane"), false);
  assert.equal(url.searchParams.get("worktreeCleanup"), "merged-dirty");
  assert.equal(url.searchParams.get("worktreeReportTime"), "head-newer");
  assert.equal(url.hash, "#worktree-explorer-title");
  assert.deepEqual(parseWorktreeUrl(url.search), { filters, order: "upstream-behind", view: "directory", invalidParams: [] });
  assert.equal(parseWorktreeUrl("?worktreeCleanup=merged-clean").filters.cleanup, "merged-clean");
  assert.deepEqual(
    parseWorktreeUrl("?worktreeState=stale&worktreeBranch=branch%3A&worktreeHead=all&worktreeHead=duplicate&worktreeMinBehind=-1&worktreeCleanup=unknown").invalidParams,
    ["worktreeState", "worktreeBranch", "worktreeHead", "worktreeCleanup", "worktreeMinBehind"],
  );
});

test("worktree URLs keep legacy links valid and reject invalid or repeated presentation values", () => {
  assert.deepEqual(parseWorktreeUrl("?worktreeQuery=main"), {
    filters: { ...WORKTREE_DEFAULT_FILTERS, query: "main" },
    order: null,
    view: null,
    invalidParams: [],
  });
  const url = new URL(buildWorktreeShareUrl("https://gitdash.example/project", "/repo", WORKTREE_DEFAULT_FILTERS, "status", "list"));
  assert.deepEqual(parseWorktreeUrl(url.search), {
    filters: WORKTREE_DEFAULT_FILTERS,
    order: "status",
    view: "list",
    invalidParams: [],
  });
  assert.deepEqual(parseWorktreeUrl("?worktreeOrder=unknown&worktreeView=").invalidParams, ["worktreeOrder", "worktreeView"]);
  assert.deepEqual(
    parseWorktreeUrl("?worktreeOrder=path&worktreeOrder=path&worktreeView=list&worktreeView=directory").invalidParams,
    ["worktreeOrder", "worktreeView"],
  );
});

test("worktree share URLs restore agent report order with the decision filter", () => {
  const filters = { ...WORKTREE_DEFAULT_FILTERS, agent: "decision" };
  const url = new URL(buildWorktreeShareUrl("https://gitdash.example/project", "/repo", filters, "agent-report", "list"));
  assert.equal(url.searchParams.get("worktreeOrder"), "agent-report");
  assert.deepEqual(parseWorktreeUrl(url.search), { filters, order: "agent-report", view: "list", invalidParams: [] });
});

test("operation filter composes with branch, path and state filters on exact lane paths", () => {
  const paths = ["/repo/main", "/repo/feature", "/repo/idle", "/repo/unknown", "/repo/unlinked"];
  const operations = [{ kind: "cherry-pick" }];
  const rows = buildWorktreeInventory({
    worktrees: paths.map((path, index) => worktree({
      path, branch: index === 1 ? "feature" : "main", state: index === 1 ? "locked" : "ok",
    })),
    lanes: [
      lane(paths[0], { operations }),
      lane(paths[1], { operations }),
      lane(paths[2], { operations: [] }),
      lane(paths[3], { operations: null }),
      lane(`${paths[4]}/other`, { operations }),
    ],
  });
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ operation: "in-progress" })), rows.slice(0, 2));
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({
    operation: "in-progress", query: paths[1], branch: "branch:feature", state: "locked",
  })), [rows[1]]);
});

test("unpushed commits preserve API order and only attach subjects for full SHA matches", () => {
  const first = "a".repeat(40);
  const second = "b".repeat(40);
  const subjects = new Map([[first, "Exact match"], [second.slice(0, 8), "Abbreviated SHA"]]);
  assert.deepEqual(worktreeUnpushedCommits(lane("/repo/main", { unpushed_commits: [second, first] }), subjects), [
    { hash: second, subject: undefined },
    { hash: first, subject: "Exact match" },
  ]);
  assert.deepEqual(worktreeUnpushedCommits(lane("/repo/main", { unpushed_commits: [] }), subjects), []);
  assert.equal(worktreeUnpushedCommits(lane("/repo/main", { unpushed_commits: null }), subjects), null);
});

test("unpushed commit paths match full hashes across different HEADs", () => {
  const shared = "00050213095" + "a".repeat(29);
  const samePrefix = "00050213095" + "b".repeat(29);
  const rows = buildWorktreeInventory({
    worktrees: [
      worktree({ path: "/repo/a", head: shared }),
      worktree({ path: "/repo/b", head: "c".repeat(40) }),
      worktree({ path: "/repo/c", head: samePrefix }),
      worktree({ path: "/repo/unknown", head: shared }),
    ],
    lanes: [
      lane("/repo/a", { unpushed_commits: [shared, shared] }),
      lane("/repo/b", { unpushed_commits: [shared] }),
      lane("/repo/c", { unpushed_commits: [samePrefix] }),
      lane("/repo/unknown", { unpushed_commits: null }),
      lane(null, { unpushed_commits: [shared] }),
    ],
  });
  assert.deepEqual(worktreePathsByUnpushedCommit(rows), new Map([
    [shared, new Set(["/repo/a", "/repo/b"])],
    [samePrefix, new Set(["/repo/c"])],
  ]));
});

test("HEAD comparison accepts complete hashes and excludes missing or unborn tips", () => {
  assert.equal(hasComparableWorktreeHead("1".repeat(40)), true);
  assert.equal(hasComparableWorktreeHead("A".repeat(64)), true);
  for (const head of [null, "", "abcd123", "0".repeat(40), "0".repeat(64)]) {
    assert.equal(hasComparableWorktreeHead(head), false);
  }
});

test("prune preview quotes the main path and includes both read-only flags", () => {
  assert.equal(
    worktreePrunePreviewCommand("/repos/O'Brien project"),
    "git -C '/repos/O'\\''Brien project' worktree prune --dry-run --verbose",
  );
});

test("local upstream ahead and behind use the filter wording and keep their classifications", () => {
  const rows = [
    { worktree: worktree(), lane: lane("/repo/main", { upstream: "local-base", upstream_ahead: 2 }) },
    { worktree: worktree({ path: "/repo/behind" }), lane: lane("/repo/behind", { upstream: "local-base", upstream_behind: 1 }) },
  ];
  assert.deepEqual(rows.map(worktreeSyncLabel), ["ahead（追跡先より先行）", "behind（追跡先より遅れ）"]);
  for (const [index, sync] of ["ahead", "behind"].entries()) {
    assert.equal(worktreeSyncLabel(rows[index]), WORKTREE_SYNC_LABELS[sync]);
    assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ sync })), [rows[index]]);
  }
});

test("inventory membership is authoritative and lane links require an exact path", () => {
  const exact = lane("/repo/main");
  const project = {
    worktrees: [
      worktree(),
      worktree({ path: "/repo/missing", branch: "feature/missing", is_main: false }),
    ],
    lanes: [exact, lane("/repo/main/child", { name: "wrong prefix" })],
  };
  const rows = buildWorktreeInventory(project);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].lane, exact);
  assert.equal(rows[1].lane, null);
  assert.equal(buildWorktreeInventory({
    worktrees: [worktree()],
    lanes: [exact, lane("/repo/main", { name: "duplicate" })],
  })[0].lane, null);
  assert.equal(basename("/repo/main/"), "main");
  assert.equal(basename("C:\\repo\\feature"), "feature");
});

test("null worktree and lane facts remain unknown instead of becoming clean", () => {
  const row = {
    worktree: worktree({ state: null, detached: false, is_main: false, branch: null }),
    lane: lane("/repo/unknown", { dirty: null, conflict: null }),
  };
  assert.equal(worktreeState(row.worktree), "unknown");
  assert.equal(worktreeHealth(row), "unknown");
  assert.equal(filterWorktreeInventory([row], filterOptions({ state: "unknown", health: "unknown" })).length, 1);
  assert.equal(filterWorktreeInventory([row], filterOptions({ state: "ok", health: "clean" })).length, 0);
  const mainWithMissingState = { worktree: worktree({ state: null }), lane: lane("/repo/main", { dirty: false, conflict: false }) };
  assert.deepEqual(worktreeStateTokens(mainWithMissingState.worktree), ["main", "unknown"]);
  assert.equal(filterWorktreeInventory([mainWithMissingState], filterOptions({ state: "unknown" })).length, 1);
});

test("state and health filters select only explicit facts", () => {
  const rows = [
    { worktree: worktree(), lane: lane("/repo/main") },
    { worktree: worktree({ path: "/repo/feature", branch: "feature/x", is_main: false, state: "ok" }), lane: lane("/repo/feature", { dirty: true }) },
    { worktree: worktree({ path: "/repo/detached", branch: null, is_main: false, state: "ok", detached: true }), lane: lane("/repo/detached", { conflict: true, dirty: true }) },
    { worktree: worktree({ path: "/repo/stale", branch: null, is_main: false, state: "prunable" }), lane: null },
  ];
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ state: "detached" })).map((row) => row.worktree.path), ["/repo/detached"]);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ health: "dirty" })).map((row) => row.worktree.path), ["/repo/feature", "/repo/detached"]);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ health: "conflict" })).map((row) => row.worktree.path), ["/repo/detached"]);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ state: "prunable", health: "unknown" })).map((row) => row.worktree.path), ["/repo/stale"]);
  const partialUnknown = { worktree: worktree({ path: "/repo/partial", branch: "feature/partial", is_main: false }), lane: lane("/repo/partial", { dirty: true, conflict: null }) };
  assert.deepEqual(worktreeHealthTokens(partialUnknown), ["dirty", "unknown"]);
  assert.deepEqual(filterWorktreeInventory([partialUnknown], filterOptions({ health: "unknown" })).map((row) => row.worktree.path), ["/repo/partial"]);
  assert.deepEqual(summarizeWorktreeInventory(rows), {
    total: 4,
    main: 1,
    ok: 3,
    detached: 1,
    prunable: 1,
    locked: 0,
    unknown: 0,
    dirty: 2,
    conflict: 1,
    healthUnknown: 1,
  });
});

test("missing git directories have their own state and are excluded from available worktrees", () => {
  const rows = [
    { worktree: worktree({ path: "/available" }), lane: { error: "git status failed" } },
    { worktree: worktree({ path: "/broken", git_dir_missing: true }), lane: null },
    { worktree: worktree({ path: "/locked", state: "locked", git_dir_missing: true }), lane: null },
    { worktree: worktree({ path: "/prunable", state: "prunable" }), lane: null },
  ];
  const pathsFor = (state) => filterWorktreeInventory(rows, filterOptions({ state })).map((row) => row.worktree.path);
  assert.deepEqual(pathsFor("ok"), ["/available"]);
  assert.deepEqual(pathsFor("git-dir-missing"), ["/broken", "/locked"]);
  assert.deepEqual(pathsFor("prunable"), ["/prunable"]);
  assert.deepEqual(pathsFor("locked"), ["/locked"]);
  assert.deepEqual(pathsFor("unknown"), []);
  assert.equal(worktreeStateLabel(rows[1].worktree), "Git管理ディレクトリなし");
  assert.deepEqual(worktreeStateTokens(rows[2].worktree), ["main", "git-dir-missing", "locked"]);
});

test("upstream synchronization uses only explicit lane tracking facts", () => {
  const rows = [
    { worktree: worktree({ path: "/repo/synced", branch: "main" }), lane: lane("/repo/synced", { upstream: "origin/main", upstream_ahead: 0, upstream_behind: 0 }) },
    { worktree: worktree({ path: "/repo/ahead", branch: "feature/ahead", is_main: false }), lane: lane("/repo/ahead", { upstream: "origin/ahead", upstream_ahead: 2, upstream_behind: 0 }) },
    { worktree: worktree({ path: "/repo/behind", branch: "feature/behind", is_main: false }), lane: lane("/repo/behind", { upstream: "origin/behind", upstream_ahead: 0, upstream_behind: 3 }) },
    { worktree: worktree({ path: "/repo/diverged", branch: "feature/diverged", is_main: false }), lane: lane("/repo/diverged", { upstream: "origin/diverged", upstream_ahead: 2, upstream_behind: 3 }) },
    { worktree: worktree({ path: "/repo/no-upstream", branch: "feature/local", is_main: false }), lane: lane("/repo/no-upstream", { upstream: null, upstream_ahead: 7, upstream_behind: 4 }) },
    { worktree: worktree({ path: "/repo/missing-counts", branch: "feature/missing", is_main: false }), lane: lane("/repo/missing-counts", { upstream: "origin/missing", upstream_ahead: null, upstream_behind: null }) },
    { worktree: worktree({ path: "/repo/missing-upstream", branch: "feature/unknown", is_main: false }), lane: lane("/repo/missing-upstream", { upstream: undefined, upstream_ahead: 0, upstream_behind: 0 }) },
    { worktree: worktree({ path: "/repo/no-lane", branch: "feature/no-lane", is_main: false }), lane: null },
  ];
  assert.deepEqual(rows.map((row) => worktreeSync(row)), [
    "synced", "ahead", "behind", "diverged", "no-upstream", "unknown", "unknown", "unknown",
  ]);
  for (const filter of ["ahead", "behind", "diverged", "synced", "no-upstream", "unknown"]) {
    assert.deepEqual(
      filterWorktreeInventory(rows, filterOptions({ sync: filter })).map((row) => row.worktree.path),
      rows.filter((row) => worktreeSync(row) === filter).map((row) => row.worktree.path),
    );
  }
  const combined = filterWorktreeInventory(rows, filterOptions({
    query: "feature",
    state: "ok",
    health: "clean",
    sync: "ahead",
    branch: worktreeBranchFilterValue("feature/ahead"),
  }));
  assert.deepEqual(combined.map((row) => row.worktree.path), ["/repo/ahead"]);
});

test("upstream selector keeps exact names, null no-upstream, and absent unknown separate", () => {
  const rows = [
    { worktree: worktree({ path: "/repo/main" }), lane: lane("/repo/main", { upstream: "origin/main" }) },
    { worktree: worktree({ path: "/repo/local", is_main: false }), lane: lane("/repo/local", { upstream: null }) },
    { worktree: worktree({ path: "/repo/unknown", is_main: false }), lane: lane("/repo/unknown", { upstream: undefined }) },
    { worktree: worktree({ path: "/repo/no-lane", is_main: false }), lane: null },
  ];
  assert.equal(worktreeUpstreamKey(rows[0]), "upstream:origin/main");
  assert.equal(worktreeUpstreamKey(rows[1]), "no-upstream");
  assert.equal(worktreeUpstreamKey(rows[2]), "unknown");
  assert.equal(worktreeUpstreamKey(rows[3]), "unknown");
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ upstream: "upstream:origin/main" })).map((row) => row.worktree.path), ["/repo/main"]);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ upstream: "no-upstream" })).map((row) => row.worktree.path), ["/repo/local"]);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ upstream: "unknown" })).map((row) => row.worktree.path), ["/repo/unknown", "/repo/no-lane"]);
});

test("a missing local tracking ref takes priority over zero counts in filters and exports", () => {
  const path = "/repo/gone";
  const synced = { worktree: worktree(), lane: lane("/repo/main") };
  const gone = {
    worktree: worktree({ path }),
    lane: lane(path, { destinations: { upstream_gone: true } }),
  };
  const rows = [synced, gone];
  assert.equal(worktreeSyncLabel(gone), "追跡参照がローカルにない");
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ sync: "synced" })), [synced]);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ sync: "upstream-gone" })), [gone]);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ minAhead: 0 })), [synced]);
  assert.deepEqual(sortWorktreeInventory([gone, synced], "upstream-behind"), [synced, gone]);

  const context = { project: "demo", mainPath: "/repo", order: "path", filters: {} };
  const [exported] = JSON.parse(worktreeInventoryJson([gone], context)).worktrees;
  assert.equal(exported.upstream_sync, "upstream-gone");
  assert.equal(exported.lane.upstream_ahead, null);
  assert.equal(exported.lane.upstream_behind, null);
  assert.match(worktreeInventoryTsv([gone]), /\torigin\/main\t\t\tupstream-gone\t/);
  assert.match(worktreeInventoryMarkdown([gone], context), /origin\/main · 追跡参照がローカルにない \| 未取得 \| 未取得 \|/);
});

test("numeric ahead and behind thresholds validate and require known tracking counts", () => {
  const ahead = { worktree: worktree({ path: "/repo/ahead", is_main: false }), lane: lane("/repo/ahead", { upstream_ahead: 3, upstream_behind: 1 }) };
  const behind = { worktree: worktree({ path: "/repo/behind", is_main: false }), lane: lane("/repo/behind", { upstream_ahead: 1, upstream_behind: 4 }) };
  const unknown = { worktree: worktree({ path: "/repo/unknown", is_main: false }), lane: lane("/repo/unknown", { upstream_ahead: null, upstream_behind: 4 }) };
  assert.equal(worktreeSyncThresholdsMatch(ahead, 3, null), true);
  assert.equal(worktreeSyncThresholdsMatch(ahead, 4, null), false);
  assert.equal(worktreeSyncThresholdsMatch(behind, null, 4), true);
  assert.equal(worktreeSyncThresholdsMatch(unknown, null, 1), false);
  assert.equal(worktreeSyncThresholdsMatch(ahead, -1, null), false);
  assert.equal(worktreeSyncThresholdsMatch(ahead, 1.5, null), false);
  assert.deepEqual(filterWorktreeInventory([ahead, behind], filterOptions({ minAhead: 2, minBehind: 1 })).map((row) => row.worktree.path), ["/repo/ahead"]);
});

test("threshold input parsing keeps invalid values invalid instead of broadening the inventory", () => {
  assert.deepEqual(parseWorktreeSyncThreshold(""), { value: null, valid: true });
  assert.deepEqual(parseWorktreeSyncThreshold(" 3 "), { value: 3, valid: true });
  assert.deepEqual(parseWorktreeSyncThreshold("1.5"), { value: null, valid: false });
  assert.deepEqual(parseWorktreeSyncThreshold("-1"), { value: null, valid: false });
  assert.deepEqual(parseWorktreeSyncThreshold("9007199254740992"), { value: null, valid: false });
  assert.deepEqual(parseWorktreeSyncThreshold(null), { value: null, valid: false });
});

test("duplicate HEAD filter and grouping identify shared commits without grouping unknown heads", () => {
  const shared = "2222222222222222222222222222222222222222";
  const rows = [
    { worktree: worktree({ path: "/repo/a", head: shared, is_main: false }), lane: null },
    { worktree: worktree({ path: "/repo/b", head: shared, is_main: false }), lane: null },
    { worktree: worktree({ path: "/repo/c", head: null, is_main: false }), lane: null },
  ];
  const duplicates = duplicateWorktreeHeadKeys(rows);
  assert.deepEqual([...duplicates], [shared]);
  assert.equal(worktreeHeadMatches(rows[0], "duplicate", duplicates, ""), true);
  assert.equal(worktreeHeadMatches(rows[2], "duplicate", duplicates, ""), false);
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ head: "duplicate" })).map((row) => row.worktree.path), ["/repo/a", "/repo/b"]);
  const oneVisibleMatch = filterWorktreeInventory(rows, filterOptions({ query: "/repo/a", head: "duplicate" }));
  assert.deepEqual(oneVisibleMatch.map((row) => row.worktree.path), ["/repo/a"]);
  assert.equal(summarizeWorktreeHeads(oneVisibleMatch).duplicateCount, 0);
  assert.deepEqual(summarizeWorktreeHeads(rows), {
    uniqueCount: 1,
    duplicateCount: 1,
    unknownCount: 1,
    unbornCount: 0,
    groups: [{ head: shared, paths: ["/repo/a", "/repo/b"], count: 2 }],
  });
});

test("a full SHA search within duplicate HEADs selects only the chosen group", () => {
  const selectedHead = "a".repeat(40);
  const otherHead = "b".repeat(40);
  const rows = [
    ["/repo/a", selectedHead],
    ["/repo/b", selectedHead],
    [`/repo/${selectedHead}`, otherHead],
    ["/repo/d", otherHead],
    ["/repo/e", "c".repeat(40)],
  ].map(([path, head]) => ({ worktree: worktree({ path, head }), lane: null }));
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ head: "duplicate" })), rows.slice(0, 4));
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ query: selectedHead })), rows.slice(0, 3));
  assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ query: selectedHead, head: "duplicate" })), rows.slice(0, 2));
});

test("all-zero SHA-1 and SHA-256 heads are labeled before the first commit and excluded from HEAD groups", () => {
  for (const length of [40, 64]) {
    const head = "0".repeat(length);
    const rows = ["/a", "/b"].map((path) => ({ worktree: worktree({ path, head }), lane: null }));
    assert.equal(worktreeHeadLabel(rows[0]), "初回コミット前");
    assert.equal(hasComparableWorktreeHead(head), false);
    assert.deepEqual(filterWorktreeInventory(rows, filterOptions({ head: "duplicate" })), []);
    assert.deepEqual(summarizeWorktreeHeads(rows), {
      uniqueCount: 0,
      duplicateCount: 0,
      unknownCount: 0,
      unbornCount: 2,
      groups: [],
    });
  }
  assert.equal(worktreeHeadLabel({ worktree: worktree() }), "1111111111");
});

test("branch selector preserves exact branches and distinguishes detached from unknown", () => {
  const exact = { worktree: worktree({ path: "/repo/exact", branch: "detached", detached: false }), lane: null };
  const detached = { worktree: worktree({ path: "/repo/detached", branch: null, detached: true }), lane: null };
  const unknown = { worktree: worktree({ path: "/repo/unknown", branch: null, detached: false }), lane: null };
  assert.equal(worktreeBranchKey(exact), "branch:detached");
  assert.equal(worktreeBranchKey(detached), "detached");
  assert.equal(worktreeBranchKey(unknown), "unknown");
  assert.deepEqual(filterWorktreeInventory([exact, detached, unknown], filterOptions({ branch: "branch:detached" })).map((row) => row.worktree.path), ["/repo/exact"]);
  assert.deepEqual(filterWorktreeInventory([exact, detached, unknown], filterOptions({ branch: "detached" })).map((row) => row.worktree.path), ["/repo/detached"]);
  assert.deepEqual(filterWorktreeInventory([exact, detached, unknown], filterOptions({ branch: "unknown" })).map((row) => row.worktree.path), ["/repo/unknown"]);
});

test("sorting supports branch, path, and status without mutating the source", () => {
  const rows = [
    { worktree: worktree({ path: "/repo/z", branch: "z", is_main: false }), lane: lane("/repo/z", { dirty: false }) },
    { worktree: worktree({ path: "/repo/a", branch: "a", is_main: false, state: "locked" }), lane: null },
    { worktree: worktree({ path: "/repo/c", branch: "c", is_main: false, detached: true }), lane: lane("/repo/c", { dirty: false }) },
    { worktree: worktree({ path: "/repo/d", branch: null, is_main: false, state: null }), lane: null },
  ];
  assert.deepEqual(sortWorktreeInventory(rows, "branch").map((row) => row.worktree.path), ["/repo/a", "/repo/c", "/repo/z", "/repo/d"]);
  assert.deepEqual(sortWorktreeInventory(rows, "path").map((row) => row.worktree.path), ["/repo/a", "/repo/c", "/repo/d", "/repo/z"]);
  assert.deepEqual(sortWorktreeInventory(rows, "status").map((row) => row.worktree.path), ["/repo/a", "/repo/c", "/repo/z", "/repo/d"]);
  assert.deepEqual(rows.map((row) => row.worktree.path), ["/repo/z", "/repo/a", "/repo/c", "/repo/d"]);
});

test("behind sorting uses known tracking counts in descending order, with unknowns last", () => {
  const rows = [
    ["/repo/a-no-upstream", lane("/repo/a-no-upstream", { upstream: null, upstream_behind: 9000 })],
    ["/repo/b-unknown", lane("/repo/b-unknown", { upstream_behind: null, default_behind: 9500 })],
    ["/repo/c-no-lane", null],
    ["/repo/zero", lane("/repo/zero")],
    ["/repo/small", lane("/repo/small", { upstream_behind: 8 })],
    ["/repo/main", lane("/repo/main", { upstream_behind: 3564, upstream_ahead: null })],
  ].map(([path, linkedLane]) => ({ worktree: worktree({ path }), lane: linkedLane }));
  assert.deepEqual(sortWorktreeInventory(rows, "upstream-behind").map(({ worktree }) => worktree.path), [
    "/repo/main", "/repo/small", "/repo/zero", "/repo/a-no-upstream", "/repo/b-unknown", "/repo/c-no-lane",
  ]);
});

test("ahead sorting places gone and unknown tracking counts after zero and survives a share URL", () => {
  const rows = [
    ["gone", { upstream_ahead: 900, destinations: { upstream_gone: true } }],
    ["unknown", { upstream_ahead: null }],
    ["zero", { upstream_ahead: 0 }],
    ["p36", { upstream_ahead: 318 }],
    ["p24", { upstream_ahead: 440 }],
    ["p40", { upstream_ahead: 362 }],
  ].map(([branch, fields]) => {
    const path = `/repo/${branch}`;
    return { worktree: worktree({ path, branch }), lane: lane(path, fields) };
  });
  const url = new URL(buildWorktreeShareUrl("https://gitdash.example/project", "/repo", WORKTREE_DEFAULT_FILTERS, "upstream-ahead", "list"));
  const { order, invalidParams } = parseWorktreeUrl(url.search);
  assert.equal(order, "upstream-ahead");
  assert.deepEqual(invalidParams, []);
  assert.deepEqual(sortWorktreeInventory(rows, order).map(({ worktree }) => worktree.branch), ["p24", "p40", "p36", "zero", "gone", "unknown"]);
});

test("individual and bulk cd commands skip prunable worktrees and quote usable paths", () => {
  assert.equal(shellQuote("/tmp/it's repo"), "'/tmp/it'\\''s repo'");
  const usable = worktree({ path: "/tmp/it's repo" });
  const stale = worktree({ path: "/tmp/stale", state: "prunable" });
  assert.equal(worktreeCdCommand(usable), "cd -- '/tmp/it'\\''s repo'");
  assert.equal(worktreeCdCommand(stale), null);
  assert.equal(worktreeCdCommands([
    { worktree: usable },
    { worktree: stale },
    { worktree: worktree({ path: "/tmp/second", git_dir_missing: true }) },
    { worktree: worktree({ path: "" }) },
  ]), "cd -- '/tmp/it'\\''s repo'\ncd -- '/tmp/second'");
  assert.equal(worktreeCdCommands([{ worktree: stale }]), "");
  assert.equal(worktreeCdCommand(worktree({ path: null })), null);
  assert.equal(worktreeCdCommand(worktree({ path: "" })), null);
});

test("TSV cells neutralize formula prefixes and delimiters while preserving unknowns", () => {
  assert.equal(escapeTsvCell("=HYPERLINK(\"x\")"), "'=HYPERLINK(\"x\")");
  assert.equal(escapeTsvCell("+1\tsecond\nthird"), "'+1 second third");
  assert.equal(escapeTsvCell(null), "");
  const rows = [{
    worktree: worktree({ path: "/repo/feature\t=bad", branch: "=formula", state: null, is_main: false }),
    lane: lane("/repo/feature\t=bad", { dirty: null, conflict: null }),
  }];
  const tsv = worktreeInventoryTsv(rows);
  assert.match(tsv, /^path\tbranch\thead\tstate\tis_main\tdetached\tdirty\tconflict\tlane_id\tupstream\tupstream_ahead\tupstream_behind\tupstream_sync\tgit_dir_missing\n/);
  assert.match(tsv, /\t'=formula\t/);
  assert.match(tsv, /\/repo\/feature =bad\t/);
  assert.match(tsv, /\t\tfalse\tfalse\t\t\t/);
  assert.equal(tsv.includes("\tmain\t"), false);
  const mainTsv = worktreeInventoryTsv([{ worktree: worktree({ state: "ok", is_main: true }), lane: lane("/repo/main") }]);
  assert.match(mainTsv, /\/repo\/main\tmain\t1111111111111111111111111111111111111111\tok\ttrue\tfalse/);
  assert.equal(tsv.includes("\nthird"), false);
});

test("JSON and Markdown exports retain filtered context and explicit metadata", () => {
  const rows = [{
    worktree: worktree({ path: "/repo/feature", branch: "feature/x", head: "abcdef1234567890", is_main: false }),
    lane: lane("/repo/feature", { upstream: "origin/feature", upstream_ahead: 2, upstream_behind: 1 }),
  }];
  const context = {
    project: "demo",
    mainPath: "/repo",
    order: "path",
    filters: { query: "feature", head: "all", minAhead: 1, minBehind: null },
  };
  const json = JSON.parse(worktreeInventoryJson(rows, context));
  assert.equal(json.project, "demo");
  assert.equal(json.main_path, "/repo");
  assert.deepEqual(json.filters, context.filters);
  assert.equal(json.worktrees[0].head, "abcdef1234567890");
  assert.equal(json.worktrees[0].lane.upstream_present, true);
  assert.match(worktreeInventoryMarkdown(rows, context), /\| Path \| Branch \| HEAD \| State \| Health \| Upstream \| Ahead \| Behind \|/);
  assert.match(worktreeInventoryMarkdown(rows, context), /origin\/feature/);
  assert.deepEqual(JSON.parse(worktreePathHeadJson(rows)), { "/repo/feature": "abcdef1234567890" });
});

test("Markdown uses the inventory branch labels for named, detached and unknown branches", () => {
  const rows = [
    worktree({ path: "/repo/main", branch: "feature/main" }),
    worktree({ path: "/repo/detached", branch: null, detached: true }),
    worktree({ path: "/repo/unknown", branch: null }),
  ].map((entry) => ({ worktree: entry, lane: null }));
  const labels = ["feature/main", "detached HEAD", "ブランチ未取得"];
  assert.deepEqual(rows.map(worktreeBranchLabel), labels);
  const markdown = worktreeInventoryMarkdown(rows, { project: "repo", mainPath: "/repo", order: "status" });
  const branchCells = markdown.split("\n").filter((line) => line.startsWith("| /repo/"))
    .map((line) => line.split("|")[2].trim());
  assert.deepEqual(branchCells, labels);
});

test("inventory exports preserve a missing Git directory", () => {
  const rows = [true, false].map((git_dir_missing) => ({
    worktree: worktree({ git_dir_missing }),
    lane: null,
  }));
  const context = { project: "demo", mainPath: "/repo", order: "path", filters: {} };

  assert.match(worktreeInventoryMarkdown(rows, context), /\| Git管理ディレクトリなし \|/);
  assert.deepEqual(worktreeInventoryTsv(rows).trimEnd().split("\n").map((line) => line.split("\t").at(-1)), [
    "git_dir_missing", "true", "false",
  ]);
  assert.deepEqual(JSON.parse(worktreeInventoryJson(rows, context)).worktrees.map(({ state, git_dir_missing }) => (
    [state, git_dir_missing]
  )), [["ok", true], ["ok", false]]);
});
