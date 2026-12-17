import { agentTaskState } from "./agent-overview.mjs";
import { AGENT_DECISION_STATUSES } from "./agent-timeline-tools.mjs";
import { shellQuote } from "./status-file-tools.mjs";

export function overlapPairsWithDecisions(pairs, agentTasks, decisionsOnly) {
  const decisions = new Map();
  if (agentTasks !== null) {
    for (const task of agentTasks) {
      const status = agentTaskState(task);
      if (task.branch && AGENT_DECISION_STATUSES.includes(status)) decisions.set(task.branch, status);
    }
  }
  return pairs.map(pair => ({
    ...pair,
    decisionStates: pair.worktrees.map(w => decisions.get(w.branch?.replace(/^refs\/heads\//, ""))),
  })).filter(pair => !decisionsOnly || agentTasks === null || pair.decisionStates.some(Boolean));
}

export function groupWorktreeOverlapPairs(overlaps) {
  const pairs = new Map();
  for (const { path, worktrees } of overlaps) {
    if (!path) continue;
    const byPath = new Map(worktrees.filter(w => w.worktree).map(w => [w.worktree, w]));
    const roots = [...byPath.keys()].sort();
    for (let i = 0; i < roots.length; i++) {
      for (let j = i + 1; j < roots.length; j++) {
        const key = JSON.stringify([roots[i], roots[j]]);
        const worktrees = [byPath.get(roots[i]), byPath.get(roots[j])];
        if (!pairs.has(key)) {
          pairs.set(key, { key, worktrees, paths: new Set(), deletedPaths: new Set() });
        }
        const pair = pairs.get(key);
        pair.paths.add(path);
        if (worktrees.some(({ xy }) => !xy.includes("??") && xy.some(code => code === "D " || code === "DD" || /^[ MACRT]D$/.test(code)))) {
          pair.deletedPaths.add(path);
        }
      }
    }
  }
  return [...pairs.values()]
    .sort((a, b) => b.paths.size - a.paths.size || a.key.localeCompare(b.key))
    .map(pair => ({ ...pair, paths: [...pair.paths].sort() }));
}

export function buildWorktreeOverlapDiffCommand(left, right, path) {
  if (!left?.startsWith("/") || !right?.startsWith("/") || !path || path.startsWith("/")) return null;
  const absolutePath = root => `${root.endsWith("/") ? root : `${root}/`}${path}`;
  return `git diff --no-index -- ${shellQuote(absolutePath(left))} ${shellQuote(absolutePath(right))}`;
}
