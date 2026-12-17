import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {RECENT_PROJECT_PATHS_STORAGE_KEY, parseRecentProjectPaths, recordRecentProjectPath, serializeRecentProjectPaths, filterProjectSwitcherProjects, findProjectSwitcherAgentReports, findProjectSwitcherWorktrees, sortProjectSwitcherProjects, projectSwitcherResultIndex} from '../app/project-switcher-tools.mjs';

const require = createRequire(new URL('../app/project-switcher.tsx', import.meta.url));
const compilerOptions = { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 };

test('the switcher receives a main path only after loading the requested project', () => {
  const source = readFileSync(new URL('../app/project-control.tsx', import.meta.url), 'utf8');
  const switcher = source.match(/<ProjectSwitcher\s[^>]*\/>/)[0];
  const { outputText } = ts.transpileModule(switcher, { compilerOptions });
  const currentPath = (isCurrentProject, project) => runInNewContext(outputText, {
    exports: {},
    require,
    ProjectSwitcher: () => null,
    project, isCurrentProject,
    urlState: { path: '/linked' },
    homeQuery: null,
  }).props.currentPath;
  assert.equal(currentPath(false, null), null);
  assert.equal(currentPath(false, { main_path: '/previous' }), null);
  assert.equal(currentPath(true, { main_path: '/main' }), '/main');
});

function loadSwitcher({ react, projects, projectsError, window, repos = new Map(), reposLoading }) {
  const source = readFileSync(new URL('../app/project-switcher.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions });
  const React = require('react');
  const exports = {};
  runInNewContext(outputText, {
    exports,
    window,
    document: { activeElement: null },
    HTMLElement: class {},
    require(name) {
      if (name.endsWith('.css')) return {};
      if (name === 'react') return react;
      if (name === './repo-stream') return { useRepoStream: () => ({
        repos, reposLoading, projectSummaries: projects, projectsLoading: false, projectsError,
        refreshProjects() {}, subscribeProjectsLiveUpdates() {},
      }) };
      if (name === 'next/link') return { default: ({ prefetch, ...props }) => React.createElement('a', props) };
      return require(name);
    },
  });
  return exports.default;
}

function renderSwitcher({ open, query, projects, projectsError, repos, reposLoading, resultKind, currentPath = null, recentPaths = [], recentOnly = false }) {
  const React = require('react');
  const initialState = [open, query, new Set(), false, recentPaths, false, false, false, recentOnly];
  const Switcher = loadSwitcher({
    projects, projectsError, repos, reposLoading,
    react: { ...React, useState(initial) {
      if (initial === 'all' && resultKind !== undefined) return React.useState(resultKind);
      return React.useState(initialState.length > 0 ? initialState.shift() : initial);
    } },
  });
  return renderToStaticMarkup(React.createElement(Switcher, { currentPath, homeQuery: null }));
}

test('Ctrl+K and Meta+K suppress repeated presses without toggling the switcher', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    let open = false;
    let shortcut;
    let effect;
    let hook = 0;
    const React = require('react');
    const Switcher = loadSwitcher({
      projects: [], projectsError: null,
      window: { addEventListener: (type, handler) => { if (type === 'keydown') shortcut = handler; } },
      react: {
        ...React,
        useState: initial => hook++ === 0 ? [open, value => { open = value; }] : React.useState(initial),
        useEffect: callback => { if (!effect) effect = callback; },
      },
    });
    const render = () => {
      hook = 0;
      effect = null;
      renderToStaticMarkup(React.createElement(Switcher, { currentPath: null, homeQuery: null }));
      effect();
    };
    const press = repeat => {
      let prevented = false;
      shortcut({ [modifier]: true, key: 'k', repeat, preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
    };

    render();
    press(false);
    assert.equal(open, true);
    render();
    press(true);
    press(true);
    assert.equal(open, true);
    press(false);
    assert.equal(open, false);
  }
});

test('a failed project refresh keeps matches and retry visible when projects are already available', () => {
  const retained = renderSwitcher({ open: true, query: '', projectsError: 'offline', projects: [
    { id: 'alpha', name: 'Alpha', main_path: '/alpha' },
  ] });
  assert.match(retained, /role="alert".*前回取得した一覧を表示しています。.*再試行/);
  assert.match(retained, /role="status">1 プロジェクト/);
  assert.match(retained, /data-project-switch-result="project".*<strong>Alpha<\/strong>/);

  const initialFailure = renderSwitcher({ open: true, query: '', projectsError: 'offline', projects: [] });
  assert.match(initialFailure, /role="alert".*再試行/);
  assert.doesNotMatch(initialFailure, /前回取得した一覧|data-project-switch-result|検索をクリア/);
});

test('changed file search waits for the worktree snapshot before declaring no matches', () => {
  const path = '/git-manager';
  const options = { open: true, query: 'backend/uv.lock', projectsError: null, reposLoading: false, projects: [{ id: path, name: 'git-manager', main_path: path }] };
  const waiting = renderSwitcher({ ...options, reposLoading: true });
  assert.match(waiting, /作業ディレクトリを取得中/);
  assert.doesNotMatch(waiting, /一致する|0 作業ディレクトリ/);
  const scanning = { path: '/linked', common_dir: path, pending: true };
  const pending = renderSwitcher({ ...options, repos: new Map([[scanning.path, scanning]]) });
  assert.match(pending, /作業ディレクトリを取得中/);
  assert.doesNotMatch(pending, /一致する|0 作業ディレクトリ/);
  const repos = new Map([[path, { path, common_dir: path, branch: 'main', entries: [{ xy: '??', path: options.query, original_path: null }] }]]);
  repos.set(scanning.path, scanning);
  assert.match(renderSwitcher({ ...options, repos, recentOnly: true }), /0 作業ディレクトリ/);
  repos.set(scanning.path, { ...scanning, entries: [] });
  assert.match(renderSwitcher({ ...options, repos }), /作業ディレクトリを取得中/);
  assert.match(renderSwitcher({ ...options, repos }), /data-project-switch-result="worktree".*backend\/uv\.lock/);
  assert.match(renderSwitcher(options), /一致するプロジェクト、作業ディレクトリ、agent報告がありません/);
});

test('report-only results retain counts for all kinds without rendering other result links', () => {
  const id = '/design_db';
  const task = { project_id: id, kind: 'status', status: 'testing', branch: 'main', summary: 'design_db' };
  const projects = [{ id, name: 'design_db', main_path: id, agent_tasks: [task] }];
  const repos = new Map([[id, { path: id, common_dir: id, branch: 'main' }]]);
  const markup = renderSwitcher({ open: true, query: 'design_db', projects, projectsError: null, repos, resultKind: 'report' });
  assert.match(markup, /1 プロジェクト · 1 作業ディレクトリ · 1 agent報告/);
  assert.match(markup, /data-project-switch-result="report"/);
  assert.doesNotMatch(markup, /data-project-switch-result="(project|worktree)"/);
});

test('a closed switcher skips search even when the previous query and projects are still present', () => {
  const projects = [{
    id: 'alpha', main_path: '/alpha',
    get name() { assert.fail('the closed switcher must not search the project'); },
  }];
  const closed = renderSwitcher({ open: false, query: 'Alpha', projects, projectsError: null });
  assert.doesNotMatch(closed, /project-switch-results|data-project-switch-result/);
});

test('the switcher offers the first available visit other than the current project', () => {
  const render = (currentPath, recentPaths) => renderSwitcher({
    open: true, query: '', projectsError: null, currentPath, recentPaths,
    projects: [
      { id: 'older', name: 'Alpha', main_path: '/older' },
      { id: 'current', name: 'git-manager', main_path: '/git-manager' },
      { id: 'previous', name: 'design_db', main_path: '/design_db' },
    ],
  });
  const history = ['/git-manager', '/removed', '/design_db', '/older'];
  const markup = render('/git-manager', history);
  assert.match(markup, /<a href="\/project\?path=%2Fdesign_db&amp;tab=flow&amp;range=7d"><strong>最後に見た別のプロジェクト：design_db に戻る<\/strong><span aria-hidden="true">→<\/span><\/a><div class="project-switch-results">/);
  assert.equal((markup.match(/最後に見た別のプロジェクト：/g) ?? []).length, 1);
  assert.match(render('/design_db', recordRecentProjectPath(history, '/design_db')), /最後に見た別のプロジェクト：git-manager に戻る/);
  assert.doesNotMatch(render(null, history), /最後に見た別のプロジェクト：/);
  assert.doesNotMatch(render('/git-manager', ['/git-manager', '/removed']), /最後に見た別のプロジェクト：/);
});

test('recent paths distinguish absent from corrupt storage and keep exact unique visit order',()=>{
 assert.deepEqual(parseRecentProjectPaths(null),[]);
 assert.equal(parseRecentProjectPaths('{broken'),null);
 assert.equal(parseRecentProjectPaths('[1]'),null);
 assert.deepEqual(parseRecentProjectPaths('["/a","/b","/a"]'),['/a','/b']);
 const before=['/a','/b'];assert.deepEqual(recordRecentProjectPath(before,'/b'),['/b','/a']);
 assert.deepEqual(before,['/a','/b']);assert.deepEqual(recordRecentProjectPath(before,null),before);
});

test('recent visits read saved history before recording and follow other tabs’ updates and clears', () => {
  const key = RECENT_PROJECT_PATHS_STORAGE_KEY;
  const values = new Map();
  const listeners = new Map();
  const window = {
    localStorage: {
      getItem: (name) => values.has(name) ? values.get(name) : null,
      setItem: (name, value) => values.set(name, value),
    },
    addEventListener: (type, callback) => listeners.set(type, callback),
    removeEventListener: (type) => listeners.delete(type),
  };
  const state = [];
  const deps = [];
  const pendingEffects = [];
  let hook;
  const Switcher = loadSwitcher({
    projects: [], projectsError: null, window,
    react: {
      useState(initial) {
        const index = hook++;
        if (!(index in state)) state[index] = initial;
        return [state[index], (value) => { state[index] = value; }];
      },
      useEffect(callback, nextDeps) {
        const index = hook++;
        if (deps[index]?.every((value, i) => Object.is(value, nextDeps[i]))) return;
        deps[index] = nextDeps;
        pendingEffects.push(callback);
      },
      useId: () => 'search-hint',
      useMemo: (callback) => callback(),
      useRef(current) {
        const index = hook++;
        if (!(index in state)) state[index] = { current };
        return state[index];
      },
    },
  });
  function render(currentPath) {
    hook = 0;
    const markup = renderToStaticMarkup(Switcher({ currentPath, homeQuery: null }));
    for (const effect of pendingEffects.splice(0)) effect();
    return markup;
  }
  const notifyStorage = (changedKey) => listeners.get('storage')({ key: changedKey, storageArea: window.localStorage });
  render(null);
  values.set(key, '["/design_db"]'); // The other tab's storage event has yet to arrive.
  render('/thinkplatform');
  assert.equal(values.get(key), '["/thinkplatform","/design_db"]');

  values.set(key, '["/third","/thinkplatform","/design_db"]');
  notifyStorage(key);
  assert.match(render('/thinkplatform'), /最近見たもの <span aria-hidden="true">3<\/span>/);
  assert.equal(values.get(key), '["/third","/thinkplatform","/design_db"]');

  values.delete(key);
  notifyStorage(key);
  assert.match(render('/thinkplatform'), /最近見たもの <span aria-hidden="true">0<\/span>/);
  assert.equal(values.has(key), false);

  values.set(key, '{broken');
  render('/new-visit');
  const temporaryHistory = render('/new-visit');
  assert.match(temporaryHistory, /最近見たもの <span aria-hidden="true">1<\/span>/);
  assert.match(temporaryHistory, /この画面では一時的に表示しています/);
  assert.equal(values.get(key), '{broken');
});

test('favorite and recent intersection uses exact identities, not duplicate names',()=>{
 const rows=[{id:'a',name:'same',main_path:'/a',remote:null},{id:'b',name:'same',main_path:'/b',remote:null}];
 assert.deepEqual(filterProjectSwitcherProjects(rows,{query:'same',favoritesOnly:true,recentOnly:true,favoriteIds:new Set(['a']),recentPaths:['/b']}),[]);
 assert.deepEqual(filterProjectSwitcherProjects(rows,{query:'/a',favoritesOnly:true,recentOnly:true,favoriteIds:new Set(['a']),recentPaths:['/a']}),[rows[0]]);
 assert.deepEqual(sortProjectSwitcherProjects(rows,'name',[]),rows);
 assert.throws(()=>sortProjectSwitcherProjects(rows,'invalid',[]));
});

test('last opened follows saved main paths, with unvisited projects afterward by name', () => {
  const gitManager = { id: 'git-manager', name: 'git-manager', main_path: '/git-manager' };
  const designDb = { id: 'design-db', name: 'design_db', main_path: '/design_db' };
  const unvisited = { id: 'other', name: 'design_db', main_path: '/other/design_db' };
  const missingPath = { id: 'unknown', name: 'alpha', main_path: null };
  const projects = [designDb, unvisited, gitManager, missingPath];
  const history = ['/git-manager', '/design_db', '/git-manager'].reduce(recordRecentProjectPath, []);
  const reloaded = parseRecentProjectPaths(serializeRecentProjectPaths(history));
  assert.deepEqual(sortProjectSwitcherProjects(projects, 'last-opened', reloaded), [
    gitManager, designDb, missingPath, unvisited,
  ]);
  assert.deepEqual(projects, [designDb, unvisited, gitManager, missingPath]);
});
test('keyboard arrows wrap, Home/End select boundaries, invalid indexes do not move focus',()=>{
 assert.equal(projectSwitcherResultIndex('ArrowUp',0,3),2);
 assert.equal(projectSwitcherResultIndex('ArrowDown',2,3),0);
 assert.equal(projectSwitcherResultIndex('Home',2,3),0);
 assert.equal(projectSwitcherResultIndex('End',0,3),2);
 assert.equal(projectSwitcherResultIndex('ArrowDown',0,0),null);
 assert.equal(projectSwitcherResultIndex('Enter',0,3),null);
});

test("worktree search keeps same-name branches in their own projects and links to the selected lane", () => {
  const projects = [
    { id: "/a", name: "Alpha", main_path: "/a" },
    { id: "/b-admin", name: "Beta", main_path: "/b" },
  ];
  const repos = new Map([
    ["/b", { path: "/b", common_dir: "/b-admin", branch: "feature/shared" }],
    ["/a-task", { path: "/a-task", common_dir: "/a", branch: "feature/shared" }],
    ["/a-detached #1", { path: "/a-detached #1", common_dir: "/a", branch: "(detached)", detached: true }],
    ["/a-removed", { path: "/a-removed", common_dir: "/a", branch: "feature/shared", worktree_state: "prunable" }],
    ["/a-detached-removed", { path: "/a-detached-removed", common_dir: "/a", detached: true, worktree_state: "prunable" }],
    ["/a-detached-pending", { path: "/a-detached-pending", common_dir: "/a", detached: true, pending: true }],
  ]);
  const filters = { query: " FEATURE/SHARED ", favoritesOnly: false, recentOnly: false, favoriteIds: new Set(["/a"]), recentPaths: ["/b"] };
  const search = (options) => findProjectSwitcherWorktrees(projects, repos, { ...filters, ...options }, "git=dirty");
  const matches = search({});
  assert.deepEqual(matches.map(({ project, path }) => [project.name, path]), [["Alpha", "/a-task"], ["Beta", "/b"]]);
  assert.deepEqual(matches.map(({ href }) => Object.fromEntries(new URL(href, "http://localhost").searchParams)), [
    { path: "/a", tab: "flow", range: "7d", lane: "branch:feature/shared", home: "git=dirty" },
    { path: "/b", tab: "flow", range: "7d", lane: "branch:feature/shared", home: "git=dirty" },
  ]);
  assert.deepEqual(matches.map(({ statusHref }) => Object.fromEntries(new URL(statusHref, "http://localhost").searchParams)), [
    { path: "/a", tab: "flow", range: "7d", home: "git=dirty", gitPath: "/a-task", gitTab: "status" },
    { path: "/b", tab: "flow", range: "7d", home: "git=dirty", gitPath: "/b", gitTab: "status" },
  ]);
  assert.deepEqual(search({ favoritesOnly: true }).map(({ path }) => path), ["/a-task"]);
  assert.deepEqual(search({ recentOnly: true }).map(({ path }) => path), ["/b"]);
  assert.deepEqual(search({ query: "alpha   FEATURE/SHARED /a-task" }), [matches[0]]);
  assert.deepEqual(search({ query: "/a-task\tfeature/shared Alpha" }), [matches[0]]);
  assert.deepEqual(search({ query: "beta feature/shared /a-task" }), []);
  assert.deepEqual(search({ query: " " }), []);
  const [detached] = search({ query: "detached #1" });
  assert.equal(detached.branch, null);
  assert.deepEqual(search({ query: "Alpha HEAD切り離し" }), [detached]);
  assert.equal(detached.matchedByFile, false);
  assert.equal(new URL(detached.href, "http://localhost").searchParams.get("lane"), "worktree:/a-detached #1");
  assert.equal(new URL(detached.statusHref, "http://localhost").searchParams.get("gitPath"), "/a-detached #1");
});

test("HEAD search returns every matching checkout by full SHA or prefix", () => {
  const head = "d8a92400112233445566778899aabbccddeeff00";
  const projects = [
    { id: "/a", name: "Alpha", main_path: "/a" },
    { id: "/b", name: "Beta", main_path: "/b" },
  ];
  const repos = new Map([
    ["/a", { path: "/a", common_dir: "/a", branch: "main", head }],
    ["/b-detached", { path: "/b-detached", common_dir: "/b", detached: true, head }],
    ["/a-other", { path: "/a-other", common_dir: "/a", branch: "other", head: `1111111${head.slice(0, 33)}` }],
    ["/a-unobserved", { path: "/a-unobserved", common_dir: "/a", branch: "unobserved", head: null, last_commit: { hash: head } }],
    ["/b-pending", { path: "/b-pending", common_dir: "/b", branch: "pending", head, pending: true }],
    ["/b-removed", { path: "/b-removed", common_dir: "/b", branch: "removed", head, worktree_state: "prunable" }],
  ]);
  const search = (query) => findProjectSwitcherWorktrees(projects, repos, {
    query, favoritesOnly: false, recentOnly: false, favoriteIds: new Set(), recentPaths: [],
  }, null);
  const searchPaths = (query) => search(query).map(({ path }) => path);

  assert.deepEqual(searchPaths(head), ["/a", "/b-detached"]);
  assert.deepEqual(searchPaths(" D8A9240 "), ["/a", "/b-detached"]);
  assert.deepEqual(searchPaths("beta d8a9240"), ["/b-detached"]);
  assert.deepEqual(searchPaths("8a9240"), []);
  assert.deepEqual(searchPaths("d8a"), []);
  assert.deepEqual(search(" D8A9240 ").map(({ matchedHead }) => matchedHead), [head, head]);
  assert.equal(search(head)[0].matchedByFile, false);
  assert.equal(search("main")[0].matchedHead, null);
  assert.equal(search("main")[0].matchedByFile, false);
});

test("changed paths match the current or original path and use the checkout's Git status link", () => {
  const project = { id: "/alpha", name: "Alpha", main_path: "/alpha" };
  const renamed = { xy: "R.", path: "backend/new name.py", original_path: "legacy/old name.py" };
  const untracked = { xy: "??", path: "scratch/", original_path: null };
  const repos = new Map([
    ["/linked", { path: "/linked", common_dir: project.id, branch: "feature", entries: [renamed, untracked] }],
    ["/other", { path: "/other", common_dir: project.id, branch: "other" }],
  ]);
  const search = (query) => findProjectSwitcherWorktrees([project], repos, {
    query, favoritesOnly: false, recentOnly: false, favoriteIds: new Set(), recentPaths: [],
  }, null);

  const [current] = search("Alpha backend/new name.py");
  assert.deepEqual(current.matchedEntries, [renamed]);
  assert.equal(current.matchedByFile, true);
  assert.equal(search("scratch/")[0].matchedByFile, true);
  assert.equal(new URL(current.statusHref, "http://localhost").searchParams.get("gitPath"), "/linked");
  assert.deepEqual(search("LEGACY/OLD")[0].matchedEntries, [renamed]);
  assert.deepEqual(search("scratch/")[0].matchedEntries, [untracked]);
  assert.deepEqual(search("scratch/child.py"), []);
  assert.deepEqual(search("old scratch/"), []);
});

test("report search matches canonical states and their Japanese names", () => {
  const id = "/home/solution2024/git-manager";
  const agent_tasks = [
    { status: "implementing", branch: "main", occurred_at: "2026-10-26T23:06:15.742149+00:00" },
    { status: "investigating", branch: "investigate" },
    { status: "testing", branch: "test" },
    { status: "reviewing", branch: "review" },
    { status: "review_required", branch: "review-requested" },
    { status: "merge_ready", branch: "codex/agent-timeline", occurred_at: "2026-10-19T06:48:37.844625+00:00" },
  ].map((task) => ({ ...task, kind: "status", project_id: id }));
  const search = (query) => findProjectSwitcherAgentReports([{ id, name: "git-manager", main_path: id, agent_tasks }], new Map(), {
    query, favoritesOnly: false, recentOnly: false, favoriteIds: new Set(), recentPaths: [],
  }, null).map(({ href }) => new URL(href, "http://localhost").searchParams.get("lane"));

  assert.deepEqual(search("git-manager 実装中"), ["branch:main"]);
  assert.deepEqual(search("git-manager 実行中"), ["branch:main", "branch:investigate", "branch:test", "branch:review"]);
  assert.deepEqual(search("git-manager マージ準備完了"), ["branch:codex/agent-timeline"]);
  assert.deepEqual(search("git-manager IMPLEMENTING"), ["branch:main"]);
});

test("report rows display the report's own worktree and occurrence time after a checkout change", () => {
  const id = "/design_db/.git";
  const path = "/worktrees/design_db/reported";
  const occurredAt = "2026-12-12T01:02:03Z";
  const task = { project_id: id, kind: "status", status: "waiting_for_user", branch: "reported", worktree: path, occurred_at: occurredAt };
  const projects = [{ id, name: "design_db", main_path: "/design_db", agent_tasks: [task] }];
  const repos = new Map([[path, { path, common_dir: id, branch: "current", detached: false }]]);
  const markup = renderSwitcher({ open: true, query: `design_db 入力待ち ${path}`, projects, projectsError: null, repos });
  assert.ok(markup.includes('lane=branch%3Areported"'));
  assert.ok(markup.includes(`報告先 <code>${path}</code>`));
  assert.ok(markup.includes(`報告時刻 <time dateTime="${occurredAt}">${new Date(occurredAt).toLocaleString("ja-JP")}</time>`));
});

test("報告本文の語と報告先の絶対パスを組み合わせて検索できる", () => {
  const id = "/repo/.git";
  const path = "/worktrees/Feature";
  const summary = "PR #41";
  const task = { project_id: id, kind: "status", status: "merge_ready", branch: "reported", worktree: path, summary };
  const other = { ...task, branch: "other", worktree: `${path}-other` };
  const spaced = { ...task, branch: "spaced", worktree: `${path} copy` };
  const projects = [{ id, name: "git-manager", main_path: "/repo", agent_tasks: [task, other, spaced] }];
  const search = (query) => findProjectSwitcherAgentReports(projects, new Map(), {
    query, favoritesOnly: false, recentOnly: false, favoriteIds: new Set(), recentPaths: [],
  }, null).map(({ task }) => task.branch);

  assert.deepEqual(search(`pr #41 ${path}`), ["reported"]);
  assert.deepEqual(search(`"${spaced.worktree}" PR`), ["spaced"]);
  assert.deepEqual(search(`reported PR ${other.worktree}`), []);
  assert.deepEqual(search(`PR ${path.toLowerCase()}`), []);
  assert.deepEqual(search(`PR ${path}/removed`), []);

  const mention = { ...task, branch: "mention", worktree: "/repo", summary: "Fix /api/orders" };
  const mentionProjects = [{ ...projects[0], agent_tasks: [mention] }];
  assert.deepEqual(findProjectSwitcherAgentReports(mentionProjects, new Map(), {
    query: "/api/orders", favoritesOnly: false, recentOnly: false, favoriteIds: new Set(), recentPaths: [],
  }, null).map(({ task }) => task.branch), ["mention"]);
});

test("report search matches summaries and questions, preserving the reported branch after a checkout change", () => {
  const task = { kind: "status", status: "waiting_for_user", branch: "feature/reported", worktree: "/linked", summary: "Review the snapshot", decision: { question: "Which column?" } };
  const projects = ["/alpha", "/beta"].map((id) => ({ id, name: id.slice(1), main_path: id, agent_tasks: [{ ...task, project_id: id }] }));
  const repos = new Map([["/linked", { path: "/linked", common_dir: "/alpha", branch: "current", detached: false }]]);
  const search = (query, favoritesOnly = false) => findProjectSwitcherAgentReports(projects, repos, {
    query, favoritesOnly, recentOnly: false, favoriteIds: new Set(["/beta"]), recentPaths: [],
  }, "git=dirty");

  const matches = search("SNAPSHOT column");
  assert.equal(matches.length, 2);
  assert.notEqual(matches[0].key, matches[1].key);
  assert.deepEqual(matches.map(({ href }) => Object.fromEntries(new URL(href, "http://localhost").searchParams)), [
    { path: "/alpha", tab: "flow", range: "7d", lane: "branch:feature/reported", home: "git=dirty" },
    { path: "/beta", tab: "flow", range: "7d", lane: "branch:feature/reported", home: "git=dirty" },
  ]);
  assert.deepEqual(search("column", true), [matches[1]]);
  assert.deepEqual(search("ALPHA  FEATURE/REPORTED\tsnapshot"), [matches[0]]);
  assert.deepEqual(search("column beta"), [matches[1]]);
  assert.deepEqual(search("alpha snapshot missing"), []);
  assert.deepEqual(search("alpha feature/reported"), []);
  assert.deepEqual(search("feature/reported"), []);
});

test("report search prioritizes decisions and then recency within each project", () => {
  const report = (branch, status, occurred_at) => ({ kind: "status", branch, status, occurred_at, summary: "レビュー" });
  const projects = [
    ["/first", [
      report("completed", "completed", "2026-12-07T04:00:00Z"),
      report("older-wait", "waiting_for_user", "2026-12-07T01:00:00Z"),
      report("newer-wait", "waiting_for_user", "2026-12-07T02:00:00Z"),
    ]],
    ["/second", [report("other-wait", "waiting_for_user", "2026-12-07T05:00:00Z")]],
  ].map(([id, tasks]) => ({
    id, name: id, main_path: id, agent_tasks: tasks.map((task) => ({ ...task, project_id: id })),
  }));

  const matches = findProjectSwitcherAgentReports(projects, new Map(), {
    query: "レビュー", favoritesOnly: false, recentOnly: false, favoriteIds: new Set(), recentPaths: [],
  }, null);
  assert.deepEqual(matches.map(({ task }) => task.branch), ["newer-wait", "older-wait", "completed", "other-wait"]);
});
