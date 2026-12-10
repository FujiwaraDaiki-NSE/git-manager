import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { parsePatch } from '../app/parse-patch.mjs';
import * as patchTools from '../app/patch-tools.mjs';
import * as patchReviewTools from '../app/patch-review-tools.mjs';
import * as sideBySideTools from '../app/side-by-side.mjs';

test('diff, file and conflict stage searches leave IME Enter to the input and keep match navigation', () => {
  for (const [file, navigate] of [
    ['patch-view', 'goToMatch'],
    ['repository-text-view', 'navigateMatch'],
    ['conflict-inspector', 'goToMatch'],
  ]) {
    const source = readFileSync(new URL(`../app/${file}.tsx`, import.meta.url), 'utf8');
    const tree = ts.createSourceFile(`${file}.tsx`, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function findSearchHandler(node) {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText() === 'input') {
        const attributes = node.attributes.properties;
        const type = attributes.find((attribute) => attribute.name?.getText() === 'type');
        if (type?.initializer?.getText() === '"search"') {
          return attributes.find((attribute) => attribute.name?.getText() === 'onKeyDown')?.initializer?.expression;
        }
      }
      return ts.forEachChild(node, findSearchHandler);
    }
    const handler = findSearchHandler(tree);
    assert.ok(handler, file);
    const moves = [];
    let prevented = 0;
    const onKeyDown = new Function(navigate, `return (${handler.getText()});`)((direction) => moves.push(direction));
    const pressEnter = (isComposing, shiftKey) => onKeyDown({
      key: 'Enter', nativeEvent: { isComposing }, shiftKey, preventDefault: () => { prevented += 1; },
    });
    pressEnter(true, false);
    assert.deepEqual(moves, [], file);
    assert.equal(prevented, 0, file);
    pressEnter(false, false);
    pressEnter(false, true);
    assert.deepEqual(moves, [1, -1], file);
    assert.equal(prevented, 2, file);
  }
});

test('unified hunks retain exact text and map old/new line numbers', () => {
  const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -4,2 +4,3 @@ title\n same\n-old\n+new\n+added\n\\ No newline at end of file';
  const [section] = parsePatch(patch);
  assert.equal(section.lines.map(l => l.text).join('\n'), patch);
  assert.deepEqual(section.lines.slice(4,8).map(l => [l.kind,l.oldLine,l.newLine]), [
    ['context',4,4], ['deletion',5,null], ['addition',null,5], ['addition',null,6],
  ]);
  assert.equal(section.lines[2].kind, 'meta');
  assert.equal(section.lines.at(-1).oldLine, null);
});

test('new and deleted files, omitted counts and multiple hunks', () => {
  const lines = parsePatch('@@ -0,0 +1,2 @@\n+one\n+two\n@@ -9 +11 @@\n-before\n+after\n@@ -20,2 +0,0 @@\n-a\n-b')[0].lines;
  assert.deepEqual(lines.filter(l => l.kind === 'addition').map(l => l.newLine), [1,2,11]);
  assert.deepEqual(lines.filter(l => l.kind === 'deletion').map(l => l.oldLine), [9,20,21]);
});

test('combined and binary diffs retain content without fabricated two-sided line numbers', () => {
  const patch = 'diff --cc merge.txt\n@@@ -1,1 -1,1 +1,1 @@@\n++merged\ndiff --git a/img b/img\nBinary files a/img and b/img differ\n';
  const sections = parsePatch(patch);
  assert.equal(sections.length, 2);
  assert.equal(sections.flatMap(s => s.lines).map(l => l.text).join('\n'), patch);
  assert.ok(sections.flatMap(s => s.lines).every(l => l.oldLine === null && l.newLine === null));
});

test('empty, truncated and special-character text is preserved', () => {
  assert.deepEqual(parsePatch(''), []);
  const patch = 'diff --git "a/日本 語" "b/日本 語"\n@@ -1 +1,2 @@\n-<script>\n+<b>&';
  assert.equal(parsePatch(patch)[0].lines.map(l => l.text).join('\n'), patch);
});

function loadPatchView(hooks) {
  const source = new URL('../app/patch-view.tsx', import.meta.url);
  const require = createRequire(source);
  const modules = {
    './parse-patch.mjs': { parsePatch }, './patch-tools.mjs': patchTools,
    './patch-review-tools.mjs': patchReviewTools, './side-by-side.mjs': sideBySideTools,
    './copy-button': { default: ({ label }) => React.createElement('button', null, label) }, './patch-tools.css': {},
  };
  const { outputText } = ts.transpileModule(readFileSync(source, 'utf8') + '\nexport { PatchLines, PatchText, FileSummary };', {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  new Function('require', 'exports', outputText)(
    (id) => id === 'react' ? hooks : modules[id] ?? require(id), exports,
  );
  return exports;
}

test('copy and visible patch export labels describe whether the patch is complete', () => {
  const { default: PatchView } = loadPatchView({ ...React, useLayoutEffect() {} });
  const patch = 'diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new';
  const render = (patchComplete) => renderToStaticMarkup(React.createElement(PatchView, { patch, patchComplete }));
  const complete = render(true);
  assert.match(complete, />差分全体をコピー</);
  assert.match(complete, />表示中のファイルをパッチ保存</);
  const partial = render(false);
  assert.match(partial, />取得済みの部分差分をコピー</);
  assert.match(partial, />表示中のファイルの取得済み部分をパッチ保存</);
  assert.doesNotMatch(partial, /差分全体をコピー/);
});

test('a blame target selects the exact new-side row and explains when it is outside a partial patch', () => {
  const { default: PatchView } = loadPatchView({ ...React, useLayoutEffect() {} });
  const patch = '@@ -9 +1 @@\n-old\n+first\n@@ -18 +9 @@\n-before\n+target';
  const render = (targetNewLine, patchComplete) => renderToStaticMarkup(React.createElement(PatchView, { patch, patchComplete, targetNewLine }));
  assert.match(render(9, true), /data-patch-row="5"[^>]*aria-current="true"[^>]*>.*\+target/s);
  assert.match(render(10, false), /差分の一部が省略されたため、変更後の 10行目は取得範囲に見つかりません/);
  assert.match(render(10, true), /変更後の 10行目は、このファイルの差分に含まれていません/);
  assert.doesNotMatch(render(undefined, false), /aria-current="true"|変更後の .*行目/);
});

test('combined summaries identify multiple parents and keep ordinary line totals', () => {
  const { FileSummary } = loadPatchView(React);
  const [combined, ordinary] = parsePatch('diff --cc a\n@@@ -1 -1 +1 @@@\n++merged\ndiff --git a/b b/b\n@@ -1 +1 @@\n-old\n+new');
  assert.match(renderToStaticMarkup(FileSummary({ section: combined, partial: false })), /複数親の差分/);
  assert.match(renderToStaticMarkup(FileSummary({ section: ordinary, partial: false })), /aria-label="追加 1 行、削除 1 行"/);
});

test('only the last file in the received patch has partial counts, including after sorting by path', () => {
  const patch = [
    'diff --git a/z b/z', '@@ -0,0 +1 @@', '+complete',
    'diff --git a/a b/a', '@@ -0,0 +1,2 @@', '+first',
  ].join('\n');
  for (const order of ['original', 'path']) {
    const { default: PatchView } = loadPatchView({
      ...React,
      useLayoutEffect() {},
      useState: (initial) => React.useState(initial === 'original' ? order : initial),
    });
    const render = (patchComplete) => renderToStaticMarkup(React.createElement(PatchView, { patch, patchComplete }));
    const counts = [...render(false).matchAll(/<summary title="([^"]+)">.*?aria-label="([^"]+)"/g)]
      .map(([, file, label]) => [file, label]);
    const expected = [['z', '追加 1 行、削除 0 行'], ['a', '取得分 追加 1 行、削除 0 行']];
    assert.deepEqual(counts, order === 'original' ? expected : expected.reverse());
    assert.doesNotMatch(render(true), /取得分/);
  }
});

test('whitespace markers preserve raw text, line prefixes and active search highlights', () => {
  const { PatchText } = loadPatchView(React);
  const patch = [
    'diff --git a/a b/a', '@@ -1 +1 @@\r', '-\r', '+\tleft  right\t \r',
    'diff --combined b', '@@@@ -1 -1 -1 +1 @@@@', ' + \tmerged  ', '   ',
  ].join('\n');
  const [ordinary, combined] = parsePatch(patch);
  const render = (line, showWhitespace, matches = []) => renderToStaticMarkup(PatchText({
    line, showWhitespace, matches, activeMatchId: matches[0]?.id ?? null, changeRange: null,
  }));
  assert.equal(render(ordinary.lines[2], false), '-\r');
  assert.match(render(ordinary.lines[2], true), /data-symbol="∅"/);
  const line = ordinary.lines[3];
  const matches = patchTools.findPatchMatches([ordinary], 'left  right', {});
  const markup = render(line, true, matches);
  assert.match(markup, /aria-current="true">left  right<\/mark>/);
  assert.deepEqual([...markup.matchAll(/data-symbol="(.)"/g)].map((match) => match[1]), ['→', '→', '·']);
  assert.equal(markup.replace(/<[^>]+>/g, ''), line.text);
  const tabMatch = patchTools.findPatchMatches([ordinary], '+\tleft', {});
  assert.match(render(line, true, tabMatch), /aria-current="true">\+<span[^>]+data-symbol="→">\t<\/span>left<\/mark>/);
  assert.match(render(combined.lines[2], true), /^ \+ <span[^>]+data-symbol="→"/);
  assert.match(render(combined.lines[3], true), /^ {3}<span[^>]+data-symbol="∅"/);
  assert.equal(render(combined.lines[1], true), combined.lines[1].text);
});

test('inline changes coexist with active search matches and whitespace markers', () => {
  const { PatchText } = loadPatchView(React);
  const [section] = parsePatch('@@ -1 +1 @@\n-left old value\n+left \tfresh value');
  const [before, line] = section.lines.slice(1);
  const [, changeRange] = sideBySideTools.pairedLineChanges(before, line);
  const matches = patchTools.findPatchMatches([section], 'fresh value', {});
  const markup = renderToStaticMarkup(PatchText({
    line, matches, activeMatchId: matches[0].id, showWhitespace: true, changeRange,
  }));
  assert.match(markup, /patch-inline-change"><span[^>]+data-symbol="→">\t<\/span><\/span>/);
  assert.match(markup, /aria-current="true"><span class="patch-inline-change">fresh<\/span> value<\/mark>/);
  assert.equal(markup.replace(/<[^>]+>/g, ''), line.text);
});

test('the initial target and hunk navigation reveal later rows without interfering with each other', () => {
  const combined = '@@@ -2 -3 +4 @@@ merged';
  const rawSection = ['@@ -1,302 +1,302 @@ first', ...Array(302).fill(' context'),
    '@@ -421 +459 @@ function review()', '-before', '+after', combined].join('\n');
  const [section] = parsePatch(rawSection);

  function find(node, predicate) {
    if (!React.isValidElement(node)) return;
    if (predicate(node)) return node;
    for (const child of React.Children.toArray(node.props.children)) {
      const match = find(child, predicate);
      if (match) return match;
    }
  }

  for (const { sideBySide, targetLineIndex } of [
    { sideBySide: false, targetLineIndex: -1 },
    { sideBySide: true, targetLineIndex: -1 },
    { sideBySide: false, targetLineIndex: 305 },
    { sideBySide: true, targetLineIndex: 305 },
  ]) {
    const focus = [];
    const scrolls = [];
    const focusRow = { current: null };
    const pendingTarget = { current: targetLineIndex >= 0 };
    let limit, selection, refs, rendered, afterRender;
    const container = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }), querySelector(selector) {
      const index = Number(selector.match(/\d+/)[0]);
      if (!find(rendered, (node) => node.props['data-patch-row'] === index)) return null;
      return { scrollIntoView: ({ block }) => scrolls.push([index, block]), getBoundingClientRect: () => ({ top: 2 }), focus: () => focus.push(index) };
    } };
    const hooks = {
      useState: (initial) => initial === null
        ? [selection ?? initial, (next) => { selection = next; }]
        : [limit ?? initial, (next) => { limit = next; }],
      useId: () => 'hunk-index',
      useRef: () => refs.shift(),
      useMemo: (compute) => compute(),
      useLayoutEffect: (effect) => { afterRender = effect; },
    };
    const { PatchLines } = loadPatchView(hooks);
    function render() {
      refs = [{ current: container }, focusRow, pendingTarget];
      rendered = PatchLines({ section, rawSection, sideBySide, wrap: false, changedOnly: false, matches: [], activeMatchId: null, showWhitespace: false, targetLineIndex });
      afterRender();
      return find(rendered, (node) => node.type === 'select');
    }

    let select = render();
    assert.deepEqual(select.props.children[1].map((item) => item.props.children), [
      '1. 旧 1行 / 新 1行 · first', '2. 旧 421行 / 新 459行 · function review()', combined,
    ]);
    assert.equal(find(rendered, (node) => node.props['data-patch-row'] === 303), undefined);
    if (targetLineIndex >= 0) {
      assert.equal(limit, section.lines.length);
      select = render();
      assert.equal(find(rendered, (node) => node.props['aria-current'] === 'true').props['data-patch-row'], targetLineIndex);
      assert.deepEqual(scrolls, [[305, 'center']]);
      assert.deepEqual(focus, []);
    }
    select.props.onChange({ target: { value: '303' } });
    select = render();
    assert.equal(limit, targetLineIndex >= 0 ? section.lines.length : 600);
    assert.deepEqual(focus, [303]);
    assert.equal(find(rendered, (node) => node.props.label === 'ハンク 2 をコピー').props.value,
      '差分\n@@ -421 +459 @@ function review()\n-before\n+after\n');
    select.props.onChange({ target: { value: '0' } });
    assert.deepEqual(focus, [303, 0]);
    assert.deepEqual(scrolls.slice(-2), [[303, 'nearest'], [0, 'nearest']]);
  }
});
