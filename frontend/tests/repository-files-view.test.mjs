import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import * as fileTools from "../app/repository-files-tools.mjs";
import * as inventoryTools from "../app/repository-inventory-tools.mjs";

const source = new URL("../app/repository-files.tsx", import.meta.url);
const require = createRequire(source);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
});
const pinned_hash = "a".repeat(40);

function mount(entries) {
  const slots = [];
  const requests = [];
  const effects = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value) => { slots[index] = value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useMemo(factory, dependencies) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
        slots[index] = { value: factory(), dependencies };
      }
      return slots[index].value;
    },
    useCallback(callback, dependencies) {
      return hooks.useMemo(() => callback, dependencies);
    },
    useEffect(effect, dependencies) {
      hooks.useMemo(() => effects.push(effect), dependencies);
    },
  };
  const modules = {
    react: hooks,
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "./repository-files-tools.mjs": fileTools,
    "./repository-inventory-tools.mjs": inventoryTools,
  };
  const exports = {};
  const fetch = (url) => new Promise((resolve) => requests.push({ url: new URL(url, "http://localhost"), resolve }));
  new Function("require", "exports", "fetch", outputText)(
    (id) => modules[id] ?? (id.startsWith("./") ? { default: () => null } : require(id)), exports, fetch,
  );

  function render() {
    cursor = 0;
    const tree = exports.default({ path: "/repo", remote: null });
    for (const effect of effects.splice(0)) effect();
    return tree;
  }

  async function respond(body, status = 200) {
    requests.at(-1).resolve(Response.json(body, { status }));
    await new Promise(setImmediate);
    return render();
  }

  async function loadInventory() {
    render();
    find(render(), (node) => node.props["aria-label"] === "revision").props.onChange({ target: { value: "HEAD" } });
    button(render(), "版のファイルを取得").props.onClick();
    return respond({ revision: "HEAD", pinned_hash, entries, truncated: false, limit: 10000 });
  }

  return { render, respond, loadInventory, requests };
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree?.props) return [];
  return [tree, ...nodes(tree.props.children)];
}

function find(tree, predicate) {
  const result = nodes(tree).find(predicate);
  assert.ok(result, "対象の要素が表示されている");
  return result;
}

function button(tree, label) {
  return find(tree, (node) => node.type === "button" && node.props.children === label);
}

function fileEntry(path) {
  return { path, type: "blob", mode: "100644", hash: "b".repeat(40) };
}

test("50行でページ移動し、全件のコピーデータを維持し、検索と並び順の変更で先頭へ戻る", async () => {
  const entries = Array.from({ length: 51 }, (_, i) => fileEntry(`file-${String(i).padStart(2, "0")}.py`));
  const { render, loadInventory, requests } = mount(entries);
  const paths = (tree) => nodes(tree).filter((node) => node.props.className === "repository-files-path").map((node) => node.props.children.props.children);
  const first = await loadInventory();
  assert.deepEqual(paths(first), entries.slice(0, 50).map(({ path }) => path));

  button(first, "次のページ").props.onClick();
  const second = render();
  assert.deepEqual(paths(second), [entries[50].path]);
  assert.equal(button(second, "次のページ").props.disabled, true);
  const copy = find(second, (node) => node.props.label?.startsWith("表示パスをコピー（51件"));
  assert.deepEqual(copy.props.value.split("\n").map((line) => JSON.parse(line)), entries.map(({ path }) => path));

  find(second, (node) => node.props["aria-label"] === "版のファイルの並び順").props.onChange({ target: { value: "path-desc" } });
  const sorted = render();
  assert.deepEqual(paths(sorted), entries.toReversed().slice(0, 50).map(({ path }) => path));
  button(sorted, "次のページ").props.onClick();
  find(render(), (node) => node.props.type === "search").props.onChange({ target: { value: ".py" } });
  assert.deepEqual(paths(render()), paths(sorted));
  assert.equal(requests.length, 1);
});

test("一覧のページをまたぐ前後移動を取得中と失敗後も操作できる", async () => {
  const entries = Array.from({ length: 52 }, (_, i) => fileEntry(`file-${String(i).padStart(2, "0")}.py`));
  const { render, respond, loadInventory, requests } = mount(entries);
  const tree = await loadInventory();
  const visibleFileButtons = nodes(tree).filter((node) => node.type === "button" && node.props.children === "表示");
  visibleFileButtons.at(-1).props.onClick();
  const ready = await respond({
    ...entries[49], pinned_hash, revision: "HEAD", kind: "blob", size: 0, binary: false,
    text: "", content_base64: "", truncated: false, downloadable: true, download_limit: 1000,
  });

  button(ready, "次のファイル").props.onClick();
  const loading = render();
  assert.equal(button(loading, "次のファイル").props["aria-disabled"], false);
  assert.deepEqual(find(loading, (node) => node.props.className === "repository-files-status").props.children, [entries[50].path, " を取得中…"]);
  const failed = await respond({ detail: "取得失敗" }, 500);
  find(failed, (node) => node.props.id === "repository-files-file-error");
  button(failed, "次のファイル").props.onClick();
  assert.equal(button(render(), "次のファイル").props["aria-disabled"], true);
  assert.deepEqual(requests.slice(1).map(({ url }) => url.searchParams.get("file")), entries.slice(49).map(({ path }) => path));
});
