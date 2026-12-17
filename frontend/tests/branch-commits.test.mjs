import test from "node:test";
import assert from "node:assert/strict";
import { reconcileBranchHistory, resolveBranchCommits } from "../app/branch-commits.mjs";

test("shared history restores each row exactly in its own order", () => {
  const a = { hash: "a", subject: "shared", parents: ["b"] };
  const b = { hash: "b", subject: "root", parents: [] };
  const project = { branch_commits: [a, b] };
  for (const [indices, expected] of [[[0, 1], [a, b]], [[1, 0], [b, a]], [[], []], [[0], [a]]]) {
    assert.deepEqual(resolveBranchCommits(project, { commit_indices: indices }), expected);
  }
  assert.throws(() => resolveBranchCommits(project, { commit_indices: [2] }), /Missing branch commit/);
});

test("additional history survives hidden rows only while the project, row and heads match", () => {
  const row = { id: "topic", history_heads: ["a"], history_cursor: 200 };
  const project = { main_path: "/repo", branch_rows: [row] };
  const history = reconcileBranchHistory(project, {});
  history.topic.commits = [{ hash: "older" }];
  history.topic.offset = 400;
  assert.equal(reconcileBranchHistory({ ...project, branch_rows: [{ ...row }] }, history).topic, history.topic);
  for (const changed of [{ main_path: "/other" }, { branch_rows: [{ ...row, history_heads: ["b"] }] }]) {
    const next = reconcileBranchHistory({ ...project, ...changed }, history);
    assert.deepEqual(next.topic.commits, []);
    assert.equal(next.topic.offset, 200);
  }
  assert.deepEqual(reconcileBranchHistory({ ...project, branch_rows: [] }, history), {});
});
