import test from "node:test";
import assert from "node:assert/strict";
import {
  COMMIT_FILE_DIRECTORY_ALL,
  narrowCommitFiles,
  summarizeCommitFileDirectories,
  COMMIT_FILE_DIRECTORY_ROOT,
  COMMIT_FILE_EXTENSION_NONE,
  buildCommitFileDiffCommand,
  buildCommitFilesDiffCommand,
  buildCommitFilesPathList,
  buildCommitFilesTsv,
  commitFileDirectory,
  commitFileChangeVolume,
  commitFileExtension,
  countCommitFileKinds,
  filterCommitFilesByDirectory,
  filterCommitFilesByExtension,
  filterCommitFiles,
  listCommitFileDirectories,
  listCommitFileExtensions,
  searchCommitFiles,
  sortCommitFiles,
  summarizeCommitFiles,
} from "../app/commit-file-tools.mjs";

const textFile = (path, additions, deletions, old_path) => ({
  path,
  additions,
  deletions,
  binary: false,
  ...(old_path === undefined ? {} : { old_path }),
});

test("file diff commands pin the checkout and full commit hash and quote literal paths", () => {
  const repoPath = "/work/it's a repo";
  const hash = "5cd944291a922c2afd5bea0bfc051c73dc12f8bc";
  const prefix = `git -C '/work/it'\\''s a repo' --literal-pathspecs show --format= --diff-merges=first-parent --no-ext-diff --no-textconv '${hash}' --`;
  assert.equal(buildCommitFileDiffCommand(repoPath, hash, textFile("-file.ts", 1, 0)), `${prefix} '-file.ts'`);
  assert.equal(
    buildCommitFileDiffCommand(repoPath, hash, textFile(":(glob)*.ts", 1, 1, "old's file.ts")),
    `${prefix} 'old'\\''s file.ts' ':(glob)*.ts'`,
  );
});

test("file diff commands reject replacement characters in either path", () => {
  const hash = "5cd944291a922c2afd5bea0bfc051c73dc12f8bc";
  for (const file of [textFile("bad\uFFFD.ts", 1, 0), textFile("bad\uFFFD.ts", 1, 1, "old.ts"), textFile("new.ts", 1, 1, "bad\uFFFD.ts")]) {
    assert.equal(buildCommitFileDiffCommand("/repo", hash, file), null);
  }
});

test("selected files share one first-parent diff command with both sides of a rename", () => {
  const hash = "5cd944291a922c2afd5bea0bfc051c73dc12f8bc";
  const renamed = textFile("new's file.ts", 1, 1, "old.ts");
  const other = textFile("src/app.ts", 2, 1);
  assert.equal(
    buildCommitFilesDiffCommand("/repo", hash, [other, renamed]),
    `git -C '/repo' --literal-pathspecs show --format= --diff-merges=first-parent --no-ext-diff --no-textconv '${hash}' -- 'src/app.ts' 'old.ts' 'new'\\''s file.ts'`,
  );
  assert.equal(buildCommitFilesDiffCommand("/repo", hash, []), null);
  assert.equal(buildCommitFilesDiffCommand("/repo", hash, [other, textFile("bad\uFFFD.ts", 1, 0)]), null);
});

test("path search includes both the current and renamed path", () => {
  const files = [textFile("src/new-name.ts", 3, 1, "src/old-name.ts"), textFile("README.md", 1, 0)];
  assert.deepEqual(searchCommitFiles(files, "OLD-NAME"), [files[0]]);
  assert.deepEqual(searchCommitFiles(files, "readme"), [files[1]]);
  assert.deepEqual(searchCommitFiles(files, ""), files);
});

test("directory and extension filters use displayed paths, expose root, and classify dotfiles explicitly", () => {
  const files = [
    textFile("README", 1, 0),
    textFile(".gitignore", 1, 0),
    textFile(".env.local", 2, 1),
    textFile("src/app.TS", 4, 2),
    textFile("src/lib/archive.tar.gz", 8, 3),
    textFile("src/new.ts", 5, 1, "legacy/old.js"),
  ];

  assert.equal(commitFileDirectory(files[0]), COMMIT_FILE_DIRECTORY_ROOT);
  assert.equal(commitFileDirectory(files[5]), "src");
  assert.equal(commitFileExtension(files[0]), null);
  assert.equal(commitFileExtension(files[1]), null);
  assert.equal(commitFileExtension(files[2]), ".local");
  assert.equal(commitFileExtension(files[3]), ".ts");
  assert.equal(commitFileExtension({ path: "trailing.", additions: 0, deletions: 0, binary: false }), null);
  assert.deepEqual(listCommitFileDirectories(files), [".", "legacy", "src", "src/lib"]);
  assert.deepEqual(listCommitFileExtensions(files), [COMMIT_FILE_EXTENSION_NONE, ".gz", ".js", ".local", ".ts"]);
  assert.deepEqual(filterCommitFilesByDirectory(files, ".", false).map((file) => file.path), ["README", ".gitignore", ".env.local"]);
  assert.deepEqual(filterCommitFilesByDirectory(files, "src", false).map((file) => file.path), ["src/app.TS", "src/new.ts"]);
  assert.deepEqual(filterCommitFilesByDirectory(files, "legacy", false).map((file) => file.path), ["src/new.ts"]);
  assert.deepEqual(filterCommitFilesByExtension(files, COMMIT_FILE_EXTENSION_NONE).map((file) => file.path), ["README", ".gitignore"]);
  assert.deepEqual(filterCommitFilesByExtension(files, ".TS").map((file) => file.path), ["src/app.TS", "src/new.ts"]);
  assert.deepEqual(filterCommitFilesByExtension(files, ".js").map((file) => file.path), ["src/new.ts"]);
  assert.equal(buildCommitFilesPathList([files[5], files[0]]), "src/new.ts\nREADME");
  assert.throws(() => filterCommitFilesByDirectory(files, "", false), RangeError);
  assert.throws(() => filterCommitFilesByExtension(files, "ts"), RangeError);
});

test("kind counts and filters keep binary and renamed files discoverable", () => {
  const files = [
    textFile("src/new.ts", 4, 2, "src/old.ts"),
    { path: "assets/logo.png", additions: "-", deletions: "-", binary: true },
    textFile("README.md", 1, 0),
  ];
  assert.deepEqual(countCommitFileKinds(files), { all: 3, text: 2, binary: 1, renamed: 1 });
  assert.deepEqual(filterCommitFiles(files, "binary").map((file) => file.path), ["assets/logo.png"]);
  assert.deepEqual(filterCommitFiles(files, "renamed").map((file) => file.path), ["src/new.ts"]);
  assert.deepEqual(filterCommitFiles(files, "text").map((file) => file.path), ["src/new.ts", "README.md"]);
});

test("path sorting compares the current path before the source path with base sensitivity", () => {
  const a = textFile("café.ts", 1, 0, "z.ts");
  const b = textFile("CAFE.ts", 1, 0, "a.ts");
  const c = textFile("d.ts", 1, 0, "A.ts");
  const rows = [c, a, b];
  assert.deepEqual(sortCommitFiles(rows, "path", "asc"), [b, a, c]);
  assert.deepEqual(sortCommitFiles(rows, "path", "desc"), [c, a, b]);
});

test("volume sorting keeps unknown binary changes separate from measured zero", () => {
  const files = [
    { path: "binary.dat", additions: "-", deletions: "-", binary: true },
    textFile("small.ts", 1, 0),
    textFile("large.ts", 8, 4),
  ];
  assert.equal(commitFileChangeVolume(files[0]), null);
  assert.deepEqual(sortCommitFiles(files, "volume", "desc").map((file) => file.path), ["large.ts", "small.ts", "binary.dat"]);
  assert.deepEqual(summarizeCommitFiles(files), {
    files: 3,
    additions: 9,
    deletions: 4,
    binary: 1,
    renamed: 0,
    unknownAdditions: true,
    unknownDeletions: true,
  });
});

test("additions and deletions sorting keeps unknown and binary values last in both directions", () => {
  const files = [
    { path: "z-binary.dat", additions: 999, deletions: 999, binary: true },
    textFile("low.ts", 1, 9),
    textFile("high.ts", 8, 2),
    { path: "unknown-add.txt", additions: "-", deletions: 3, binary: false },
    { path: "unknown-delete.txt", additions: 3, deletions: "-", binary: false },
  ];
  assert.deepEqual(sortCommitFiles(files, "additions", "asc").map((file) => file.path), [
    "low.ts", "unknown-delete.txt", "high.ts", "unknown-add.txt", "z-binary.dat",
  ]);
  assert.deepEqual(sortCommitFiles(files, "additions", "desc").map((file) => file.path), [
    "high.ts", "unknown-delete.txt", "low.ts", "z-binary.dat", "unknown-add.txt",
  ]);
  assert.deepEqual(sortCommitFiles(files, "deletions", "asc").map((file) => file.path), [
    "high.ts", "unknown-add.txt", "low.ts", "unknown-delete.txt", "z-binary.dat",
  ]);
  assert.deepEqual(sortCommitFiles(files, "deletions", "desc").map((file) => file.path), [
    "low.ts", "unknown-add.txt", "high.ts", "z-binary.dat", "unknown-delete.txt",
  ]);
});

test("TSV export escapes spreadsheet formulas, keeps rename data, and marks binary counts unknown", () => {
  const tsv = buildCommitFilesTsv([
    textFile("=HYPERLINK(\"https://example.test\")", 2, 1, "+old\tname"),
    { path: "assets/logo.png", additions: 999, deletions: 3, binary: true },
  ]);
  assert.match(tsv, /^path\toldpath\tadditions\tdeletions\tbinary\r\n/);
  assert.match(tsv, /'=HYPERLINK\(""https:\/\/example\.test""\)/);
  assert.match(tsv, /"'\+old\tname"\t2\t1\tfalse/);
  assert.match(tsv, /assets\/logo\.png\t\tunknown\tunknown\ttrue/);
  assert.ok(!tsv.includes("\t0\t0\ttrue"), "binary rows must not be represented as measured zero lines");
});

test("a directory literally named all can be filtered", () => {
  const rows = [{ path: "all/a.txt" }, { path: "src/b.txt" }];
  assert.deepEqual(filterCommitFilesByDirectory(rows, "all", false), [rows[0]]);
  assert.deepEqual(filterCommitFilesByDirectory(rows, COMMIT_FILE_DIRECTORY_ALL, false), rows);
});

test("directory filters can include descendants of either path without matching sibling prefixes", () => {
  const nested = textFile("backend/app/deep/current.py", 1, 0);
  const moved = textFile("frontend/new.ts", 1, 1, "backend/tests/old.py");
  const sibling = textFile("backend-other/app.py", 1, 0);
  const rows = [nested, moved, sibling];

  for (const directory of ["backend", "backend/app", "backend/tests"]) {
    assert.ok(listCommitFileDirectories(rows).includes(directory));
  }
  assert.deepEqual(filterCommitFilesByDirectory(rows, "backend", false), []);
  assert.deepEqual(filterCommitFilesByDirectory(rows, "backend", true), [nested, moved]);
  assert.deepEqual(filterCommitFilesByDirectory(rows, "backend/app", true), [nested]);
  assert.deepEqual(filterCommitFilesByDirectory(rows, COMMIT_FILE_DIRECTORY_ROOT, true), rows);
});

test("path scope and exclusions respect the selected side of renames", () => {
  const moved = textFile("new/keep.txt", 3, 0, "old/excluded.txt");
  const other = textFile("new/other.txt", 1, 2);
  const settings = { query: "", excluded: "excluded", scope: "both", minimum: "", change: "all" };
  assert.deepEqual(narrowCommitFiles([moved, other], settings), [other]);
  assert.deepEqual(narrowCommitFiles([moved, other], { ...settings, scope: "current" }), [moved, other]);
  assert.deepEqual(narrowCommitFiles([moved, other], { ...settings, excluded: "", query: "OLD", scope: "previous" }), [moved]);
});

test("threshold and direction exclude unknown counts without treating them as zero", () => {
  const added = textFile("a", 3, 0);
  const deleted = textFile("d", 0, 3);
  const unknown = { path: "b", binary: true, additions: "-", deletions: "-" };
  const rows = [added, deleted, unknown];
  const settings = { query: "", excluded: "", scope: "both", minimum: "3", change: "deletions" };
  assert.deepEqual(narrowCommitFiles(rows, settings), [deleted]);
  assert.deepEqual(narrowCommitFiles(rows, { ...settings, minimum: "1e0" }), []);
  assert.deepEqual(filterCommitFiles(rows, "unknown"), [unknown]);
});

test("directory totals count cross-directory moves in each directory and same-directory moves once", () => {
  const rows = [textFile("a/new", 1, 2, "a/old"), textFile("b/new", 0, 0, "a/moved")];
  const groups = summarizeCommitFileDirectories(rows);
  assert.deepEqual(groups.map(({ directory, files, additions, deletions }) => [directory, files, additions, deletions]), [
    ["a", 2, 1, 2], ["b", 1, 0, 0],
  ]);
});
