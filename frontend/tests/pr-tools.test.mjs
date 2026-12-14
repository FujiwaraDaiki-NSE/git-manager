import assert from "node:assert/strict";
import test from "node:test";

import {
  buildPullRequestExplorerData,
  collectMergedPullRequests,
  commonPullRequestFilePaths,
  dedupePullRequests,
  filterOpenPullRequests,
  sortOpenPullRequestsByUpdate,
  filterPullRequests,
  filterPullRequestDetails,
  localCalendarDate,
  openPullRequestBasePulls,
  openPullRequestLabels,
  openPullRequestLocalLanes,
  openPullRequestMatchingWorktrees,
  openPullRequestStatusLabels,
  openPullRequestsNeedingAttention,
  openPullRequestsToMarkdown,
  pullRequestsToCsv,
  pullRequestComparisonRevisions,
  pullRequestDateRangeError,
  pullRequestUrlDetails,
  sourceOptions,
  sortPullRequests,
  targetBranchName,
  validHttpUrl,
} from "../app/pr-tools.mjs";

const observedAt = Date.parse("2026-10-02T00:00:00Z") / 1000;

function pr(number, overrides = {}) {
  return {
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    source: `example:feature-${number}`,
    target: "example:main",
    commit_hash: `hash-${number}`,
    head_hash: `head-${number}`,
    merged_at: "2026-09-30T00:00:00Z",
    ...overrides,
  };
}

function filterOptions(overrides = {}) {
  return { query: "", target: "all", source: "all", range: "all", startDate: null, endDate: null, observedAt, ...overrides };
}

test("collectMergedPullRequests deduplicates a PR attached to multiple branch rows", () => {
  const result = collectMergedPullRequests({
    branch_rows: [
      { id: "remote:feature", pull_requests: [pr(12)] },
      { id: "history:pr:12", pull_requests: [pr(12), pr(11)] },
    ],
  });

  assert.deepEqual(result.map((item) => item.number), [12, 11]);
  assert.equal(result[0].head_hash, "head-12");
  assert.equal(result.length, 2);
});

test("dedupe keeps the first record and preserves its nullable fields", () => {
  const result = dedupePullRequests([
    pr(4, { commit_hash: null, head_hash: null, merged_at: null }),
    pr(4, { source: null, commit_hash: "merge-4", merged_at: "2026-09-29T00:00:00Z" }),
  ]);

  assert.equal(result.length, 1);
  assert.equal(result[0].source, `example:feature-4`);
  assert.equal(result[0].commit_hash, null);
  assert.equal(result[0].head_hash, null);
  assert.equal(result[0].merged_at, null);
});

test("search matches number, source, target, merge hash, and head hash", () => {
  const records = [pr(7, { head_hash: null }), pr(8, { source: "fork:release", target: "example:release", commit_hash: "deadbeef", head_hash: "85e1418abcd" })];
  assert.deepEqual(filterPullRequests(records, filterOptions({ query: "#8" })).map((item) => item.number), [8]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ query: "fork:release" })).map((item) => item.number), [8]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ query: "example:main" })).map((item) => item.number), [7]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ query: "deadbeef" })).map((item) => item.number), [8]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ query: "85E1418" })).map((item) => item.number), [8]);
});

test("PR comparisons require both explicit SHAs in the given order", () => {
  const base = "a".repeat(40);
  const target = "b".repeat(40);
  assert.deepEqual(pullRequestComparisonRevisions(base, target), { base, target });
  assert.equal(pullRequestComparisonRevisions(null, target), null);
  assert.equal(pullRequestComparisonRevisions(base, "HEAD"), null);
});

test("open PR file overlap uses unique, exact paths from both comparisons", () => {
  const first = [{ path: "b.py" }, { path: "a.py" }, { path: "a.py" }, { path: "A.py" }];
  const second = [{ path: "other.py" }, { path: "b.py" }, { path: "a.py" }];
  assert.deepEqual(commonPullRequestFilePaths(first, second), ["a.py", "b.py"]);
  assert.deepEqual(commonPullRequestFilePaths(first, []), []);
});

test("open PR file overlap includes rename and copy source paths on either side", () => {
  const first = [{ path: "renamed.py", old_path: "original.py" }, { path: "copied.py", old_path: "shared.py" }];
  const second = [{ path: "original.py" }, { path: "renamed-again.py", old_path: "renamed.py" }, { path: "another-copy.py", old_path: "shared.py" }];
  assert.deepEqual(commonPullRequestFilePaths(first, second), ["original.py", "renamed.py", "shared.py"]);
});

test("merged PR explorer searches by title and keeps number search for cached rows with no title", () => {
  const project = {
    github: { status: "available" },
    observed_at: observedAt,
    branch_rows: [{ pull_requests: [pr(137, { title: "Add Invoice Export" }), pr(138)] }],
  };
  const options = { ...filterOptions(), sort: "newest" };
  const byTitle = buildPullRequestExplorerData(project, { ...options, query: "invoice export" });
  assert.deepEqual(byTitle.filtered.map(({ number, title }) => [number, title]), [[137, "Add Invoice Export"]]);
  const byNumber = buildPullRequestExplorerData(project, { ...options, query: "#138" });
  assert.deepEqual(byNumber.filtered.map(({ number, title }) => [number, title]), [[138, null]]);
});

test("完全なPR URLはリポジトリと番号まで一致し、URLコピーも1件になる", () => {
  const wanted = pr(49, { url: "https://github.com/alice_acme/repo/pull/49", title: "Improve search" });
  const records = [
    wanted,
    pr(490, { url: "https://github.com/alice_acme/repo/pull/490", title: `Improve search for ${wanted.url}` }),
    pr(497),
  ];
  const project = { github: { status: "available" }, observed_at: observedAt, branch_rows: [{ pull_requests: records }] };
  const search = (query) => buildPullRequestExplorerData(project, { ...filterOptions({ query }), sort: "number" });
  for (const query of [wanted.url, ` ${wanted.url.toUpperCase()}/ `]) {
    const model = search(query);
    assert.deepEqual(model.filtered.map(({ number }) => number), [49]);
    assert.deepEqual(model.urlDetails.urls, [wanted.url]);
  }
  assert.deepEqual(search("https://github.com/other/repo/pull/49").filtered, []);
  assert.deepEqual(search("improve search").filtered.map(({ number }) => number), [490, 49]);
  assert.deepEqual(search("feature-49").filtered.map(({ number }) => number), [497, 490, 49]);
});

test("target filter accepts the full target identity or its branch portion", () => {
  const records = [pr(1), pr(2, { target: "example:release" })];
  assert.equal(targetBranchName("example:release"), "release");
  assert.deepEqual(filterPullRequests(records, filterOptions({ target: "release" })).map((item) => item.number), [2]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ target: "example:main" })).map((item) => item.number), [1]);
});

test("source options preserve exact backend source identities and filter without shortening", () => {
  const records = [
    pr(1, { source: "owner/repo:feature/a" }),
    pr(2, { source: "fork/repo:feature/a" }),
    pr(3, { source: "owner/repo:feature/a" }),
  ];
  assert.deepEqual(sourceOptions(records), ["fork/repo:feature/a", "owner/repo:feature/a"]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ source: "owner/repo:feature/a" })).map((item) => item.number), [1, 3]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ source: "feature/a" })), []);
});

test("7 and 30 day ranges use observed_at as the inclusive window anchor", () => {
  const records = [
    pr(1, { merged_at: "2026-10-01T23:59:59Z" }),
    pr(2, { merged_at: "2026-09-24T00:00:00Z" }),
    pr(3, { merged_at: "2026-09-01T00:00:00Z" }),
  ];

  assert.deepEqual(filterPullRequests(records, filterOptions({ range: "7" })).map((item) => item.number), [1]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ range: "30" })).map((item) => item.number), [1, 2]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ range: "all" })).map((item) => item.number), [1, 2, 3]);
});

test("unknown merged dates are explicit: excluded from finite windows and retained for all", () => {
  const records = [pr(1, { merged_at: null }), pr(2, { merged_at: "invalid" }), pr(3)];
  const details = filterPullRequestDetails(records, filterOptions({ range: "7" }));
  assert.equal(details.unknownDates, 2);
  assert.equal(details.finiteRangeUnknownDatesExcluded, true);
  assert.deepEqual(details.records.map((item) => item.number), [3]);
  assert.deepEqual(filterPullRequests(records, filterOptions({ range: "all" })).map((item) => item.number), [1, 2, 3]);
});

test("missing observed_at keeps records visible but reports an unknown date window", () => {
  const details = filterPullRequestDetails([pr(1), pr(2, { merged_at: null })], filterOptions({ range: "7", observedAt: null }));
  assert.equal(details.dateWindow.state, "unknown");
  assert.deepEqual(details.records.map((item) => item.number), [1, 2]);
});

test("custom date ranges include local calendar boundaries across timezone offsets", () => {
  const records = [
    pr(1, { merged_at: "2026-10-01T23:30:00-05:00" }),
    pr(2, { merged_at: "2026-10-02T00:30:00+09:00" }),
    pr(3, { merged_at: "2026-10-03T00:00:00Z" }),
    pr(4, { merged_at: null }),
  ];
  assert.deepEqual(filterPullRequests(records, filterOptions({ range: "custom", startDate: "2026-10-02", endDate: "2026-10-02" })).map((item) => item.number), [1, 2]);
  assert.equal(localCalendarDate("2026-10-01T23:30:00-05:00"), "2026-10-02");
  assert.equal(localCalendarDate("2026-02-30T10:00:00+09:00"), null);
  assert.deepEqual(filterPullRequests(records, filterOptions({ range: "custom", startDate: "2026-10-03", endDate: "2026-10-02" })), []);
});

test("invalid custom ranges are explicit and never fall back to all records", () => {
  assert.match(pullRequestDateRangeError("2026-02-30", null), /有効な日付/);
  assert.match(pullRequestDateRangeError("2026-10-03", "2026-10-02"), /以前/);
  const details = filterPullRequestDetails([pr(1)], filterOptions({ range: "custom", startDate: "bad", endDate: null }));
  assert.equal(details.dateWindow.state, "invalid");
  assert.ok(details.dateWindow.error);
  assert.deepEqual(details.records, []);
});

test("newest and oldest sorts put unknown dates at the end; number is descending", () => {
  const records = [
    pr(4, { merged_at: null }),
    pr(2, { merged_at: "2026-09-28T00:00:00Z" }),
    pr(9, { merged_at: "2026-09-30T00:00:00Z" }),
  ];
  assert.deepEqual(sortPullRequests(records, "newest").map((item) => item.number), [9, 2, 4]);
  assert.deepEqual(sortPullRequests(records, "oldest").map((item) => item.number), [2, 9, 4]);
  assert.deepEqual(sortPullRequests(records, "number").map((item) => item.number), [9, 4, 2]);
});

test("CSV is filtered input, RFC quoted, and protected against spreadsheet formulas", () => {
  const csv = pullRequestsToCsv([
    pr(10, { source: "=HYPERLINK(\"https://evil.example\")", target: "+CMD", commit_hash: "@unsafe", title: '=release, "v1"\nnotes' }),
    pr(11, { title: null }),
  ]);
  assert.match(csv, /^"number","source","target","commit_hash","merged_at","url","title","head_hash"\r\n/);
  assert.match(csv, /"'=HYPERLINK\(""https:\/\/evil\.example""\)"/);
  assert.match(csv, /"'\+CMD"/);
  assert.match(csv, /"'@unsafe"/);
  assert.match(csv, /pull\/10","'=release, ""v1""\nnotes","head-10"\r\n/);
  assert.match(csv, /pull\/11",,"head-11"$/);
  assert.ok(!csv.includes("HYPERLINK(\"https://evil.example\")"));
});

test("CSVは取り込みSHAを従来の列に保ち、提出側SHAと未取得時の空欄を末尾に出す", () => {
  const merge = "a".repeat(40);
  const head = "b".repeat(40);
  const records = [pr(1, { title: "変更", commit_hash: merge, head_hash: head }), pr(2, { title: "変更", commit_hash: merge, head_hash: null })];
  const [, withHead, withoutHead] = pullRequestsToCsv(records).split("\r\n");
  assert.equal(withHead, `"1","example:feature-1","example:main","${merge}","2026-09-30T00:00:00Z","${records[0].url}","変更","${head}"`);
  assert.equal(withoutHead, `"2","example:feature-2","example:main","${merge}","2026-09-30T00:00:00Z","${records[1].url}","変更",`);
});

test("PR URL copying includes only valid http(s) links and reports exclusions", () => {
  const records = [
    pr(1),
    pr(2, { url: "javascript:alert(1)" }),
    pr(3, { url: "not a URL" }),
    pr(4, { url: "http://example.test/pull/4" }),
  ];
  assert.equal(validHttpUrl(records[0].url), records[0].url);
  assert.equal(validHttpUrl(records[1].url), null);
  assert.deepEqual(pullRequestUrlDetails(records), {
    urls: [records[0].url, records[3].url],
    value: `${records[0].url}\n${records[3].url}`,
    validCount: 2,
    invalidCount: 2,
  });
});

test("CSV export is built from the records after every active filter", () => {
  const project = {
    github: { status: "available" },
    observed_at: observedAt,
    branch_rows: [{ pull_requests: [
      pr(1, { source: "owner/repo:feature/a", merged_at: "2026-10-01T23:30:00-05:00" }),
      pr(2, { source: "owner/repo:feature/b", merged_at: "2026-10-02T12:00:00Z" }),
    ] }],
  };
  const model = buildPullRequestExplorerData(project, {
    query: "",
    target: "all",
    source: "owner/repo:feature/a",
    range: "custom",
    startDate: "2026-10-02",
    endDate: "2026-10-02",
    sort: "newest",
  });
  assert.deepEqual(model.filtered.map((item) => item.number), [1]);
  const csv = pullRequestsToCsv(model.filtered);
  assert.match(csv, /pull\/1/);
  assert.ok(!csv.includes("pull/2"));
});

test("explorer model exposes unavailable coverage instead of manufacturing empty success", () => {
  const options = { query: "", target: "all", source: "all", range: "all", startDate: null, endDate: null, sort: "newest" };
  const unknown = buildPullRequestExplorerData({ github: { status: "available" }, branch_rows: null, observed_at: observedAt }, options);
  assert.equal(unknown.coverage, "unknown");
  assert.equal(unknown.all.length, 0);

  const unavailable = buildPullRequestExplorerData({ github: { status: "unavailable" }, branch_rows: [], observed_at: observedAt }, options);
  assert.equal(unavailable.coverage, "unavailable");
  assert.equal(unavailable.githubStatus, "unavailable");
});

test("explorer model preserves chosen sort after filtering and deduplication", () => {
  const project = { github: { status: "available" }, observed_at: observedAt, branch_rows: [{ pull_requests: [pr(2), pr(9), pr(4)] }] };
  const model = buildPullRequestExplorerData(project, { query: "", target: "all", source: "all", range: "all", startDate: null, endDate: null, sort: "number" });
  assert.deepEqual(model.filtered.map((item) => item.number), [9, 4, 2]);
});

test("new PR filter parameters must be provided explicitly", () => {
  assert.throws(() => filterPullRequests([pr(1)], { query: "", target: "all", range: "all", observedAt }), /provided explicitly/);
  assert.throws(() => pullRequestDateRangeError(null, undefined), /provided explicitly/);
});

test("オープンPRのレビュー・CI状態と欠損を区別する", () => {
  assert.deepEqual(openPullRequestLabels({ isDraft: true, reviewDecision: null, ciState: null }), ["Draft", "レビュー情報なし", "CI なし"]);
  assert.deepEqual(openPullRequestStatusLabels({ reviewDecision: null, ciState: null }), { review: "レビュー情報なし", ci: "CI なし" });
  for (const [reviewDecision, review] of [["APPROVED", "レビュー承認"], ["CHANGES_REQUESTED", "変更要求"], ["REVIEW_REQUIRED", "レビュー待ち"]]) {
    for (const [ciState, ci] of [["SUCCESS", "CI 成功"], ["FAILURE", "CI 失敗"], ["ERROR", "CI 失敗"], ["PENDING", "CI 結果待ち"], ["EXPECTED", "CI 報告待ち"]]) {
      assert.deepEqual(openPullRequestLabels({ isDraft: false, reviewDecision, ciState }), [review, ci]);
      assert.deepEqual(openPullRequestStatusLabels({ reviewDecision, ciState }), { review, ci });
    }
  }
});

test("オープンPRのレビュー・CI条件を組み合わせて絞り込む", () => {
  const ready = { baseRefName: "main", isDraft: false, reviewDecision: "REVIEW_REQUIRED", ciState: "SUCCESS" };
  const pulls = [
    ready,
    { ...ready, ciState: "PENDING" },
    { ...ready, reviewDecision: "APPROVED" },
    { ...ready, isDraft: true },
    { ...ready, baseRefName: "develop" },
    { ...ready, reviewDecision: null, ciState: null },
    { ...ready, reviewDecision: null, ciState: "PENDING" },
    { ...ready, ciState: "ERROR" },
    { ...ready, ciState: "FAILURE" },
  ];
  const options = { query: "", target: "main", excludeDraft: true, review: "REVIEW_REQUIRED", ci: "SUCCESS", source: "", reviewer: "", withoutReviewRequests: false };
  assert.deepEqual(filterOpenPullRequests(pulls, options), [ready]);
  assert.deepEqual(filterOpenPullRequests(pulls, { ...options, review: "none", ci: "none" }), [pulls[5]]);
  assert.deepEqual(filterOpenPullRequests(pulls, { ...options, ci: "FAILURE" }), [pulls[7], pulls[8]]);
  assert.throws(() => filterOpenPullRequests(pulls, { ...options, ci: undefined }), /provided explicitly/);
});

test("オープンPRは生成したChecksリンクで絞り込める", () => {
  const wanted = pr(838, { title: "修正", headRefName: "fix", headRepository: null, ciState: "FAILURE" });
  const other = pr(1564, { title: "更新", headRefName: "update", headRepository: null });
  const [{ checksUrl }] = openPullRequestsNeedingAttention([wanted]);
  const options = { query: checksUrl, target: "", excludeDraft: false, review: "", ci: "", source: "", reviewer: "", withoutReviewRequests: false };
  const pulls = [wanted, other];
  assert.deepEqual(filterOpenPullRequests(pulls, options), [wanted]);
  assert.deepEqual(filterOpenPullRequests(pulls, { ...options, query: wanted.url }), [wanted]);
  assert.deepEqual(filterOpenPullRequests(pulls, { ...options, query: "https://github.com/other/repo/pull/838/checks" }), []);
});

test("オープンPRを提出側の完全SHAと短縮SHAで検索し同じ先端のPRをすべて返す", () => {
  const head = "abcdef0123456789abcdef0123456789abcdef01";
  const pulls = [
    { number: 1, url: "https://github.com/example/repo/pull/1", title: "一つ目", headRefName: "feature-one", headRefOid: head },
    { number: 2, url: "https://github.com/example/repo/pull/2", title: "二つ目", headRefName: "feature-two", headRefOid: head },
    { number: 3, url: "https://github.com/example/repo/pull/3", title: "別の先端", headRefName: "feature-three", headRefOid: `${head.slice(0, 7)}f${head.slice(8)}` },
  ];
  const find = (query) => filterOpenPullRequests(pulls, {
    query, target: "", excludeDraft: false, review: "", ci: "", source: "", reviewer: "", withoutReviewRequests: false,
  }).map(({ number }) => number);
  assert.deepEqual(find(head), [1, 2]);
  assert.deepEqual(find(head.slice(0, 8)), [1, 2]);
  assert.deepEqual(find(head.slice(0, 8).toUpperCase()), [1, 2]);
  assert.deepEqual(find(`${head.slice(0, 7)}f${head.slice(8, 16)}`), [3]);
  assert.deepEqual(find(head.slice(8, 16)), []);
});

test("オープンPRの作成元と取得済みレビュー依頼先で絞り込む", () => {
  const same = { headRepository: "example/renamed", isCrossRepository: false, reviewRequests: { reviewers: ["Alice"], complete: true } };
  const fork = { headRepository: null, isCrossRepository: true, reviewRequests: { reviewers: ["Bob"], complete: false } };
  const unknown = { headRepository: "example/renamed", isCrossRepository: null, reviewRequests: null };
  const pulls = [same, fork, unknown];
  const options = { query: "", target: "", excludeDraft: false, review: "", ci: "", source: "", reviewer: "", withoutReviewRequests: false };
  assert.deepEqual(filterOpenPullRequests(pulls, { ...options, source: "same", reviewer: " ALICE " }), [same]);
  assert.deepEqual(filterOpenPullRequests(pulls, { ...options, source: "fork", reviewer: " BOB " }), [fork]);
  assert.deepEqual(filterOpenPullRequests(pulls, { ...options, source: "unknown" }), [unknown]);
});

test("レビュー依頼先なしは、依頼先をすべて確認できた空の一覧だけに一致する", () => {
  const noRequests = { reviewDecision: "APPROVED", reviewRequests: { reviewers: [], complete: true } };
  const pulls = [
    noRequests,
    { reviewRequests: { reviewers: ["alice"], complete: true } },
    { reviewRequests: { reviewers: [], complete: false } },
    { reviewRequests: null },
    {},
  ];
  const options = { query: "", target: "", excludeDraft: false, review: "", ci: "", source: "", reviewer: "", withoutReviewRequests: true };
  assert.deepEqual(filterOpenPullRequests(pulls, options), [noRequests]);
  assert.deepEqual(filterOpenPullRequests(pulls, { ...options, withoutReviewRequests: false }), pulls);
});

test("オープンPRの更新日時を昇順・降順に並べ、未取得は末尾に置く", () => {
  const newer = { updatedAt: "2026-12-02T01:00:12Z" };
  const older = { updatedAt: "2026-12-02T01:00:11Z" };
  const unknown = { updatedAt: null };
  const pulls = [unknown, newer, older];
  assert.deepEqual(sortOpenPullRequestsByUpdate(pulls, "oldest"), [older, newer, unknown]);
  assert.deepEqual(sortOpenPullRequestsByUpdate(pulls, "newest"), [newer, older, unknown]);
  assert.deepEqual(pulls, [unknown, newer, older]);
});

test("コピー用Markdownは渡された順に状態とリンクを出力し、PRごとに1行にまとめる", () => {
  const pulls = [
    pr(4, { title: "Fix [bug]\nwith *logs*", baseRefName: "release_1", reviewDecision: "REVIEW_REQUIRED", ciState: "SUCCESS" }),
    pr(2, { title: "README", baseRefName: "main", reviewDecision: null, ciState: null, url: "javascript:alert(1)" }),
  ];
  assert.deepEqual(openPullRequestsToMarkdown(pulls).split("\n"), [
    "- [#4](<https://github.com/example/repo/pull/4>) Fix \\[bug\\] with \\*logs\\* — 取り込み先 release\\_1 · レビュー待ち · CI 成功",
    "- #2（リンク未取得） README — 取り込み先 main · レビュー情報なし · CI なし",
  ]);
});

test("PR番号が対応付けられた行のローカルレーンをすべて返す", () => {
  const main = { id: "local:topic", branch: "topic" };
  const fork = { id: "local:fork-topic", branch: "fork-topic" };
  const second = { id: "local:second", branch: "second" };
  const rows = [
    { name: "topic", locals: [main], open_pull_requests: [pr(1)] },
    { name: "topic", locals: [fork, second], open_pull_requests: [pr(2)] },
    { name: "topic", locals: [fork], open_pull_requests: [pr(2)] },
    { name: "remote-only", locals: [], open_pull_requests: [pr(3)] },
    { name: "unavailable", locals: [], open_pull_requests: null },
  ];
  assert.deepEqual(openPullRequestLocalLanes(rows, 1), [main]);
  assert.deepEqual(openPullRequestLocalLanes(rows, 2), [fork, second]);
  assert.deepEqual(openPullRequestLocalLanes(rows, 3), []);
  assert.deepEqual(openPullRequestLocalLanes(null, 2), []);
});

test("PRの完全な先端SHAと一致する利用可能なworktreeだけを返す", () => {
  const sha = "e3ec5804ca5d0b4bd6f666a5a7ff5a75d16a65ce";
  const branch = { path: "/repo/topic", branch: "another-topic", head: sha, state: "ok", git_dir_missing: false };
  const detached = { ...branch, path: "/repo/detached", branch: null, detached: true, state: "locked" };
  const worktrees = [
    branch,
    detached,
    { ...branch, path: "/repo/other", head: `${sha.slice(0, -1)}f` },
    { ...branch, path: "/repo/prunable", state: "prunable" },
    { ...branch, path: "/repo/missing", git_dir_missing: true },
    { ...branch, path: "/repo/unknown", state: null },
    { ...branch, path: "" },
  ];
  assert.deepEqual(openPullRequestMatchingWorktrees(sha, worktrees), [branch, detached]);
  assert.deepEqual(openPullRequestMatchingWorktrees(sha.slice(0, 8), worktrees), []);
});

test("取り込み先ブランチと一致する同一リポジトリの別PRだけを返す", () => {
  const pull = pr(4, { headRefName: "topic", baseRefName: "topic", isCrossRepository: false });
  const base = pr(1, { headRefName: "topic", isCrossRepository: false });
  const pulls = [
    pull,
    base,
    pr(2, { headRefName: "topic", isCrossRepository: true }),
    pr(3, { headRefName: "Topic", isCrossRepository: false }),
    pr(5, { headRefName: "topic", isCrossRepository: null }),
  ];
  assert.deepEqual(openPullRequestBasePulls(pull, pulls), [base]);
  assert.deepEqual(openPullRequestBasePulls({ ...pull, baseRefName: "main" }, pulls), []);
});

test("対応が必要なオープンPRを番号ごとに表示し、両方の理由を残す", () => {
  const pulls = [
    pr(1, { title: "CI修正", ciState: "FAILURE", reviewDecision: "APPROVED" }),
    pr(2, { title: "設定追加", ciState: "SUCCESS", reviewDecision: "CHANGES_REQUESTED" }),
    pr(3, { title: "文書更新", ciState: "ERROR", reviewDecision: "CHANGES_REQUESTED" }),
    pr(4, { ciState: "SUCCESS", reviewDecision: "APPROVED" }),
    pr(5, { ciState: null, reviewDecision: null }),
  ];
  assert.deepEqual(openPullRequestsNeedingAttention([...pulls, pulls[2]]), [
    { number: 1, url: pulls[0].url, title: "CI修正", reasons: ["CI 失敗"], checksUrl: `${pulls[0].url}/checks` },
    { number: 2, url: pulls[1].url, title: "設定追加", reasons: ["変更要求"], checksUrl: null },
    { number: 3, url: pulls[2].url, title: "文書更新", reasons: ["CI 失敗", "変更要求"], checksUrl: `${pulls[2].url}/checks` },
  ]);
});

test("Checks link requires a confirmed CI failure and a GitHub URL for the same PR", () => {
  for (const url of [
    "https://github.com.example/o/r/pull/1",
    "https://github.com/o/r/issues/1",
    "https://github.com/o/r/pull/2",
    "invalid URL",
  ]) {
    assert.equal(openPullRequestsNeedingAttention([pr(1, { url, ciState: "FAILURE" })])[0].checksUrl, null);
  }
  for (const ciState of ["PENDING", "EXPECTED", null]) {
    assert.equal(openPullRequestsNeedingAttention([pr(1, { ciState, reviewDecision: "CHANGES_REQUESTED" })])[0].checksUrl, null);
  }
});
