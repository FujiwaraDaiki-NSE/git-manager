/** Resolve history in row order. Missing bodies are a contract error. */
export function resolveBranchCommits(project, row) {
  return row.commit_indices.map((index) => {
    const commit = project.branch_commits?.[index];
    if (commit === undefined) throw new Error(`Missing branch commit at index: ${index}`);
    return commit;
  });
}

// Keep pages for hidden rows, but never reuse them after their heads change.
export function reconcileBranchHistory(project, current) {
  const rows = project.branch_rows ?? [];
  let changed = Object.keys(current).length !== rows.length;
  const next = Object.fromEntries(rows.map((row) => {
    const key = JSON.stringify([project.main_path, row.id, row.history_heads]);
    const previous = current[row.id];
    if (previous?.key === key) return [row.id, previous];
    changed = true;
    return [row.id, { key, commits: [], offset: row.history_cursor, loading: false, error: null }];
  }));
  return changed ? next : current;
}
