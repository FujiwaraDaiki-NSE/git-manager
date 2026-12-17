import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { clampPaneWidth } from "../app/ui-preference-tools.mjs";

test("workspace reorders one keyed timeline at 900px and keeps it mounted when collapsed", () => {
  const source = new URL("../app/workspace-shell.tsx", import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const require = createRequire(source);
  const exports = {};
  const state = [];
  const effects = [];
  let nextState;
  let width = 900;
  let mediaChanged;
  let layoutResized;
  let modalOpen = false;
  let domChanged;
  const body = {};
  const modules = {
    react: {
      ...require("react"),
      useState(initial) {
        const index = nextState++;
        if (index === state.length) state.push(initial);
        return [state[index], (value) => { state[index] = value; }];
      },
      useEffect: (effect) => effects.push(effect),
      useRef: () => ({ current: {} }),
      useMemo: (compute) => compute(),
    },
    "./home-next-check.mjs": { workspaceAttention: () => "" },
    "./ui-preference-tools.mjs": { clampPaneWidth },
    "./ui-preferences": { CodeSizeControl: () => null, PaneSeparator: () => null, paneStyle: () => ({}), usePaneWidth: () => [900, () => assert.fail("resize must not change saved width")] },
    "./favicon-badge": { default: () => null },
    "./home-overview.mjs": { aggregateAgentCounts: () => ({ waiting_for_user: 0 }) },
    "./agent-timeline": { default: () => null },
    "./repo-stream": { useRepoStream: () => ({ projectSummaries: [] }) },
  };
  runInNewContext(`${outputText}\nexports.WorkspaceContent = WorkspaceContent;`, {
    exports,
    require: (name) => Object.hasOwn(modules, name) ? modules[name] : require(name),
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      body,
      querySelector: (selector) => { assert.equal(selector, "dialog:modal"); return modalOpen ? {} : null; },
    },
    ResizeObserver: class {
      constructor(callback) { layoutResized = (width) => callback([{ contentRect: { width } }]); }
      observe() {}
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(target, options) {
        assert.equal(target, body);
        assert.equal(options.subtree, true);
        assert.equal(options.childList, true);
        assert.deepEqual(Array.from(options.attributeFilter), ["open"]);
        domChanged = this.callback;
      }
      disconnect() { domChanged = undefined; }
    },
    window: {
      matchMedia(query) {
        assert.equal(query, "(max-width: 900px)");
        return {
          get matches() { return width <= 900; },
          addEventListener: (event, listener) => { assert.equal(event, "change"); mediaChanged = listener; },
        };
      },
    },
  });

  const render = () => {
    nextState = 0;
    return exports.WorkspaceContent({ children: "本文" }).props.children;
  };
  const [, , desktop] = render();
  effects.splice(0).forEach((effect) => effect());
  const [, controls, mobile] = render();
  const [sidebar, primary, separator] = mobile;
  assert.equal(sidebar.props.id, "workspace-agent-timeline");
  assert.equal(primary.props.children, "本文");
  assert.deepEqual(Array.from(desktop, ({ key }) => key), [primary.key, separator.key, sidebar.key]);
  assert.equal(new Set(Array.from(mobile, ({ key }) => key)).size, 3);
  assert.equal(sidebar.props.hidden, false);

  const toggle = controls.props.children[1].props.onClick;
  toggle();
  const [, collapsedControls, [hiddenSidebar]] = render();
  assert.equal(hiddenSidebar.key, sidebar.key);
  assert.equal(hiddenSidebar.props.hidden, true);
  collapsedControls.props.children[1].props.onClick();
  assert.equal(render()[2][0].props.hidden, false);

  width = 901;
  mediaChanged();
  const [, , resized] = render();
  assert.equal(resized[0].key, primary.key);
  assert.equal(resized[2].key, sidebar.key);
  assert.equal(domChanged, undefined);

  layoutResized(934);
  const limited = render()[2][1].props;
  assert.equal(limited.width, 304);
  assert.equal(limited.maximum, limited.width);
  layoutResized(1800);
  assert.equal(render()[2][1].props.width, 900);

  // An open modal dialog would be detached by the reorder, so wait for its removal.
  modalOpen = true;
  width = 850;
  mediaChanged();
  assert.equal(render()[2][0].key, primary.key);
  domChanged([{ type: "childList" }]);
  assert.equal(render()[2][0].key, primary.key);
  modalOpen = false;
  domChanged([{ type: "childList" }]);
  assert.equal(render()[2][0].key, sidebar.key);
  assert.equal(domChanged, undefined);

  modalOpen = true;
  width = 901;
  mediaChanged();
  assert.equal(render()[2][0].key, sidebar.key);
  modalOpen = false;
  domChanged([{ type: "attributes", attributeName: "open" }]);
  assert.equal(render()[2][0].key, primary.key);
  assert.equal(domChanged, undefined);
});
