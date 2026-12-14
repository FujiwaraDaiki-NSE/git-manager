/**
 * Pure data helpers for the merged pull request explorer.
 *
 * The backend attaches merged PRs to branch rows. A PR can therefore appear
 * on more than one row, while branch_rows === null means that coverage is
 * unknown rather than empty.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const PR_RANGES = new Set(["7", "30", "all", "custom"]);

function isEmptyFilter(value) {
  return value === null || value === "";
}

function assertExplicitFilterOptions(options) {
  if (options === null || typeof options !== "object") {
    throw new TypeError("PR filter options must be provided explicitly");
  }
  const required = ["query", "target", "source", "range", "startDate", "endDate", "observedAt"];
  if (required.some((key) => options[key] === undefined)) {
    throw new TypeError(`${required.join(", ")} must be provided explicitly; use null or an empty string for no filter`);
  }
}

function daysInMonth(year, month) {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Return the exact YYYY-MM-DD value when it is a real calendar date. */
function parseCalendarDate(value) {
  if (isEmptyFilter(value) || typeof value !== "string") return null;
  const match = CALENDAR_DATE_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return value;
}

/** Explain malformed or reversed inclusive calendar boundaries. */
export function pullRequestDateRangeError(startDate, endDate) {
  if (startDate === undefined || endDate === undefined) {
    throw new TypeError("startDate and endDate must be provided explicitly; use null or an empty string for no filter");
  }
  const start = parseCalendarDate(startDate);
  const end = parseCalendarDate(endDate);
  if (!isEmptyFilter(startDate) && start === null) return "開始日は有効な日付（YYYY-MM-DD）で指定してください。";
  if (!isEmptyFilter(endDate) && end === null) return "終了日は有効な日付（YYYY-MM-DD）で指定してください。";
  if (start !== null && end !== null && start > end) return "開始日は終了日以前の日付にしてください。";
  return null;
}

function pullRequestTimestamp(value) {
  if (typeof value !== "string" || value.length === 0) return NaN;
  // Date.parse silently normalizes some malformed calendar values. Validate the
  // calendar component first so an unknown merge date stays unknown.
  if (parseCalendarDate(value.slice(0, 10)) === null) return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : NaN;
}

/** Convert a merged-at instant to the browser's local inclusive calendar date. */
export function localCalendarDate(value) {
  const timestamp = pullRequestTimestamp(value);
  if (!Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function normalizePullRequest(value) {
  return {
    number: value.number,
    url: value.url,
    title: value.title ?? null,
    source: value.source,
    target: value.target,
    commit_hash: value.commit_hash,
    head_hash: value.head_hash,
    merged_at: value.merged_at,
  };
}

function canonicalUrl(value) {
  return value.trim().replace(/\/$/u, "").toLocaleLowerCase();
}

/** Deduplicate records by the backend PR URL and preserve the first record. */
export function dedupePullRequests(records) {
  const seen = new Set();
  const result = [];
  for (const value of records) {
    const record = normalizePullRequest(value);
    const key = canonicalUrl(record.url);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(record);
  }
  return result;
}

/** Flatten project branch rows while keeping null coverage explicit. */
export function collectMergedPullRequests(project) {
  if (project.branch_rows === null) return [];
  const records = project.branch_rows.flatMap((row) => row.pull_requests);
  return dedupePullRequests(records);
}

function queryText(record) {
  return [
    String(record.number),
    `#${record.number}`,
    record.url,
    record.title,
    record.source,
    record.target,
    record.commit_hash,
    record.head_hash,
    record.merged_at,
  ].filter((value) => value !== null && value !== undefined).join(" ").toLocaleLowerCase();
}

/** @param {string | null} base @param {string | null} target */
export function pullRequestComparisonRevisions(base, target) {
  const sha = /^[a-f0-9]{40}$/iu;
  if (typeof base !== "string" || typeof target !== "string" || !sha.test(base) || !sha.test(target)) return null;
  return { base, target };
}

/**
 * @param {{path: string, old_path?: string | null}[]} first
 * @param {{path: string, old_path?: string | null}[]} second
 */
export function commonPullRequestFilePaths(first, second) {
  /** @param {{path: string, old_path?: string | null}} file */
  const touchedPaths = ({ path, old_path }) => typeof old_path === "string" ? [path, old_path] : [path];
  const secondPaths = new Set(second.flatMap(touchedPaths));
  return [...new Set(first.flatMap(touchedPaths).filter((path) => secondPaths.has(path)))].sort();
}

function parsePrDate(value) {
  const parsed = pullRequestTimestamp(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Extract the branch portion of a backend target such as owner/repo:main. */
export function targetBranchName(value) {
  if (typeof value !== "string") return "";
  const separator = value.lastIndexOf(":");
  return separator >= 0 ? value.slice(separator + 1) : value;
}

/** Describe a date window anchored to the project snapshot's observed_at. */
function pullRequestDateWindow(range, observedAt, startDate, endDate) {
  const error = pullRequestDateRangeError(startDate, endDate);
  if (error) {
    return { range, state: "invalid", start: null, end: null, startDate, endDate, error };
  }
  if (!PR_RANGES.has(range)) {
    return { range, state: "invalid", start: null, end: null, startDate, endDate, error: "期間の指定を認識できません。" };
  }
  if (range === "custom") {
    const localStart = parseCalendarDate(startDate);
    const localEnd = parseCalendarDate(endDate);
    if (localStart === null && localEnd === null) {
      return { range, state: "all", start: null, end: null, startDate: null, endDate: null, error: null };
    }
    return { range, state: "local_calendar", start: null, end: null, startDate: localStart, endDate: localEnd, error: null };
  }
  if (range === "all") return { range, state: "all", start: null, end: null, startDate: null, endDate: null, error: null };
  if (typeof observedAt !== "number" || !Number.isFinite(observedAt)) {
    return { range, state: "unknown", start: null, end: null, startDate: null, endDate: null, error: null };
  }
  const end = observedAt * 1000;
  return { range, state: "bounded", start: end - Number(range) * DAY_MS, end, startDate: null, endDate: null, error: null };
}

/**
 * Apply search, target, and date filters. The caller supplies one complete
 * options object. Unknown merged dates are retained for all and excluded from
 * a bounded window because their membership cannot be established.
 */
export function filterPullRequests(records, options) {
  assertExplicitFilterOptions(options);
  const query = isEmptyFilter(options.query) ? "" : options.query.trim().toLocaleLowerCase();
  const urlQuery = /^https?:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/u.test(query) ? canonicalUrl(query) : null;
  const dateWindow = pullRequestDateWindow(options.range, options.observedAt, options.startDate, options.endDate);
  const target = isEmptyFilter(options.target) ? "all" : options.target;
  const source = isEmptyFilter(options.source) ? "all" : options.source;
  return records.filter((record) => {
    if (urlQuery !== null ? canonicalUrl(record.url) !== urlQuery : query && !queryText(record).includes(query)) return false;
    if (target !== "all" && record.target !== target && targetBranchName(record.target) !== target) return false;
    if (source !== "all" && record.source !== source) return false;
    if (dateWindow.state === "invalid") return false;
    if (dateWindow.state === "bounded") {
      const mergedAt = parsePrDate(record.merged_at);
      return mergedAt !== null && mergedAt >= dateWindow.start && mergedAt <= dateWindow.end;
    }
    if (dateWindow.state === "local_calendar") {
      const mergedDate = localCalendarDate(record.merged_at);
      if (mergedDate === null) return false;
      if (dateWindow.startDate !== null && mergedDate < dateWindow.startDate) return false;
      if (dateWindow.endDate !== null && mergedDate > dateWindow.endDate) return false;
    }
    return true;
  });
}

export function filterPullRequestDetails(records, options) {
  assertExplicitFilterOptions(options);
  const dateWindow = pullRequestDateWindow(options.range, options.observedAt, options.startDate, options.endDate);
  const unknownDates = records.filter((record) => parsePrDate(record.merged_at) === null).length;
  const filtered = filterPullRequests(records, options);
  return {
    records: filtered,
    filtered,
    total: records.length,
    unknownDates,
    dateWindow,
    finiteRangeUnknownDatesExcluded: dateWindow.state === "bounded" || dateWindow.state === "local_calendar",
  };
}

/** Sort without mutating the source. Unknown dates always stay at the end. */
export function sortPullRequests(records, order) {
  return records.map((record, index) => ({ record, index })).sort((left, right) => {
    if (order === "number") {
      if (left.record.number !== right.record.number) return right.record.number - left.record.number;
      return left.index - right.index;
    }
    const leftDate = parsePrDate(left.record.merged_at);
    const rightDate = parsePrDate(right.record.merged_at);
    if (leftDate === null && rightDate !== null) return 1;
    if (rightDate === null && leftDate !== null) return -1;
    if (leftDate !== null && rightDate !== null && leftDate !== rightDate) {
      if (order === "oldest") return leftDate - rightDate;
      if (order === "newest") return rightDate - leftDate;
    }
    return left.index - right.index;
  }).map(({ record }) => record);
}

export function targetOptions(records) {
  return [...new Set(records.map((record) => record.target).filter((value) => typeof value === "string" && value.length > 0))]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/** Return full source identities exactly as supplied by the backend. */
export function sourceOptions(records) {
  return [...new Set(records.map((record) => record.source).filter((value) => typeof value === "string" && value.length > 0))]
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/** Validate a PR link without changing the backend value copied or displayed. */
export function validHttpUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}

/** Summarize links available for the currently filtered records. */
export function pullRequestUrlDetails(records) {
  const urls = [];
  let invalidCount = 0;
  for (const record of records) {
    const url = validHttpUrl(record.url);
    if (url === null) {
      invalidCount += 1;
    } else {
      urls.push(url);
    }
  }
  return { urls, value: urls.join("\n"), validCount: urls.length, invalidCount };
}

function csvValue(value) {
  if (value === null) return "";
  const text = String(value);
  // Prefix spreadsheet formula starters, including values with leading spaces
  // or tabs, before applying RFC 4180 quoting.
  const protectedText = /^[\t\r ]*[=+\-@]/u.test(text) ? `'${text}` : text;
  return `"${protectedText.replaceAll('"', '""')}"`;
}

const CSV_COLUMNS = ["number", "source", "target", "commit_hash", "merged_at", "url", "title", "head_hash"];

/** Convert the supplied, already-filtered PR list to a safe CSV payload. */
export function pullRequestsToCsv(records) {
  return [
    CSV_COLUMNS.map(csvValue).join(","),
    ...records.map((record) => CSV_COLUMNS.map((column) => csvValue(record[column])).join(",")),
  ].join("\r\n");
}

/** Build the complete pure model used by the React view. */
export function buildPullRequestExplorerData(project, options) {
  if (options === null || typeof options !== "object" || options.sort === undefined) {
    throw new TypeError("query, target, source, range, startDate, endDate, and sort must be provided explicitly");
  }
  const all = collectMergedPullRequests(project);
  const detail = filterPullRequestDetails(all, {
    query: options.query,
    target: options.target,
    source: options.source,
    range: options.range,
    startDate: options.startDate,
    endDate: options.endDate,
    observedAt: project.observed_at,
  });
  const filtered = sortPullRequests(detail.records, options.sort);
  const urlDetails = pullRequestUrlDetails(filtered);
  return {
    ...detail,
    all,
    filtered,
    targetOptions: targetOptions(all),
    sourceOptions: sourceOptions(all),
    urlDetails,
    coverage: project.branch_rows === null ? "unknown" : project.github.status === "available" ? "attached" : "unavailable",
    githubStatus: project.github.status,
  };
}

const changesRequestedLabel = "変更要求";
const ciFailureLabel = "CI 失敗";

export const openPullRequestReviewOptions = {
  APPROVED: "レビュー承認",
  CHANGES_REQUESTED: changesRequestedLabel,
  REVIEW_REQUIRED: "レビュー待ち",
  none: "レビュー情報なし",
};

export const openPullRequestCiOptions = {
  SUCCESS: "CI 成功",
  FAILURE: ciFailureLabel,
  PENDING: "CI 結果待ち",
  EXPECTED: "CI 報告待ち",
  none: "CI なし",
};

function openPullRequestReviewKey(reviewDecision) {
  return reviewDecision === null ? "none" : reviewDecision;
}

function openPullRequestCiKey(ciState) {
  if (ciState === null) return "none";
  return ciState === "ERROR" ? "FAILURE" : ciState;
}

/** @param {import("./types").OpenPullRequest} pr */
function githubChecksUrl(pr) {
  if (validHttpUrl(pr.url) === null) return null;
  const url = new URL(pr.url);
  if (url.origin !== "https://github.com" || url.username || url.password) return null;
  const path = url.pathname.replace(/\/$/u, "");
  const match = /^\/[a-z\d-]+\/[\w.-]+\/pull\/([1-9]\d*)$/iu.exec(path);
  return match?.[1] === String(pr.number) ? `${url.origin}${path}/checks` : null;
}

/** @param {import("./types").ProjectResponse["github"]} github */
export function limitedMergedPullRequestCoverage(github) {
  return github.status === "available" && github.complete === false
    ? `新しい順（PR作成日時）にマージ済みPR ${github.merged_count}件までを照会しました。`
    : null;
}

/** @param {import("./types").OpenPullRequest} pr */
export function openPullRequestSource(pr) {
  return pr.headRepository === null ? null : `${pr.headRepository}:${pr.headRefName}`;
}

export const openPullRequestSourceOptions = {
  same: "同一リポジトリ",
  fork: "fork",
  unknown: "作成元リポジトリ未取得",
};

/** @param {boolean | null} isCrossRepository */
export function openPullRequestSourceKey(isCrossRepository) {
  if (isCrossRepository === true) return "fork";
  if (isCrossRepository === false) return "same";
  return "unknown";
}

/**
 * @param {import("./types").OpenPullRequest[]} pulls
 * @param {{query: string, target: string, excludeDraft: boolean, review: string, ci: string,
 *   source: string, reviewer: string, withoutReviewRequests: boolean}} options
 */
export function filterOpenPullRequests(pulls, { query, target, excludeDraft, review, ci, source, reviewer, withoutReviewRequests }) {
  if ([query, target, excludeDraft, review, ci, source, reviewer, withoutReviewRequests].some((option) => option === undefined)) {
    throw new TypeError("query, target, excludeDraft, review, ci, source, reviewer, and withoutReviewRequests must be provided explicitly");
  }
  const trimmedQuery = query.trim();
  const term = trimmedQuery.toLowerCase();
  const reviewerTerm = reviewer.trim().toLowerCase();
  return pulls.filter((pr) => {
    if (target !== "" && pr.baseRefName !== target) return false;
    if (excludeDraft && pr.isDraft) return false;
    if (review !== "" && openPullRequestReviewKey(pr.reviewDecision) !== review) return false;
    if (ci !== "" && openPullRequestCiKey(pr.ciState) !== ci) return false;
    if (source !== "" && openPullRequestSourceKey(pr.isCrossRepository) !== source) return false;
    if (withoutReviewRequests && (pr.reviewRequests?.complete !== true || pr.reviewRequests.reviewers.length !== 0)) return false;
    if (reviewerTerm !== "" && !pr.reviewRequests?.reviewers.some((name) => name.toLowerCase().includes(reviewerTerm))) return false;
    if (term === "") return true;
    const sourceRef = openPullRequestSource(pr);
    const headShaMatches = typeof pr.headRefOid === "string" && pr.headRefOid.toLowerCase().startsWith(term);
    return pr.url === trimmedQuery
      || (trimmedQuery.endsWith("/checks") && githubChecksUrl(pr) === trimmedQuery)
      || `#${pr.number}`.includes(term)
      || pr.title.toLowerCase().includes(term)
      || pr.headRefName.toLowerCase().includes(term)
      || (sourceRef !== null && sourceRef.toLowerCase().includes(term))
      || headShaMatches;
  });
}

/** @param {import("./types").OpenPullRequest[]} pulls @param {"oldest" | "newest"} order */
export function sortOpenPullRequestsByUpdate(pulls, order) {
  return [...pulls].sort((a, b) => {
    const first = a.updatedAt == null ? NaN : Date.parse(a.updatedAt);
    const second = b.updatedAt == null ? NaN : Date.parse(b.updatedAt);
    if (!Number.isFinite(first)) return Number.isFinite(second) ? 1 : 0;
    if (!Number.isFinite(second)) return -1;
    return order === "oldest" ? first - second : second - first;
  });
}

/**
 * @param {string} headRefOid
 * @param {import("./types").ProjectWorktree[]} worktrees
 */
export function openPullRequestMatchingWorktrees(headRefOid, worktrees) {
  if (!/^[a-f0-9]{40}$/i.test(headRefOid)) return [];
  return worktrees.filter((worktree) => worktree.head === headRefOid
    && worktree.path.length > 0
    && (worktree.state === "ok" || worktree.state === "locked")
    && worktree.git_dir_missing === false);
}

/**
 * @param {import("./types").OpenPullRequest} pull
 * @param {import("./types").OpenPullRequest[]} pulls
 */
export function openPullRequestBasePulls(pull, pulls) {
  // この一覧の取り込み先はすべて同じリポジトリに属する。
  return pulls.filter((base) => base.number !== pull.number
    && base.isCrossRepository === false
    && base.headRefName === pull.baseRefName);
}

/** GitHubの明示値を表示し、nullを待機状態と混同しない。 */
export function openPullRequestStatusLabels(pr) {
  return {
    review: openPullRequestReviewOptions[openPullRequestReviewKey(pr.reviewDecision)],
    ci: openPullRequestCiOptions[openPullRequestCiKey(pr.ciState)],
  };
}

function markdownInline(value) {
  return value.replace(/[\r\n]+/gu, " ").replace(/[\\`*_~[\]<>!&]/gu, "\\$&");
}

/** @param {import("./types").OpenPullRequest[]} pulls */
export function openPullRequestsToMarkdown(pulls) {
  return pulls.map((pr) => {
    const { review, ci } = openPullRequestStatusLabels(pr);
    const url = validHttpUrl(pr.url);
    const number = `#${pr.number}`;
    const reference = url === null ? `${number}（リンク未取得）`
      : `[${number}](<${url.replace(/[\s<>\\]/gu, (character) => encodeURIComponent(character))}>)`;
    return `- ${reference} ${markdownInline(pr.title)} — 取り込み先 ${markdownInline(pr.baseRefName)} · ${review} · ${ci}`;
  }).join("\n");
}

export function openPullRequestLabels(pr) {
  const { review, ci } = openPullRequestStatusLabels(pr);
  return [...(pr.isDraft ? ["Draft"] : []), review, ci];
}

/** @param {import("./types").ProjectResponse["branch_rows"]} rows @param {number} number */
export function openPullRequestLocalLanes(rows, number) {
  /** @type {Map<string, import("./types").ProjectLane>} */
  const lanes = new Map();
  for (const row of rows === null ? [] : rows) {
    if (!row.open_pull_requests?.some((pr) => pr.number === number)) continue;
    for (const lane of row.locals) lanes.set(lane.id, lane);
  }
  return [...lanes.values()];
}

/** @param {import("./types").OpenPullRequest[]} pulls */
export function openPullRequestsNeedingAttention(pulls) {
  /** @type {Map<number, {number: number, url: string, title: string, reasons: string[], checksUrl: string | null}>} */
  const matches = new Map();
  for (const pr of pulls) {
    const reasons = [];
    const ciFailed = pr.ciState === "FAILURE" || pr.ciState === "ERROR";
    if (ciFailed) reasons.push(ciFailureLabel);
    if (pr.reviewDecision === "CHANGES_REQUESTED") reasons.push(changesRequestedLabel);
    if (reasons.length > 0 && !matches.has(pr.number)) {
      matches.set(pr.number, { number: pr.number, url: pr.url, title: pr.title, reasons, checksUrl: ciFailed ? githubChecksUrl(pr) : null });
    }
  }
  return [...matches.values()];
}
