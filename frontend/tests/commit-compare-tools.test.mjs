import test from "node:test";
import assert from "node:assert/strict";
import {
  buildComparisonFilesCsv,
  buildComparisonMarkdown,
  comparisonBaseSideRequest,
  comparisonEmptyMessage,
  comparisonFileLineChanges,
  comparisonPathChanges,
  comparisonStatChanges,
  comparisonTargetChangeRequest,
  comparisonTextLineCounts,
  pinnedComparisonUrl,
  buildComparisonQuery,
  comparisonModeLabel,
  comparisonPatchDownloadName,
  comparisonPatchDownloadStatus,
  comparisonReproductionCommand,
  escapeComparisonSpreadsheetFormula,
  swapComparisonValues,
} from "../app/commit-compare-tools.mjs";

test("comparison requests require explicit path, refs, and mode", () => {
  const query = buildComparisonQuery("/tmp/repo", "refs/heads/main", "abc123", "direct");
  const params = new URLSearchParams(query);
  assert.equal(params.get("path"), "/tmp/repo");
  assert.equal(params.get("base"), "refs/heads/main");
  assert.equal(params.get("target"), "abc123");
  assert.equal(params.get("mode"), "direct");
  assert.throws(() => buildComparisonQuery("/tmp/repo", "", "target", "direct"), RangeError);
  assert.throws(() => buildComparisonQuery("/tmp/repo", "base", "target", ""), RangeError);
});

test("swapping comparison values preserves the input context", () => {
  const values = { base: "base-hash", target: "target-hash", mode: "merge-base" };
  assert.deepEqual(swapComparisonValues(values), {
    base: "target-hash",
    target: "base-hash",
    mode: "merge-base",
  });
});

test("comparison inventory CSV quotes paths and protects formula-looking values", () => {
  const csv = buildComparisonFilesCsv([
    { path: "=HYPERLINK(\"https://example.test\")", old_path: "+old,name", additions: 2, deletions: 1, binary: false },
    { path: "assets/logo.png", additions: "-", deletions: "-", binary: true },
  ]);
  assert.match(csv, /^path,oldpath,additions,deletions,binary\r\n/);
  assert.match(csv, /'=HYPERLINK\(""https:\/\/example\.test""\)/);
  assert.match(csv, /"'\+old,name",2,1,false/);
  assert.match(csv, /assets\/logo\.png,,unknown,unknown,true/);
});

test("CSV formula protection handles whitespace and BOM before an operator", () => {
  for (const value of [" =1+1", "\t+SUM(A1)", "\n@cmd", "\uFEFF=1+1", " \uFEFF-1"]) {
    assert.equal(escapeComparisonSpreadsheetFormula(value), `'${value}`);
  }
  assert.equal(escapeComparisonSpreadsheetFormula(" plain text"), " plain text");
});

test("reproduction commands include a safely quoted host path and preserve backend hashes", () => {
  const command = "git -c core.quotepath=false diff --no-ext-diff abc123 def456 --";
  assert.equal(
    comparisonReproductionCommand("/tmp/it's repo/$()", command),
    "git -C '/tmp/it'\\''s repo/$()' -c core.quotepath=false diff --no-ext-diff abc123 def456 --",
  );
  assert.throws(() => comparisonReproductionCommand("/tmp/repo", "git\nrm -rf ."), RangeError);
});

test("only merge-base comparisons offer the difference from the ancestor to the resolved base", () => {
  const base = "a".repeat(40);
  const comparison_base = "b".repeat(40);
  assert.deepEqual(comparisonBaseSideRequest({ base, comparison_base, mode: "merge-base" }), {
    base: comparison_base, target: base,
  });
  assert.equal(comparisonBaseSideRequest({ base, comparison_base: base, mode: "direct" }), null);
});

test("target changes compare the two resolved targets only when they differ", () => {
  const previous = { target: "a".repeat(40) };
  const current = { target: "b".repeat(40) };
  assert.deepEqual(comparisonTargetChangeRequest(previous, current), { base: previous.target, target: current.target });
  assert.equal(comparisonTargetChangeRequest(previous, previous), null);
  assert.equal(comparisonTargetChangeRequest(null, current), null);
});

test("patch download names identify the actual endpoints, mode, and partial content", () => {
  const base = "a".repeat(40);
  const target = "b".repeat(40);
  const ancestor = "c".repeat(40);
  assert.equal(comparisonPatchDownloadName({ comparison_base: base, target, mode: "direct", patch_truncated: false }),
    `${base.slice(0, 12)}-${target.slice(0, 12)}-direct.patch`);
  assert.equal(comparisonPatchDownloadName({ comparison_base: ancestor, target, mode: "merge-base", patch_truncated: true }),
    `${ancestor.slice(0, 12)}-${target.slice(0, 12)}-merge-base-partial.patch`);
  assert.match(comparisonPatchDownloadStatus(true), /部分/);
  assert.match(comparisonPatchDownloadStatus(false), /完全/);
  assert.equal(comparisonModeLabel("merge-base"), "共通祖先（merge-base）から比較");
});

test("fixed comparison links preserve the resolved endpoints and mode", () => {
  const base = "a".repeat(40);
  const target = "b".repeat(40);
  const url = new URL(pinnedComparisonUrl("https://gitdash.example", "/work/repo & links", { base, target, mode: "merge-base" }));
  assert.equal(url.pathname, "/project");
  assert.equal(url.hash, "#commit-compare");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    path: "/work/repo & links", tab: "info", investigation: "compare",
    investigationBase: base, investigationTarget: target, investigationMode: "merge-base",
  });
});

test("comparison reports preserve unknowns and escape fence characters without changing the JSON values", () => {
  const path = "/work/`repo";
  const stats = { files: 1, additions: null, deletions: null, binary: 1, renamed: 0 };
  const report = buildComparisonMarkdown(path, {
    base: "a", target: "b", comparison_base: "c", merge_base: "c", mode: "merge-base", stats,
    patch_truncated: true, command: "git diff c b",
  });
  const context = JSON.parse(report.split("\n").slice(3, -2).join("\n"));
  assert.equal(context.path, path);
  assert.equal(context.comparison_base, "c");
  assert.equal(context.patch_truncated, true);
  assert.equal(context.additions, null);
  assert.equal(context.command, comparisonReproductionCommand(path, "git diff c b"));
  assert.equal(comparisonStatChanges(stats, { ...stats, additions: 3, binary: 2 })[1].delta, null);
  assert.equal(comparisonStatChanges(stats, { ...stats, binary: 2 })[3].delta, 1);
  assert.equal(comparisonStatChanges(stats, { ...stats, renamed: 1 })[4].label, "名前変更・コピー");
});

test("the text subtotal counts measured rows and excludes each unmeasured file once", () => {
  assert.deepEqual(comparisonTextLineCounts([
    { path: "README.md", additions: 5, deletions: 2, binary: false },
    { path: "empty.txt", additions: 0, deletions: 0, binary: false },
    { path: "logo.png", additions: "-", deletions: "-", binary: true },
    { path: "unknown.txt", additions: 3, deletions: "-", binary: false },
  ]), { additions: 5, deletions: 2, excluded: 2 });
});

test("comparison path changes use unique file paths, including rename or copy destinations", () => {
  const previous = [{ path: "same.txt" }, { path: "source.txt" }];
  const current = [{ path: "same.txt" }, { path: "new.txt", old_path: "source.txt" }, { path: "new.txt" }];
  assert.deepEqual(comparisonPathChanges(previous, current), {
    currentOnly: ["new.txt"], previousOnly: ["source.txt"],
  });
  assert.deepEqual(comparisonPathChanges(current, current), { currentOnly: [], previousOnly: [] });
});

test("empty comparisons distinguish identical resolved commits from distinct commits", () => {
  assert.equal(comparisonEmptyMessage({ base: "a", target: "a", stats: { files: 0 } }), "同じコミットを指定しています");
  assert.equal(comparisonEmptyMessage({ base: "a", target: "b", stats: { files: 0 } }), "異なるコミットですが、比較したファイルに差分はありません");
  assert.equal(comparisonEmptyMessage({ base: "a", target: "b", stats: { files: 1 } }), null);
});

test("common paths report changes to either count and retain unmeasured comparisons", () => {
  const previous = [
    { path: "matched.txt", additions: 4, deletions: 0, binary: false },
    { path: "unchanged.txt", additions: 1, deletions: 2, binary: false },
    { path: "previous.txt", additions: 2, deletions: 0, binary: false },
    { path: "image.png", additions: 0, deletions: 0, binary: true },
    { path: "unknown.txt", additions: 3, deletions: "-", binary: false },
  ];
  const current = [
    { path: "matched.txt", old_path: "old.txt", additions: 3, deletions: 1, binary: false },
    previous[1],
    { path: "current.txt", additions: 2, deletions: 0, binary: false },
    previous[3],
    { path: "unknown.txt", additions: 0, deletions: 1, binary: false },
  ];
  assert.deepEqual(comparisonFileLineChanges(previous, current), [
    { path: "matched.txt", before: { additions: 4, deletions: 0 }, after: { additions: 3, deletions: 1 } },
    { path: "image.png", before: null, after: null },
    { path: "unknown.txt", before: null, after: { additions: 0, deletions: 1 } },
  ]);
});
