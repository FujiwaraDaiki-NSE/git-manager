import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePatch } from '../app/parse-patch.mjs';
import { buildHunkCopy, findPatchMatches, patchHeaderChanges, selectPatchLines, selectPatchRows, splitPatchByFile, summarizePatchSection } from '../app/patch-tools.mjs';

test('patch search preserves space-only queries and significant surrounding spaces', () => {
  const sections = parsePatch('@@ -0,0 +1,3 @@\n+    name \n+name\n+    other');
  const search = (query) => findPatchMatches(sections, query, { lineKind: 'addition' })
    .map(({ lineIndex, offset, length }) => [lineIndex, offset, length]);
  assert.deepEqual(search(''), []);
  assert.deepEqual(search('    '), [[1, 1, 4], [3, 1, 4]]);
  assert.deepEqual(search(' name '), [[1, 4, 6]]);
});

test('file header changes require complete rename or mode pairs before the hunk', () => {
  const [renamed, mode, ordinary, partial] = parsePatch([
    'diff --git a/old b/new', 'rename from old', 'rename to new',
    '@@ -1 +1 @@', '-before', '+after',
    'diff --git a/bin b/bin', 'old mode 100644', 'new mode 100755',
    'diff --git a/edit b/edit', '@@ -1 +1 @@', '-before', '+after',
    'diff --git a/from b/to', 'old mode 100644', 'new mode 100',
    'rename from from', 'rename to par',
  ].join('\n'));
  assert.deepEqual(patchHeaderChanges(renamed, false), { renamed: true, modeChange: null });
  assert.deepEqual(patchHeaderChanges(mode, false), { renamed: false, modeChange: '100644 → 100755' });
  for (const section of [ordinary, partial]) {
    assert.deepEqual(patchHeaderChanges(section, section === partial), { renamed: false, modeChange: null });
  }
});

test('literal case-sensitive search keeps original Unicode offsets and regex punctuation', () => {
  const text = '+İ before Target target TARGET [a+b]';
  const sections = [{ title: 'unicode', lines: [{ text, kind: 'addition' }] }];
  const insensitive = findPatchMatches(sections, 'target', { caseSensitive: false });
  assert.deepEqual(insensitive.map(m => text.slice(m.offset, m.offset + m.length)), ['Target', 'target', 'TARGET']);
  const sensitive = findPatchMatches(sections, 'Target', { caseSensitive: true });
  assert.equal(sensitive.length, 1);
  assert.equal(sensitive[0].offset, text.indexOf('Target'));
  const literal = findPatchMatches(sections, '[a+b]', { caseSensitive: true });
  assert.equal(literal.length, 1);
  assert.equal(literal[0].offset, text.indexOf('[a+b]'));
  assert.deepEqual(findPatchMatches(sections, '.*', {}), []);
});

test('whole-word mode excludes identifier fragments including Unicode and combining marks', () => {
  const text = '+target targetValue my_target $target target2 target\u0301 𐐀target 日本target (target) target';
  const sections = [{ title: 'words', lines: [{ text, kind: 'addition' }, { text: ' target', kind: 'context' }] }];
  const words = findPatchMatches(sections, 'target', { wholeWord: true, changedOnly: true, sectionIndexes: [0] });
  assert.equal(words.length, 3);
  assert.deepEqual(words.map(m => m.offset), [1, text.indexOf('(target)') + 1, text.lastIndexOf('target')]);
  assert.equal(findPatchMatches(sections, 'target', { wholeWord: true }).length, 4);
  assert.equal(findPatchMatches(sections, 'Target', { wholeWord: true, caseSensitive: true }).length, 0);
  assert.equal(findPatchMatches(sections, 'target', { wholeWord: false }).length, 11);
});

test('per-file chunks preserve the original source, including preamble, CRLF, and final bytes', () => {
  const patch = 'notice\r\ndiff --git a/one.txt b/one.txt\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\ndiff --git a/two.txt b/two.txt\r\nBinary files a/two.txt and b/two.txt differ';
  assert.deepEqual(splitPatchByFile(patch), [
    'notice\r\n',
    'diff --git a/one.txt b/one.txt\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\n',
    'diff --git a/two.txt b/two.txt\r\nBinary files a/two.txt and b/two.txt differ',
  ]);
  assert.equal(splitPatchByFile(patch).join(''), patch);
});

test('copies only the selected hunk with its path and original line endings', () => {
  const patch = 'diff --git a/a.txt b/a.txt\r\n@@ -1 +1 @@\r\n-old\r\n+first\r\n@@ -10,2 +10,2 @@\r\n context\r\n-old\r\n+second\r\n\\ No newline at end of file\r\ndiff --git a/b.txt b/b.txt\n@@ -1 +1 @@\n-old\n+third';
  const sections = parsePatch(patch);
  const [firstFile, secondFile] = splitPatchByFile(patch);
  assert.equal(buildHunkCopy(firstFile, sections[0], 1), 'a.txt\n@@ -1 +1 @@\r\n-old\r\n+first\r\n');
  assert.equal(buildHunkCopy(firstFile, sections[0], 4), 'a.txt\n@@ -10,2 +10,2 @@\r\n context\r\n-old\r\n+second\r\n\\ No newline at end of file\r\n');
  assert.equal(buildHunkCopy(secondFile, sections[1], 1), 'b.txt\n@@ -1 +1 @@\n-old\n+third');
});

test('change summaries count parsed additions and deletions, excluding headers and binary text', () => {
  const [text, binary] = parsePatch([
    'diff --git a/a.txt b/a.txt',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -2,2 +2,3 @@',
    ' context',
    '-old',
    '+new',
    '+added',
    'diff --git a/image.png b/image.png',
    'Binary files a/image.png and b/image.png differ',
  ].join('\n'));
  assert.deepEqual(summarizePatchSection(text), { additions: 2, deletions: 1, binary: false, hasTextLines: true, hasCombinedHunk: false });
  assert.deepEqual(summarizePatchSection(binary), { additions: 0, deletions: 0, binary: true, hasTextLines: false, hasCombinedHunk: false });
});

test('changed-only selection retains hunks, metadata, line numbers, and both change kinds', () => {
  const section = parsePatch('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -5,3 +5,3 @@\n keep\n-old\n+new')[0];
  const lines = selectPatchLines(section.lines, true);
  assert.deepEqual(lines.map((line) => line.kind), ['meta', 'meta', 'meta', 'hunk', 'deletion', 'addition']);
  assert.deepEqual(lines.slice(-2).map((line) => [line.oldLine, line.newLine]), [[6, null], [null, 6]]);
});

test('content search returns every occurrence, honors filename scope and excludes context in changed-only mode', () => {
  const sections = parsePatch([
    'diff --git a/one.txt b/one.txt',
    '@@ -1,2 +1,2 @@',
    ' keep target',
    '-target old',
    '+target target new',
    'diff --git a/two.txt b/two.txt',
    '@@ -1 +1 @@',
    '-other',
    '+target',
  ].join('\n'));
  const all = findPatchMatches(sections, 'target', { changedOnly: false, lineKind: 'all', sectionIndexes: [0, 1] });
  assert.equal(all.length, 5);
  assert.deepEqual(all.map((match) => [match.sectionIndex, match.lineIndex, match.offset]), [
    [0, 2, 6], [0, 3, 1], [0, 4, 1], [0, 4, 8], [1, 3, 1],
  ]);
  const reordered = findPatchMatches(sections, 'target', { sectionIndexes: [1, 0] });
  assert.deepEqual(reordered.map(({ id }) => id), ['1:3:1', '0:2:6', '0:3:1', '0:4:1', '0:4:8']);
  assert.deepEqual(findPatchMatches(sections, 'target', { sectionIndexes: [] }), []);
  const scoped = findPatchMatches(sections, 'target', { changedOnly: true, sectionIndexes: [0] });
  assert.equal(scoped.length, 3);
  assert.ok(scoped.every((match) => match.sectionIndex === 0));
  assert.ok(scoped.every((match) => sections[0].lines[match.lineIndex].kind !== 'context'));

  const additions = findPatchMatches(sections, 'target', { lineKind: 'addition', sectionIndexes: [0] });
  assert.deepEqual(additions.map((match) => match.id), ['0:4:1', '0:4:8']);
  const deletions = findPatchMatches(sections, 'target', { changedOnly: true, lineKind: 'deletion', sectionIndexes: [0, 1] });
  assert.deepEqual(deletions.map((match) => match.id), ['0:3:1']);
});

test('combined hunk search classifies changes from the parent columns', () => {
  const sections = parsePatch([
    'diff --cc merge.txt',
    '--- a/merge.txt',
    '+++ b/merge.txt',
    '@@@ -1,4 -1,3 +1,3 @@@',
    '--target removed from both',
    ' -target removed from one',
    '++target added to both',
    '+ target added to one',
    '  +target unchanged',
    'diff --combined octopus.txt',
    '@@@@ -1,0 -1 -1 +1 @@@@',
    '  +target added to third parent',
  ].join('\n'));
  assert.deepEqual(findPatchMatches(sections, 'target', { lineKind: 'addition' }).map(({ id }) => id), ['0:6:2', '0:7:2', '1:2:3']);
  assert.deepEqual(findPatchMatches(sections, 'target', { lineKind: 'deletion' }).map(({ id }) => id), ['0:4:2', '0:5:2']);
  assert.equal(findPatchMatches(sections, 'target', { changedOnly: false }).length, 6);
  assert.deepEqual(findPatchMatches(sections, 'target', { changedOnly: true }).map(({ id }) => id), ['0:4:2', '0:5:2', '0:6:2', '0:7:2', '1:2:3']);
  assert.deepEqual(selectPatchRows(sections[0].lines, true).map(({ lineIndex }) => lineIndex), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('source row indexes survive context removal and a page boundary', () => {
  const lines = Array.from({ length: 650 }, (_, i) => ({ text: `+target ${i}`, kind: i % 2 ? 'addition' : 'context', oldLine: null, newLine: i + 1 }));
  const rows = selectPatchRows(lines, true);
  assert.equal(rows.length, 325);
  assert.equal(rows[300].lineIndex, 601);
  assert.equal(rows[300].line, lines[601]);
  const matches = findPatchMatches([{title: 'large', lines}], 'target', {changedOnly: true, sectionIndexes: [0]});
  assert.equal(matches[300].lineIndex, rows[300].lineIndex);
  assert.equal(matches[300].id, '0:601:1');
  assert.deepEqual(selectPatchRows(lines, false).map(row => row.line), lines);
});
