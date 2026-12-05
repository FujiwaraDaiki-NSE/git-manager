import assert from "node:assert/strict";
import test from "node:test";
import { graphAncestry } from "../app/graph-ancestry.mjs";

const row = (hash, parents, in_lanes, through, out_lanes) => ({
  hash, parents, in_lanes, through, out_lanes,
});

test("highlights both merge routes and only their segments on shared or reused lanes", () => {
  const rows = [
    row("merge", ["base", "side"], [], [], [0, 1]),
    row("unrelated", ["base"], [], [0, 1], [0]),
    row("side", ["base"], [1], [0], [0]),
    row("base", ["older"], [0], [], [0]),
    row("older", [], [0], [], []),
  ];
  const result = graphAncestry(rows, "base", "merge");
  assert.deepEqual(result, graphAncestry(rows, "merge", "base"));
  assert.equal(result.incomplete, false);
  assert.deepEqual([...result.segments], [
    ["merge", { node: true, incoming: [], through: [], outgoingIndices: [0, 1] }],
    ["unrelated", { node: false, incoming: [], through: [0, 1], outgoingIndices: [] }],
    ["side", { node: true, incoming: [1], through: [0], outgoingIndices: [0] }],
    ["base", { node: true, incoming: [0], through: [], outgoingIndices: [] }],
  ]);
});

test("reports missing ancestry separately from proven paths and unrelated commits", () => {
  const merge = row("merge", ["base", "missing"], [], [], [0, 1]);
  const base = row("base", [], [0], [1], []);
  const root = row("root", [], [], [1], []);
  const rows = [merge, base, root];
  const partial = graphAncestry(rows, "merge", "base");
  assert.equal(partial.incomplete, true);
  assert.deepEqual(partial.segments.get("merge").outgoingIndices, [0]);
  assert.deepEqual(graphAncestry(rows, "merge", "root"), { segments: new Map(), incomplete: true });
  assert.deepEqual(graphAncestry(rows, "base", "root"), { segments: new Map(), incomplete: false });
  assert.deepEqual(graphAncestry(rows, "base", "missing"), { segments: new Map(), incomplete: true });
});
