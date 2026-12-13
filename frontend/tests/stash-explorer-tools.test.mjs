import test from "node:test";
import assert from "node:assert/strict";
import {
  adjacentStashes,
  filterStashes,
  localStashCalendarDate,
  searchStashes,
  sortStashes,
  stashCommand,
  stashComparison,
  stashCommittedOverlap,
  stashDateRangeError,
  stashHashList,
  stashHasSavedPath,
  stashHeadWorktrees,
  stashInventoryCsv,
  stashInvestigationMarkdown,
  stashPartLabel,
  stashPathComparison,
  stashSavedFileDiffCommand,
  stashStagePaths,
  stashUntrackedComparison,
  stashWorktreeOverlap,
} from "../app/stash-explorer-tools.mjs";

const stashes = [
  { hash: "a".repeat(40), selector: "stash@{0}", subject: "On main: fix parser", date: "2026-10-16T10:00:00+09:00" },
  { hash: "b".repeat(40), selector: "stash@{1}", subject: "On feature: docs", date: "2026-10-15T10:00:00+09:00" },
];

test("stash stage paths count distinct paths and classify changes in both intervals", () => {
  const staged = [{ path: "staged" }, { path: "shared" }, { path: "renamed", old_path: "original" }];
  const unstaged = [{ path: "shared" }, { path: "original" }, { path: "unstaged" }];
  assert.deepEqual(stashStagePaths(staged, unstaged), {
    stagedCount: 4,
    unstagedCount: 3,
    common: ["original", "shared"],
    stagedOnly: ["renamed", "staged"],
    unstagedOnly: ["unstaged"],
  });
});

test("stash committed overlap matches tracked paths including a checkout-side rename source", () => {
  assert.deepEqual(stashCommittedOverlap(
    [{ path: "tracked" }, { path: "before" }, { path: "tracked-only" }],
    [{ path: "tracked" }, { path: "after", old_path: "before" }, { path: "checkout-only" }],
  ), ["before", "tracked"]);
});

test("stash saved path search uses exact paths from tracked changes and untracked files", () => {
  const stash = {
    tracked: { files: [{ path: "dir/file.ts" }] },
    untracked: { files: [{ path: "untracked.txt " }] },
  };
  assert.equal(stashHasSavedPath(stash, "dir/file.ts"), true);
  assert.equal(stashHasSavedPath(stash, "untracked.txt "), true);
  assert.equal(stashHasSavedPath(stash, "untracked.txt"), false);
  assert.equal(stashHasSavedPath(stash, "file.ts"), false);
  assert.equal(stashHasSavedPath(stash, "dir/File.ts"), false);
});

test("stash search matches subject and immutable hash while preserving inventory order", () => {
  assert.deepEqual(searchStashes(stashes, "PARSER"), [stashes[0]]);
  assert.deepEqual(searchStashes(stashes, "b".repeat(8)), [stashes[1]]);
  assert.deepEqual(searchStashes(stashes, ""), stashes);
  assert.deepEqual(searchStashes(stashes, "missing"), []);
});

test("stash searches use the Git selector from the inventory and retain the full hash", () => {
  const records = [{ ...stashes[1], selector: "stash@{11}" }, stashes[1], stashes[0]];
  const query = " STASH@{1} ";
  assert.deepEqual(searchStashes(records, query), [stashes[1]]);
  assert.deepEqual(filterStashes(records, query, null, null).map(({ hash }) => hash), [stashes[1].hash]);
  assert.deepEqual(filterStashes(records, query, "2026-10-16", null), []);
});

test("stash searches include only prefixes of the first parent SHA", () => {
  const shared = [stashes[1], stashes[0]].map((stash) => ({ ...stash, head_parent: "c0123".padEnd(40, "c") }));
  assert.deepEqual(searchStashes(shared, " C012 "), shared);
  assert.deepEqual(filterStashes(shared, "c012", null, null), shared);
  assert.deepEqual(filterStashes(shared, "0123", null, null), []);
});

test("stash commands use a shell-quoted host path and keep the hash command read-only", () => {
  const command = stashCommand("/tmp/repo with 'quote'", "git -c core.quotepath=false diff HASH^1 HASH --");
  assert.equal(command, "git -C '/tmp/repo with '\\''quote'\\''' -c core.quotepath=false diff HASH^1 HASH --");
  assert.equal(stashCommand("/tmp/repo", "git stash pop HASH"), null);
  assert.equal(stashCommand("/tmp/repo", "rm -rf /"), null);
  assert.equal(stashCommand("", "git diff HASH^1 HASH --"), null);
  assert.equal(stashPartLabel("tracked"), "追跡済みの変更");
  assert.equal(stashPartLabel("untracked"), "未追跡ファイル");
});

test("stash date filters use inclusive local calendar days and expose invalid ranges", () => {
  const records = [
    stashes[0],
    { ...stashes[1], date: "2026-10-02T23:30:00-05:00" },
    { hash: "c".repeat(40), selector: "stash@{2}", subject: "unknown", date: "" },
  ];
  assert.equal(localStashCalendarDate("2026-10-02T23:30:00-05:00"), "2026-10-03");
  assert.equal(localStashCalendarDate("2026-02-30T10:00:00+09:00"), null);
  assert.deepEqual(filterStashes(records, "", "2026-10-03", "2026-10-16").map((stash) => stash.hash), [stashes[0].hash, stashes[1].hash]);
  assert.match(stashDateRangeError("2026-10-17", "2026-10-16"), /以前/);
  assert.match(stashDateRangeError("2026-02-30", null), /有効な日付/);
  assert.deepEqual(filterStashes(records, "", "2026-10-17", "2026-10-16"), []);
  assert.deepEqual(filterStashes(records, "", "2026-10-16", null).map((stash) => stash.hash), [stashes[0].hash]);
  assert.throws(() => filterStashes(records, ""), /provided explicitly/);
  assert.throws(() => stashDateRangeError(null, undefined), /provided explicitly/);
});

test("stash ordering preserves Git order and stably puts unknown dates last", () => {
  const records = [
    { ...stashes[0], subject: "zeta", date: "2026-10-16T10:00:00+09:00" },
    { ...stashes[1], subject: "alpha", date: "2026-10-15T10:00:00+09:00" },
    { hash: "c".repeat(40), selector: "stash@{2}", subject: "alpha", date: "" },
    { hash: "d".repeat(40), selector: "stash@{3}", subject: "unknown", date: "not-a-date" },
  ];
  assert.deepEqual(sortStashes(records, "git"), records);
  assert.deepEqual(sortStashes(records, "newest").map((stash) => stash.hash), [records[0].hash, records[1].hash, records[2].hash, records[3].hash]);
  assert.deepEqual(sortStashes(records, "oldest").map((stash) => stash.hash), [records[1].hash, records[0].hash, records[2].hash, records[3].hash]);
  assert.deepEqual(sortStashes(records, "subject").map((stash) => stash.hash), [records[1].hash, records[0].hash, records[2].hash, records[3].hash]);
  assert.throws(() => sortStashes(records, "invalid"), /Unknown stash order/);
  assert.notStrictEqual(sortStashes(records, "git"), records);
});

test("filtered stash CSV and hash exports preserve exact values and protect formulas", () => {
  const filtered = [{
    ...stashes[0],
    subject: " =HYPERLINK(\"x\")",
    selector: "@danger",
  }];
  const csv = stashInventoryCsv(filtered);
  assert.equal(csv, '\uFEFF"hash","selector","subject","date","head_parent"\r\n"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","\'@danger","\' =HYPERLINK(""x"")","2026-10-16T10:00:00+09:00",""\r\n');
  assert.match(stashInventoryCsv([{ ...filtered[0], subject: "\uFEFF=SUM(1,2)" }]), /"'\uFEFF=SUM\(1,2\)"/);
  assert.equal(stashHashList(filtered), stashes[0].hash);
  assert.throws(() => stashInventoryCsv(null), /array/);
});

test("stash CSV appends the full shared HEAD in the supplied row order", () => {
  const head = "c".repeat(40);
  const visible = [stashes[1], stashes[0]].map((stash) => ({ ...stash, head_parent: head }));
  assert.equal(stashInventoryCsv(visible), [
    '\uFEFF"hash","selector","subject","date","head_parent"',
    `"${stashes[1].hash}","stash@{1}","On feature: docs","2026-10-15T10:00:00+09:00","${head}"`,
    `"${stashes[0].hash}","stash@{0}","On main: fix parser","2026-10-16T10:00:00+09:00","${head}"`,
    "",
  ].join("\r\n"));
});

test("stash navigation only follows the supplied visible list and never wraps", () => {
  assert.deepEqual(adjacentStashes(stashes, stashes[0].hash), { index: 0, count: 2, previous: null, next: stashes[1] });
  assert.deepEqual(adjacentStashes(stashes, stashes[1].hash), { index: 1, count: 2, previous: stashes[0], next: null });
  assert.deepEqual(adjacentStashes([stashes[0]], stashes[1].hash), { index: -1, count: 1, previous: null, next: null });
  assert.deepEqual(adjacentStashes(stashes, null), { index: -1, count: 2, previous: null, next: null });
  assert.throws(() => adjacentStashes(stashes), /provided explicitly/);
});

test("stash investigation Markdown carries exact handoff facts and escapes display text", () => {
  const detail = {
    ...stashes[0],
    subject: "title | <unsafe>\nnext",
    tracked: {
      available: true,
      files: [{ path: "tracked|file.txt", additions: 1, deletions: 0, binary: false }],
      patch: "",
      patch_truncated: true,
      command: null,
    },
    untracked: {
      available: false,
      files: [],
      patch: "",
      patch_truncated: false,
      command: null,
    },
    command: "git diff",
    untracked_command: null,
  };
  const markdown = stashInvestigationMarkdown(detail, "/repo/<unsafe>");
  assert.match(markdown, /immutable_hash: a{40}/);
  assert.match(markdown, /repository_path: \/repo\/&lt;unsafe&gt;/);
  assert.match(markdown, /date: 2026-10-16T10:00:00\+09:00/);
  assert.match(markdown, /subject: title \\\| &lt;unsafe&gt;<br>next/);
  assert.match(markdown, /## tracked[\s\S]*available: true[\s\S]*file_count: 1[\s\S]*patch_truncated: true/);
  assert.ok(markdown.includes("tracked\\|file\\.txt"));
  assert.match(markdown, /## untracked[\s\S]*available: false[\s\S]*file_count: 0[\s\S]*patch_truncated: false/);
  assert.equal(markdown.includes("<unsafe>"), false);
  assert.throws(() => stashInvestigationMarkdown(detail, ""), /path/);
});

test("stash overlap returns exact paths and current statuses from both saved parts", () => {
  const stash = {
    tracked: { files: [{ path: "a.txt" }, { path: "old.txt" }, { path: "ignored-copy-source.txt" }] },
    untracked: { files: [{ path: "new.txt" }, { path: "dir/saved.txt" }] },
  };
  const worktree = {
    entries: [
      { path: "a.txt", original_path: null, xy: ".M" },
      { path: "renamed.txt", original_path: "old.txt", xy: "R." },
      { path: "old.txt", original_path: null, xy: "??" },
      { path: "copy.txt", original_path: "ignored-copy-source.txt", xy: "C." },
      { path: "new.txt", original_path: null, xy: "??" },
      { path: "dir/", original_path: null, xy: "??" },
      { path: "other/new.txt", original_path: null, xy: ".M" },
    ],
  };
  assert.deepEqual(stashWorktreeOverlap(stash, worktree, false), {
    matches: [
      { path: "a.txt", statuses: [".M"] },
      { path: "old.txt", statuses: ["R.", "??"] },
      { path: "new.txt", statuses: ["??"] },
    ],
    hasUnexpandedPaths: true,
  });
});

test("stash overlap distinguishes unavailable status from a known empty worktree", () => {
  const stash = { tracked: { files: [{ path: "a.txt" }] }, untracked: { files: [] } };
  assert.equal(stashWorktreeOverlap(stash, null, false), null);
  assert.equal(stashWorktreeOverlap(stash, {}, false), null);
  assert.equal(stashWorktreeOverlap(stash, { entries: [], pending: true }, false), null);
  assert.equal(stashWorktreeOverlap(stash, { entries: [], error: "status failed" }, false), null);
  const worktree = { entries: [], error: null };
  assert.equal(stashWorktreeOverlap(stash, worktree, true), null);
  assert.deepEqual(stashWorktreeOverlap(stash, worktree, false), { matches: [], hasUnexpandedPaths: false });
});

test("stash comparison requires the same HEAD and preserves full hashes in either direction", () => {
  const head = "c".repeat(40);
  const base = { ...stashes[0], head_parent: head };
  const target = { ...stashes[1], head_parent: head };
  assert.deepEqual(stashComparison(base, target), {
    base: base.hash,
    target: target.hash,
    baseLabel: "aaaaaaaaaa → bbbbbbbbbb",
    directLabel: "追跡済みの変更を比較",
    supportsMergeBase: false,
  });
  assert.equal(stashComparison(target, base).base, target.hash);
  assert.equal(stashComparison(target, base).target, base.hash);
  assert.equal(stashComparison(base, { ...target, head_parent: "d".repeat(40) }), null);
  assert.equal(stashComparison(base, base), null);
});

test("untracked comparisons use both third-parent hashes even when HEADs differ", () => {
  const base = { ...stashes[0], head_parent: "c".repeat(40), untracked_parent: "e".repeat(40) };
  const target = { ...stashes[1], head_parent: "d".repeat(40), untracked_parent: "f".repeat(40) };
  assert.deepEqual(stashUntrackedComparison(base, target), {
    base: base.untracked_parent,
    target: target.untracked_parent,
    baseLabel: "eeeeeeeeee → ffffffffff",
    directLabel: "未追跡ファイルの内容を比較",
    supportsMergeBase: false,
  });
  assert.equal(stashUntrackedComparison(base, { ...target, untracked_parent: null }), null);
  assert.equal(stashUntrackedComparison({ ...base, untracked_parent: null }, target), null);
});

test("stash HEAD matching includes all existing worktrees at the full hash", () => {
  const head = "a".repeat(40);
  const attached = { path: "/repo", head, state: "ok", git_dir_missing: false, detached: false };
  const detached = { ...attached, path: "/detached", state: "locked", detached: true };
  const worktrees = [
    attached,
    detached,
    { ...attached, path: "/different", head: `${head.slice(0, -1)}b` },
    { ...attached, path: "/prunable", state: "prunable" },
    { ...attached, path: "/missing", git_dir_missing: true },
    { ...attached, path: "/unknown", head: null },
    { ...attached, path: "/short", head: head.slice(0, 10) },
  ];
  assert.deepEqual(stashHeadWorktrees(head, worktrees), [attached, detached]);
  assert.deepEqual(stashHeadWorktrees("b".repeat(40), worktrees), []);
  assert.equal(stashHeadWorktrees(null, worktrees), null);
  assert.equal(stashHeadWorktrees(head.slice(0, 10), worktrees), null);
});

test("stash path comparison deduplicates exact paths across tracked and untracked files", () => {
  const base = {
    tracked: { files: [{ path: "shared.txt" }, { path: "Base.txt" }] },
    untracked: { files: [{ path: "shared.txt" }, { path: "base-only.txt" }] },
  };
  const target = {
    tracked: { files: [{ path: "base.txt" }] },
    untracked: { files: [{ path: "shared.txt" }, { path: "target-only.txt" }] },
  };
  assert.deepEqual(stashPathComparison(base, target), {
    common: ["shared.txt"],
    baseOnly: ["Base.txt", "base-only.txt"],
    targetOnly: ["base.txt", "target-only.txt"],
  });
});

test("saved file comparison scopes the diff to a literal path and selects each saved tree", () => {
  const file = "dir/it's [saved].txt";
  const tracked = { files: [{ path: file }] };
  const empty = { files: [] };
  const base = { ...stashes[0], tracked, untracked: empty, untracked_parent: null };
  const target = { ...stashes[1], tracked, untracked: empty, untracked_parent: null };
  const untracked = { ...target, untracked: tracked, untracked_parent: "e".repeat(40) };
  const prefix = "git -C '/a repo' diff --no-ext-diff --no-textconv --no-renames";
  const pathspecs = "-- ':(top,literal)dir/it'\\''s [saved].txt' ':(top,literal,exclude)dir/it'\\''s [saved].txt/'";

  assert.equal(
    stashSavedFileDiffCommand("/a repo", base, target, file),
    prefix + " '" + base.hash + "' '" + target.hash + "' " + pathspecs,
  );
  assert.equal(
    stashSavedFileDiffCommand("/a repo", base, untracked, file),
    prefix + " '" + base.hash + "' '" + target.hash + "^3' " + pathspecs,
  );
  assert.equal(stashSavedFileDiffCommand("/a repo", base, target, "absent.txt"), null);
});

