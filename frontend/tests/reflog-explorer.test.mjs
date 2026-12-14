import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import React from "react";
import ts from "typescript";
import * as reflogTools from "../app/reflog-explorer-tools.mjs";
import * as reflogInvestigation from "../app/reflog-investigation-tools.mjs";

const source = new URL("../app/reflog-explorer.tsx", import.meta.url);
const require = createRequire(source);
const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
});
const path = "/repos/gitdash";
const hash = "a".repeat(40);
const records = [
  { hash, selector: "HEAD@{0}", message: "checkout: moving from main to topic", actor: null, date: "2026-10-06T12:00:00Z" },
  { hash, selector: "HEAD@{1}", message: "commit: update", actor: null, date: "2026-10-06T11:00:00Z" },
  { hash: "b".repeat(40), selector: "HEAD@{2}", message: "commit: initial", actor: null, date: null },
];
const availableInventory = { available: true, unavailable_reason: null, records };

function find(node, predicate) {
  if (!React.isValidElement(node)) return undefined;
  if (predicate(node)) return node;
  return React.Children.toArray(node.props.children).map((child) => find(child, predicate)).find(Boolean);
}

function explorer(inventory) {
  const state = [];
  const requests = [];
  let cursor = 0;
  const dependencies = {
    react: {
      useId: () => "ref-error",
      useState(initial) {
        const index = cursor++;
        if (!(index in state)) state[index] = initial;
        return [state[index], (value) => { state[index] = typeof value === "function" ? value(state[index]) : value; }];
      },
      useRef(current) {
        const index = cursor++;
        if (!(index in state)) state[index] = { current };
        return state[index];
      },
      useEffect() {},
      useCallback: (callback) => callback,
      useMemo: (compute) => compute(),
    },
    "./commit-files": { default: () => null },
    "./commit-containment": { default: () => null },
    "./copy-button": { default: () => null },
    "./patch-view": { default: () => null },
    "./reflog-explorer.css": {},
    "./reflog-explorer-tools.mjs": reflogTools,
    "./reflog-investigation-tools.mjs": reflogInvestigation,
  };
  const exports = {};
  new Function("require", "exports", "fetch", outputText)((id) => dependencies[id] ?? require(id), exports, async (url) => {
    const request = new URL(url, "http://localhost");
    requests.push(request);
    return { ok: true, json: async () => ({ ref: request.searchParams.get("ref"), truncated: false, ...inventory }) };
  });
  const get = (predicate) => {
    cursor = 0;
    return find(exports.default({ path }), predicate);
  };
  const input = () => get((node) => node.props["aria-label"] === "reflogを調べるref").props;
  const button = (label) => get((node) => node.type === "button" && node.props.children === label).props;
  return { get, input, button, requests };
}

test("参照がない場合と移動履歴がない場合で空状態を出し分ける", async () => {
  for (const [reason, message] of [
    ["ref_missing", "この参照は存在しません。"],
    ["reflog_missing", "参照はありますが移動履歴は保存されていません。"],
  ]) {
    const { get, input, button } = explorer({ available: false, unavailable_reason: reason, records: [] });
    input().onChange({ target: { value: "refs/heads/topic" } });
    button("このrefを調査").onClick();
    await setImmediate();
    assert.equal(get((node) => node.props.className === "reflog-explorer-empty").props.children, message);
  }
});

test("同じコミットの操作を切り替えても詳細欄を維持し、操作ごとの表示は更新する", async () => {
  const { get, input, button } = explorer(availableInventory);
  input().onChange({ target: { value: "HEAD" } });
  button("このrefを調査").onClick();
  await setImmediate();

  const detail = () => get((node) => node.props["aria-labelledby"] === "reflog-explorer-operation-title");
  const pane = () => get((node) => node.type.name === "CommitDetailPane");
  button("操作を表示").onClick();
  const firstPane = pane();
  assert.deepEqual(firstPane.props, { path, hash });
  assert.equal(get((node) => node.props.initialRevision === records[1].hash).props.path, path);
  assert.ok(find(detail(), (node) => node.props.children === records[0].message));
  assert.ok(find(detail(), (node) => node.props.children === new Date(records[0].date).toLocaleString("ja-JP")));

  button("次の操作 →").onClick();
  assert.equal(pane().type, firstPane.type);
  assert.equal(pane().key, firstPane.key);
  assert.ok(find(detail(), (node) => node.props.children === records[1].message));
  assert.ok(find(detail(), (node) => node.props.children === new Date(records[1].date).toLocaleString("ja-JP")));
  assert.equal(get((node) => node.props.initialRevision === records[2].hash).props.path, path);

  button("次の操作 →").onClick();
  assert.notEqual(pane().key, firstPane.key);
  assert.equal(pane().props.hash, records[2].hash);
});

test("同じ日時の操作を切り替えると各行のselectorと完全SHAを表示する", async () => {
  const sameSecond = [records[0], { ...records[2], selector: "HEAD@{1}", date: records[0].date }];
  const { get, input, button } = explorer({ ...availableInventory, records: sameSecond });
  input().onChange({ target: { value: "HEAD" } });
  button("このrefを調査").onClick();
  await setImmediate();

  const detail = () => get((node) => node.props["aria-labelledby"] === "reflog-explorer-operation-title");
  button("操作を表示").onClick();
  for (const [index, { selector, hash }] of sameSecond.entries()) {
    if (index > 0) button("次の操作 →").onClick();
    assert.ok(find(detail(), (node) => node.type === "code" && node.props.children === selector));
    assert.equal(get((node) => node.type.name === "CommitDetailPane").props.hash, hash);
  }
});

test("無効なrefには修正方法を関連付け、有効なEnter操作で入力どおりに取得する", async () => {
  const { get, input, button, requests } = explorer(availableInventory);
  const enter = (isComposing = false) => input().onKeyDown({
    key: "Enter", nativeEvent: { isComposing }, preventDefault() {},
  });
  input().onChange({ target: { value: "main" } });
  assert.equal(input()["aria-invalid"], true);
  assert.equal(button("このrefを調査").disabled, true);
  const descriptionId = input()["aria-describedby"];
  assert.ok(descriptionId);
  assert.match(get((node) => node.props.id === descriptionId).props.children, /refs\/heads\/main/);
  enter();
  assert.equal(requests.length, 0);

  input().onChange({ target: { value: "refs/heads/main" } });
  assert.equal(input()["aria-invalid"], false);
  assert.equal(input()["aria-describedby"], undefined);
  enter(true);
  assert.equal(requests.length, 0);
  enter();
  enter();
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname, "/api/repo/reflog");
  assert.equal(requests[0].searchParams.get("ref"), "refs/heads/main");

  input().onChange({ target: { value: "HEAD" } });
  enter();
  await setImmediate();
  assert.deepEqual(requests.map((request) => request.searchParams.get("ref")), ["refs/heads/main", "HEAD"]);
});
