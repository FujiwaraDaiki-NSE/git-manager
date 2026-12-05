import { fileHistoryPatch } from "./file-history-tools.mjs";

/** @param {string} patch @param {{path: string, old_path?: string}} file @param {boolean} truncated */
export function pullRequestFilePatch(patch, file, truncated) {
  const section = fileHistoryPatch(patch, { path: file.path, old_path: file.old_path ?? null, status: null });
  return {
    patch: section,
    truncated: truncated && (section === null || patch.endsWith(section)),
  };
}
