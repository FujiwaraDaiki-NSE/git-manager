import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as blameTools from "../app/blame-investigation-tools.mjs";
import * as comparisonTools from "../app/commit-compare-tools.mjs";
import * as fileHistoryTools from "../app/file-history-investigation-tools.mjs";
import * as repositoryFilesTools from "../app/repository-files-tools.mjs";

const source = new URL("../app/blame-explorer.tsx", import.meta.url);
const require = createRequire(source);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8") + "\nexport { BlameIntroduction, BlameOriginalSource };", {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
});

async function renderLoadedDialog(name, props, response) {
  let state;
  const requests = [];
  const cleanups = [];
  const hooks = {
    useState(initial) { return [state ?? initial, (value) => { state = value; }]; },
    useRef(current) { return { current }; },
    useEffect(effect) { cleanups.push(effect()); },
  };
  const modules = {
    react: hooks,
    "./blame-investigation-tools.mjs": blameTools,
    "./commit-compare-tools.mjs": comparisonTools,
    "./file-history-investigation-tools.mjs": fileHistoryTools,
    "./repository-files-tools.mjs": repositoryFilesTools,
    "./copy-button": { default: ({ value, label }) => createElement("button", { "data-copy": value }, label) },
    "./patch-view": { default: () => null },
  };
  const requireModule = (id) => modules[id] ?? (id.startsWith("./") ? {} : require(id));
  const exports = {};
  const fetch = async (url) => {
    requests.push(new URL(url, "http://localhost"));
    return Response.json(response);
  };
  new Function("require", "exports", "fetch", outputText)(requireModule, exports, fetch);
  exports[name](props);
  await new Promise(setImmediate);
  hooks.useEffect = () => {};
  const html = renderToStaticMarkup(exports[name](props));
  for (const cleanup of cleanups) cleanup?.();
  assert.equal(requests.length, 1);
  return { html, request: requests[0] };
}

test("omitted introduction diff offers a copy command scoped to the two blame paths and commits", async () => {
  const props = { path: "/my repo", target: {
    previous: { commit: "previous", path: "old name.ts" },
    line: { commit: "current", path: "new name.ts", final_line: 29 },
  } };
  const comparison = { mode: "direct", comparison_base: "previous", target: "current", patch: "", patch_truncated: true };
  const { html } = await renderLoadedDialog("BlameIntroduction", props, comparison);
  assert.match(html, /差分の一部が省略.*対象ファイルの差分コマンドをコピー/);
  assert.match(html, /git -C &#x27;\/my repo&#x27;.*--literal-pathspecs.*&#x27;previous&#x27; &#x27;current&#x27; -- &#x27;old name\.ts&#x27; &#x27;new name\.ts&#x27;/);
  const complete = await renderLoadedDialog("BlameIntroduction", props, { ...comparison, patch_truncated: false });
  assert.doesNotMatch(complete.html, /対象ファイルの差分コマンドをコピー/);
});

test("blame original source requests only the pinned text and highlights the original line", async () => {
  const props = { path: "/my repo", target: { commit: "pinned", path: "old + 文.ts", lineNumber: 2 } };
  const blob = { pinned_hash: "pinned", path: "old + 文.ts", text: "before\n<target>\nafter\n", truncated: false };
  const { request, html } = await renderLoadedDialog("BlameOriginalSource", props, blob);
  assert.equal(request.pathname, "/api/repo/file-text");
  assert.deepEqual(Object.fromEntries(request.searchParams), { path: "/my repo", revision: "pinned", file: "old + 文.ts" });
  assert.match(html, /1行目.*before.*aria-current="true".*2行目.*&lt;target&gt;.*3行目.*after/);
  const mismatch = await renderLoadedDialog("BlameOriginalSource", props, { ...blob, pinned_hash: "other" });
  assert.match(mismatch.html, /原文のコミットまたはパスが一致しません/);
});
