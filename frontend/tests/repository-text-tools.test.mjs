import test from "node:test";
import assert from "node:assert/strict";
import { MAX_BLAME_LINES } from "../app/blame-explorer-tools.mjs";
import {
  REPOSITORY_TEXT_MAX_HIGHLIGHTS,
  REPOSITORY_TEXT_MAX_PREVIEW_BYTES,
  boundedRepositoryText,
  findRepositoryTextMatches,
  indexRepositoryTextMatches,
  parseRepositoryLineNumber,
  repositoryMarkdownHeadings,
  repositoryTextBlameRangeError,
  repositoryTextLineAtOffset,
  repositoryTextMatchRows,
  repositoryTextRange,
  repositoryTextRangeEndsInPartialLine,
  splitRepositoryText,
  validateRepositoryTextRange,
  visibleRepositoryWhitespace,
} from "../app/repository-text-tools.mjs";

test("text previews stay within the explicit UTF-8 byte cap", () => {
  const text = "あ".repeat(REPOSITORY_TEXT_MAX_PREVIEW_BYTES);
  const bounded = boundedRepositoryText(text, REPOSITORY_TEXT_MAX_PREVIEW_BYTES);
  assert.ok(new TextEncoder().encode(bounded).byteLength <= REPOSITORY_TEXT_MAX_PREVIEW_BYTES);
  assert.equal(bounded.at(-1), "あ");
  assert.throws(() => boundedRepositoryText("value"), /maxBytes/);
});

test("a source range can request blame when its line numbers match Git and fit the limit", () => {
  const lines = splitRepositoryText("first\r\nsecond\rthird\n");
  assert.equal(repositoryTextBlameRangeError(lines, { start: 1, end: 1 }, 21), null);
  assert.match(repositoryTextBlameRangeError(lines, { start: 3, end: 3 }, 21), /Gitの行番号が一致しない/);

  const longFile = splitRepositoryText("line\n".repeat(MAX_BLAME_LINES + 1));
  const blobSize = 5 * longFile.length;
  assert.equal(repositoryTextBlameRangeError(longFile, { start: 2, end: MAX_BLAME_LINES + 1 }, blobSize), null);
  assert.match(repositoryTextBlameRangeError(longFile, { start: 1, end: MAX_BLAME_LINES + 1 }, blobSize), /1000行まで/);
});

test("blame checks the reported blob size even before selecting a preview range", () => {
  const lines = splitRepositoryText("preview\n");
  const range = { start: 1, end: 1 };
  const limit = 2 * 1024 * 1024;
  assert.equal(repositoryTextBlameRangeError(lines, range, limit), null);
  assert.match(repositoryTextBlameRangeError(lines, range, limit + 1), /2 MiBを超える/);
  assert.match(repositoryTextBlameRangeError(lines, null, limit + 1), /2 MiBを超える/);
});

test("line splitting keeps CRLF and exact raw offsets for range copying", () => {
  const text = "first\r\nsecond\n\nlast";
  const lines = splitRepositoryText(text);
  assert.deepEqual(lines.map((line) => [line.number, line.text, line.ending]), [
    [1, "first", "\r\n"],
    [2, "second", "\n"],
    [3, "", "\n"],
    [4, "last", ""],
  ]);
  assert.equal(repositoryTextLineAtOffset(lines, 0), 1);
  assert.equal(repositoryTextLineAtOffset(lines, 7), 2);
  assert.equal(repositoryTextRange(text, "2", "3")?.text, "second\n\n");
  assert.equal(repositoryTextRange(text, "4", "4")?.text, "last");
});

test("only a range including the unfinished final preview line is partial", () => {
  const lines = splitRepositoryText("first\npartial");
  assert.equal(repositoryTextRangeEndsInPartialLine(lines, true, 1), false);
  assert.equal(repositoryTextRangeEndsInPartialLine(lines, true, 2), true);
  assert.equal(repositoryTextRangeEndsInPartialLine(lines, false, 2), false);
  assert.equal(repositoryTextRangeEndsInPartialLine(splitRepositoryText("first\r\nlast\r\n"), true, 2), false);
});

test("line and range inputs require explicit valid endpoints", () => {
  assert.equal(parseRepositoryLineNumber("", 4), null);
  assert.equal(parseRepositoryLineNumber("0", 4), null);
  assert.equal(parseRepositoryLineNumber("5", 4), null);
  assert.equal(parseRepositoryLineNumber("2.0", 4), null);
  assert.equal(parseRepositoryLineNumber("2", 4), 2);
  assert.deepEqual(validateRepositoryTextRange("2", "4", 4), { start: 2, end: 4 });
  assert.equal(validateRepositoryTextRange("", "4", 4), null);
  assert.equal(validateRepositoryTextRange("4", "2", 4), null);
  assert.equal(validateRepositoryTextRange("2", "", 4), null);
});

test("Markdown headings keep source line numbers and skip fenced code", () => {
  const lines = splitRepositoryText([
    "# gitdash", "", "## 起動 ##", "   ````bash", "## hidden", "```", "## still hidden", "   `````",
    "~~~text", "## hidden too", "```", "~~~", "    # indented code", "#not-a-heading", "開発", "----",
  ].join("\r\n"));
  assert.deepEqual(repositoryMarkdownHeadings(lines), [
    { lineNumber: 1, title: "gitdash" },
    { lineNumber: 3, title: "起動" },
    { lineNumber: 15, title: "開発" },
  ]);
});

test("Markdown headings skip leading front matter and keep Setext headings in the body", () => {
  const lines = splitRepositoryText([
    "---", "name: design-db-view-design", "description: Design DB", "---", "",
    "# Design DB ビュー構成", "", "本文の見出し", "---",
  ].join("\n"));
  assert.deepEqual(repositoryMarkdownHeadings(lines), [
    { lineNumber: 6, title: "Design DB ビュー構成" },
    { lineNumber: 8, title: "本文の見出し" },
  ]);
  assert.deepEqual(repositoryMarkdownHeadings(splitRepositoryText("---\n# 本文")), [
    { lineNumber: 2, title: "本文" },
  ]);
  assert.deepEqual(repositoryMarkdownHeadings(splitRepositoryText("---\n# Release notes\n## Highlights\n---\n## Fixes")), [
    { lineNumber: 2, title: "Release notes" },
    { lineNumber: 3, title: "Highlights" },
    { lineNumber: 5, title: "Fixes" },
  ]);
});

test("Markdown headings handle long whitespace with and without closing markers", () => {
  const spaces = " ".repeat(100_000);
  const lines = splitRepositoryText(`# タイトル${spaces}\n## 見出し${spaces}###${spaces}\n### C###${spaces}`);
  assert.deepEqual(repositoryMarkdownHeadings(lines), [
    { lineNumber: 1, title: "タイトル" },
    { lineNumber: 2, title: "見出し" },
    { lineNumber: 3, title: "C###" },
  ]);
});

test("literal search escapes regex syntax and supports optional case sensitivity", () => {
  const text = "A+B a+b A+B";
  assert.deepEqual(findRepositoryTextMatches(text, "a+b", false).map(({ offset, length }) => [offset, length]), [[0, 3], [4, 3], [8, 3]]);
  assert.deepEqual(findRepositoryTextMatches(text, "a+b", true).map(({ offset, length }) => [offset, length]), [[4, 3]]);
  assert.deepEqual(findRepositoryTextMatches("needle needle", "needle", true), [
    { offset: 0, length: 6, end: 6 },
    { offset: 7, length: 6, end: 13 },
  ]);
  assert.throws(() => findRepositoryTextMatches(text, "a+b"), /caseSensitive/);
});

test("search indexing clips multiline highlights to displayed rows and preserves match order", () => {
  const text = "ab\r\ncd ab\r\ncd";
  const lines = splitRepositoryText(text);
  const spanning = indexRepositoryTextMatches(lines, findRepositoryTextMatches(text, "b\r\nc", true), 1, 3, 1);
  assert.deepEqual([...spanning], [
    [2, [{ offset: 0, length: 1, id: "match-0-1" }, { offset: 4, length: 1, id: "match-1-8" }]],
    [3, [{ offset: 0, length: 1, id: "match-1-8" }]],
  ]);
  const endings = indexRepositoryTextMatches(lines, findRepositoryTextMatches(text, "\r\n", true), 0, lines.length, 0);
  assert.equal(endings.size, 0);
});

test("search rows group occurrences and keep the first match index and nearby text", () => {
  const text = `needle needle\n${"a".repeat(100)}needle${"b".repeat(100)}\n`;
  const { rows, totalLineCount } = repositoryTextMatchRows(splitRepositoryText(text), findRepositoryTextMatches(text, "needle", true));
  assert.equal(totalLineCount, 2);
  assert.deepEqual(rows, [
    { lineNumber: 1, matchIndex: 0, excerpt: "needle needle" },
    { lineNumber: 2, matchIndex: 2, excerpt: `…${"a".repeat(20)}needle${"b".repeat(54)}…` },
  ]);
});

test("the search row list is capped without reducing the existing match results", () => {
  const text = "needle needle\n".repeat(REPOSITORY_TEXT_MAX_HIGHLIGHTS + 1);
  const matches = findRepositoryTextMatches(text, "needle", true);
  const { rows, totalLineCount } = repositoryTextMatchRows(splitRepositoryText(text), matches);
  assert.equal(totalLineCount, REPOSITORY_TEXT_MAX_HIGHLIGHTS + 1);
  assert.equal(rows.length, REPOSITORY_TEXT_MAX_HIGHLIGHTS);
  assert.equal(rows.at(-1).matchIndex, (REPOSITORY_TEXT_MAX_HIGHLIGHTS - 1) * 2);
  assert.equal(matches.length, (REPOSITORY_TEXT_MAX_HIGHLIGHTS + 1) * 2);
});

test("text search maps matches beyond the initial UTF-8 preview to their source lines", () => {
  const row = "あ".repeat(80) + "\r\n";
  const text = `needle\r\n${row.repeat(600)}needle\n`;
  const lines = splitRepositoryText(text);
  const matches = findRepositoryTextMatches(text, "needle", true);
  const matchesByLine = indexRepositoryTextMatches(lines, matches, 600, lines.length, 1);

  assert.ok(new TextEncoder().encode(text.slice(0, matches[1].offset)).byteLength > REPOSITORY_TEXT_MAX_PREVIEW_BYTES);
  assert.deepEqual(matches.map((match) => repositoryTextLineAtOffset(lines, match.offset)), [1, 602]);
  assert.equal(matchesByLine.size, 1);
  assert.deepEqual(matchesByLine.get(602), [{ offset: 0, length: 6, id: `match-1-${matches[1].offset}` }]);
});

test("dense text search retains every result and reserves a highlight for the active match", () => {
  const text = "a".repeat(1024 * 1024);
  const lines = splitRepositoryText(text);
  const matches = findRepositoryTextMatches(text, "a", true);
  assert.equal(matches.length, text.length);
  const active = matches.length - 1;
  const highlights = indexRepositoryTextMatches(lines, matches, 0, 1, active).get(1);
  assert.equal(highlights.length, REPOSITORY_TEXT_MAX_HIGHLIGHTS);
  assert.deepEqual(highlights.at(-1), { offset: active, length: 1, id: `match-${active}-${active}` });
});

test("whitespace visibility changes only the visual string", () => {
  const raw = "  key\tvalue";
  assert.equal(visibleRepositoryWhitespace(raw, false), raw);
  assert.equal(visibleRepositoryWhitespace(raw, true), "··key⇥value");
  assert.throws(() => visibleRepositoryWhitespace(raw), /visible/);
});
