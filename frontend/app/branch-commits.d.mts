import type { ProjectResponse, ProjectBranchRow, ProjectBranchCommit } from "./types";
export function resolveBranchCommits(project: ProjectResponse, row: ProjectBranchRow): ProjectBranchCommit[];
export type LoadedHistory = { key: string; commits: ProjectBranchCommit[]; offset: number | null; loading: boolean; error: string | null };
export function reconcileBranchHistory(project: Pick<ProjectResponse, "main_path" | "branch_rows">, current: Record<string, LoadedHistory>): Record<string, LoadedHistory>;
