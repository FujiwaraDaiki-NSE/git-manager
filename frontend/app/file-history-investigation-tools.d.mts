import type { CommitDetail, Numstat } from "./types";

export type FileHistoryRecord = {
  hash: string;
  short: string;
  subject: string | null;
  author: string | null;
  date: string | null;
  parents: string[];
  status: string | null;
  path: string | null;
  old_path: string | null;
};

export type FileHistoryPage = {
  commits: FileHistoryRecord[];
  file: string;
  revision: string;
  pinned_hash: string;
  follow: boolean;
  offset: number;
  has_more: boolean;
  next_offset: number | null;
  limit_reached: boolean;
};

type HistoryMetadata = { revision: string; pinnedHash: string; file: string; follow: boolean };
type ComparisonPatch = { files: Numstat[]; patch: string };

export const FILE_HISTORY_ORDER_GIT: "git";
export const FILE_HISTORY_ORDER_NEWEST: "newest";
export const FILE_HISTORY_ORDER_OLDEST: "oldest";
export const FILE_HISTORY_ORDER_SUBJECT: "subject";
export const FILE_HISTORY_ORDERS: readonly ["git", "newest", "oldest", "subject"];
export const FILE_HISTORY_CHANGE_ALL: "all";
export const FILE_HISTORY_CHANGE_UNKNOWN: "unknown";
export const FILE_HISTORY_CHANGE_KINDS: readonly ["A", "M", "D", "R", "C", "T", "U", "X", "B"];
export const FILE_HISTORY_TOPOLOGY_ALL: "all";
export const FILE_HISTORY_TOPOLOGY_MERGE: "merge";
export const FILE_HISTORY_TOPOLOGY_NON_MERGE: "nonmerge";
export const FILE_HISTORY_TOPOLOGIES: readonly ["all", "merge", "nonmerge"];

export function parseFileHistoryCalendarDate(value: unknown): { year: number; month: number; day: number } | null;
export function fileHistoryDateRangeError(startDate: string | null, endDate: string | null): string | null;
export function localFileHistoryCalendarDate(value: string | null): string | null;
export function fileHistoryChangeKind(record: Pick<FileHistoryRecord, "status">): string | null;
export function fileHistoryTopology(record: Pick<FileHistoryRecord, "parents">): "merge" | "nonmerge" | "unknown";
export function filterFileHistoryInvestigation(records: FileHistoryRecord[], options: {
  query: string;
  authorFilter: string | null;
  startDate: string | null;
  endDate: string | null;
  changeKind: string | null;
  topology: string | null;
}): FileHistoryRecord[];
export function sortFileHistory(records: FileHistoryRecord[], order: typeof FILE_HISTORY_ORDERS[number]): FileHistoryRecord[];
export function adjacentFileHistory(records: FileHistoryRecord[], selectedHash: string | null): {
  index: number;
  count: number;
  previous: FileHistoryRecord | null;
  next: FileHistoryRecord | null;
};
export function fileHistoryJson(records: FileHistoryRecord[], metadata: HistoryMetadata): string;
export function fileHistoryCommitMarkdown(detail: CommitDetail, context: HistoryMetadata & {
  repositoryPath: string;
  record: FileHistoryRecord;
}): string;
export function compareFileHistoryPaths(comparison: ComparisonPatch, before: string | null, after: string | null): {
  file: Numstat;
  patch: string | null;
}[];
export function fileHistoryDiffCommand(path: string, base: string, target: string, before: string, after: string): string;
export function fileHistoryTextHunk(before: string, after: string): string | null;
export function commonFileHistory(first: FileHistoryPage, second: FileHistoryPage): {
  commits: FileHistoryRecord[];
  partial: boolean;
};
