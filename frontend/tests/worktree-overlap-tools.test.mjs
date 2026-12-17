import test from "node:test";
import assert from "node:assert/strict";
import { buildWorktreeOverlapDiffCommand, groupWorktreeOverlapPairs, overlapPairsWithDecisions } from "../app/worktree-overlap-tools.mjs";

test("decision filtering checks each pair, keeping all pairs while reports are unavailable", () => {
  const worktrees = ["a", "b", "c"].map(name => ({ worktree: `/${name}`, branch: `refs/heads/${name}`, xy: [" M"] }));
  const pairs = groupWorktreeOverlapPairs([{ path: "shared.ts", worktrees }]);
  const tasks = [
    { branch: "a", worktree: "/a", kind: "lifecycle", status: "waiting_for_user" },
    { branch: "b", worktree: "/b", kind: "status", status: "review_required" },
    { branch: "c", worktree: "/c", kind: "status", status: "completed" },
  ];
  assert.deepEqual(overlapPairsWithDecisions(pairs, tasks, true).map(pair => pair.decisionStates),
    [[undefined, "review_required"], ["review_required", undefined]]);
  assert.equal(overlapPairsWithDecisions(pairs, null, true).length, 3);
  assert.equal(overlapPairsWithDecisions(pairs, [], true).length, 0);
});

test("decision reports require the current worktree path even for detached HEAD", () => {
  const pairs = groupWorktreeOverlapPairs([{ path: "shared.ts", worktrees: [
    { worktree: "/a", branch: "refs/heads/topic", xy: [" M"] },
    { worktree: "/b", branch: null, xy: [" M"] },
  ] }]);
  const tasks = [
    { branch: "topic", worktree: "/old", kind: "status", status: "review_required" },
    { branch: "(detached)", worktree: "/b", kind: "status", status: "waiting_for_user" },
  ];
  assert.deepEqual(overlapPairsWithDecisions(pairs, tasks, true)[0].decisionStates, [undefined, "waiting_for_user"]);
});

test("groups each pair by worktree path and ranks by distinct shared paths", () => {
  const a = { worktree: "/repo/a", branch: "refs/heads/topic", xy: [" M"] };
  const b = { worktree: "/repo/b", branch: "refs/heads/topic", xy: [" M"] };
  const c = { worktree: "/repo/c", branch: null, xy: [" M"] };
  const pairs = groupWorktreeOverlapPairs([
    { path: "one.ts", worktrees: [c, b, a] },
    { path: "two.ts", worktrees: [c, b] },
    { path: "two.ts", worktrees: [b, c] },
    { path: "unknown-worktree.ts", worktrees: [a, { branch: "refs/heads/missing" }] },
    { worktrees: [a, b] },
  ]);
  assert.deepEqual(pairs.map(({ worktrees, paths }) => [worktrees, paths]), [
    [[b, c], ["one.ts", "two.ts"]],
    [[a, b], ["one.ts"]],
    [[a, c], ["one.ts"]],
  ]);
});

test("deletions are tracked for each shared path and worktree pair", () => {
  const a = { worktree: "/repo/a", branch: null, xy: [" M"] };
  const b = { worktree: "/repo/b", branch: null, xy: [" M"] };
  const c = { worktree: "/repo/c", branch: null, xy: [" D"] };
  const pairs = groupWorktreeOverlapPairs([
    { path: "edited.ts", worktrees: [a, b, { ...c, xy: [" M"] }] },
    { path: "deleted.ts", worktrees: [a, b, c] },
    { path: "recreated.ts", worktrees: [a, { ...b, xy: ["D ", "??"] }] },
  ]);
  assert.deepEqual(pairs.map(({ deletedPaths }) => [...deletedPaths]), [[], ["deleted.ts"], ["deleted.ts"]]);
});

test("quotes both absolute arguments and requires both roots and a relative file path", () => {
  assert.equal(buildWorktreeOverlapDiffCommand("/worktree A", "/worktree'B", "src/-file.ts"),
    "git diff --no-index -- '/worktree A/src/-file.ts' '/worktree'\\''B/src/-file.ts'");
  assert.equal(buildWorktreeOverlapDiffCommand(null, "/worktree-b", "src/file.ts"), null);
  assert.equal(buildWorktreeOverlapDiffCommand("/worktree-a", "/worktree-b", undefined), null);
  assert.equal(buildWorktreeOverlapDiffCommand("/worktree-a", "/worktree-b", "/src/file.ts"), null);
});
