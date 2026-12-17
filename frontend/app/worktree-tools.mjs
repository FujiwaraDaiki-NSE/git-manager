/*
 * Pure helpers for the worktree inventory.  The worktree snapshot is the
 * source of truth for inventory membership; a lane is supplemental context
 * and is linked only when its path is exactly equal to the worktree path.
 */

import { agentTaskState } from "./agent-overview.mjs";
import { AGENT_DECISION_STATUSES } from "./agent-timeline-tools.mjs";
import { missingLocalTrackingRefLabel } from "./upstream-label.mjs";

export const WORKTREE_STATE_FILTERS = Object.freeze(/** @type {const} */ ([
  "all",
  "main",
  "ok",
  "detached",
  "prunable",
  "git-dir-missing",
  "locked",
  "unknown",
]));

export const WORKTREE_HEALTH_FILTERS = Object.freeze([
  "all",
  "dirty",
  "conflict",
  "clean",
  "unknown",
]);

export const WORKTREE_SYNC_FILTERS = Object.freeze(/** @type {const} */ ([
  "all",
  "ahead",
  "behind",
  "diverged",
  "synced",
  "upstream-gone",
  "no-upstream",
  "unknown",
]));

export const WORKTREE_STATE_LABELS = Object.freeze({
  all: "すべて",
  main: "メイン作業場所",
  ok: "利用可能",
  detached: "detached",
  prunable: "参照先なし",
  "git-dir-missing": "Git管理ディレクトリなし",
  locked: "ロック中",
  unknown: "状態未取得",
});

export const WORKTREE_HEALTH_LABELS = Object.freeze({
  all: "すべて",
  dirty: "変更あり",
  conflict: "競合",
  clean: "変更なし",
  unknown: "未取得",
});

export const WORKTREE_SYNC_LABELS = Object.freeze({
  all: "すべて",
  ahead: "ahead（追跡先より先行）",
  behind: "behind（追跡先より遅れ）",
  diverged: "分岐",
  synced: "同期済み",
  "upstream-gone": missingLocalTrackingRefLabel,
  "no-upstream": "追跡先なし",
  unknown: "同期状態未取得",
});

export const WORKTREE_UPSTREAM_FILTER_LABELS = Object.freeze({
  all: "すべて",
  "no-upstream": "追跡先なし",
  unknown: "追跡先未取得",
});

export const WORKTREE_HEAD_FILTER_LABELS = Object.freeze({
  all: "すべて",
  duplicate: "同じHEADのみ",
});

export const WORKTREE_ORDER_LABELS = Object.freeze({
  status: "状態順",
  branch: "ブランチ順",
  path: "パス順",
  "last-commit": "最終コミットが古い順",
  "upstream-behind": "追跡先からの遅れが多い順",
  "upstream-ahead": "追跡先より先行している件数が多い順",
  "agent-report": "agent最終報告が新しい順",
});

export const WORKTREE_DEFAULT_FILTERS = Object.freeze({
  query: "",
  state: "all",
  health: "all",
  sync: "all",
  branch: "all",
  upstream: "all",
  head: "all",
  agent: "all",
  reportTime: "all",
  operation: "all",
  cleanup: "all",
  minAhead: "",
  minBehind: "",
});

/** @type {Array<[string, keyof typeof WORKTREE_DEFAULT_FILTERS, (value: string) => boolean]>} */
export const worktreeUrlFilters = [
  ["worktreeQuery", "query", () => true],
  ["worktreeState", "state", (value) => WORKTREE_STATE_FILTERS.includes(value)],
  ["worktreeHealth", "health", (value) => WORKTREE_HEALTH_FILTERS.includes(value)],
  ["worktreeSync", "sync", (value) => WORKTREE_SYNC_FILTERS.includes(value)],
  ["worktreeBranch", "branch", (value) => /^(all|detached|unknown|branch:\S+)$/u.test(value)],
  ["worktreeUpstream", "upstream", (value) => /^(all|no-upstream|unknown|upstream:\S+)$/u.test(value)],
  ["worktreeHead", "head", (value) => Object.hasOwn(WORKTREE_HEAD_FILTER_LABELS, value)],
  ["worktreeAgent", "agent", (value) => value === "all" || value === "decision" || value === "waiting_for_user"],
  ["worktreeReportTime", "reportTime", (value) => value === "all" || value === "head-newer"],
  ["worktreeOperation", "operation", (value) => value === "all" || value === "in-progress"],
  ["worktreeCleanup", "cleanup", (value) => value === "all" || value === "merged-clean" || value === "merged-dirty"],
  ["worktreeMinAhead", "minAhead", (value) => parseWorktreeSyncThreshold(value).valid],
  ["worktreeMinBehind", "minBehind", (value) => parseWorktreeSyncThreshold(value).valid],
];

export function parseWorktreeUrl(search) {
  const params = new URLSearchParams(search);
  const filters = { ...WORKTREE_DEFAULT_FILTERS };
  const invalidParams = [];
  for (const [param, key, isValid] of worktreeUrlFilters) {
    const values = params.getAll(param);
    if (values.length === 0) continue;
    if (values.length !== 1 || !isValid(values[0])) invalidParams.push(param);
    else filters[key] = values[0];
  }
  const orders = params.getAll("worktreeOrder");
  const order = orders.length === 1 && Object.hasOwn(WORKTREE_ORDER_LABELS, orders[0])
    ? /** @type {keyof typeof WORKTREE_ORDER_LABELS} */ (orders[0])
    : null;
  if (orders.length > 0 && order === null) invalidParams.push("worktreeOrder");

  const views = params.getAll("worktreeView");
  /** @type {"list" | "directory" | null} */
  const view = views.length === 1 && (views[0] === "list" || views[0] === "directory") ? views[0] : null;
  if (views.length > 0 && view === null) invalidParams.push("worktreeView");

  return { filters, order, view, invalidParams };
}

/**
 * @param {string} href
 * @param {string} projectPath
 * @param {Record<keyof typeof WORKTREE_DEFAULT_FILTERS, string>} filters
 * @param {keyof typeof WORKTREE_ORDER_LABELS} order
 * @param {"list" | "directory"} view
 */
export function buildWorktreeShareUrl(href, projectPath, filters, order, view) {
  const url = new URL(href);
  url.search = new URLSearchParams({ path: projectPath, tab: "info" }).toString();
  for (const [param, key] of worktreeUrlFilters) {
    if (filters[key] !== WORKTREE_DEFAULT_FILTERS[key]) url.searchParams.set(param, filters[key]);
  }
  url.searchParams.set("worktreeOrder", order);
  url.searchParams.set("worktreeView", view);
  url.hash = "worktree-explorer-title";
  return url.href;
}

/** Return the final path component without making a platform-specific API call. */
export function basename(value) {
  if (typeof value !== "string" || value.length === 0) return "";
  const withoutTrailingSeparators = value.replace(/[\\/]+$/, "");
  if (withoutTrailingSeparators.length === 0) return value;
  const separator = Math.max(
    withoutTrailingSeparators.lastIndexOf("/"),
    withoutTrailingSeparators.lastIndexOf("\\"),
  );
  return withoutTrailingSeparators.slice(separator + 1);
}

export function normalizedWorktreeQuery(value) {
  return typeof value === "string" ? value.trim().toLocaleLowerCase() : "";
}

function exactLaneForPath(path, lanes) {
  let match = null;
  let count = 0;
  for (const lane of lanes) {
    if (lane && lane.path === path) {
      match = lane;
      count += 1;
    }
  }
  return count === 1 ? match : null;
}

/** Build inventory rows from project.worktrees while linking only exact lane paths. */
export function buildWorktreeInventory(project) {
  return project.worktrees.map((worktree) => ({
    worktree,
    lane: exactLaneForPath(worktree.path, project.lanes),
  }));
}

/**
 * Group the filtered and sorted rows by their POSIX parent path, preserving row order.
 * @template {{ worktree: { path: string } }} Row
 * @param {Row[]} rows
 */
export function groupWorktreesByDirectory(rows) {
  /** @type {Map<string | null, Row[]>} */
  const groups = new Map();
  for (const row of rows) {
    const path = row.worktree.path.replace(/\/+$/, "");
    const separator = path.lastIndexOf("/");
    const directory = row.worktree.path.startsWith("/") && separator <= 0
      ? "/"
      : separator < 0 ? null : path.slice(0, separator);
    const group = groups.get(directory);
    if (group === undefined) groups.set(directory, [row]);
    else group.push(row);
  }
  return groups;
}

/** @param {ReturnType<typeof buildWorktreeInventory>} rows */
export function summarizeWorktreeDirectory(rows) {
  return {
    count: rows.length,
    decisionCount: rows.filter((row) => worktreeAgentMatches(row, "decision")).length,
    dirtyCount: rows.filter((row) => worktreeHealthMatches(row, "dirty")).length,
  };
}

/**
 * Keep the upstream-only SHA list in API order and enrich it from exact matches.
 * @param {import("./types").ProjectLane | null} lane
 * @param {ReadonlyMap<string, string>} subjectsByHash
 */
export function worktreeUnpushedCommits(lane, subjectsByHash) {
  const hashes = lane?.unpushed_commits;
  if (!Array.isArray(hashes)) return null;
  return hashes.map((hash) => ({ hash, subject: subjectsByHash.get(hash) }));
}

/** Index the full commit hashes from API lists by their exact inventory paths.
 * @param {ReturnType<typeof buildWorktreeInventory>} rows
 */
export function worktreePathsByUnpushedCommit(rows) {
  /** @type {Map<string, Set<string>>} */
  const pathsByHash = new Map();
  for (const { worktree, lane } of rows) {
    if (!Array.isArray(lane?.unpushed_commits)) continue;
    for (const hash of lane.unpushed_commits) {
      let paths = pathsByHash.get(hash);
      if (paths === undefined) {
        paths = new Set();
        pathsByHash.set(hash, paths);
      }
      paths.add(worktree.path);
    }
  }
  return pathsByHash;
}

/** @param {{ worktree: { path: string }, lane: import("./types").ProjectLane | null }} row */
export function worktreeAgentReport(row) {
  const agent = row.lane?.agent;
  if (!agent || agent.worktree !== row.worktree.path) return null;
  const status = agentTaskState(agent);
  return status === null ? null : { status, summary: agent.summary };
}

/** The raw worktree state remains independent from main/detached identity flags. */
export function worktreeState(worktree) {
  if (worktree.state === "prunable") return "prunable";
  if (worktree.git_dir_missing === true) return "git-dir-missing";
  if (worktree.state === "locked") return "locked";
  if (worktree.state === "ok") return "ok";
  return "unknown";
}

export function worktreeStateTokens(worktree) {
  /** @type {Array<keyof typeof WORKTREE_STATE_LABELS>} */
  const tokens = [];
  if (worktree.is_main === true) tokens.push("main");
  if (worktree.detached === true) tokens.push("detached");
  const state = worktreeState(worktree);
  tokens.push(state);
  if (state === "git-dir-missing" && worktree.state === "locked") tokens.push("locked");
  return tokens;
}

export function worktreeStateLabel(worktree) {
  return WORKTREE_STATE_LABELS[worktreeState(worktree)];
}

export function worktreeStateMatches(row, filter) {
  const worktree = row.worktree;
  switch (filter) {
    case "all": return true;
    case "main": return worktree.is_main === true;
    case "detached": return worktree.detached === true;
    case "locked": return worktree.state === "locked";
    default: return worktreeState(worktree) === filter;
  }
}

/** Worktree health is known only when both dirty and conflict facts are known. */
export function worktreeHealth(row) {
  const lane = row.lane;
  if (!lane) return "unknown";
  if (lane.conflict === true) return "conflict";
  if (lane.dirty === true) return "dirty";
  if (lane.conflict === false && lane.dirty === false) return "clean";
  return "unknown";
}

export function worktreeHealthTokens(row) {
  const lane = row.lane;
  if (!lane) return ["unknown"];
  const tokens = [];
  if (lane.dirty === true) tokens.push("dirty");
  if (lane.conflict === true) tokens.push("conflict");
  if (lane.dirty === false && lane.conflict === false) tokens.push("clean");
  if (
    lane.dirty === null || lane.dirty === undefined
    || lane.conflict === null || lane.conflict === undefined
  ) tokens.push("unknown");
  if (tokens.length === 0) tokens.push("unknown");
  return tokens;
}

export function worktreeHealthMatches(row, filter) {
  if (filter === "all") return true;
  const lane = row.lane;
  if (filter === "dirty") return lane?.dirty === true;
  if (filter === "conflict") return lane?.conflict === true;
  if (filter === "clean") return lane?.dirty === false && lane?.conflict === false;
  if (filter === "unknown") {
    return !lane
      || lane.dirty === null || lane.dirty === undefined
      || lane.conflict === null || lane.conflict === undefined;
  }
  return false;
}

/**
 * Classify only the upstream facts published on the linked lane.  A missing
 * lane, missing upstream field, or incomplete/invalid tracking counts is
 * explicitly unknown; default-branch counts are a different relation.
 */
export function worktreeSync(row) {
  const lane = row.lane;
  if (!lane) return "unknown";
  if (lane.destinations?.upstream_gone === true) return "upstream-gone";
  if (lane.upstream === null) return "no-upstream";
  if (typeof lane.upstream !== "string" || lane.upstream.length === 0) return "unknown";
  const ahead = lane.upstream_ahead;
  const behind = lane.upstream_behind;
  if (!Number.isInteger(ahead) || ahead < 0 || !Number.isInteger(behind) || behind < 0) return "unknown";
  if (ahead === 0 && behind === 0) return "synced";
  if (ahead > 0 && behind === 0) return "ahead";
  if (ahead === 0 && behind > 0) return "behind";
  if (ahead > 0 && behind > 0) return "diverged";
  return "unknown";
}

export function worktreeSyncLabel(row) {
  return WORKTREE_SYNC_LABELS[worktreeSync(row)];
}

export function worktreeSyncMatches(row, filter) {
  return filter === "all" || worktreeSync(row) === filter;
}

/**
 * Preserve the distinction between an explicit null upstream and an absent fact.
 * @returns {"unknown" | "no-upstream" | `upstream:${string}`}
 */
export function worktreeUpstreamKey(row) {
  const lane = row.lane;
  if (!lane) return "unknown";
  if (lane.upstream === null) return "no-upstream";
  if (typeof lane.upstream !== "string" || lane.upstream.length === 0) return "unknown";
  return `upstream:${lane.upstream}`;
}

/** @param {ReturnType<typeof buildWorktreeInventory>} rows */
export function sharedWorktreeUpstreams(rows) {
  /** @type {Map<`upstream:${string}`, Set<string>>} */
  const pathsByUpstream = new Map();
  for (const row of rows) {
    const key = worktreeUpstreamKey(row);
    const path = row.worktree.path;
    if (key === "unknown" || key === "no-upstream" || typeof path !== "string" || path.length === 0) continue;
    const paths = pathsByUpstream.get(key) ?? new Set();
    paths.add(path);
    pathsByUpstream.set(key, paths);
  }
  return [...pathsByUpstream]
    .filter(([, paths]) => paths.size >= 2)
    .map(([key, paths]) => ({ key, count: paths.size }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function worktreeUpstreamFilterValue(upstream) {
  if (typeof upstream !== "string" || upstream.length === 0) return null;
  return `upstream:${upstream}`;
}

export function worktreeUpstreamMatches(row, filter) {
  return filter === "all" || worktreeUpstreamKey(row) === filter;
}

function validSyncThreshold(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Parse the optional UI threshold without turning an invalid value into "no filter". */
export function parseWorktreeSyncThreshold(value) {
  if (typeof value !== "string") return { value: null, valid: false };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { value: null, valid: true };
  if (!/^\d+$/.test(trimmed)) return { value: null, valid: false };
  const parsed = Number(trimmed);
  return validSyncThreshold(parsed)
    ? { value: parsed, valid: true }
    : { value: null, valid: false };
}

/** Apply minimum ahead/behind thresholds only to validated, known tracking counts. */
export function worktreeSyncThresholdsMatch(row, minAhead, minBehind) {
  if (minAhead !== null && !validSyncThreshold(minAhead)) return false;
  if (minBehind !== null && !validSyncThreshold(minBehind)) return false;
  if (minAhead === null && minBehind === null) return true;
  const lane = row.lane;
  const sync = worktreeSync(row);
  if (!lane || sync === "unknown" || sync === "no-upstream" || sync === "upstream-gone") return false;
  const ahead = lane.upstream_ahead;
  const behind = lane.upstream_behind;
  if (!validSyncThreshold(ahead) || !validSyncThreshold(behind)) return false;
  return (minAhead === null || ahead >= minAhead) && (minBehind === null || behind >= minBehind);
}

export function worktreeHeadKey(row) {
  const head = row.worktree?.head;
  return typeof head === "string" && head.length > 0 && !isUnbornWorktreeHead(head) ? head : null;
}

/** Git lists an all-zero HEAD before the first commit. */
function isUnbornWorktreeHead(head) {
  return typeof head === "string" && /^0+$/u.test(head);
}

export function hasComparableWorktreeHead(head) {
  return typeof head === "string"
    && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(head)
    && !isUnbornWorktreeHead(head);
}

export function worktreeHeadLabel(row) {
  if (isUnbornWorktreeHead(row.worktree.head)) return "初回コミット前";
  const head = worktreeHeadKey(row);
  return head === null ? "HEAD 未取得" : head.slice(0, 10);
}

export function duplicateWorktreeHeadKeys(rows) {
  const counts = new Map();
  for (const row of rows) {
    const head = worktreeHeadKey(row);
    if (head !== null) counts.set(head, (counts.get(head) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([head]) => head));
}

export function worktreeHeadMatches(row, filter, duplicateHeads, query) {
  if (filter === "all") return true;
  const head = worktreeHeadKey(row);
  if (filter !== "duplicate" || head === null || !duplicateHeads.has(head)) return false;
  const normalized = normalizedWorktreeQuery(query);
  // A full SHA selects one group, even if another group's path contains that SHA.
  return !hasComparableWorktreeHead(normalized) || head.toLowerCase() === normalized;
}

/** Group known HEADs so operators can compare worktree paths sharing one commit. */
export function summarizeWorktreeHeads(rows) {
  const grouped = new Map();
  let unknownCount = 0;
  let unbornCount = 0;
  for (const row of rows) {
    if (isUnbornWorktreeHead(row.worktree.head)) {
      unbornCount += 1;
      continue;
    }
    const head = worktreeHeadKey(row);
    if (head === null) {
      unknownCount += 1;
      continue;
    }
    const paths = grouped.get(head) ?? [];
    paths.push(typeof row.worktree.path === "string" && row.worktree.path.length > 0 ? row.worktree.path : "パス未取得");
    grouped.set(head, paths);
  }
  const groups = [...grouped.entries()]
    .map(([head, paths]) => ({ head, paths: [...paths].sort((a, b) => a.localeCompare(b)), count: paths.length }))
    .sort((a, b) => b.count - a.count || a.head.localeCompare(b.head));
  return {
    uniqueCount: groups.length,
    duplicateCount: groups.filter((group) => group.count > 1).length,
    unknownCount,
    unbornCount,
    groups,
  };
}

/** Return the exact branch option key used by the worktree branch selector. */
export function worktreeBranchFilterValue(branch) {
  if (typeof branch !== "string" || branch.length === 0) return null;
  return `branch:${branch}`;
}

/** Preserve detached and missing branch facts as separate selector values. */
export function worktreeBranchKey(row) {
  const branch = worktreeBranchFilterValue(row.worktree.branch);
  if (branch !== null) return branch;
  if (row.worktree.detached === true) return "detached";
  return "unknown";
}

export function worktreeBranchMatches(row, filter) {
  return filter === "all" || worktreeBranchKey(row) === filter;
}

export function worktreeBranchLabel(row) {
  const branch = worktreeBranchKey(row);
  if (branch === "detached") return "detached HEAD";
  if (branch === "unknown") return "ブランチ未取得";
  return row.worktree.branch;
}

function searchableValues(row) {
  const worktree = row.worktree;
  const lane = row.lane;
  const agent = worktreeAgentReport(row) === null ? null : lane.agent;
  return [
    worktree.path,
    basename(worktree.path),
    worktree.branch,
    worktree.head,
    lane?.id,
    lane?.name,
    lane?.branch,
    agent?.summary,
    agent?.decision?.question,
    worktreeState(worktree),
    ...worktreeStateTokens(worktree),
    worktreeHealth(row),
  ];
}

export function worktreeMatchesSearch(row, query) {
  const normalized = normalizedWorktreeQuery(query);
  if (!normalized) return true;
  return searchableValues(row).some(
    (value) => typeof value === "string" && value.toLocaleLowerCase().includes(normalized),
  );
}

function worktreeAgentMatches(row, filter) {
  if (filter === "all") return true;
  const status = worktreeAgentReport(row)?.status;
  if (filter === "decision") return AGENT_DECISION_STATUSES.includes(status);
  return filter === "waiting_for_user" && status === "waiting_for_user";
}

export function filterWorktreeInventory(rows, options) {
  const query = normalizedWorktreeQuery(options.query);
  const state = options.state;
  const health = options.health;
  const sync = options.sync;
  const branch = options.branch;
  const upstream = options.upstream;
  const head = options.head;
  const duplicateHeads = head === "duplicate" ? duplicateWorktreeHeadKeys(rows) : new Set();
  const agent = options.agent;
  const minAhead = options.minAhead;
  const minBehind = options.minBehind;
  return rows.filter((row) => (
    worktreeMatchesSearch(row, query)
    && worktreeStateMatches(row, state)
    && worktreeHealthMatches(row, health)
    && worktreeSyncMatches(row, sync)
    && worktreeBranchMatches(row, branch)
    && worktreeUpstreamMatches(row, upstream)
    && worktreeHeadMatches(row, head, duplicateHeads, query)
    && worktreeAgentMatches(row, agent)
    && (options.reportTime === "all" || (options.reportTime === "head-newer" && worktreeReportBeforeHead(row) !== null))
    && (options.operation === "all" || (options.operation === "in-progress" && row.lane?.operations?.length > 0))
    && (options.cleanup === "all" || (options.cleanup === "merged-clean"
      && row.worktree.is_main === false
      && row.worktree.state === "ok"
      && row.worktree.git_dir_missing === false
      && row.lane?.merged === true
      && worktreeHealthMatches(row, "clean")) || (options.cleanup === "merged-dirty"
      && row.worktree.is_main === false
      && row.lane?.merged === true
      && row.lane.dirty === true))
    && worktreeSyncThresholdsMatch(row, minAhead, minBehind)
  ));
}

function compareNullableText(a, b) {
  const aKnown = typeof a === "string" && a.length > 0;
  const bKnown = typeof b === "string" && b.length > 0;
  if (aKnown !== bKnown) return aKnown ? -1 : 1;
  if (!aKnown && !bKnown) return 0;
  return a.localeCompare(b);
}

function branchSortValue(row) {
  // project.worktrees owns branch membership; lane.branch is for linked details.
  return row.worktree.branch;
}

function statusRank(row) {
  const health = worktreeHealth(row);
  if (health === "conflict") return 0;
  if (health === "dirty") return 1;
  const state = worktreeState(row.worktree);
  if (state === "prunable" || state === "git-dir-missing") return 2;
  if (state === "locked") return 3;
  if (state === "unknown") return 7;
  if (row.worktree.detached === true) return 4;
  if (row.worktree.is_main === true) return 5;
  if (state === "ok") return 6;
  return 7;
}

/** @param {{ lane: import("./types").ProjectLane | null }} row */
export function worktreeLastCommitDate(row) {
  const value = row.lane?.last_commit?.date;
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** @param {{ worktree: { path: string }, lane: import("./types").ProjectLane | null }} row */
export function worktreeAgentReportDate(row) {
  const agent = row.lane?.agent;
  if (agent?.worktree !== row.worktree.path || typeof agent.occurred_at !== "string") return null;
  const reportDate = new Date(agent.occurred_at);
  return Number.isNaN(reportDate.getTime()) ? null : reportDate;
}

/** @param {{ worktree: { path: string }, lane: import("./types").ProjectLane | null }} row */
export function worktreeReportBeforeHead(row) {
  const reportDate = worktreeAgentReportDate(row);
  const commitDate = worktreeLastCommitDate(row);
  if (commitDate === null || reportDate === null) return null;
  return commitDate.getTime() > reportDate.getTime() ? reportDate : null;
}

/**
 * @param {{ lane: import("./types").ProjectLane | null }} row
 * @param {"upstream_behind" | "upstream_ahead"} field
 */
function worktreeUpstreamCount(row, field) {
  const lane = row.lane;
  if (!lane?.upstream || lane.destinations?.upstream_gone === true) return null;
  const count = lane[field];
  return typeof count === "number" && validSyncThreshold(count) ? count : null;
}

/** Return a sorted copy; the caller's authoritative array is never mutated. */
export function sortWorktreeInventory(rows, order) {
  return [...rows].sort((a, b) => {
    if (order === "branch") {
      const branch = compareNullableText(branchSortValue(a), branchSortValue(b));
      if (branch !== 0) return branch;
    } else if (order === "path") {
      const path = compareNullableText(a.worktree.path, b.worktree.path);
      if (path !== 0) return path;
    } else if (order === "status") {
      const status = statusRank(a) - statusRank(b);
      if (status !== 0) return status;
    } else if (order === "last-commit") {
      const aDate = worktreeLastCommitDate(a);
      const bDate = worktreeLastCommitDate(b);
      if (aDate === null && bDate !== null) return 1;
      if (aDate !== null && bDate === null) return -1;
      if (aDate !== null && bDate !== null) {
        const date = aDate.getTime() - bDate.getTime();
        if (date !== 0) return date;
      }
    } else if (order === "upstream-behind" || order === "upstream-ahead") {
      const field = order === "upstream-behind" ? "upstream_behind" : "upstream_ahead";
      const aCount = worktreeUpstreamCount(a, field);
      const bCount = worktreeUpstreamCount(b, field);
      if (aCount === null && bCount !== null) return 1;
      if (aCount !== null && bCount === null) return -1;
      if (aCount !== null && bCount !== null && aCount !== bCount) return bCount - aCount;
    } else if (order === "agent-report") {
      const aDate = worktreeAgentReportDate(a);
      const bDate = worktreeAgentReportDate(b);
      if (aDate === null && bDate !== null) return 1;
      if (aDate !== null && bDate === null) return -1;
      if (aDate !== null && bDate !== null && aDate.getTime() !== bDate.getTime()) {
        return bDate.getTime() - aDate.getTime();
      }
    }
    const path = compareNullableText(a.worktree.path, b.worktree.path);
    if (path !== 0) return path;
    return String(a.worktree.head ?? "").localeCompare(String(b.worktree.head ?? ""));
  });
}

export function summarizeWorktreeInventory(rows) {
  const count = (predicate) => rows.reduce((total, row) => total + (predicate(row) ? 1 : 0), 0);
  return {
    total: rows.length,
    main: count((row) => worktreeStateMatches(row, "main")),
    ok: count((row) => worktreeStateMatches(row, "ok")),
    detached: count((row) => worktreeStateMatches(row, "detached")),
    prunable: count((row) => worktreeStateMatches(row, "prunable")),
    locked: count((row) => worktreeStateMatches(row, "locked")),
    unknown: count((row) => worktreeStateMatches(row, "unknown")),
    dirty: count((row) => row.lane?.dirty === true),
    conflict: count((row) => row.lane?.conflict === true),
    healthUnknown: count((row) => worktreeHealthTokens(row).includes("unknown")),
  };
}

/** POSIX shell single-quote escaping. The input must be the actual path string. */
export function shellQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function worktreePrunePreviewCommand(mainPath) {
  return `git -C ${shellQuote(mainPath)} worktree prune --dry-run --verbose`;
}

export function worktreeCdCommand(worktree) {
  const { path, state } = worktree;
  if (state === "prunable" || typeof path !== "string" || path.length === 0) return null;
  return `cd -- ${shellQuote(path)}`;
}

/** Serialize one shell command per currently visible worktree. */
export function worktreeCdCommands(rows) {
  return rows
    .map((row) => worktreeCdCommand(row.worktree))
    .filter((command) => command !== null)
    .join("\n");
}

function tsvCell(value) {
  if (value === null || value === undefined) return "";
  const text = String(value)
    .replace(/\t/g, " ")
    .replace(/\r\n|\r|\n/g, " ");
  // Prefix spreadsheet formula-like cells after removing delimiter/newline risk.
  return /^[\s\uFEFF]*[=+\-@]/.test(text) ? `'${text}` : text;
}

export const escapeTsvCell = tsvCell;

export const WORKTREE_TSV_HEADERS = Object.freeze([
  "path",
  "branch",
  "head",
  "state",
  "is_main",
  "detached",
  "dirty",
  "conflict",
  "lane_id",
  "upstream",
  "upstream_ahead",
  "upstream_behind",
  "upstream_sync",
  "git_dir_missing",
]);

/** Serialize only the supplied, already-filtered inventory rows. */
export function worktreeInventoryTsv(rows) {
  const lines = [WORKTREE_TSV_HEADERS.map(tsvCell).join("\t")];
  for (const row of rows) {
    const lane = row.lane;
    const sync = worktreeSync(row);
    lines.push([
      row.worktree.path,
      row.worktree.branch,
      row.worktree.head,
      row.worktree.state,
      row.worktree.is_main,
      row.worktree.detached,
      lane?.dirty,
      lane?.conflict,
      lane?.id,
      lane?.upstream,
      sync === "upstream-gone" ? null : lane?.upstream_ahead,
      sync === "upstream-gone" ? null : lane?.upstream_behind,
      sync,
      row.worktree.git_dir_missing,
    ].map(tsvCell).join("\t"));
  }
  return `${lines.join("\n")}\n`;
}

function metadataRow(row) {
  const worktree = row.worktree;
  const lane = row.lane;
  const sync = worktreeSync(row);
  const upstreamPresent = Boolean(lane && Object.prototype.hasOwnProperty.call(lane, "upstream"));
  return {
    path: worktree.path,
    branch: worktree.branch,
    head: worktree.head,
    state: worktree.state,
    git_dir_missing: worktree.git_dir_missing,
    is_main: worktree.is_main,
    detached: worktree.detached,
    lane: lane ? {
      id: lane.id,
      name: lane.name,
      branch: lane.branch,
      dirty: lane.dirty ?? null,
      conflict: lane.conflict ?? null,
      upstream: lane.upstream ?? null,
      upstream_present: upstreamPresent,
      upstream_ahead: sync === "upstream-gone" ? null : lane.upstream_ahead ?? null,
      upstream_behind: sync === "upstream-gone" ? null : lane.upstream_behind ?? null,
    } : null,
    upstream_sync: sync,
  };
}

/** Serialize only the currently filtered rows while retaining explicit unknown facts. */
export function worktreeInventoryJson(rows, context) {
  return `${JSON.stringify({
    project: context.project,
    main_path: context.mainPath,
    row_count: rows.length,
    filters: context.filters,
    order: context.order,
    worktrees: rows.map(metadataRow),
  }, null, 2)}\n`;
}

function markdownCell(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r\n|\r|\n/g, " ");
}

/** Build a readable Markdown table from the currently displayed inventory. */
export function worktreeInventoryMarkdown(rows, context) {
  const lines = [
    `# Worktree inventory: ${markdownCell(context.project)}`,
    "",
    `作業場所: \`${markdownCell(context.mainPath)}\``,
    `表示件数: ${rows.length}`,
    `並び順: ${markdownCell(context.order)}`,
    "",
    "| Path | Branch | HEAD | State | Health | Upstream | Ahead | Behind |",
    "| --- | --- | --- | --- | --- | --- | ---: | ---: |",
  ];
  for (const row of rows) {
    const upstreamGone = worktreeSync(row) === "upstream-gone";
    const upstream = worktreeUpstreamKey(row).replace(/^upstream:/, "");
    const upstreamLabel = upstreamGone ? `${upstream} · ${missingLocalTrackingRefLabel}` : upstream;
    const ahead = upstreamGone ? null : row.lane?.upstream_ahead;
    const behind = upstreamGone ? null : row.lane?.upstream_behind;
    lines.push(`| ${markdownCell(row.worktree.path)} | ${markdownCell(worktreeBranchLabel(row))} | ${markdownCell(worktreeHeadLabel(row))} | ${markdownCell(worktreeStateLabel(row.worktree))} | ${markdownCell(worktreeHealth(row))} | ${markdownCell(upstreamLabel)} | ${markdownCell(ahead ?? "未取得")} | ${markdownCell(behind ?? "未取得")} |`);
  }
  return `${lines.join("\n")}\n`;
}

/** Serialize a deterministic path-to-full-HEAD mapping for scripts and review. */
export function worktreePathHeadJson(rows) {
  const mapping = {};
  for (const row of [...rows].sort((a, b) => String(a.worktree.path ?? "").localeCompare(String(b.worktree.path ?? "")))) {
    const path = row.worktree.path;
    if (typeof path !== "string" || path.length === 0) continue;
    mapping[path] = worktreeHeadKey(row);
  }
  return `${JSON.stringify(mapping, null, 2)}\n`;
}
