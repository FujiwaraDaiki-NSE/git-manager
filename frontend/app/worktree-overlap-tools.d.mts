export type OverlapWorktree = { worktree?: string | null; branch?: string | null; xy: string[] };
export type WorktreeOverlap = { path?: string | null; worktrees: OverlapWorktree[] };
export type WorktreeOverlapPair = { key: string; worktrees: [OverlapWorktree, OverlapWorktree]; paths: string[]; deletedPaths: Set<string> };
export type ReportedOverlapPair = WorktreeOverlapPair & { decisionStates: (string | undefined)[] };

export function overlapPairsWithDecisions(pairs: WorktreeOverlapPair[], agentTasks: import("./types").AgentTask[] | null, decisionsOnly: boolean): ReportedOverlapPair[];
export function groupWorktreeOverlapPairs(overlaps: WorktreeOverlap[]): WorktreeOverlapPair[];
export function buildWorktreeOverlapDiffCommand(left: string | null | undefined, right: string | null | undefined, path: string | null | undefined): string | null;
