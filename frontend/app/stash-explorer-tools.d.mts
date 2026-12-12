import type { ProjectWorktree } from "./types";

export const STASH_EXPLORER_ID: "stash-explorer";
export function stashShareUrl(origin: string, path: string, hash: string): string;

export type StashSummary = {
  hash: string;
  selector: string;
  subject: string;
  date: string;
  head_parent: string | null;
  /** SHA of the third parent when its tree contains untracked files. */
  untracked_parent: string | null;
};

export type StashFile = {
  old_path?: string;
  additions: number | "-";
  deletions: number | "-";
  path: string;
  binary: boolean;
};

export type StashPart = {
  available: boolean;
  files: StashFile[];
  patch: string;
  patch_truncated: boolean;
  command: string | null;
};

export type StashDetail = StashSummary & {
  tracked: StashPart;
  untracked: StashPart;
  command: string;
  untracked_command: string | null;
};

export type StashOrder = "git" | "newest" | "oldest" | "subject";

export function parseStashCalendarDate(value: string | null): string | null;
export function stashDateRangeError(startDate: string | null, endDate: string | null): string | null;
export function localStashCalendarDate(value: string | null): string | null;
export function matchesStashHeadParent(stash: StashSummary, query: string): boolean;
export function searchStashes(stashes: StashSummary[], query: string): StashSummary[];
export function filterStashes(stashes: StashSummary[], query: string, startDate: string | null, endDate: string | null): StashSummary[];
export function sortStashes(stashes: StashSummary[], order: StashOrder): StashSummary[];
export function stashInventoryCsv(stashes: StashSummary[]): string;
export function stashHashList(stashes: StashSummary[]): string;
export function adjacentStashes(stashes: StashSummary[], selectedHash: string | null): {
  index: number;
  count: number;
  previous: StashSummary | null;
  next: StashSummary | null;
};
export function stashInvestigationMarkdown(detail: StashDetail, path: string): string;
export function stashHeadWorktrees(headParent: string | null, projectWorktrees: ProjectWorktree[]): ProjectWorktree[] | null;
type StashComparison = {
  base: string;
  target: string;
  baseLabel: string;
  directLabel: string;
  supportsMergeBase: false;
};
export function stashComparison(base: StashSummary, target: StashSummary): StashComparison | null;
export function stashUntrackedComparison(base: StashSummary, target: StashSummary): StashComparison | null;
export function stashPathComparison(base: StashDetail, target: StashDetail): {
  common: string[];
  baseOnly: string[];
  targetOnly: string[];
};
type ChangedPath = Pick<StashFile, "path" | "old_path">;
export function stashStagePaths(staged: ChangedPath[], unstaged: ChangedPath[]): {
  stagedCount: number;
  unstagedCount: number;
  common: string[];
  stagedOnly: string[];
  unstagedOnly: string[];
};
export function stashCommittedOverlap(tracked: ChangedPath[], committed: ChangedPath[]): string[];
export function stashHasSavedPath(stash: Pick<StashDetail, "tracked" | "untracked">, path: string): boolean;
export function stashCommand(path: string, command: string | null | undefined): string | null;
export function stashPartLabel(part: "tracked" | "untracked"): string;
