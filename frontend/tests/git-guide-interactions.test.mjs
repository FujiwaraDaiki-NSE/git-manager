import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as guideData from "../app/git-guide-data.mjs";

const require = createRequire(import.meta.url);
const key = guideData.GUIDE_FAVORITES_STORAGE_KEY;
const source = readFileSync(new URL("../app/git-guide.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const linkedPath = "/repos/git-manager.worktree/codex/agent-timeline";
const CopyButton = () => null;

function mountGuide(path, localStorage, clipboard) {
  const hooks = [];
  const effects = [];
  const downloads = [];
  const worktrees = [{ path, branch: "main" }, { path: linkedPath, branch: "codex/agent-timeline" }];
  let index = 0;
  let storageListener;
  const react = {
    useState(initial) {
      const slot = index++;
      if (!(slot in hooks)) hooks[slot] = typeof initial === "function" ? initial() : initial;
      return [hooks[slot], (next) => { hooks[slot] = typeof next === "function" ? next(hooks[slot]) : next; }];
    },
    useRef(current) { return hooks[index++] ??= { current }; },
    useMemo(calculate) { return calculate(); },
    useEffect(callback, deps) {
      const slot = index++;
      const previous = hooks[slot];
      if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return;
      effects.push(() => {
        previous?.cleanup?.();
        hooks[slot] = { deps, cleanup: callback() };
      });
    },
  };
  const exports = {};
  runInNewContext(outputText, {
    exports,
    require(name) {
      if (name === "react") return react;
      if (name === "./git-guide-data.mjs") return guideData;
      if (name === "./copy-button") return { default: CopyButton };
      if (name === "./git-guide.css") return {};
      return require(name);
    },
    window: { localStorage, addEventListener: (_, listener) => { storageListener = listener; }, setTimeout },
    navigator: { clipboard },
    Blob,
    URL,
    document: {
      body: { appendChild() {} },
      createElement: () => ({ click() { downloads.push(fetch(this.href).then((response) => response.text())); }, remove() {} }),
    },
  });
  function render() {
    index = 0;
    const tree = exports.default({ path, worktrees });
    effects.splice(0).forEach((effect) => effect());
    return tree;
  }
  render();
  return {
    downloads,
    find(predicate) {
      function search(node) {
        if (Array.isArray(node)) return node.map(search).find(Boolean);
        if (!node?.props) return undefined;
        return predicate(node) ? node : search(node.props.children);
      }
      const element = search(render());
      assert.ok(element, "expected guide control to render");
      return element.props;
    },
    storageEvent: (eventKey = key) => storageListener({ key: eventKey, storageArea: localStorage }),
  };
}

const clipboard = { writeText: async () => {} };
const button = (guide, label) => guide.find(({ type, props }) => type === "button" && props.children === label);
const star = (guide, title) => guide.find(({ type, props }) => type === "button" && props["aria-label"]?.startsWith(title));

test("favorite changes preserve other tabs' saved stars before the storage event arrives", () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, value),
  };
  const a = mountGuide("/repos/git-manager", storage, clipboard);
  const b = mountGuide("/repos/design_db", storage, clipboard);
  assert.equal(values.has(key), false);
  star(a, "変更の全体像").onClick();
  star(b, "未ステージの差分").onClick();
  assert.deepEqual(JSON.parse(values.get(key)), ["status", "unstaged"]);
  a.storageEvent();
  assert.equal(star(a, "未ステージの差分")["aria-pressed"], true);
  star(a, "変更の全体像").onClick();
  b.storageEvent();
  assert.equal(star(b, "変更の全体像")["aria-pressed"], false);
  assert.deepEqual(JSON.parse(values.get(key)), ["unstaged"]);
});

test("checkboxes are named by their command purpose and select the corresponding command", () => {
  const path = "/repos/git-manager";
  const writes = [];
  const guide = mountGuide(path, { getItem: () => null }, { writeText: async (text) => { writes.push(text); } });
  const names = new Set(guideData.gitGuide.map((item) => `${item.title}を選択`));
  assert.equal(names.size, guideData.gitGuide.length);
  for (const name of names) {
    const checkbox = guide.find(({ type, props }) => type === "input" && props.type === "checkbox" && props["aria-label"] === name);
    if (name === "次のコミットに含まれる差分を選択") checkbox.onChange({ target: { checked: true } });
  }
  button(guide, "選択したコマンドをコピー").onClick();
  assert.deepEqual(writes, [`git -C '${path}' diff --cached --`]);
});

test("changing the worktree updates the displayed command and every output", async () => {
  const path = "/repos/git-manager";
  const writes = [];
  const guide = mountGuide(path, { getItem: () => null }, { writeText: async (text) => { writes.push(text); } });
  const selector = guide.find(({ type, props }) => type === "select" && props.value === path);
  assert.equal(guide.find(({ type, props }) => type === "option" && props.value === linkedPath).children, "codex/agent-timeline");
  const singleCopy = () => guide.find(({ type, props }) => type === CopyButton && props.label === "変更の全体像のコマンドをコピー");
  assert.equal(singleCopy().value, `git -C '${path}' status --short --branch`);
  guide.find(({ type, props }) => type === "input" && props["aria-label"] === "変更の全体像を選択")
    .onChange({ target: { checked: true } });

  selector.onChange({ target: { value: linkedPath } });
  const command = `git -C '${linkedPath}' status --short --branch`;
  guide.find(({ type, props }) => type === "code" && props.children === command);
  assert.equal(singleCopy().value, command);
  await button(guide, "選択したコマンドをコピー").onClick();
  assert.deepEqual(writes, [command]);
  button(guide, "選択したコマンドをMarkdownでダウンロード").onClick();
  const [markdown] = await Promise.all(guide.downloads);
  assert.ok(markdown.includes(command));
});

test("a pending copy cannot report success for a changed selection", async () => {
  const writes = [];
  const guide = mountGuide("/repos/git-manager", { getItem: () => null }, {
    writeText: (text) => new Promise((resolve) => writes.push({ text, resolve })),
  });
  guide.find(({ type, props }) => type === "input" && props.type === "checkbox").onChange({ target: { checked: true } });
  const copy = "選択したコマンドをコピー";
  button(guide, copy).onClick();
  button(guide, "表示中をすべて選択").onClick();
  button(guide, copy);
  assert.equal(writes[0].text.split("\n").length, 1);
  writes[0].resolve();
  await setImmediate();
  assert.equal(button(guide, copy).disabled, false);
  button(guide, copy).onClick();
  assert.equal(writes[1].text.split("\n").length, guideData.gitGuide.length);
  writes[1].resolve();
  await setImmediate();
  button(guide, `${copy}しました`);
});

test("the copy preview keeps hidden selections and shows the exact clipboard text", async () => {
  const path = "/repos/git-manager";
  const writes = [];
  const guide = mountGuide(path, { getItem: () => null }, { writeText: async (text) => { writes.push(text); } });
  for (const title of ["一時退避した変更", "変更の全体像"]) {
    guide.find(({ type, props }) => type === "input" && props["aria-label"] === `${title}を選択`)
      .onChange({ target: { checked: true } });
  }
  guide.find(({ type, props }) => type === "input" && props.type === "search")
    .onChange({ target: { value: "stash" } });
  assert.throws(() => guide.find(({ props }) => props["aria-label"] === "変更の全体像を選択"));
  const preview = guide.find(({ type, props }) => type === "details" && props.className === "command-guide-selection-preview");
  const text = preview.children[1].props.children.props.children;
  assert.equal(text, `git -C '${path}' status --short --branch\ngit -C '${path}' stash list`);
  await button(guide, "選択したコマンドをコピー").onClick();
  assert.deepEqual(writes, [text]);
});

test("read and write failures have distinct guidance and reset only the guide favorites", () => {
  for (const issue of ["read", "write"]) {
    const values = new Map([[key, issue === "read" ? "invalid JSON" : '["status"]'], ["other", "saved"]]);
    const storage = {
      getItem: (key) => values.has(key) ? values.get(key) : null,
      setItem: () => { throw new Error("write failed"); },
      removeItem: (key) => values.delete(key),
    };
    const guide = mountGuide("/repos/git-manager", storage, clipboard);
    star(guide, "未ステージの差分").onClick();
    if (issue === "write") {
      values.set(key, "[]");
      guide.storageEvent();
    }
    assert.equal(star(guide, "未ステージの差分")["aria-pressed"], true);
    const alert = guide.find(({ props }) => props.role === "alert");
    assert.match(alert.children[0].props.children.join(""), issue === "read" ? /読み込めません/ : /保存できません/);
    button(guide, "ガイドのお気に入りを初期化").onClick();
    assert.deepEqual([...values], [["other", "saved"]]);
    assert.equal(star(guide, "未ステージの差分")["aria-pressed"], false);
    assert.equal(star(guide, "変更の全体像")["aria-pressed"], false);
  }
});
