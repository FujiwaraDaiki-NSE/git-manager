import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { worktreeCommand } from "../app/next-command-tools.mjs";

test("選択確定は待機中の取得だけを早め、取得中・取得済みの詳細を維持する", async () => {
  const source = readFileSync(new URL("../app/repo-detail.tsx", import.meta.url), "utf8");
  const component = source.slice(source.indexOf("export function CommitPane("), source.indexOf("function BranchRow("));
  const delayConstant = source.match(/^const COMMIT_ARROW_DELAY_MS = .*;$/m)[0];
  const compiled = ts.transpileModule(`${delayConstant}\n${component}`, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const requests = [];
  const state = new Map();
  const effects = new Map();
  const timers = new Map();
  let now = 0;
  let cursor = 0;
  const dependencies = {
    useId: () => "commit-pane",
    window: {
      setTimeout(load, delay) {
        const timer = Symbol();
        timers.set(timer, { load, due: now + delay });
        return timer;
      },
      clearTimeout(timer) {
        timers.delete(timer);
      },
    },
    useState(initial) {
      const slot = cursor++;
      if (!state.has(slot)) state.set(slot, initial);
      return [state.get(slot), (value) => state.set(slot, value)];
    },
    useRef(initial) {
      const slot = cursor++;
      if (!state.has(slot)) state.set(slot, { current: initial });
      return state.get(slot);
    },
    useEffect(effect, deps) {
      const slot = cursor++;
      const previous = effects.get(slot);
      if (previous?.deps.every((value, index) => value === deps[index])) return;
      previous?.cleanup?.();
      effects.set(slot, { deps, cleanup: effect() });
    },
    getJson(url, signal) {
      return new Promise((resolve) => requests.push({ url, signal, resolve }));
    },
    apiQuery: (path, query) => new URLSearchParams({ path, ...query }),
    worktreeCommand,
    CommitFiles: ({ fileHistoryContext }) =>
      `${fileHistoryContext.repoPath} @ ${fileHistoryContext.hash}`,
    PatchView: () => null,
  };
  const exports = {};
  new Function("require", "exports", ...Object.keys(dependencies), compiled.outputText)(
    createRequire(import.meta.url), exports, ...Object.values(dependencies),
  );
  const repoPath = "/tmp/team's repo";
  let copied;
  const advance = (ms) => {
    now += ms;
    for (const [timer, { load, due }] of timers) {
      if (due > now) continue;
      timers.delete(timer);
      load();
    }
  };
  const render = (hash, fromArrow) => {
    cursor = 0;
    return exports.CommitPane({ repoPath, hash, fromArrow, onCopy: (value) => { copied = value; } });
  };
  render("0000", true);
  advance(100);
  render("aaaa", true);
  advance(149);
  assert.equal(requests.length, 0);
  advance(1);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0].url, "http://localhost").searchParams.get("hash"), "aaaa");
  render("aaaa", false);
  assert.equal(requests[0].signal.aborted, false);
  assert.equal(requests.length, 1);
  render("bbbb", true);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests.length, 1);
  render("bbbb", false);
  assert.equal(requests.length, 2);
  advance(150);
  assert.equal(requests.length, 2);
  assert.equal(new URL(requests[1].url, "http://localhost").searchParams.get("hash"), "bbbb");

  render("cccc", true);
  advance(150);
  assert.equal(requests.length, 3);
  const hash = "c".repeat(40);
  const payload = {
    hash, subject: "Selected subject", author: "Author", author_date: "2026-10-16T17:39:13+09:00",
    date: "2026-10-16T17:39:36+09:00", command: "git -c core.quotepath=false show cccc",
    parents: [], files: [],
  };
  requests[2].resolve(payload);
  requests[0].resolve({ ...payload, subject: "Previous subject" });
  await Promise.resolve();
  const beforeConfirmation = renderToStaticMarkup(render("cccc", true));
  const pane = render("cccc", false);
  const html = renderToStaticMarkup(pane);
  assert.equal(requests[2].signal.aborted, false);
  assert.equal(requests.length, 3);
  assert.equal(html, beforeConfirmation);
  assert.match(html, /Selected subject/);
  assert.doesNotMatch(html, /Previous subject/);
  assert.ok(html.includes(`作成日時 <time dateTime="${payload.author_date}">`));
  assert.ok(html.includes(`コミット日時 <time dateTime="${payload.date}">`));
  assert.ok(html.includes(`/tmp/team&#x27;s repo @ ${hash}`));
  pane.props.children[0].props.children[1].props.onClick();
  assert.equal(copied, "git -C '/tmp/team'\\''s repo' -c core.quotepath=false show cccc");
});
