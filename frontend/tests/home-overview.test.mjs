import assert from "node:assert/strict";
import test from "node:test";

import {
  aggregateAgentCounts,
  agentCount,
  countProjectsWithUnknownAgentCounts,
  divergedWorktreesByProject,
  hasUnknownAgentCounts,
  homeHref,
  homeSearch,
  homeWorktreeSyncHref,
  matchesAgentFilter,
  matchesGitFilter,
  parseFavoriteIds,
  findOldActiveReports,
  parseHomeUrl,
  parseSavedViews,
  projectMatchesView,
  projectsWithStashes,
  sortHomeProjects,
} from "../app/home-overview.mjs";

test("home sync counts link to worktree thresholds and preserve the home query", () => {
  const path = "/repo/a b";
  const home = "q=hello&git=behind";
  for (const [direction, param] of [["ahead", "worktreeMinAhead"], ["behind", "worktreeMinBehind"]]) {
    const url = new URL(homeWorktreeSyncHref(path, direction, home), "http://localhost");
    assert.equal(url.pathname, "/project");
    assert.equal(url.hash, "#worktree-explorer-title");
    assert.deepEqual(Object.fromEntries(url.searchParams), { path, tab: "info", range: "current", [param]: "1", home });
    assert.equal(homeWorktreeSyncHref(null, direction, home), null);
  }
});

const counts = (overrides = {}) => ({
  waiting_for_user: 0,
  blocked: 0,
  active: 0,
  review_required: 0,
  merge_ready: 0,
  completed: 0,
  ...overrides,
});

const project = (id, overrides = {}) => ({
  id,
  name: id,
  remote: null,
  git_status_failed: 0,
  main_path: `/repo/${id}`,
  git: { dirty: 0, conflict: 0, ahead: 0, behind: 0 },
  agent_priority_counts: counts(),
  agent_tasks: [],
  latest_event: null,
  latest_agent_event: null,
  latest_observed_at: 0,
  agent_state: null,
  ...overrides,
});

test("home groups only explicitly diverged worktrees by common_dir", () => {
  const first = { path: "/work/one", common_dir: "/repo/alpha", diverged: true, ahead: 1, behind: 330 };
  const second = { path: "/work/two", common_dir: "/repo/alpha", diverged: true };
  const other = { path: "/work/other", common_dir: "/repo/beta", diverged: true };
  const aheadOnly = { common_dir: "/repo/alpha", diverged: false, ahead: 1, behind: 0 };
  const unknown = { common_dir: "/repo/alpha", ahead: 1, behind: 1 };
  assert.deepEqual(divergedWorktreesByProject([first, other, aheadOnly, unknown, second]), new Map([
    ["/repo/alpha", [first, second]],
    ["/repo/beta", [other]],
  ]));
});

test("home skips pending worktrees with a previous divergence", () => {
  const pending = { path: "/work/pending", common_dir: "/repo/alpha", pending: true, diverged: true, ahead: 1, behind: 1 };
  assert.equal(divergedWorktreesByProject([pending]).size, 0);
});

test("home lists only positive stash counts from the exact fetched main path", () => {
  const projects = [project("alpha"), project("beta"), project("zero"), project("pending"), project("failed"), project("unknown"), project("no-path", { main_path: null })];
  const repos = new Map([
    ["/repo/alpha", { path: "/repo/alpha", stashes: 1 }],
    ["/work/alpha", { path: "/work/alpha", common_dir: "/repo/alpha", stashes: 1 }],
    ["/work/beta", { path: "/work/beta", common_dir: "/repo/beta", stashes: 2 }],
    ["/repo/zero", { path: "/repo/zero", stashes: 0 }],
    ["/repo/pending", { path: "/repo/pending", pending: true, stashes: 1 }],
    ["/repo/failed", { path: "/repo/failed", error: "Gitエラー", stashes: 1 }],
    ["/repo/unknown", { path: "/repo/unknown" }],
  ]);
  assert.deepEqual(projectsWithStashes(projects, repos), [{ id: "alpha", name: "alpha", path: "/repo/alpha", stashes: 1 }]);
});

test("agent summary totals sum published counts without converting unknown counts to zero", () => {
  const known = project("known", { agent_priority_counts: counts({ active: 2 }) });
  const unknown = project("unknown", { agent_priority_counts: { ...counts(), active: null } });
  assert.equal(agentCount(known, "active"), 2);
  assert.equal(agentCount(unknown, "active"), null);
  assert.deepEqual(aggregateAgentCounts([known, unknown]), {
    waiting_for_user: 0,
    blocked: 0,
    active: 2,
    review_required: 0,
    merge_ready: 0,
  });
  assert.equal(hasUnknownAgentCounts(unknown), true);
  assert.equal(countProjectsWithUnknownAgentCounts([known, unknown]), 1);
});

test("agent and Git filters use the published counts", () => {
  const waiting = project("waiting", {
    agent_priority_counts: counts({ waiting_for_user: 1 }),
    git: { dirty: 1, conflict: 0, ahead: 0, behind: 0 },
  });
  const clean = project("clean");
  const unknown = project("unknown", { agent_priority_counts: { ...counts(), blocked: null } });
  assert.equal(matchesAgentFilter(waiting, "waiting_for_user"), true);
  assert.equal(matchesAgentFilter(clean, "waiting_for_user"), false);
  assert.equal(matchesAgentFilter(unknown, "unknown"), true);
  assert.equal(matchesGitFilter(waiting, "dirty"), true);
  assert.equal(matchesGitFilter(waiting, "conflict"), false);
  assert.equal(matchesGitFilter(clean, "behind"), false);
});

test("fetch failure filter round-trips and only matches the latest failed result", () => {
  const { view } = parseHomeUrl("?git=fetch-failure");
  assert.equal(homeSearch(view), "git=fetch-failure");
  const savedViews = [{ name: "fetch失敗", view }];
  assert.deepEqual(parseSavedViews(JSON.stringify(savedViews)), savedViews);

  const failed = { id: "failed", name: "Failed", fetch_status: { result: "failure" } };
  const projects = [
    failed,
    { id: "success", name: "Success", fetch_status: { result: "success" } },
    { id: "unrecorded", name: "Unrecorded", fetch_status: null },
    { id: "missing", name: "Missing" },
  ];
  const matches = (entries) => entries.filter((project) => projectMatchesView(project, view, new Set()));
  assert.deepEqual(matches(projects), [failed]);
  assert.deepEqual(matches([{ ...failed, fetch_status: { result: "success" } }, ...projects.slice(1)]), []);
});

test("search, favorites, agent, and Git filters compose without losing the query", () => {
  const selected = project("selected", {
    name: "Selected App",
    remote: "github.com/acme/selected",
    agent_priority_counts: counts({ active: 1 }),
    git: { dirty: 1, conflict: 0, ahead: 0, behind: 0 },
  });
  const view = {
    query: "selected",
    agentFilter: "active",
    gitFilter: "dirty",
    sort: "name",
    favoritesOnly: true,
    hideDormant: false,
    density: "compact",
  };
  assert.equal(projectMatchesView(selected, view, new Set(["selected"])), true);
  assert.equal(projectMatchesView(selected, view, new Set()), false);
  assert.equal(homeSearch(view), "q=selected&agent=active&git=dirty&sort=name&favorites=1&density=compact");
  assert.equal(homeHref(view, "/"), "/?q=selected&agent=active&git=dirty&sort=name&favorites=1&density=compact");
});

test("URL state validates filters and round-trips shareable view options", () => {
  const parsed = parseHomeUrl("?q=feature%20one&agent=unknown&git=behind&sort=latest&favorites=1&density=compact");
  const view = parsed.view;
  assert.deepEqual(view, {
    query: "feature one",
    agentFilter: "unknown",
    gitFilter: "behind",
    sort: "latest",
    favoritesOnly: true,
    hideDormant: false,
    density: "compact",
  });
  assert.deepEqual(parsed.invalidParams, []);
  const invalid = parseHomeUrl("?agent=made-up&git=made-up&sort=made-up&density=made-up");
  assert.equal(invalid.view, null);
  assert.deepEqual(invalid.invalidParams, ["agent=made-up", "git=made-up", "sort=made-up", "density=made-up"]);
  assert.deepEqual(parseHomeUrl(`?${homeSearch(view)}`).view, view);
});

test("home sorting supports priority, name, and latest", () => {
  const projects = [
    project("zeta", { name: "Zeta", agent_state: "active", latest_event: { date: "2026-09-01T00:00:00Z" } }),
    project("alpha", { name: "Alpha", agent_state: "waiting_for_user", latest_event: { date: "2026-09-01T01:00:00Z" } }),
  ];
  assert.deepEqual(sortHomeProjects(projects, "priority").map((item) => item.id), ["alpha", "zeta"]);
  assert.deepEqual(sortHomeProjects(projects, "name").map((item) => item.id), ["alpha", "zeta"]);
  assert.deepEqual(sortHomeProjects(projects, "latest").map((item) => item.id), ["alpha", "zeta"]);
});

test("favorites storage accepts only string ids and removes duplicates", () => {
  assert.deepEqual(parseFavoriteIds('["a","a","b"]'), ["a", "b"]);
  assert.equal(parseFavoriteIds('{"id":"a"}'), null);
  assert.equal(parseFavoriteIds("invalid"), null);
  assert.deepEqual(parseFavoriteIds(null), []);
});

test("old active report rows match the 24-hour boundary and exclude unknown times", () => {
  const occurred_at = "2026-10-26T23:06:15.742149+00:00";
  const task = { kind: "status", status: "implementing", branch: "main", occurred_at };
  const project = { name: "git-manager", agent_tasks: [task, { ...task, branch: "unknown", occurred_at: null }] };
  const boundary = Date.parse(occurred_at) + 24 * 60 * 60 * 1000;
  const expected = [{ project, task, occurredAt: occurred_at }];

  assert.deepEqual(findOldActiveReports([project], boundary - 1), []);
  assert.deepEqual(findOldActiveReports([project], boundary), expected);
  assert.deepEqual(findOldActiveReports([project], boundary + 1), expected);
});

test("returning to the list restores only local filter parameters", async () => {
  const { homeReturnHref } = await import("../app/home-overview.mjs");
  assert.equal(homeReturnHref(null), "/");
  assert.equal(homeReturnHref("q=git&sort=name&density=compact"), "/?q=git&sort=name&density=compact");
  assert.equal(homeReturnHref("https://external.example/path"), "/");
  assert.equal(homeReturnHref("git=invalid"), "/?git=invalid");
});

test("entirely unknown totals stay unknown while published zero and empty totals are zero", () => {
  const unknown = project("unknown", { agent_priority_counts: null });
  assert.equal(aggregateAgentCounts([unknown]).active, null);
  assert.equal(aggregateAgentCounts([unknown, project("zero")]).active, 0);
  assert.equal(aggregateAgentCounts([]).active, 0);
  assert.equal(matchesAgentFilter(unknown, "active"), false);
});

test("dormancy requires an old commit and known quiet Git and agent facts", async () => {
  const { isDormantProject } = await import("../app/home-overview.mjs");
  const now = Date.parse("2026-11-16T00:00:00Z");
  const old = project("old", { latest_event: { date: "2026-10-17T00:00:00Z" } });
  assert.equal(isDormantProject(old, {}, now), true);
  assert.equal(isDormantProject(old, {}, now - 1), false);
  for (const latest_event of [null, { date: null }, { date: "invalid" }])
    assert.equal(isDormantProject({ ...old, latest_event }, {}, now), false);
  for (const key of ["dirty", "conflict", "ahead"])
    for (const value of [1, null])
      assert.equal(isDormantProject({ ...old, git: { ...old.git, [key]: value } }, {}, now), false);
  // Upstream-only movement (e.g. an unused OSS clone) does not make a project active.
  assert.equal(isDormantProject({ ...old, git: { ...old.git, behind: 1 } }, {}, now), true);
  for (const key of ["active", "waiting_for_user", "blocked", "review_required", "merge_ready"])
    for (const value of [1, null])
      assert.equal(isDormantProject({ ...old, agent_priority_counts: counts({ [key]: value }) }, {}, now), false);
  assert.equal(isDormantProject({ ...old, agent_tasks: null }, {}, now), false);
  assert.equal(isDormantProject(old, null, now), false);
  const task = { project_id: "old", branch: "main", kind: "status", status: "review_required", event_id: "e1", sequence: 1 };
  const waiting = { ...old, agent_tasks: [task], agent_priority_counts: counts({ review_required: 1 }) };
  const { updateAcknowledgements } = await import("../app/agent-acknowledgements.mjs");
  const saved = updateAcknowledgements([task], {}, true);
  assert.equal(isDormantProject(waiting, {}, now), false);
  assert.equal(isDormantProject(waiting, saved, now), true);
  assert.equal(isDormantProject({ ...waiting, agent_tasks: [{ ...task, event_id: "e2" }] }, saved, now), false);
});

test("dormancy URL setting validates and round trips", () => {
  const view = parseHomeUrl("?hideDormant=1").view;
  assert.equal(view.hideDormant, true);
  assert.equal(homeSearch(view), "hideDormant=1");
  assert.equal(parseHomeUrl("").view.hideDormant, false);
  assert.equal(parseHomeUrl("?hideDormant=invalid").view, null);
});

test("card shortcuts ignore editing, dialogs, modifiers and native controls", async () => {
  const { homeCardKeyAction, homeCardIndex } = await import("../app/home-overview.mjs");
  const context = { editing: false, dialogOpen: false, cardFocused: true, interactive: false };
  assert.equal(homeCardKeyAction({ key: "j" }, context), "next");
  assert.equal(homeCardKeyAction({ key: "k" }, context), "previous");
  for (const key of ["Enter", "o"]) {
    assert.equal(homeCardKeyAction({ key }, context), "open");
    assert.equal(homeCardKeyAction({ key }, { ...context, interactive: true }), null);
    assert.equal(homeCardKeyAction({ key }, { ...context, cardFocused: false }), null);
  }
  for (const key of ["/", "?", "K"]) assert.equal(homeCardKeyAction({ key }, context), null);
  for (const flag of ["ctrlKey", "metaKey", "altKey", "shiftKey", "isComposing", "defaultPrevented"])
    assert.equal(homeCardKeyAction({ key: "j", [flag]: true }, context), null);
  for (const flag of ["editing", "dialogOpen"])
    assert.equal(homeCardKeyAction({ key: "j" }, { ...context, [flag]: true }), null);
  assert.equal(homeCardIndex("next", -1, 3), 0);
  assert.equal(homeCardIndex("previous", -1, 3), 2);
  assert.equal(homeCardIndex("next", 0, 3), 1);
  assert.equal(homeCardIndex("next", 2, 3), 2);
  assert.equal(homeCardIndex("previous", 0, 3), 0);
  assert.equal(homeCardIndex("next", -1, 0), null);
});

test("agent報告なしの30日以上前のクリーンなプロジェクトは隠れる", async () => {
  const { isDormantProject } = await import("../app/home-overview.mjs");
  const now = Date.parse("2026-11-16T00:00:00Z");
  const noReports = project("no-reports", {
    latest_event: { date: "2026-10-17T00:00:00Z" },
    agent_tasks: null,
    agent_counts: { running: null, waiting_for_user: null, problem: null, reviewing: null, integratable: null },
    agent_priority_counts: Object.fromEntries(Object.keys(counts()).map((key) => [key, null])),
  });
  assert.equal(isDormantProject(noReports, {}, now), true);
  assert.equal(isDormantProject(noReports, null, now), true);
  assert.equal(isDormantProject(noReports, {}, now - 1), false);
  for (const date of [null, undefined, "invalid"])
    assert.equal(isDormantProject({ ...noReports, latest_event: { date } }, {}, now), false);
  assert.equal(isDormantProject({ ...noReports, latest_event: null }, {}, now), false);
  for (const key of ["dirty", "conflict", "ahead"])
    for (const value of [null, undefined, 1])
      assert.equal(isDormantProject({ ...noReports, git: { ...noReports.git, [key]: value } }, {}, now), false);
  for (const field of ["agent_counts", "agent_priority_counts"]) {
    assert.equal(isDormantProject({ ...noReports, [field]: null }, {}, now), false);
    assert.equal(isDormantProject({ ...noReports, [field]: {} }, {}, now), false);
    const key = Object.keys(noReports[field])[0];
    for (const value of [undefined, 0, 1])
      assert.equal(isDormantProject({ ...noReports, [field]: { ...noReports[field], [key]: value } }, {}, now), false);
  }
});

test("Git取得失敗とfetch失敗は休眠扱いしない", async () => {
  const { isDormantProject } = await import("../app/home-overview.mjs");
  const now = Date.parse("2026-11-16T00:00:00Z");
  const old = project("old", { latest_event: { date: "2026-10-01T00:00:00Z" } });
  assert.equal(isDormantProject({ ...old, git_status_failed: 1 }, {}, now), false);
  assert.equal(isDormantProject({ ...old, git_status_pending: 1 }, {}, now), false);
  assert.equal(isDormantProject({ ...old, fetch_status: { result: "failure" } }, {}, now), false);
});

test("saved views validate every condition without defaults and retain only display settings", async () => {
  const { HOME_DEFAULT_VIEW, parseSavedViews } = await import("../app/home-overview.mjs");
  const view = { query: "検索 & path", agentFilter: "blocked", gitFilter: "ahead", sort: "latest", favoritesOnly: true, hideDormant: true, density: "compact" };
  const entries = [{ name: "確認待ち", view }];
  assert.deepEqual(parseSavedViews(JSON.stringify(entries)), entries);
  assert.deepEqual(parseHomeUrl(homeSearch(parseSavedViews(JSON.stringify(entries))[0].view)).view, view);
  assert.deepEqual(parseSavedViews(null), []);
  for (const data of ["{", "null", "{}", JSON.stringify([{ name: "", view }]), JSON.stringify([...entries, ...entries])]) assert.equal(parseSavedViews(data), null);
  for (const key of Object.keys(HOME_DEFAULT_VIEW)) {
    const incomplete = { ...view };
    delete incomplete[key];
    assert.equal(parseSavedViews(JSON.stringify([{ name: "条件", view: incomplete }])), null);
    assert.equal(parseSavedViews(JSON.stringify([{ name: "条件", view: { ...view, [key]: null } }])), null);
  }
  assert.equal(parseSavedViews(JSON.stringify([{ name: "条件", view: { ...view, sort: "invalid" } }])), null);
  assert.deepEqual(parseSavedViews(JSON.stringify([{ name: "条件", view: { ...view, count: 10 }, results: ["repo"] }])), [{ name: "条件", view }]);
});

test("branch selection URL preserves home conditions and requires a known path and branch", async () => {
  const { homeAgentReportHref } = await import("../app/home-overview.mjs");
  const href = (path, branch, query) => homeAgentReportHref({ id: "/repo", main_path: path }, { branch, worktree: null }, new Map(), query);
  const home = "q=hello&agent=blocked&density=compact";
  const url = new URL(href("/repo/a b", "feature/a&b", home), "http://localhost");
  assert.equal(url.pathname, "/project");
  assert.deepEqual(Object.fromEntries(url.searchParams), { path: "/repo/a b", tab: "flow", range: "7d", lane: "branch:feature/a&b", home });
  assert.equal(new URL(href("/repo", "main", ""), "http://localhost").searchParams.has("home"), false);
  for (const missing of [null, undefined, ""]) {
    assert.equal(href(missing, "main", home), null);
    assert.equal(href("/repo", missing, home), null);
  }
});
