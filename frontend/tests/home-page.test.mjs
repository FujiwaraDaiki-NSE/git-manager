import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { FAVORITES_STORAGE_KEY, SAVED_VIEWS_STORAGE_KEY } from "../app/home-overview.mjs";
import { parseProjectUrl } from "../app/project-flow.mjs";

const source = new URL("../app/page.tsx", import.meta.url);
const require = createRequire(source);
const code = ts.transpileModule(readFileSync(source, "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function home(search = "", onAgentCountButton, {
  favorites = [], onElement, storageEventListeners,
  localStorage,
} = {}) {
  if (localStorage === undefined) {
    const values = new Map([[FAVORITES_STORAGE_KEY, JSON.stringify(favorites)]]);
    localStorage = { getItem: (key) => values.has(key) ? values.get(key) : null, setItem: (key, value) => values.set(key, value) };
  }
  let stream;
  let cursor;
  let effects;
  let layoutEffects;
  let effectCursor;
  let stateChanged;
  const states = [];
  const effectDeps = [];
  function queueEffect(effect, deps, queue) {
    const index = effectCursor++;
    const previous = effectDeps[index];
    if (previous && deps.every((value, i) => Object.is(value, previous[i]))) return;
    effectDeps[index] = deps;
    queue.push(effect);
  }
  const exports = {};
  runInNewContext(code, {
    exports, URLSearchParams, localStorage, document: {},
    window: {
      localStorage, location: { pathname: "/", search, hash: "" }, history: { pushState() {} },
      addEventListener(type, listener) { if (type === "storage") storageEventListeners?.add(listener); },
      removeEventListener(type, listener) { if (type === "storage") storageEventListeners?.delete(listener); },
    },
    require(name) {
      if (name === "./repo-stream") return { useRepoStream: () => stream, useProjectsLiveUpdates() {} };
      if (name === "react") return {
        useCallback: (callback) => (states[cursor++] ??= callback),
        useMemo: (calculate) => calculate(),
        useEffect: (effect, deps) => queueEffect(effect, deps, effects),
        useLayoutEffect: (effect, deps) => queueEffect(effect, deps, layoutEffects),
        useId: () => "agent-list",
        useRef: (current) => (states[cursor++] ??= { current }),
        useState(initial) {
          const index = cursor++;
          if (!(index in states)) states[index] = initial;
          return [states[index], (next) => {
            const value = typeof next === "function" ? next(states[index]) : next;
            if (Object.is(states[index], value)) return;
            stateChanged = true;
            states[index] = value;
          }];
        },
      };
      if (name === "react/jsx-runtime") {
        const runtime = require(name);
        return {
          ...runtime,
          jsx(type, props, key) {
            onElement?.(type, props);
            return runtime.jsx(type, props, key);
          },
          jsxs(type, props, key) {
            onElement?.(type, props);
            if (type === "button" && props["aria-controls"] === "agent-list") onAgentCountButton?.(key, props.onClick);
            return runtime.jsxs(type, props, key);
          },
        };
      }
      if (name.endsWith(".mjs")) return require(name);
      if (name === "next/link") return { default: ({ prefetch, ...props }) => require("react").createElement("a", props) };
      if (name === "./agent-decision") return { AgentDecisionDetails: () => null };
      if (name === "./git-state-facts") return { FetchFacts: () => null };
      return { default: () => null };
    },
  });
  return (snapshot) => {
    stream = { repos: new Map(), projectsCachedAt: null, fetching: null, ...snapshot };
    for (let attempt = 0; attempt < 10; attempt++) {
      cursor = 0;
      effectCursor = 0;
      effects = [];
      layoutEffects = [];
      stateChanged = false;
      const page = exports.default();
      effects.forEach((effect) => effect());
      if (!stateChanged) {
        const html = renderToStaticMarkup(page);
        layoutEffects.forEach((effect) => effect());
        return html;
      }
    }
    assert.fail("Home continued to update state after rendering");
  };
}

const project = (id, failures) => ({
  id, name: id.slice(1), main_path: id, lane_count: 3, remote: null, remote_status: "unset",
  git: { conflict: 0, dirty: 1, ahead: 0, behind: 0, merged: 0, prunable: 0 },
  worktree_count: 0,
  git_status_available: true, git_status_failed: failures, git_status_pending: 0,
  next_lane: null, next_lane_id: null,
});

test("Home links directly to stash only from the projects-with-stashes section", () => {
  const alpha = project("/alpha", 0);
  const beta = project("/beta", 0);
  const html = home("")({
    projectSummaries: [alpha, beta], projectsLoading: false, projectsError: null,
    repos: new Map([[alpha.id, { path: alpha.id, stashes: 1 }], [beta.id, { path: beta.id, stashes: 0 }]]),
  });
  const links = [...html.matchAll(/href="([^"]*#stash-explorer)"/g)].map(([, href]) => href.replaceAll("&amp;", "&"));
  assert.deepEqual(links, ["/project?path=%2Falpha&tab=info&range=current#stash-explorer"]);
  assert.match(html, /href="[^"]*path=%2Falpha&amp;tab=flow&amp;range=7d"/);
});

test("Home keeps card order during interaction and applies the latest pending order once", () => {
  let focusAlpha;
  let blurAlpha;
  let applyOrder;
  const render = home("", undefined, {
    onElement(type, props) {
      if (type === "article" && props["aria-label"] === "alpha") {
        focusAlpha = props.onFocusCapture;
        blurAlpha = props.onBlurCapture;
      }
      if (type === "button" && props.children === "並び順を更新") applyOrder = props.onClick;
    },
  });
  const alpha = project("/alpha", 0);
  const beta = project("/beta", 0);
  const gamma = project("/gamma", 0);
  const snapshot = (projects) => render({ projectSummaries: projects, projectsLoading: false, projectsError: null });
  const order = (html) => [...html.matchAll(/<article[^>]*aria-label="([^"]+)"/g)].map((match) => match[1]);

  assert.deepEqual(order(snapshot([alpha, beta, gamma])), ["alpha", "beta", "gamma"]);
  focusAlpha();
  const updatedBeta = { ...beta, latest_observed_at: 1 };
  const pending = snapshot([alpha, updatedBeta, gamma]);
  assert.match(pending, /優先度の並び順に更新があります/);
  assert.deepEqual(order(pending), ["alpha", "beta", "gamma"]);

  blurAlpha({ currentTarget: { contains: () => false }, relatedTarget: null });
  const latestProjects = [alpha, updatedBeta, { ...gamma, latest_observed_at: 2 }];
  assert.deepEqual(order(snapshot(latestProjects)), ["alpha", "beta", "gamma"]);
  applyOrder();
  const applied = snapshot(latestProjects);
  assert.deepEqual(order(applied), ["gamma", "beta", "alpha"]);
  assert.doesNotMatch(applied, /優先度の並び順に更新があります/);
});

test("Home counts Git filters within the current search, favorites and agent state", () => {
  const dirty = (id, counts) => ({ ...project(id, 0), agent_priority_counts: { active: counts } });
  const ahead = { ...dirty("/alpha-ahead", 1), git: { ...project("/alpha-ahead", 0).git, dirty: 0, ahead: 1 } };
  const alpha = dirty("/alpha-dirty", 1);
  const wrongAgent = dirty("/alpha-inactive", 0);
  const wrongSearch = dirty("/beta", 1);
  const snapshot = {
    projectSummaries: [alpha, ahead, wrongAgent, wrongSearch, dirty("/alpha-unstarred", 1)],
    projectsLoading: false, projectsError: null,
  };
  const options = { favorites: [alpha.id, ahead.id, wrongAgent.id, wrongSearch.id] };
  const html = home("?q=alpha&favorites=1&agent=active&git=ahead", undefined, options)(snapshot);
  assert.match(html, /aria-pressed="false">変更あり<span class="filter-count">1<\/span>/);
  assert.match(html, /aria-pressed="true">未push<span class="filter-count">1<\/span>/);
  assert.match(html, /1 \/ 5 プロジェクトを表示中/);
  assert.match(html, /<article[^>]*aria-label="alpha-ahead"/);
});

test("Home moves focus after a keyboard unfavorite only when its card disappears", () => {
  for (const [search, firstDetail, expectedFocus] of [
    ["?favorites=1", 0, ["beta", "beta", "お気に入りのみ"]],
    ["?favorites=1", 1, ["beta", "お気に入りのみ"]],
    ["", 0, []],
  ]) {
    const clicks = new Map();
    const focused = [];
    const render = home(search, undefined, {
      favorites: ["/alpha", "/beta", "/gamma"],
      onElement(type, props) {
        if (type === "button" && props.className === "project-favorite") {
          clicks.set(props["aria-label"], props.onClick);
        }
        if (type === "button" && props.children === "★ お気に入りのみ") {
          props.ref.current = { focus: () => focused.push("お気に入りのみ") };
        }
        if (type === "section" && props["aria-label"] === "プロジェクト一覧") {
          props.ref.current = {
            querySelectorAll(selector) {
              assert.equal(selector, ".project-favorite");
              return props.children.map(({ props: { project } }) => ({ focus: () => focused.push(project.name) }));
            },
          };
        }
      },
    });
    const snapshot = {
      projectSummaries: [project("/alpha", 0), project("/beta", 0), project("/gamma", 0)],
      projectsLoading: false, projectsError: null,
    };
    render(snapshot);
    for (const [name, detail] of [["alpha", firstDetail], ["gamma", 0], ["beta", 0]]) {
      clicks.get(`${name}のお気に入りを解除`)({ detail });
      const html = render(snapshot);
      assert.doesNotMatch(html, new RegExp(`${name}のお気に入りを解除`));
    }
    assert.deepEqual(focused, expectedFocus);
  }
});

test("Home applies each favorite change to shared storage even before other tabs receive the event", () => {
  const values = new Map();
  const localStorage = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, value),
  };
  const storageEventListeners = new Set();
  const snapshot = {
    projectSummaries: [project("/git-manager", 0), project("/thinkplatform", 0)],
    projectsLoading: false, projectsError: null,
  };
  const tab = () => {
    const clicks = new Map();
    const render = home("", undefined, {
      localStorage, storageEventListeners,
      onElement(type, props) {
        if (type === "button" && props.className === "project-favorite") {
          clicks.set(props["aria-label"], props.onClick);
        }
      },
    });
    render(snapshot);
    return { click: (label) => clicks.get(label)({ detail: 1 }), markup: () => render(snapshot) };
  };
  const first = tab();
  const second = tab();
  first.click("git-managerをお気に入りに追加");
  second.click("thinkplatformをお気に入りに追加");
  assert.deepEqual(JSON.parse(values.get(FAVORITES_STORAGE_KEY)), ["/git-manager", "/thinkplatform"]);
  first.click("git-managerをお気に入りに追加");
  assert.deepEqual(JSON.parse(values.get(FAVORITES_STORAGE_KEY)), ["/git-manager", "/thinkplatform"]);
  first.markup();
  first.click("git-managerのお気に入りを解除");
  assert.deepEqual(JSON.parse(values.get(FAVORITES_STORAGE_KEY)), ["/thinkplatform"]);
  for (const listener of storageEventListeners) listener({ key: FAVORITES_STORAGE_KEY, storageArea: localStorage });
  assert.match(second.markup(), /git-managerをお気に入りに追加/);
  assert.match(second.markup(), /thinkplatformのお気に入りを解除/);
});

test("Git next-check links use lane IDs and omit selection when the ID is null", () => {
  const render = home("?q=alpha");
  for (const [label, id, display] of [
    ["main", "branch:main", "main"],
    ["(detached)", "worktree:/worktrees/alpha detached", "HEAD切り離し（ブランチなし）"],
    ["main", null, "main"],
  ]) {
    const html = render({
      projectSummaries: [{ ...project("/alpha", 0), next_lane: label, next_lane_id: id }],
      projectsLoading: false, projectsError: null,
    });
    const [, href, linkLabel] = html.match(/次に確認 <a href="([^"]+)"><strong>([^<]+)<\/strong>/);
    const url = new URL(href.replaceAll("&amp;", "&"), "http://localhost");
    assert.equal(linkLabel, display);
    assert.equal(url.pathname, "/project");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      path: "/alpha", tab: "lanes", range: "current", ...(id === null ? {} : { lane: id }), home: "q=alpha",
    });
  }
});

test("Home links both agent checks to the reported detached worktree only while it matches the project", () => {
  const render = home("?q=alpha");
  const worktree = "/worktrees/alpha detached";
  const task = { project_id: "/alpha", kind: "status", status: "waiting_for_user", branch: "(detached)", worktree };
  const snapshot = {
    projectSummaries: [{ ...project("/alpha", 0), largest_difference_lane: null, agent_tasks: [task] }],
    projectsLoading: false, projectsError: null,
  };
  const card = (common_dir) => render({ ...snapshot, repos: new Map([[worktree, { path: worktree, common_dir, detached: true }]]) });
  const matched = card("/alpha");
  const links = [...matched.matchAll(/href="([^"]*lane=[^"]+)"/g)];
  assert.equal(links.length, 2);
  for (const [, href] of links) {
    const url = new URL(href.replaceAll("&amp;", "&"), "http://localhost");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      path: "/alpha", tab: "flow", range: "7d", lane: `worktree:${worktree}`, home: "q=alpha",
    });
  }
  const unmatched = card("/other");
  assert.doesNotMatch(unmatched, /href="[^"]*lane=/);
  assert.match(unmatched, /class="agent-task-row">.*?<strong>HEAD切り離し（ブランチなし）<\/strong>/);
  assert.match(unmatched, /次に確認 <strong>HEAD切り離し（ブランチなし）<\/strong>/);
});

test("Home links to other GitHub clones even when filters hide their cards", () => {
  const clone = (id, remote, extra = {}) => ({ ...project(id, 0), remote, remote_status: "configured", ...extra });
  const html = home("?q=alpha")({
    projectSummaries: [
      clone("/alpha", "git@github.com:Org/Example.git", { worktree_count: 5 }),
      clone("/other/https copy", "https://github.com/org/example", {
        git: { ...project("/other/https copy", 0).git, dirty: 11, ahead: 3 }, worktree_count: 7, git_status_failed: 1,
      }),
      clone("/other/ssh", "ssh://git@github.com/org/Example.git/", { git_status_available: false, git_status_failed: 1 }),
      clone("/other/clean", "https://github.com/org/example", { git: { ...project("/other/clean", 0).git, dirty: 0 } }),
      clone("/other/host", "https://gitlab.com/org/example"),
      clone("/other/fork", "https://github.com/fork/example"),
      clone("/other/failed", "https://github.com/org/example", { remote_status: "failed" }),
      clone("/other/no-path", "https://github.com/org/example", { main_path: null }),
      clone("/alpha-unrelated", "https://github.com/org/unrelated"),
    ],
    projectsLoading: false, projectsError: null,
  });
  const groups = [...html.matchAll(/<summary>他のクローン (\d+)件<\/summary>(.*?)<\/details>/g)];
  assert.equal(groups.length, 1);
  assert.equal(groups[0][1], "3");
  const links = [...groups[0][2].matchAll(/href="([^"]+)"><code>([^<]+)<\/code>/g)];
  assert.deepEqual(links.map(([, , label]) => label), ["/other/https copy", "/other/ssh", "/other/clean"]);
  const rows = [...groups[0][2].matchAll(/<li>(.*?)<\/li>/g)].map(([, row]) => row);
  assert.match(rows[0], /変更あり 11件.*追加worktree 7件.*Git状態の取得失敗 1件（件数は取得できた範囲）/);
  assert.match(rows[0], /href="\/project\?path=%2Fother%2Fhttps\+copy&amp;tab=info&amp;range=current&amp;worktreeMinAhead=1&amp;home=q%3Dalpha#worktree-explorer-title">↑ 未push 3件<\/a>/);
  assert.match(rows[1], /変更あり 未取得.*↑ 未push 未取得<\/span>.*追加worktree 0件.*Git状態の取得失敗 1件<\/span>/);
  assert.match(rows[2], /変更あり 0件.*↑ 未push 0件<\/span>.*追加worktree 0件/);
  for (const [, href, label] of links) {
    const url = new URL(href.replaceAll("&amp;", "&"), "http://localhost");
    assert.equal(url.pathname, "/project");
    assert.equal(url.searchParams.get("path"), label);
    assert.equal(url.searchParams.get("home"), "q=alpha");
  }
});

test("Home distinguishes an initial Git scan from partial and complete counts", () => {
  const render = home();
  const ready = project("/alpha", 0);
  const snapshot = (item) => render({ projectSummaries: [item], projectsLoading: false, projectsError: null });
  const pending = snapshot({ ...ready, git: { ...ready.git, dirty: 0 }, git_status_pending: 1, git_status_available: false });
  assert.match(pending, /変更あり <strong>取得中<\/strong>/);
  assert.doesNotMatch(pending, /0 作業ディレクトリに変更/);
  const partial = snapshot({ ...ready, git_status_pending: 1, worktree_count: 1 });
  assert.match(partial, /Git状態を取得中 1件（件数は取得できた範囲）/);
  assert.match(partial, /取得できた範囲で 1 作業ディレクトリに変更/);
  assert.match(snapshot(ready), /変更あり <strong>1<\/strong>/);
});

test("Home filters for Git status failures independently of fetch failures", () => {
  const render = home("?git=git-status-failure");
  const html = render({
    projectSummaries: [
      project("/alpha", 2),
      { ...project("/beta", 1), git_status_available: false },
      { ...project("/gamma", 0), fetch_status: { result: "failure" } },
    ],
    projectsLoading: false, projectsError: null,
  });
  assert.match(html, /aria-pressed="true">Git状態の取得失敗<span class="filter-count">2<\/span>/);
  assert.match(html, /aria-pressed="false">fetch失敗<span class="filter-count">1<\/span>/);
  assert.match(html, /<article[^>]*aria-label="alpha"/);
  assert.match(html, /<article[^>]*aria-label="beta"/);
  assert.doesNotMatch(html, /<article[^>]*aria-label="gamma"/);
});

test("Home labels additional worktrees, including zero", () => {
  const html = home()({
    projectSummaries: [project("/alpha", 0), { ...project("/beta", 0), worktree_count: 35 }],
    projectsLoading: false, projectsError: null,
  });
  assert.match(html, /管理情報 <span>追加worktree 0件<\/span>/);
  assert.match(html, /管理情報 <span>追加worktree 35件<\/span>/);
});

test("Home preserves saved views across tabs even before storage events arrive", () => {
  const data = new Map();
  const storageEventListeners = new Set();
  const localStorage = {
    getItem: (key) => data.has(key) ? data.get(key) : null,
    setItem: (key, value) => data.set(key, value),
  };
  const snapshot = { projectSummaries: [], projectsLoading: false, projectsError: null };
  const storageEvent = () => {
    for (const listener of storageEventListeners) listener({ key: SAVED_VIEWS_STORAGE_KEY, storageArea: localStorage });
  };
  const tab = (query) => {
    let enterName;
    let submit;
    const actions = new Map();
    const deletes = new Map();
    const render = home(`?q=${query}`, undefined, {
      localStorage, storageEventListeners,
      onElement(type, props) {
        if (type === "input" && props.type === undefined) enterName = props.onChange;
        if (type === "form") submit = props.onSubmit;
        if (type === "button" && props.children === "削除") deletes.set(props["aria-label"], props.onClick);
        if (type === "button" && ["適用", "現在の条件で更新"].includes(props.children)) {
          actions.set(props["aria-label"], props.onClick);
        }
      },
    });
    const html = () => render(snapshot);
    html();
    return {
      html,
      save(name) {
        enterName({ target: { value: name } });
        html();
        submit({ preventDefault() {} });
      },
      remove(name) { deletes.get(`${name}の表示条件を削除`)(); },
      update(name) { actions.get(`${name}を現在の条件で更新`)(); },
      apply(name) { actions.get(`${name}の表示条件を適用`)(); },
    };
  };
  const first = tab("git-manager");
  const second = tab("design_db&git=dirty");
  const stored = () => JSON.parse(data.get(SAVED_VIEWS_STORAGE_KEY)).map(({ name, view }) => [name, view.query]);

  first.save("条件A");
  second.save("条件B");
  assert.deepEqual(stored(), [["条件A", "git-manager"], ["条件B", "design_db"]]);
  storageEvent();
  for (const browserTab of [first, second, tab("reload")]) {
    assert.match(browserTab.html(), /条件Aの表示条件を適用.*条件Bの表示条件を適用/);
  }

  const updater = tab("git-manager&git=ahead&sort=latest&density=compact");
  second.save("条件C");
  updater.update("条件A");
  assert.deepEqual(stored(), [["条件A", "git-manager"], ["条件B", "design_db"], ["条件C", "design_db"]]);
  const reloaded = tab("reload");
  assert.match(reloaded.html(), /検索語: git-manager · 絞り込み: 未push.*並び順: 最近の活動順 · カード密度: コンパクト/);
  assert.match(reloaded.html(), /検索語: design_db · 絞り込み: 変更あり/);
  reloaded.apply("条件A");
  const updated = reloaded.html();
  assert.match(updated, /type="search" value="git-manager"/);
  assert.match(updated, /<option value="latest" selected="">最近の活動順<\/option>/);
  first.remove("条件A");
  assert.deepEqual(stored(), [["条件B", "design_db"], ["条件C", "design_db"]]);
  updater.update("条件A");
  assert.deepEqual(stored(), [["条件B", "design_db"], ["条件C", "design_db"]]);
  storageEvent();
  assert.doesNotMatch(second.html(), /条件Aの表示条件を適用/);

  data.set(SAVED_VIEWS_STORAGE_KEY, "{");
  second.save("条件D");
  assert.equal(data.get(SAVED_VIEWS_STORAGE_KEY), "{");
  assert.match(second.html(), /保存した表示条件の形式が正しくありません/);
  storageEvent();
  assert.match(first.html(), /保存した表示条件の形式が正しくありません/);
});

test("Home explains recent activity sorting only while it is selected", () => {
  const snapshot = { projectSummaries: [], projectsLoading: false, projectsError: null };
  const latest = home("?sort=latest")(snapshot);
  assert.match(latest, /aria-describedby="home-latest-sort-description"/);
  assert.match(latest, /id="home-latest-sort-description">コミット・agent報告・Git操作のうち最新の時刻順/);
  for (const query of ["", "?sort=name"]) {
    const html = home(query)(snapshot);
    assert.match(html, /<option value="latest">最近の活動順<\/option>/);
    assert.doesNotMatch(html, /home-latest-sort-description/);
  }
});

test("Home paginates ordered agent reports and moves focus on keyboard activation", () => {
  const clicks = new Map();
  const focused = [];
  const render = home("", undefined, {
    onElement(type, props) {
      if (type === "button") clicks.set(props.children, props.onClick);
      if (type === "button" && props.children === "次の10件を表示") {
        props.ref.current = { focus: () => focused.push(props.children) };
      }
      if (props.id === "agent-list") {
        props.ref.current = {
          querySelectorAll(selector) {
            assert.equal(selector, ".agent-task-entry");
            return props.children[0].map((row) => ({
              querySelector(selector) {
                assert.equal(selector, "a[href]");
                const link = row.props.children[0].props.children[1].props.children;
                return { focus: () => focused.push(link.props.children) };
              },
              scrollIntoView() {},
            }));
          },
        };
      }
    },
  });
  const branches = Array.from({ length: 17 }, (_, index) => `branch-${String(index + 1).padStart(2, "0")}`);
  const tasks = branches.map((branch) => ({ kind: "status", status: "implementing", branch, project_id: "/alpha" }));
  const snapshot = {
    projectSummaries: [{ ...project("/alpha", 0), agent_tasks: tasks.reverse() }],
    projectsLoading: false, projectsError: null,
  };
  const shownBranches = (html) => [...html.matchAll(/>(branch-\d+)<\/a>/g)].map(([, branch]) => branch);

  const initial = render(snapshot);
  assert.deepEqual(shownBranches(initial), branches.slice(0, 3));
  assert.doesNotMatch(initial, /上位3件に戻す/);
  clicks.get("次の10件を表示")({ detail: 0 });
  const expanded = render(snapshot);
  assert.deepEqual(shownBranches(expanded), branches.slice(0, 13));
  assert.match(expanded, /上位3件に戻す/);
  assert.deepEqual(focused, ["branch-04"]);
  clicks.get("次の10件を表示")({ detail: 1 });
  const all = render(snapshot);
  assert.deepEqual(shownBranches(all), branches);
  assert.doesNotMatch(all, /次の10件を表示/);
  assert.deepEqual(focused, ["branch-04"]);
  clicks.get("上位3件に戻す")({ detail: 0 });
  assert.deepEqual(shownBranches(render(snapshot)), branches.slice(0, 3));
  assert.deepEqual(focused, ["branch-04", "次の10件を表示"]);
});

test("Home names agent summary buttons with branch and project counts only when available", () => {
  const render = home();
  const loading = render({ projectSummaries: [], projectsLoading: true, projectsError: null });
  assert.match(loading, /aria-label="入力待ち ブランチ数未取得/);
  assert.match(loading, /aria-label="agent報告なし プロジェクト数未取得/);
  const html = render({
    projectSummaries: [
      { ...project("/alpha", 0), agent_priority_counts: { waiting_for_user: 2, blocked: 0, active: 0, review_required: 0, merge_ready: 0, completed: 0 } },
      project("/beta", 0),
    ],
    projectsLoading: false, projectsError: null,
  });
  assert.match(html, /aria-label="入力待ち 2ブランチ/);
  assert.match(html, /aria-label="agent報告なし 1プロジェクト/);
});

test("Home shows each branch report's own date in the top and expanded lists", () => {
  const clicks = new Map();
  const render = home("", (key, click) => clicks.set(key, click));
  const tasks = ["10", "09", "08", "07"].map((day) => ({
    kind: "status", status: "waiting_for_user", branch: "waiting-" + day, project_id: "/alpha",
    occurred_at: "2026-11-" + day + "T12:00:00Z",
  }));
  const latest = { ...tasks[0], status: "testing", branch: "latest", occurred_at: "2026-12-05T12:00:00Z" };
  const snapshot = {
    projectSummaries: [{
      ...project("/alpha", 0), agent_priority_counts: { waiting_for_user: 4, active: 1 },
      agent_tasks: [...tasks, latest],
    }],
    projectsLoading: false, projectsError: null,
  };
  const rows = (html) => [...html.matchAll(/class="agent-task-entry"[^>]*><div class="agent-task-row">.*?>(waiting-\d+)<\/a>.*?<\/div><small><time dateTime="([^"]+)">([^<]+)<\/time>/g)]
    .map(([, branch, dateTime, label]) => [branch, dateTime, label]);
  const expected = tasks.map(({ branch, occurred_at }) => [branch, occurred_at, new Date(occurred_at).toLocaleString("ja-JP")]);
  assert.deepEqual(rows(render(snapshot)), expected.slice(0, 3));
  clicks.get("waiting_for_user")();
  assert.deepEqual(rows(render(snapshot)), expected);
});

test("Home expands all active reports and keeps their original status labels", () => {
  const clicks = new Map();
  const render = home("", (key, click) => clicks.set(key, click));
  const tasks = [
    ["waiting_for_user", "waiting"], ["blocked", "blocked"], ["review_required", "review"],
    ["investigating", "investigate"], ["implementing", "implement"], ["testing", "test"], ["reviewing", "reviewing"],
  ].map(([status, branch]) => ({ kind: "status", status, branch, project_id: "/alpha" }));
  const snapshot = {
    projectSummaries: [{
      ...project("/alpha", 0),
      agent_priority_counts: { waiting_for_user: 1, blocked: 1, review_required: 1, active: 4 },
      agent_tasks: tasks,
    }],
    projectsLoading: false, projectsError: null,
  };
  const collapsed = render(snapshot);
  assert.match(collapsed, /aria-expanded="false"><strong>4<\/strong> 実行中/);
  assert.match(collapsed, /上位ブランチの作業状況/);
  clicks.get("active")();
  const expanded = render(snapshot);
  assert.match(expanded, /aria-expanded="true"><strong>4<\/strong> 実行中/);
  const list = expanded.match(/aria-label="実行中のブランチ">(.*?)<div class="project-card-event">/)[1];
  assert.equal([...list.matchAll(/class="agent-task-entry"/g)].length, 4);
  assert.match(list, /調査中.*>investigate<.*実装中.*>implement<.*テスト中.*>test<.*レビュー中.*>reviewing</);
  assert.doesNotMatch(list, /入力待ち|問題あり|レビュー待ち/);
  clicks.get("active")();
  assert.match(render(snapshot), /上位ブランチの作業状況/);
});

test("Home filters prunable worktrees independently of Git status failures", () => {
  const alpha = project("/alpha", 0);
  const html = home("?git=prunable")({
    projectSummaries: [{ ...alpha, git: { ...alpha.git, prunable: 3 } }, project("/beta", 19)],
    projectsLoading: false, projectsError: null,
  });
  assert.match(html, /aria-pressed="true">参照先なしworktreeあり<span class="filter-count">1<\/span>/);
  assert.match(html, /<article[^>]*aria-label="alpha"/);
  assert.doesNotMatch(html, /<article[^>]*aria-label="beta"/);
});

test("Home counts dormant projects within the current search and Git filter", () => {
  const dormant = (id, behind) => {
    const item = project(id, 0);
    return {
      ...item,
      git: { ...item.git, dirty: 0, behind },
      latest_event: { date: "2020-01-01T00:00:00Z" },
      agent_tasks: null,
      agent_counts: { running: null, waiting_for_user: null, problem: null, reviewing: null, integratable: null },
      agent_priority_counts: { waiting_for_user: null, blocked: null, active: null, review_required: null, merge_ready: null, completed: null },
    };
  };
  const snapshot = {
    projectSummaries: [
      dormant("/alpha-dormant", 1),
      { ...project("/alpha-active", 0), git: { dirty: 1, conflict: 0, ahead: 0, behind: 1 } },
      dormant("/alpha-no-behind", 0),
      dormant("/beta-dormant", 1),
    ],
    projectsLoading: false, projectsError: null,
  };
  const shown = home("?q=alpha&git=behind")(snapshot);
  const hidden = home("?q=alpha&git=behind&hideDormant=1")(snapshot);
  assert.match(shown, /休眠プロジェクトを隠す<span class="filter-count">1件<\/span>/);
  assert.match(shown, /未pull<span class="filter-count">2<\/span>/);
  assert.match(shown, /2 \/ 4 プロジェクトを表示中/);
  assert.match(hidden, /休眠プロジェクトを隠す<span class="filter-count">1件を非表示<\/span>/);
  assert.match(hidden, /未pull<span class="filter-count">1<\/span>/);
  assert.match(hidden, /1 \/ 4 プロジェクトを表示中/);
  assert.match(hidden, /<article[^>]*aria-label="alpha-active"/);
});

test("Home links the largest default-branch difference to the selected work lane", () => {
  const html = home("?q=design_db&git=dirty")({
    projectSummaries: [{ ...project("/design_db", 0), largest_difference_lane: "feature" }],
    projectsLoading: false, projectsError: null,
  });
  assert.match(html, /<dt>チェックアウト中で既定との差が最大（ahead \+ behind）<\/dt><dd><a href="\/project\?path=%2Fdesign_db&amp;tab=lanes&amp;range=current&amp;lane=branch%3Afeature&amp;home=q%3Ddesign_db%26git%3Ddirty">feature<\/a><\/dd>/);
});

test("Git status failure details follow common_dir and remove recovered paths", () => {
  const render = home();
  const projects = [project("/alpha", 2), project("/beta", 1)];
  let repos = new Map([
    ["/alpha", { common_dir: "/alpha", path: "/alpha", error: "権限エラー" }],
    ["/worktrees/alpha", { common_dir: "/alpha", path: "/worktrees/alpha", error: "Gitエラー" }],
    ["/worktrees/beta", { common_dir: "/beta", path: "/worktrees/beta", error: "別プロジェクトのエラー" }],
  ]);
  const cards = () => [...render({ projectSummaries: projects, projectsLoading: false, projectsError: null, repos }).matchAll(/<article.*?<\/article>/g)].map(([card]) => card);
  const alphaCard = () => cards().find((card) => card.includes('aria-label="alpha"'));
  assert.match(alphaCard(), /<summary>.*取得失敗 2件.*<\/summary>.*ライブ明細 2件.*<code>\/alpha<\/code>.*権限エラー.*<code>\/worktrees\/alpha<\/code>.*Gitエラー/);
  assert.doesNotMatch(alphaCard(), /別プロジェクトのエラー/);
  repos = new Map(repos).set("/worktrees/alpha", { ...repos.get("/worktrees/alpha"), error: null });
  assert.match(alphaCard(), /取得失敗 2件.*ライブ明細 1件/);
  assert.doesNotMatch(alphaCard(), /\/worktrees\/alpha|Gitエラー/);
});

test("Home distinguishes failed initial, successful empty, and previous project counts", () => {
  const render = home();
  const empty = { projectSummaries: [], projectsLoading: false };
  const failed = { ...empty, projectsError: "HTTP 503" };

  const initialFailure = render(failed);
  assert.match(initialFailure, /class="project-total">取得失敗.*Git件数の取得失敗.*プロジェクト一覧の取得失敗/);
  assert.doesNotMatch(initialFailure, /ローカルブランチ 0件|0 作業ディレクトリ|登録されたプロジェクトはありません/);

  const successfulEmpty = render({ ...empty, projectsError: null });
  assert.match(successfulEmpty, /class="project-total">0<.*ローカルブランチ 0件.*0 作業ディレクトリ.*登録されたプロジェクトはありません/);
  assert.match(render(failed), /class="project-total">前回取得 · 0<.*前回取得 · ローカルブランチ 0件/);

  const cached = home()({ ...failed, projectsCachedAt: Date.now(), projectSummaries: [project("/alpha", 0)] });
  assert.match(cached, /class="project-total">前回取得 · 1<.*前回取得 · ローカルブランチ 3件.*1 作業ディレクトリ.*前回取得した一覧を表示しています/);
  assert.match(cached, /class="project-lane-count">ローカルブランチ 3件</);

  const unknown = render({ ...empty, projectsError: null, projectSummaries: [{ ...project("/alpha", 0), lane_count: null }] });
  assert.match(unknown, /class="toolbar-note">ローカルブランチ数 未取得/);
  assert.match(unknown, /class="project-lane-count">ローカルブランチ数 未取得/);
});

test("Home lists observed operations per worktree and links to the current lane", () => {
  const render = home("?q=main");
  const snapshot = { projectSummaries: [], projectsLoading: false, projectsError: null };
  const repos = new Map([
    ["/projects/git-manager", { path: "/projects/git-manager", common_dir: "/projects/git-manager", branch: "main", operations: [{ kind: "cherry-pick" }, { kind: "merge" }] }],
    ["/worktrees/beta", { path: "/worktrees/beta", common_dir: "/projects/beta", branch: "main", operations: [{ kind: "merge" }] }],
    ["/worktrees/alpha detached", { path: "/worktrees/alpha detached", common_dir: "/projects/git-manager", branch: "(detached)", detached: true, operations: [{ kind: "rebase" }] }],
    ["/unknown", { path: "/unknown", common_dir: "/unknown", operations: null }],
    ["/pending", { path: "/pending", common_dir: "/pending" }],
  ]);
  const section = (rows) => render({ ...snapshot, repos: rows }).match(/<section aria-labelledby="home-git-operations-title">.*?<\/section>/)?.[0];
  const items = (rows) => [...section(rows).matchAll(/<li[^>]*><a [^>]*href="([^"]+)">([^<]+)<\/a><\/li>/g)].map(([, href, label]) => {
    const url = new URL(href.replaceAll("&amp;", "&"), "http://localhost");
    const { path, lane, tab, range, invalidParams } = parseProjectUrl(url.search);
    assert.equal(url.pathname, "/project");
    assert.equal(tab, "lanes");
    assert.equal(range, "current");
    assert.deepEqual(invalidParams, []);
    assert.equal(url.searchParams.get("home"), "q=main");
    return { label, path, lane };
  });
  assert.deepEqual(items(repos), [
    { label: "git-manager / main · cherry-pick、merge", path: "/projects/git-manager", lane: "branch:main" },
    { label: "beta / main · merge", path: "/worktrees/beta", lane: "branch:main" },
    { label: "git-manager / detached HEAD · rebase", path: "/worktrees/alpha detached", lane: "worktree:/worktrees/alpha detached" },
  ]);
  assert.doesNotMatch(section(repos), /home-git-operation-path/);
  snapshot.projectSummaries = [
    { ...project("/projects/git-manager", 0), name: "git-manager" },
    { ...project("/other/git-manager", 0), name: "git-manager" },
    { ...project("/projects/beta", 0), name: "beta" },
  ];
  const withDuplicates = section(repos);
  assert.match(withDuplicates, /git-manager \/ main · cherry-pick、merge<\/a> · <code class="home-git-operation-path">\/projects\/git-manager<\/code>/);
  assert.match(withDuplicates, /git-manager \/ detached HEAD · rebase<\/a> · <code class="home-git-operation-path">\/projects\/git-manager<\/code>/);
  assert.match(withDuplicates, /beta \/ main · merge<\/a><\/li>/);
  const updated = new Map(repos);
  for (const [path, repo] of repos) {
    if (repo.operations?.length) updated.set(path, { ...repo, operations: [] });
  }
  assert.equal(section(updated), undefined);
});
