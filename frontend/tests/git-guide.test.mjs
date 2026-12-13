import test from "node:test";
import assert from "node:assert/strict";
import {
  GUIDE_DEFAULT_HISTORY_COUNTS,
  gitGuide,
  guideCommand,
  guideCommandText,
  guideCommands,
  guideDescription,
  guideMarkdown,
  guideMatches,
  parseGuideFavorites,
  validateGuideHistoryCount,
} from "../app/git-guide-data.mjs";
import { workspaceSnapshot } from "../app/workspace-snapshot.mjs";

test("guide search combines purpose/command and category", () => {
  assert.deepEqual(gitGuide.filter((item) => guideMatches(item, "WORKTREE", "ブランチ")).map((item) => item.id), ["worktrees", "worktree-shared-directory"]);
  assert.equal(gitGuide.filter((item) => guideMatches(item, "worktree", "変更")).length, 0);
  assert.equal(gitGuide.filter((item) => guideMatches(item, "競合", "変更"))[0].id, "conflict");
});
test("git status and status find the same guide entry", () => {
  const ids = (query) => gitGuide.filter((item) => guideMatches(item, query, "すべて", GUIDE_DEFAULT_HISTORY_COUNTS)).map((item) => item.id);
  assert.deepEqual(ids("status"), ["status"]);
  assert.deepEqual(ids("git status"), ids("status"));
});
test("the branch guide finds both upstream counts and builds the repo-scoped command", () => {
  for (const query of ["ahead", "behind"]) {
    const entries = gitGuide.filter((item) => guideMatches(item, query, "ブランチ", GUIDE_DEFAULT_HISTORY_COUNTS));
    assert.deepEqual(entries.map((item) => item.id), ["upstream-counts"]);
    assert.match(guideDescription(entries[0], GUIDE_DEFAULT_HISTORY_COUNTS), /左はHEADだけにある件数（ahead）、右は取得済みの上流だけにある件数（behind）です。上流の設定が必要/);
    assert.deepEqual(guideCommands("/tmp/my repo", entries, GUIDE_DEFAULT_HISTORY_COUNTS), [
      "git -C '/tmp/my repo' rev-list --left-right --count 'HEAD...@{upstream}'",
    ]);
  }
});
test("repo paths are shell-quoted without expanding metacharacters", () => {
  assert.equal(guideCommand("/tmp/a'b $(secret)", "status"), "git -C '/tmp/a'\\''b $(secret)' status");
  assert.equal(guideCommand(null, "status"), "git status");
});
test("the shared directory guide names both output lines in the Markdown export", () => {
  const item = gitGuide.find((item) => item.id === "worktree-shared-directory");
  const path = "/repos/git-manager.worktree/codex/agent-timeline";
  const command = `git -C '${path}' rev-parse --show-toplevel --path-format=absolute --git-common-dir`;
  assert.deepEqual(guideCommands(path, [item], GUIDE_DEFAULT_HISTORY_COUNTS), [command]);
  const markdown = guideMarkdown([item], path, GUIDE_DEFAULT_HISTORY_COUNTS);
  assert.match(markdown, /1行目は作業場所、2行目は共有Git管理ディレクトリ/);
  assert.ok(markdown.includes(command));
});
test("history counts are explicit, bounded, and reflected in all guide output", () => {
  const history = gitGuide.find((item) => item.id === "history");
  const reflog = gitGuide.find((item) => item.id === "reflog");
  const counts = { log: 42, reflog: 7 };
  assert.equal(guideCommandText(history, counts), "log --graph --oneline --decorate --all -42");
  assert.equal(guideCommandText(reflog, counts), "reflog -7");
  assert.match(guideDescription(history, counts), /直近42コミット/);
  assert.match(guideDescription(reflog, counts), /最近7件/);
  assert.deepEqual(guideCommands(null, [history, reflog], counts), ["git log --graph --oneline --decorate --all -42", "git reflog -7"]);
  assert.equal(guideCommandText(history, GUIDE_DEFAULT_HISTORY_COUNTS), "log --graph --oneline --decorate --all -30");
  assert.equal(validateGuideHistoryCount("1").value, 1);
  assert.equal(validateGuideHistoryCount("500").value, 500);
  assert.equal(validateGuideHistoryCount("0").valid, false);
  assert.equal(validateGuideHistoryCount("501").valid, false);
  assert.equal(validateGuideHistoryCount("4.2").valid, false);
  assert.throws(() => guideCommandText(history, { log: 0, reflog: 7 }), /履歴件数が不正/);
});
test("favorites accept only known command ids and malformed storage is visible to callers", () => {
  assert.deepEqual([...parseGuideFavorites(JSON.stringify(["status", "status", "unknown"]))], ["status"]);
  assert.throws(() => parseGuideFavorites("{bad json"), /Unexpected token|JSON/);
  assert.throws(() => parseGuideFavorites(JSON.stringify(["status", 3])), /お気に入り/);
});
test("markdown exports selected commands with dynamic counts and safe fences", () => {
  const history = gitGuide.find((item) => item.id === "history");
  const path = "/tmp/a'b ``` $(secret)";
  const markdown = guideMarkdown([history], path, { log: 123, reflog: 20 });
  assert.match(markdown, /## 分岐と合流を見る/);
  assert.match(markdown, /直近123コミット/);
  assert.match(markdown, /````bash\n/);
  assert.match(markdown, /git -C '\/tmp\/a'\\'''?b ``` \$\(secret\)' log --graph --oneline --decorate --all -123/);
  assert.match(markdown, /\n````\n/);
});
test("snapshot preserves unknown values and only the supplied visible projects", () => {
  const snapshot = JSON.parse(workspaceSnapshot([{ name: "=test", main_path: null, remote: null, lane_count: null, worktree_count: 0, git: { dirty: 0 }, agent_state: null, agent_priority_counts: { active: null }, latest_event: null, latest_observed_at: 123 }], { query: "test" }, "2026-09-30T00:00:00Z"));
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.projects[0].branches, null);
  assert.equal(snapshot.projects[0].agentCounts.active, null);
  assert.equal(snapshot.projects[0].name, "=test");
  assert.equal(snapshot.view.query, "test");
});
