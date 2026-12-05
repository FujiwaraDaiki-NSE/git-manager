import assert from "node:assert/strict";
import test from "node:test";
import { pullRequestFilePatch } from "../app/pr-file-patch.mjs";

test("共通ファイルのリネームを抽出し、打ち切りの影響を受けたパッチだけ判定する", () => {
  const renamed = "diff --git a/old.py b/new.py\nsimilarity index 100%\nrename from old.py\nrename to new.py\n";
  const last = "diff --git a/last.py b/last.py\n@@ -1 +1 @@\n-old\n+ne";
  const patch = renamed + last;
  assert.deepEqual(pullRequestFilePatch(patch, { path: "new.py", old_path: "old.py" }, true), { patch: renamed, truncated: false });
  assert.deepEqual(pullRequestFilePatch(patch, { path: "last.py" }, true), { patch: last, truncated: true });
  assert.deepEqual(pullRequestFilePatch(patch, { path: "missing.py" }, true), { patch: null, truncated: true });
  assert.deepEqual(pullRequestFilePatch(last + "w\n", { path: "last.py" }, false), { patch: last + "w\n", truncated: false });
});
