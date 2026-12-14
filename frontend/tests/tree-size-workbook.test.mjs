import test from "node:test";
import assert from "node:assert/strict";
import {
  optionalWholeNumber,
  workbookBaselineError,
  workbookEntries,
  workbookExtensions,
  workbookDuplicates,
  workbookCoverage,
  workbookDelta,
  workbookDirectoryDeltas,
  workbookThresholdCrossings,
  workbookSameSizeContentChanges,
  workbookMovedFiles,
  workbookMarkdown,
} from "../app/tree-size-workbook-tools.mjs";
import { responseError } from "../app/tree-sizes-tools.mjs";
const a = {
  path: "src/a.TXT",
  mode: "100755",
  type: "blob",
  hash: "a".repeat(40),
  size: 10,
};
const b = { ...a, path: "copy.txt", mode: "100644" };
const c = {
  path: "nested/deep/sub",
  mode: "160000",
  type: "commit",
  hash: "c".repeat(40),
  size: null,
};
const all = [a, b, c];
const complete = (entries) => ({ entries, truncated: false });
const filters = {
  exclude: "",
  mode: null,
  hash: "",
  depth: null,
  extension: null,
  hideReviewed: false,
};
test("strict optional integers retain zero and reject exponent/negative/unsafe", () => {
  assert.deepEqual(optionalWholeNumber(""), { value: null, error: null });
  assert.equal(optionalWholeNumber("0").value, 0);
  for (const raw of ["-1", "1e2", " 2", "9007199254740992"])
    assert.ok(optionalWholeNumber(raw).error);
});
test("workbook independent filters intersect without changing source", () => {
  assert.deepEqual(
    workbookEntries(all, { ...filters, exclude: "SRC/" }, new Set()),
    [b, c],
  );
  assert.deepEqual(
    workbookEntries(all, { ...filters, mode: "100755" }, new Set()),
    [a],
  );
  assert.deepEqual(
    workbookEntries(all, { ...filters, hash: a.hash.toUpperCase() }, new Set()),
    [a, b],
  );
  assert.deepEqual(workbookEntries(all, { ...filters, depth: 0 }, new Set()), [
    b,
  ]);
  assert.deepEqual(
    workbookEntries(
      all,
      { ...filters, extension: ".txt", hideReviewed: true },
      new Set([a.path]),
    ),
    [b],
  );
  assert.equal(all.length, 3);
});
test("extension aggregates preserve unknown and extensionless names", () => {
  assert.deepEqual(workbookExtensions(all), [
    { extension: ".txt", count: 2, bytes: 20, unknown: 0 },
    { extension: "", count: 1, bytes: 0, unknown: 1 },
  ]);
});
test("duplicate groups use type+hash and expose every path", () => {
  assert.deepEqual(
    workbookDuplicates([
      ...all,
      { ...a, path: "same-hash-other-type", type: "commit" },
    ]),
    [[a, b]],
  );
});
test("coverage ranks known entries and reports unknown denominator separately", () => {
  assert.deepEqual(workbookCoverage(all, 1), {
    largest: [b],
    bytes: 10,
    total: 20,
    percent: 50,
    unknown: 1,
  });
  assert.equal(workbookCoverage([c], 10).percent, null);
  assert.equal(workbookCoverage(all, 0).bytes, 0);
});
test("comparison detects mode-only changes, additions, removals and unknown deltas", () => {
  const changes = workbookDelta(
    complete([a, c]),
    complete([
      { ...a, mode: "100644" },
      { ...b, path: "new" },
    ]),
  );
  assert.equal(changes.find((e) => e.path === a.path).delta, 0);
  assert.equal(changes.find((e) => e.path === c.path).delta, null);
  assert.equal(changes.find((e) => e.path === "new").delta, 10);
  assert.deepEqual(workbookDelta(complete(all), complete(all)), []);
});
test("a path missing from a truncated side is undetermined, while a complete side proves absence", () => {
  const changed = { ...a, size: 13 };
  const added = { ...a, path: "added" };
  const before = complete([a, b]);
  const after = complete([changed, added]);
  const kindsAndDeltas = (changes) => changes.map(({ path, kind, delta }) => [path, kind, delta]);
  assert.deepEqual(kindsAndDeltas(workbookDelta(before, { ...after, truncated: true })), [
    [added.path, "追加", 10],
    [b.path, "判定不能", null],
    [a.path, "変更", 3],
  ]);
  assert.deepEqual(kindsAndDeltas(workbookDelta({ ...before, truncated: true }, after)), [
    [added.path, "判定不能", null],
    [b.path, "削除", -10],
    [a.path, "変更", 3],
  ]);
});
test("directory totals sum descendant changes and preserve unavailable comparisons", () => {
  const nested = { ...a, path: "src/nested/new.txt", size: 4 };
  const unknown = { ...c, path: "src/submodule" };
  const before = complete([a, b, unknown]);
  const after = complete([{ ...a, size: 20 }, nested]);
  const [src, root] = workbookDirectoryDeltas(workbookDelta(before, after));
  assert.deepEqual(src, {
    directory: "src",
    bytes: 14,
    unknown: 1,
    rows: [
      { path: a.path, delta: 10 },
      { path: nested.path, delta: 4 },
      { path: unknown.path, delta: null },
    ],
  });
  assert.deepEqual(root, {
    directory: "",
    bytes: -10,
    unknown: 0,
    rows: [{ path: b.path, delta: -10 }],
  });
  const [partialSrc, partialRoot] = workbookDirectoryDeltas(
    workbookDelta({ ...before, truncated: true }, { ...after, truncated: true }),
  );
  assert.equal(partialSrc.bytes, 10);
  assert.equal(partialSrc.rows.find((row) => row.path === nested.path).delta, null);
  assert.deepEqual(partialRoot.rows, [{ path: b.path, delta: null }]);
});
test("threshold crossings require two known sizes and include the new-size boundary", () => {
  const threshold = 32 * 1024;
  const atLimit = { ...a, size: threshold };
  const changed = { ...b, size: threshold + 1 };
  const changes = workbookDelta(
    complete([a, { ...b, size: threshold }, c]),
    complete([atLimit, changed, { ...c, size: threshold }, { ...atLimit, path: "added" }]),
  );
  assert.deepEqual(workbookThresholdCrossings(changes, threshold), [
    { before: a, after: atLimit },
  ]);
});
test("same-size content changes require two blobs with known equal sizes and different hashes", () => {
  const changed = { ...a, hash: "d".repeat(40) };
  const nonBlob = { ...a, path: "other-object", type: "commit" };
  const changes = workbookDelta(
    complete([a, b, c, nonBlob, { ...a, path: "resized" }]),
    complete([
      changed,
      { ...b, mode: "100755" },
      { ...c, hash: changed.hash, type: "blob" },
      { ...nonBlob, hash: changed.hash, type: "blob" },
      { ...changed, path: "added" },
      { ...changed, path: "resized", size: 11 },
    ]),
  );
  assert.deepEqual(workbookSameSizeContentChanges(changes), [
    { before: a, after: changed },
  ]);
});
test("moved file candidates pair one deleted and one added path with the same blob SHA", () => {
  const moved = { ...a, path: "old/path.txt", hash: "e".repeat(40) };
  const destination = { ...moved, path: "new/path.txt" };
  const unchanged = { ...b, path: "kept.txt" };
  const changes = workbookDelta(complete([moved, unchanged]), complete([destination, unchanged]));
  assert.deepEqual(workbookMovedFiles(changes), [{ before: moved, after: destination }]);
  assert.deepEqual(workbookMovedFiles(workbookDelta(
    { ...complete([moved]), truncated: true },
    complete([destination]),
  )), []);
  assert.deepEqual(workbookMovedFiles(workbookDelta(
    complete([moved, { ...moved, path: "old/duplicate.txt" }]),
    complete([destination]),
  )), []);
});
test("baseline errors show the API reason and mention retention only after success", async () => {
  const detail = "単一のコミットハッシュまたはGit refで指定してください";
  const response = Response.json({ detail }, { status: 422 });
  const error = new Error(await responseError(response));
  const message = `比較元を取得できませんでした（${detail}）。`;
  assert.equal(workbookBaselineError(error, false), message);
  assert.equal(workbookBaselineError(error, true), message + "前回の比較元は保持しています。");
  assert.equal(await responseError(new Response("bad gateway", { status: 502 })), "HTTP 502");
});
test("Markdown includes immutable identity, conditions, partial coverage and exact paths", () => {
  const s = workbookMarkdown(
    "/repo",
    { revision: "main", pinned_hash: a.hash, truncated: true },
    all,
    { exclude: "x" },
  );
  assert.ok(s.includes(a.hash));
  assert.ok(s.includes("あり（部分集計）"));
  assert.ok(s.includes("不明: 1"));
  assert.ok(s.includes('"exclude": "x"'));
  assert.ok(s.includes("src/a.TXT"));
});
