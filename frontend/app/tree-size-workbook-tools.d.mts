type Entry = {
  path: string;
  mode: string;
  type: string;
  hash: string;
  size: number | null;
};

type Filters = {
  exclude: string;
  mode: string | null;
  hash: string;
  depth: number | null;
  extension: string | null;
  hideReviewed: boolean;
};

type Change = {
  path: string;
  kind: "追加" | "削除" | "変更" | "判定不能";
  before: Entry | null;
  after: Entry | null;
  delta: number | null;
};

type DirectoryDelta = {
  directory: string;
  bytes: number;
  unknown: number;
  rows: { path: string; delta: number | null }[];
};

type MatchedChange = { before: Entry; after: Entry };
type ComparisonInventory = { entries: Entry[]; truncated: boolean };

export function workbookBaselineError(error: unknown, hasBaseline: boolean): string;
export function optionalWholeNumber(text: string): { value: number | null; error: string | null };
export function workbookEntries(entries: Entry[], filters: Filters, reviewed: Set<string>): Entry[];
export function workbookExtension(path: string): string;
export function workbookExtensions(entries: Entry[]): { extension: string; count: number; bytes: number; unknown: number }[];
export function workbookDuplicates(entries: Entry[]): Entry[][];
export function workbookCoverage(entries: Entry[], count: number): {
  largest: Entry[];
  bytes: number;
  total: number;
  percent: number | null;
  unknown: number;
};
export function workbookDelta(before: ComparisonInventory, after: ComparisonInventory): Change[];
export function workbookDirectoryDeltas(changes: Change[]): DirectoryDelta[];
export function workbookThresholdCrossings(changes: Change[], threshold: number): MatchedChange[];
export function workbookSameSizeContentChanges(changes: Change[]): MatchedChange[];
export function workbookMarkdown(
  path: string,
  inventory: { revision: string; pinned_hash: string; truncated: boolean },
  entries: Entry[],
  conditions: object,
): string;
