import type { AgentDecision, AgentEvent, AgentTask, ProjectResponse, ProjectSummary, Repo } from "./types";

export const TIMELINE_STATUS_ALL: "all";
export const TIMELINE_STATUS_UNKNOWN: "unknown";
export const TIMELINE_KIND_ALL: "all";
export const TIMELINE_KIND_STATUS: "status";
export const TIMELINE_KIND_LIFECYCLE: "lifecycle";
export const TIMELINE_SORT_NEWEST: "newest";
export const TIMELINE_SORT_OLDEST: "oldest";
export const TIMELINE_STATUS_VALUES: readonly string[];

export type TimelineFilterOptions = {
  query: string | null;
  projectId: string | null;
  historyBranch: { projectId: string; branch: string } | null;
  historyWorktree: { projectId: string; worktree: string } | null;
  historySession: { projectId: string; taskId: string } | null;
  status: string | null;
  kind: "all" | "status" | "lifecycle" | null;
  lifecycleAction: string | null;
  startDate: string | null;
  endDate: string | null;
  sort: "newest" | "oldest";
};

export type TimelineDateWindow = {
  state: "all" | "local_calendar" | "invalid";
  startDate: string | null;
  endDate: string | null;
  error: string | null;
};

export type TimelineCurrentRow = {
  project: ProjectSummary | ProjectResponse;
  task: AgentTask;
};

export type TimelineHistoryDetails = {
  records: AgentEvent[];
  filtered: AgentEvent[];
  total: number;
  unknownDates: number;
  dateWindow: TimelineDateWindow;
  finiteRangeUnknownDatesExcluded: boolean;
};

export type TimelineDecisionChange = {
  field: keyof AgentDecision;
  before: string | string[] | null;
  after: string | string[] | null;
};

export type TimelineReadPosition = { projectId: string; worktree: string; sequence: number };
export type TimelineWaitingInterval = { start: AgentEvent | null; seconds: number | null };
export function timelineSequence(event: Pick<AgentEvent, "sequence">): number | null;
export function timelineReadPosition(event: AgentEvent): TimelineReadPosition | null;
export function sameTimelineReadScope(left: TimelineReadPosition, right: TimelineReadPosition): boolean;
export function parseTimelineReadPositions(value: string | null): TimelineReadPosition[];
export function timelineWorktreeOptions(projectId: string | null, events: AgentEvent[], repos: Iterable<Repo>): [string, string | null][];
export function sortTimelineBySequence(events: AgentEvent[], sort: TimelineFilterOptions["sort"]): AgentEvent[];
export function timelineHistoryPage(pages: AgentEvent[][], size: number): { events: AgentEvent[]; before: number | null };
export function timelineWaitingIntervals(events: AgentEvent[]): Map<string, TimelineWaitingInterval>;

export function parseTimelineCalendarDate(value: string | null | undefined): string | null;
export function timelineDateRangeError(startDate: string | null, endDate: string | null): string | null;
export function localTimelineCalendarDate(value: string | null | undefined): string | null;
export function timelineDateWindow(startDate: string | null, endDate: string | null): TimelineDateWindow;
export function filterTimelineCurrentRows(rows: TimelineCurrentRow[], options: TimelineFilterOptions): TimelineCurrentRow[];
export function filterTimelineHistoryEvents(events: AgentEvent[], options: TimelineFilterOptions, projectById: Map<string, ProjectSummary>): AgentEvent[];
export function timelineLifecycleActions(events: AgentEvent[]): string[];
export function sortTimelineHistory(events: AgentEvent[], sort: "newest" | "oldest"): AgentEvent[];
export function timelineDecisionChanges(events: AgentEvent[]): Map<string, TimelineDecisionChange[]>;
export function timelineStatusComparisons(events: AgentEvent[]): {
  previousReports: Map<string, AgentEvent>;
  previousStatuses: Map<string, string>;
  workResumptions: Set<string>;
};
export function timelinePreviousStatuses(events: AgentEvent[]): Map<string, string>;
export function timelineSessionIntervals(events: AgentEvent[], session: NonNullable<TimelineFilterOptions["historySession"]>): {
  start: AgentEvent | null;
  end: AgentEvent | null;
  seconds: number | null;
}[];
export function timelineHistoryDetails(events: AgentEvent[], options: TimelineFilterOptions, projectById: Map<string, ProjectSummary>): TimelineHistoryDetails;
export function timelineHistoryCsv(events: AgentEvent[]): string;
export function filterTimelineSnapshot(snapshot: { currentRows: TimelineCurrentRow[]; history: AgentEvent[] }, options: TimelineFilterOptions, projectById: Map<string, ProjectSummary>): { currentRows: TimelineCurrentRow[]; history: AgentEvent[]; dateWindow: TimelineDateWindow };
