import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { blameQuery } from '../app/blame-explorer-tools.mjs';
import * as contentSearchTools from '../app/content-search-tools.mjs';
import * as investigationTools from '../app/content-search-investigation-tools.mjs';
import { findRepositoryTextMatches } from '../app/repository-text-tools.mjs';
import {
  CONTENT_SEARCH_SORTS,
  adjacentContentSearchMatches,
  buildContentSearchFileHistoryHref,
  contentSearchContext,
  contentSearchCsv,
  contentSearchFileQuery,
  contentSearchGrepCommand,
  contentSearchInvestigationMarkdown,
  contentSearchJson,
  contentSearchOutsidePreviewCommand,
  contentSearchPathLineList,
  contentSearchPaths,
  contentSearchQuery,
  contentSearchRequestKey,
  contentSearchVisibleMatches,
  filterContentSearchMatches,
  sortContentSearchMatches,
} from '../app/content-search-tools.mjs';
import { buildRepositoryFileHref, buildRepositoryFileRangeHref } from '../app/repository-files-tools.mjs';

const HASH = '0123456789abcdef0123456789abcdef01234567';

const source = readFileSync(new URL('../app/content-search.tsx', import.meta.url), 'utf8').replace(/^import .*\.css";$/gm, '');
const { outputText } = ts.transpileModule(source + '\nexport { MatchLineOrigin, MatchText };', {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
});

function loadContentSearch(react, fetch) {
  const exports = {};
  const require = createRequire(import.meta.url);
  const imports = {
    react,
    './blame-explorer-tools.mjs': { blameQuery },
    './content-search-tools.mjs': contentSearchTools,
    './content-search-investigation-tools.mjs': investigationTools,
    './repository-files-tools.mjs': { buildRepositoryFileHref, buildRepositoryFileRangeHref },
    './repository-text-tools.mjs': { findRepositoryTextMatches },
    './copy-button': {},
  };
  runInNewContext(outputText, {
    exports, URL, URLSearchParams, AbortController, Set, fetch,
    window: { location: { href: 'http://localhost/project?path=%2Frepo&home=q%3Dapi', origin: 'http://localhost' } },
    require: id => id in imports ? imports[id] : require(id),
  });
  return exports;
}

test('git grep command quotes literal inputs and uses the resolved hash and case setting', () => {
  const response = { revision: 'main', pinned_hash: HASH, query: "-a'b.*", case_sensitive: false, directory: "src/a'b[1]" };
  assert.equal(
    contentSearchGrepCommand("/repos/o'neil", response),
    `git -C '/repos/o'\\''neil' --literal-pathspecs grep --no-ext-grep --no-textconv --fixed-strings --no-color --line-number --full-name -I --ignore-case -e '-a'\\''b.*' '${HASH}' -- 'src/a'\\''b[1]'`,
  );
  const rootCommand = contentSearchGrepCommand('/repos/project', { ...response, case_sensitive: true, directory: '' });
  assert.equal(rootCommand.includes('--ignore-case'), false);
  assert.ok(rootCommand.endsWith(`'${HASH}' --`));
});

test('selected match requests blame only on click for the pinned file and exactly one line', async () => {
  const controllerRef = { current: null };
  const file = 'backend/app/detail.py';
  const calls = [];
  let state;
  let cleanup;
  const { MatchLineOrigin } = loadContentSearch({
    ...React, useState: initial => [state ?? initial, next => { state = next; }],
    useRef: () => controllerRef, useEffect: effect => { cleanup = effect(); },
  }, async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({
      pinned_hash: HASH, source_file: file,
      lines: [{ final_line: 10, commit: '909e06bbf87a6b88eb734b76efb6439354e65841', summary: 'APIを追加', author: 'fujiwara.daiki' }],
    }) };
  });
  const render = () => MatchLineOrigin({ path: '/repo', pinnedHash: HASH, match: { path: file, line: 10, text: 'PATCH_MAX_BYTES' } });
  const button = render().props.children[0];
  assert.equal(calls.length, 0);
  const request = button.props.onClick();
  assert.equal(render().props.children[0].props.disabled, true);
  await request;
  assert.equal(calls.length, 1);
  const url = new URL(calls[0].url, 'http://localhost');
  assert.equal(url.pathname, '/api/repo/blame');
  assert.deepEqual(Object.fromEntries(url.searchParams), { path: '/repo', revision: HASH, file, start: '10', end: '10' });
  assert.match(renderToStaticMarkup(render()), /909e06bb.*APIを追加.*fujiwara\.daiki/);

  const abandonedRequest = render().props.children[0].props.onClick();
  cleanup();
  await abandonedRequest;
  assert.equal(calls[1].options.signal.aborted, true);
  assert.equal(state.status, 'loading');
});

test('opening a result row focuses the preview heading after it renders, while next keeps focus in the controls', async () => {
  const state = [];
  const refs = [];
  const effects = [];
  const queuedEffects = [];
  let stateIndex, refIndex, effectIndex;
  let focused = 0;
  const response = {
    revision: 'HEAD', pinned_hash: HASH, query: 'Needle', case_sensitive: false, directory: '',
    matches: [{ path: 'README.md', line: 1, text: 'Needle' }, { path: 'README.md', line: 2, text: 'Needle again' }],
    truncated: false, limit: 1000, byte_limit: 4096,
  };
  const { default: ContentSearch } = loadContentSearch({
    ...React,
    useState(initial) {
      const index = stateIndex++;
      if (!(index in state)) state[index] = initial;
      return [state[index], value => { state[index] = value; }];
    },
    useRef: initial => (refs[refIndex++] ??= { current: initial }),
    useMemo: calculate => calculate(),
    useEffect(effect, deps) {
      const previous = effects[effectIndex];
      effects[effectIndex++] = deps;
      if (!previous || deps.some((value, index) => !Object.is(value, previous[index]))) queuedEffects.push(effect);
    },
  }, async url => url.startsWith('/api/repo/content-search?')
    ? { ok: true, json: async () => response }
    : new Promise(() => {}));
  function find(node, prop, value) {
    if (Array.isArray(node)) return node.map(child => find(child, prop, value)).find(Boolean);
    if (!React.isValidElement(node)) return undefined;
    return node.props[prop] === value ? node : find(node.props.children, prop, value);
  }
  function render() {
    stateIndex = refIndex = effectIndex = 0;
    const tree = ContentSearch({ path: '/repo' });
    const heading = find(tree, 'id', 'content-search-preview-title');
    if (heading) {
      assert.equal(heading.props.tabIndex, -1);
      heading.ref.current = { focus: () => { focused += 1; } };
    }
    queuedEffects.splice(0).forEach(effect => effect());
    return tree;
  }

  const form = render();
  find(form, 'aria-label', '内容検索のリビジョン').props.onChange({ target: { value: 'HEAD' } });
  find(form, 'aria-label', '内容検索の検索語').props.onChange({ target: { value: 'Needle' } });
  render();
  find(render(), 'children', '内容を検索').props.onClick();
  await new Promise(setImmediate);
  find(render(), 'aria-label', 'README.md 1行の前後を表示').props.onClick();
  assert.equal(focused, 0);
  const preview = render();
  assert.equal(focused, 1);
  const fixedLineLink = find(preview, 'aria-label', '固定版のこの行を開く');
  assert.equal(fixedLineLink.props.href, `http://localhost/project?path=%2Frepo&tab=files&fileRevision=${HASH}&filePath=README.md&fileLineStart=1&fileLineEnd=1&home=q%3Dapi`);
  find(preview, 'aria-label', '次の表示中の一致行へ').props.onClick();
  const nextPreview = render();
  assert.ok(find(nextPreview, 'children', '選択 2 / 2 件'));
  const nextFixedLineLink = find(nextPreview, 'aria-label', '固定版のこの行を開く');
  assert.equal(nextFixedLineLink.props.href, `http://localhost/project?path=%2Frepo&tab=files&fileRevision=${HASH}&filePath=README.md&fileLineStart=2&fileLineEnd=2&home=q%3Dapi`);
  assert.equal(focused, 1);
});

test('result rows show the highlight count only above the existing 100-match limit', () => {
  const { MatchText } = loadContentSearch(React, null);
  const render = count => renderToStaticMarkup(React.createElement(MatchText, {
    text: 'class '.repeat(count), query: 'class', caseSensitive: true,
  }));
  const over = render(240);
  assert.equal([...over.matchAll(/<mark>/g)].length, 100);
  assert.match(over, /<\/mark> (?:class ){140}<\/code><small>240箇所中100箇所を強調<\/small>/u);
  assert.doesNotMatch(render(100), /箇所を強調/u);
});

test('content search query carries explicit empty directory and case option', () => {
  const params = new URLSearchParams(contentSearchQuery('/repo', 'main', 'Needle', false, ''));
  assert.deepEqual(Object.fromEntries(params), {
    path: '/repo',
    revision: 'main',
    query: 'Needle',
    caseSensitive: 'false',
    directory: '',
  });
  assert.equal(contentSearchRequestKey('/repo', 'main', 'Needle', false, ''), JSON.stringify(['/repo', 'main', 'Needle', false, '']));
  assert.equal(contentSearchRequestKey('/repo', 'main', 'Needle', false, undefined), null);
  assert.throws(() => contentSearchQuery('/repo', 'main', 'Needle', undefined, ''), TypeError);
  assert.throws(() => contentSearchFileQuery('/repo', HASH, undefined), TypeError);
});

test('content context returns line numbers and highlights only the selected line', () => {
  assert.deepEqual(contentSearchContext('one\ntwo\nthree\nfour\nfive', 3, 1), {
    start: 2,
    end: 4,
    lines: [
      { line: 2, text: 'two', highlight: false },
      { line: 3, text: 'three', highlight: true },
      { line: 4, text: 'four', highlight: false },
    ],
  });
  assert.throws(() => contentSearchContext('one', 1, undefined), TypeError);
});

test('content search quotes the pinned command and offers it only for matching lines cut off by the preview', () => {
  const repo = "/tmp/it's repo";
  const file = "doc's $(example).txt";
  const preview = 'first\nmatched prefix';
  const outside = { path: file, line: 3, text: 'matched outside' };
  const partial = { path: file, line: 2, text: 'matched prefix and suffix' };
  const complete = { path: file, line: 1, text: 'first' };
  const command = (match, radius, truncated) => contentSearchOutsidePreviewCommand(
    repo, HASH, match, radius, truncated, contentSearchContext(preview, match.line, radius),
  );

  assert.equal(command(outside, 1, true), `git -C '/tmp/it'\\''s repo' cat-file -p '${HASH}:doc'\\''s $(example).txt' | sed -n '2,4p'`);
  assert.match(command(partial, 3, true), /sed -n '1,5p'$/);
  assert.equal(command(complete, 3, true), null);
  assert.equal(command({ ...partial, text: 'matched prefix' }, 3, true), null);
  assert.equal(command(outside, 1, false), null);
});

test('content CSV escapes formula-like matching text and preserves newlines', () => {
  const csv = contentSearchCsv([
    { path: '=path', line: 2, text: '+formula\nnext' },
    { path: 'safe.txt', line: 4, text: 'plain' },
  ]);
  assert.match(csv, /^\uFEFF"path","line","text"\r\n/);
  assert.match(csv, /"'=path","2","'\+formula\nnext"/u);
  assert.match(csv, /"safe\.txt","4","plain"/u);
});

test('file-history handoff uses the pinned hash and remains an explicit no-run URL', () => {
  const href = buildContentSearchFileHistoryHref(
    '/project?path=%2Fold&tab=files&investigation=compare&investigationBase=x',
    '/repo',
    HASH,
    'src/example.ts',
    true,
  );
  const url = new URL(href, 'http://localhost');
  assert.equal(url.searchParams.get('path'), '/repo');
  assert.equal(url.searchParams.get('tab'), 'info');
  assert.equal(url.searchParams.get('investigation'), 'file-history');
  assert.equal(url.searchParams.get('investigationRevision'), HASH);
  assert.equal(url.searchParams.get('investigationFile'), 'src/example.ts');
  assert.equal(url.searchParams.get('investigationFollow'), 'true');
  assert.equal(url.searchParams.get('investigationBase'), null);
});

const matches = [
  { path: 'src/z.ts', line: 12, text: 'Needle after' },
  { path: 'src/a.ts', line: 4, text: 'needle first' },
  { path: 'src/a.ts', line: 20, text: 'other needle' },
  { path: 'docs/read me.md', line: 2, text: 'unrelated' },
];

test('local content search matches path or text and applies an exact path filter', () => {
  assert.deepEqual(filterContentSearchMatches(matches, 'needle', ''), [matches[0], matches[1], matches[2]]);
  assert.deepEqual(filterContentSearchMatches(matches, 'src', 'src/a.ts'), [matches[1], matches[2]]);
  assert.deepEqual(filterContentSearchMatches(matches, '', 'src/a.ts'), [matches[1], matches[2]]);
  assert.deepEqual(contentSearchPaths(matches), ['src/z.ts', 'src/a.ts', 'docs/read me.md']);
});

test('content result order is stable for Git, path, line, and text modes', () => {
  assert.deepEqual(CONTENT_SEARCH_SORTS.map(({ key }) => key), ['git', 'path', 'line', 'text']);
  assert.deepEqual(sortContentSearchMatches(matches, 'git'), matches);
  assert.deepEqual(sortContentSearchMatches(matches, 'path').map((match) => match.path), ['docs/read me.md', 'src/a.ts', 'src/a.ts', 'src/z.ts']);
  assert.deepEqual(sortContentSearchMatches(matches, 'line').map((match) => match.line), [2, 4, 12, 20]);
  assert.deepEqual(sortContentSearchMatches(matches, 'text').map((match) => match.text), ['Needle after', 'needle first', 'other needle', 'unrelated']);
  assert.deepEqual(contentSearchVisibleMatches(matches, { localQuery: 'needle', pathFilter: 'src/a.ts', sort: 'line' }), [matches[1], matches[2]]);
  assert.notStrictEqual(sortContentSearchMatches(matches, 'path'), matches);
});

test('content navigation never wraps and makes an excluded selection explicit', () => {
  assert.deepEqual(adjacentContentSearchMatches([matches[1], matches[2]], matches[1]), {
    index: 0,
    count: 2,
    previous: null,
    next: matches[2],
  });
  assert.deepEqual(adjacentContentSearchMatches([matches[1], matches[2]], matches[2]).previous, matches[1]);
  assert.deepEqual(adjacentContentSearchMatches([matches[1]], matches[0]), {
    index: -1,
    count: 1,
    previous: null,
    next: null,
  });
});

const exportMetadata = {
  repository_path: '/repo',
  pinned_hash: HASH,
  input: { revision: 'main', query: 'Needle', case_sensitive: false, directory: 'src' },
  coverage: { server_matches: 4, visible_matches: 2, server_truncated: true, server_limit: 1000, server_byte_limit: 4096 },
  local_conditions: { search: 'needle', path: 'src/a.ts', sort: 'line' },
};

test('visible JSON retains pinned input, server coverage, local conditions, and only visible rows', () => {
  const visible = [matches[1], matches[2]];
  const parsed = JSON.parse(contentSearchJson(visible, exportMetadata));
  assert.deepEqual(parsed.repository_path, '/repo');
  assert.equal(parsed.pinned_hash, HASH);
  assert.deepEqual(parsed.input, exportMetadata.input);
  assert.deepEqual(parsed.coverage, exportMetadata.coverage);
  assert.deepEqual(parsed.local_conditions, exportMetadata.local_conditions);
  assert.deepEqual(parsed.matches, visible);
  assert.match(contentSearchPathLineList(visible), /"src\/a\.ts": \[\n    4,\n    20\n  \]/u);
  assert.deepEqual(JSON.parse(contentSearchPathLineList([{ path: 'path\\"\nname', line: 7, text: 'x' }])), { 'path\\"\nname': [7] });
});

test('Markdown investigation report names server query and exact fetched context state', () => {
  const report = contentSearchInvestigationMarkdown(matches[1], exportMetadata, {
    start: 3,
    end: 5,
    lines: [
      { line: 3, text: 'before | line', highlight: false },
      { line: 4, text: 'needle `value`', highlight: true },
      { line: 5, text: 'after', highlight: false },
    ],
  }, { binary: false, text_available: true, truncated: true });
  assert.match(report, /固定ハッシュ:/u);
  assert.match(report, /サーバー検索語: ` Needle `/u);
  assert.match(report, /path: src\/a\.ts/u);
  assert.match(report, /行: 4/u);
  assert.match(report, /取得済み本文の切詰め: true/u);
  assert.match(report, /needle `value`/u);
  assert.match(report, /4 \* \| needle `value`/u);
});

test('Markdown report renders the query and line as literal code, including Markdown punctuation', () => {
  const query = '**登録作業なし**';
  const report = contentSearchInvestigationMarkdown(
    { path: 'README.md', line: 5, text: `${query} [link](url) \`code\` <tag>` },
    { ...exportMetadata, input: { ...exportMetadata.input, query } },
    null,
    { binary: false, text_available: true, truncated: false },
  );
  assert.ok(report.includes(`- サーバー検索語: \` ${query} \`\n`));
  assert.ok(report.includes(`- 内容: \`\` ${query} [link](url) \`code\` <tag> \`\`\n`));
});
