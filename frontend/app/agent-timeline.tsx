"use client";

import { AgentDecisionDetails } from "./agent-decision";

import CopyButton from "./copy-button";
import { usePathname, useSearchParams } from "next/navigation";
import { ACKNOWLEDGEMENTS_STORAGE_KEY, isAcknowledged, parseAcknowledgements, reportIdentity, updateAcknowledgements } from "./agent-acknowledgements.mjs";
import type { Acknowledgements } from "./agent-acknowledgements.mjs";
import DesktopNotifications from "./desktop-notifications";
import Link from "next/link";
import { readAgentEvents, useRepoStream } from "./repo-stream";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  agentReportKey,
  agentStateLabel,
  agentStatePriority,
  agentTaskState,
  isExplicitAgentStatus,
} from "./agent-overview.mjs";
import {
  AGENT_DECISION_STATUSES,
  agentReportLaneId,
  classifyCurrentAgentRows,
  agentReportFreshness,
  createTimelineProjectLabel,
  currentAgentTasks,
  filterTimelineDecisionWorktrees,
  hasNoCurrentReports,
  mergeAgentEvents,
  timelineDecisionCopy,
  timelineProjectId,
  timelineWorktreeChanges,
  timelineWorktreeLocation,
  timelineWorktreeStatusHref,
} from "./agent-timeline-tools.mjs";
import {
  TIMELINE_KIND_ALL,
  TIMELINE_KIND_LIFECYCLE,
  TIMELINE_KIND_STATUS,
  TIMELINE_SORT_NEWEST,
  TIMELINE_SORT_OLDEST,
  TIMELINE_STATUS_ALL,
  TIMELINE_STATUS_UNKNOWN,
  TIMELINE_STATUS_VALUES,
  filterTimelineCurrentRows,
  localTimelineCalendarDate,
  parseTimelineReadPositions,
  sameTimelineReadScope,
  sortTimelineBySequence,
  timelineDecisionChanges,
  timelineHistoryCsv,
  timelineHistoryDetails,
  timelineHistoryPage,
  timelineLifecycleActions,
  timelineReadPosition,
  timelineSequence,
  timelineStatusComparisons,
  timelineSessionIntervals,
  timelineWaitingIntervals,
  timelineWorktreeOptions,
} from "./agent-timeline-investigation-tools.mjs";
import type { TimelineDecisionChange, TimelineFilterOptions, TimelineReadPosition, TimelineWaitingInterval } from "./agent-timeline-investigation-tools.mjs";
import type { AgentEvent, AgentTask, ProjectResponse, ProjectSummary, Repo } from "./types";
import { basename } from "./worktree-tools.mjs";
import "./agent-timeline.css";

type TimelineProject = ProjectSummary | ProjectResponse;
type HistoryBranch = NonNullable<TimelineFilterOptions["historyBranch"]>;
type HistoryWorktree = NonNullable<TimelineFilterOptions["historyWorktree"]>;
type HistorySession = NonNullable<TimelineFilterOptions["historySession"]>;
type HistoryLocation = HistoryBranch | HistoryWorktree;
type HistoryTarget = HistoryLocation | { projectId: string; asOf: string }
  | { projectId: string; readWorktree: string; afterSequence: number }
  | { projectId: string; worktrees: [string, string]; through: string | null };
type HistoryPageRequest = { before: number | null };
type ScopedHistory = {
  target: HistoryTarget;
  events: AgentEvent[];
  loaded: boolean;
  next: HistoryPageRequest | null;
  request: HistoryPageRequest | null;
  error: string | null;
};
type CurrentRow = { project: TimelineProject; task: AgentTask };
type TimelineSnapshot = {
  events: AgentEvent[];
  projects: ProjectSummary[];
  loading: boolean;
  error: string | null;
  projectsLoading: boolean;
  projectsError: string | null;
};

const HISTORY_PAGE_SIZE = 100;
const READ_POSITIONS_STORAGE_KEY = "gitdash.agent-timeline-read-positions";
const REPORT_MEMO_STORAGE_PREFIX = "gitdash.agent-timeline-memo:";

function latestHistorySequence(events: AgentEvent[]) {
  return events.reduce((latest, event) =>
    typeof event.sequence === "number" ? Math.max(latest, event.sequence) : latest, 0);
}

type AgentTimelineProps = {
  agentEvents: AgentEvent[];
  projectSummaries: ProjectSummary[];
  connected: boolean;
  loading?: boolean;
  error?: string | null;
};

const lifecycleLabels = new Map([
  ["session_start", "セッション開始"],
  ["subagent_start", "サブエージェント開始"],
  ["interrupt", "中断"],
  ["subagent_stop", "サブエージェント停止"],
  ["session_end", "セッション終了"],
]);

const statusLabels: Record<string, string> = {
  investigating: "調査中",
  implementing: "実装中",
  testing: "テスト中",
  reviewing: "レビュー中",
  waiting_for_user: "入力待ち",
  blocked: "問題あり",
  review_required: "レビュー待ち",
  merge_ready: "マージ準備完了",
  completed: "完了",
  stopped: "中断",
};

function exactTime(value: string | null | undefined) {
  if (!value) return "時刻未取得";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "時刻未取得" : date.toLocaleString("ja-JP");
}

function relativeTime(value: string | null | undefined) {
  if (!value) return "時刻未取得";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "時刻未取得";
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return "たった今";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分前`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}時間前`;
  return `${Math.floor(seconds / 86_400)}日前`;
}

function statusClass(status: string | null | undefined) {
  return (status || "unknown").replace(/[^a-zA-Z0-9_-]/g, "-");
}

function projectLabel(project: TimelineProject | null | undefined, projectId: string | null | undefined) {
  if (project?.name) return project.name;
  if (projectId) return projectId.split("/").filter(Boolean).at(-1) || "プロジェクト未取得";
  return "プロジェクト未取得";
}

function branchLabel(branch: string | null | undefined) {
  if (branch === "(detached)") return "HEAD切り離し（ブランチなし）";
  return branch || "ブランチ未取得";
}

function TimeValue({ value, showRelative, children }: { value: string | null | undefined; showRelative: boolean; children?: ReactNode }) {
  const exact = exactTime(value);
  return <time className="agent-timeline-time" dateTime={value ?? undefined} title={exact}>{children}{showRelative && <>{relativeTime(value)} · </>}{exact}</time>;
}

function ProjectBranch({ id, project, name, report, repos, children }: {
  id: string | null;
  project: TimelineProject | null;
  name: string;
  report: AgentTask;
  repos: ReadonlyMap<string, Repo> | null;
  children: ReactNode;
}) {
  if (!project?.main_path) {
    return <span id={id === null ? undefined : id} tabIndex={0} className="agent-timeline-project-link is-unavailable" title="プロジェクトの作業パス未取得">{children}</span>;
  }
  const params = new URLSearchParams({ path: project.main_path, tab: "flow", range: "7d" });
  const lane = agentReportLaneId(project.id, report, repos);
  if (lane !== null) params.set("lane", lane);
  const label = `${name} / ${branchLabel(report.branch)}`;
  return <Link id={id === null ? undefined : id} className="agent-timeline-project-link" href={`/project?${params}`} prefetch={false} aria-label={`${label}を開く`}>{children}</Link>;
}

function currentStatus(task: AgentTask) {
  return agentStateLabel(agentTaskState(task));
}

function reportMemoStorageKey(projectId: AgentTask["project_id"], identity: ReturnType<typeof reportIdentity>) {
  return projectId && identity !== null ? REPORT_MEMO_STORAGE_PREFIX + JSON.stringify([projectId, identity]) : null;
}

function ReportMemo({ storageKey, savedOnly }: { storageKey: string; savedOnly: boolean }) {
  const [memo, setMemo] = useState<{ saved: string | null; draft: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const loadMemo = () => {
      try {
        const value = localStorage.getItem(storageKey);
        setMemo((previous) => {
          const editing = previous !== null && previous.draft !== (previous.saved === null ? "" : previous.saved);
          return { saved: value, draft: editing ? previous.draft : value === null ? "" : value };
        });
        setError(null);
      } catch {
        setError("自分用メモを読み込めませんでした。");
      }
    };
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) loadMemo();
    };
    loadMemo();
    window.addEventListener(storageKey, loadMemo);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(storageKey, loadMemo);
      window.removeEventListener("storage", sync);
    };
  }, [storageKey]);

  const saveMemo = (value: string | null) => {
    try {
      if (value === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, value);
      setMemo({ saved: value, draft: value === null ? "" : value });
      setError(null);
      window.dispatchEvent(new Event(storageKey));
    } catch {
      setError(value === null ? "自分用メモを削除できませんでした。" : "自分用メモを保存できませんでした。");
    }
  };

  if (savedOnly && (memo === null || (memo.saved === null && memo.draft === ""))) return null;

  return (
    <details className="agent-timeline-memo">
      <summary>自分用メモ{memo?.saved != null && "（保存済み）"}</summary>
      {memo !== null && <>
        <textarea aria-label="自分用メモ" rows={3} value={memo.draft} onChange={(event) => setMemo({ ...memo, draft: event.currentTarget.value })} />
        <div className="agent-timeline-memo-actions">
          <button type="button" className="agent-timeline-pause" disabled={!memo.draft.trim() || memo.draft === memo.saved} onClick={() => saveMemo(memo.draft)}>保存</button>
          <button type="button" className="agent-timeline-pause" disabled={memo.saved === null} onClick={() => saveMemo(null)}>削除</button>
        </div>
      </>}
      {error !== null && <p role="alert">{error}</p>}
    </details>
  );
}

function CurrentRow({ project, name, task, repos, group, acknowledged, onAcknowledge, onAcknowledgeAndNext, onOpenHistory, now }: {
  project: TimelineProject; name: string; task: AgentTask; repos: ReadonlyMap<string, Repo> | null; group: "oldDecision" | null;
  now: number; acknowledged: boolean; onAcknowledge: (task: AgentTask, acknowledged: boolean) => void;
  onAcknowledgeAndNext: (() => void) | null;
  onOpenHistory: (location: HistoryLocation) => void;
}) {
  const [worktreeChangesOpen, setWorktreeChangesOpen] = useState(false);
  const decision = AGENT_DECISION_STATUSES.includes(agentTaskState(task));
  const worktree = task.worktree;
  const location = decision && worktree ? timelineWorktreeLocation(worktree, project.id, task.branch, repos) : null;
  const worktreeChanges = decision ? timelineWorktreeChanges(task, repos) : null;
  const worktreeStatusHref = decision ? timelineWorktreeStatusHref(project, task, repos) : null;
  const checkout = location?.checkout;
  const freshness = agentReportFreshness(task.occurred_at, now);
  const reportKey = agentReportKey(task);
  const identity = reportIdentity(task);
  const canAcknowledge = reportKey !== null && identity !== null;
  const reportProjectId = task.project_id;
  const memoStorageKey = decision ? reportMemoStorageKey(reportProjectId, identity) : null;
  const branch = task.branch;
  const showBranchHistory = reportProjectId && branch;
  return (
    <li className={`agent-timeline-current-row status-${statusClass(agentTaskState(task))}${decision ? ` report-age-${freshness}` : ""}`}>
      <ProjectBranch id={decision && !acknowledged && reportKey !== null ? `agent-current-report-${encodeURIComponent(reportKey)}` : null} project={project} name={name} report={task} repos={repos}>
        <span className="agent-timeline-row-head"><strong>{name}</strong><span>{branchLabel(task.branch)}</span></span>
        <span className="agent-timeline-status-line"><span title={agentTaskState(task) === "merge_ready" ? "agentによる準備完了の報告です。実際のマージ可否を保証しません。" : undefined} className="agent-timeline-status">{currentStatus(task)}</span>{task.attention && <span className="agent-timeline-attention">注意: {agentStateLabel(task.attention)}</span>}</span>
        {decision && group !== "oldDecision" && <span className={`agent-timeline-age age-${freshness}`}>{freshness === "old" ? "古い · 24時間以上" : freshness === "recent" ? "直近 · 24時間未満" : "報告時刻未取得"}</span>}
        <span className="agent-timeline-summary">{task.summary || "報告内容なし"}</span>
        <TimeValue value={task.occurred_at} showRelative={true}>{group === "oldDecision" && "最終報告 "}</TimeValue>
      </ProjectBranch>
      {agentTaskState(task) === "waiting_for_user" && !task.decision?.question.trim() && <p className="agent-timeline-question-note">質問の記載なし</p>}
      <AgentDecisionDetails key={JSON.stringify(identity)} decision={task.decision} replyTarget={reportProjectId && branch ? { projectId: reportProjectId, branch, worktree } : undefined} />
      {memoStorageKey !== null && <ReportMemo key={memoStorageKey} storageKey={memoStorageKey} savedOnly={false} />}
      {location !== null && <p className="agent-timeline-report-path">
        報告時のパス <code>{worktree}</code>{location.note !== null && <span role="status">{location.note}</span>}
      </p>}
      {(decision || showBranchHistory) && <div className="agent-timeline-card-actions">
        {worktreeStatusHref !== null && <Link className="agent-timeline-pause agent-timeline-worktree-status-link" href={worktreeStatusHref} prefetch={false} title="報告先worktreeの git status を表示">報告先worktreeのGit状態を開く</Link>}
        {showBranchHistory && <button type="button" className="agent-timeline-pause" onClick={() => onOpenHistory({ projectId: reportProjectId, branch })}>このブランチの履歴</button>}
        {decision && reportProjectId && worktree && <button type="button" className="agent-timeline-pause" onClick={() => onOpenHistory({ projectId: reportProjectId, worktree })}>このworktreeの履歴</button>}
        {decision && canAcknowledge && <button id={reportKey === null ? undefined : `agent-ack-${encodeURIComponent(reportKey)}`} type="button" className="agent-timeline-pause" onClick={() => onAcknowledge(task, !acknowledged)}>{acknowledged ? "未確認に戻す" : "確認済みにする"}</button>}
        {decision && canAcknowledge && !acknowledged && onAcknowledgeAndNext !== null && <button type="button" className="agent-timeline-pause" onClick={onAcknowledgeAndNext}>確認済みにして次へ</button>}
        {location?.command != null && <CopyButton value={location.command} label="worktreeへ移動するコマンドをコピー" />}
        {checkout && <p className="agent-timeline-checkout">
          報告時 <code>{branchLabel(branch)}</code> ／ 現在 <code>{branchLabel(checkout.branch)}</code>
          {checkout.head && <> <code title={checkout.head}>{checkout.head.slice(0, 7)}</code></>}
        </p>}
      </div>}
      {worktreeChanges !== null && <details className="agent-timeline-report-path" open={worktreeChangesOpen} onToggle={(event) => setWorktreeChangesOpen(event.currentTarget.open)}>
        <summary>現在のGit状態 · 未コミット変更{worktreeChanges.entries !== null && `（${worktreeChanges.entries.length}件）`}</summary>
        {worktreeChanges.entries === null ? <p role="status">{worktreeChanges.note}</p> : <>
          <p>観測時刻 <TimeValue value={worktreeChanges.observedAt} showRelative={false} /></p>
          {worktreeChangesOpen && worktreeChanges.entries.length > 0 && <ul>
            {worktreeChanges.entries.map(({ xy, path }) => <li key={xy + path}><code>{xy}</code> <code>{path}</code></li>)}
          </ul>}
        </>}
      </details>}
    </li>
  );
}

function historicalStatus(event: AgentEvent) {
  if (isExplicitAgentStatus(event)) return agentStateLabel(event.status);
  if (event.kind === "lifecycle") return "ライフサイクル";
  return "状態未取得";
}

function historicalSummary(event: AgentEvent) {
  if (isExplicitAgentStatus(event)) return event.summary || "報告内容なし";
  if (event.kind === "lifecycle") {
    const action = event.action ? lifecycleLabels.get(event.action) ?? event.action : "イベント";
    return `${action}（明示状態は更新されません）`;
  }
  return "明示状態の報告内容なし";
}

const decisionFieldLabels = { question: "質問", options: "選択肢", links: "リンク" };

function DecisionComparisonValue({ value }: { value: TimelineDecisionChange["before"] }) {
  if (value === null) return "判断依頼なし";
  if (typeof value === "string") return value;
  if (value.length === 0) return "なし";
  return <ul>{value.map((item, index) => <li key={index}>{item}</li>)}</ul>;
}

type HistoryReadControls = {
  positions: TimelineReadPosition[];
  onMarkRead: (position: TimelineReadPosition) => void;
};

function HistoryRow({ event, project, repos, decisionChanges, previousStatus, previousReport, waitingInterval, showWorktree, readControls, onOpenSession }: {
  event: AgentEvent;
  project: TimelineProject | null;
  repos: ReadonlyMap<string, Repo> | null;
  decisionChanges: TimelineDecisionChange[] | undefined;
  previousStatus: string | undefined;
  previousReport: AgentEvent | undefined;
  waitingInterval: TimelineWaitingInterval | undefined;
  showWorktree: boolean;
  readControls: HistoryReadControls | undefined;
  onOpenSession: (session: HistorySession) => void;
}) {
  const [summaryOpen, setSummaryOpen] = useState(false);
  const name = projectLabel(project, event.project_id);
  const status = historicalStatus(event);
  const { project_id: projectId, task_id: taskId } = event;
  const memoStorageKey = isExplicitAgentStatus(event) ? reportMemoStorageKey(projectId, reportIdentity(event)) : null;
  const session = event.kind === TIMELINE_KIND_LIFECYCLE && projectId && taskId ? { projectId, taskId } : null;
  const receivedTime = Number.isFinite(event.observed_at) ? new Date(event.observed_at * 1000) : null;
  const receivedAt = receivedTime !== null && Number.isFinite(receivedTime.getTime()) ? receivedTime.toISOString() : null;
  const position = timelineReadPosition(event);
  const saved = position === null ? undefined : readControls?.positions.find((item) => sameTimelineReadScope(item, position));
  return (
    <li className={`agent-timeline-history-row ${event.kind === "lifecycle" ? "is-lifecycle" : "is-status"} status-${statusClass(event.status)}`} data-sequence={timelineSequence(event)}>
      <ProjectBranch id={null} project={project} name={name} report={event} repos={repos}>
        <span className="agent-timeline-row-head"><strong>{name}</strong><span>{branchLabel(event.branch)}</span></span>
        <span className="agent-timeline-status-line"><span title={event.status === "merge_ready" ? "agentによる準備完了の報告です。実際のマージ可否を保証しません。" : undefined} className="agent-timeline-status">{previousStatus === undefined ? status : `${agentStateLabel(previousStatus)} → ${status}`}</span></span>
        <span className="agent-timeline-summary">{historicalSummary(event)}</span>
        {showWorktree && <span className="agent-timeline-history-worktree-name">worktree <code>{event.worktree ? basename(event.worktree) : "未取得"}</code></span>}
        <TimeValue value={event.occurred_at} showRelative={true} />
      </ProjectBranch>
      {session !== null && <div className="agent-timeline-card-actions">
        <button type="button" className="agent-timeline-pause" onClick={() => onOpenSession(session)}>このセッションの履歴</button>
      </div>}
      <details className="agent-timeline-history-times">
        <summary>時刻の詳細</summary>
        <dl>
          <div><dt>発生時刻</dt><dd><TimeValue value={event.occurred_at} showRelative={false} /></dd></div>
          <div><dt>受信時刻</dt><dd><TimeValue value={receivedAt} showRelative={false} /></dd></div>
        </dl>
      </details>
      {event.worktree && <details className="agent-timeline-history-worktree">
        <summary>{showWorktree ? "worktreeのパス" : <>worktree <code>{basename(event.worktree)}</code></>}</summary>
        <code>{event.worktree}</code>
      </details>}
      {isExplicitAgentStatus(event) && <details className="agent-timeline-history-times" onToggle={(toggle) => setSummaryOpen(toggle.currentTarget.open)}>
        <summary>前回と今回の作業要約</summary>
        {summaryOpen && <dl>
          <div>
            <dt>前回</dt>
            <dd>{previousReport === undefined ? "取得範囲内に前回の状態報告がありません。" : <>
              <TimeValue value={previousReport.occurred_at} showRelative={false} />
              <p>{historicalSummary(previousReport)}</p>
            </>}</dd>
          </div>
          <div>
            <dt>今回</dt>
            <dd><TimeValue value={event.occurred_at} showRelative={false} /><p>{historicalSummary(event)}</p></dd>
          </div>
        </dl>}
      </details>}
      {waitingInterval !== undefined && <details className="agent-timeline-history-times agent-timeline-waiting-interval">
        <summary>判断待ちから作業再開まで {waitingInterval.seconds === null ? "時間未取得" : `${Math.floor(waitingInterval.seconds / 60)}分${waitingInterval.seconds % 60}秒`}</summary>
        <dl>
          <div><dt>判断待ちの開始</dt><dd>{waitingInterval.start === null ? "開始報告は未取得" : <>
            <TimeValue value={waitingInterval.start.occurred_at} showRelative={false} />
            <p>{historicalStatus(waitingInterval.start)} · {historicalSummary(waitingInterval.start)}</p>
            {waitingInterval.start.decision === undefined ? <p>判断依頼未取得</p> : <AgentDecisionDetails decision={waitingInterval.start.decision} />}
          </>}</dd></div>
          <div><dt>作業再開</dt><dd><TimeValue value={event.occurred_at} showRelative={false} /><p>{status} · {historicalSummary(event)}</p></dd></div>
        </dl>
      </details>}
      {event.decision != null && <details><summary>当時の判断依頼</summary><AgentDecisionDetails decision={event.decision} /></details>}
      {memoStorageKey !== null && <ReportMemo key={memoStorageKey} storageKey={memoStorageKey} savedOnly={true} />}
      {decisionChanges !== undefined && <details>
        <summary>前回の報告と比較</summary>
        <div className="agent-decision">
          {decisionChanges.map(({ field, before, after }) => <div key={field}>
            <strong>{decisionFieldLabels[field]}</strong>
            <dl>
              <dt>前回</dt><dd><DecisionComparisonValue value={before} /></dd>
              <dt>今回</dt><dd><DecisionComparisonValue value={after} /></dd>
            </dl>
          </div>)}
        </div>
      </details>}
      {readControls !== undefined && isExplicitAgentStatus(event) && <div className="agent-timeline-card-actions">
        {position === null ? <span>読了位置に必要なプロジェクト・worktree・報告番号のいずれかが未取得</span>
          : <button type="button" className="agent-timeline-pause agent-timeline-mark-read"
            aria-disabled={saved !== undefined && saved.sequence >= position.sequence}
            onClick={() => {
              if (saved === undefined || saved.sequence < position.sequence) readControls.onMarkRead(position);
            }}>{saved?.sequence === position.sequence ? "ここまで読了" : saved !== undefined && saved.sequence > position.sequence ? "読了済み" : "この報告まで読んだ"}</button>}
      </div>}
    </li>
  );
}

function HistoryList({ events, projectById, repos, decisionChanges, previousStatuses, previousReports, waitingIntervals, combined, readControls, onOpenSession }: {
  events: AgentEvent[];
  projectById: Map<string, ProjectSummary>;
  repos: ReadonlyMap<string, Repo> | null;
  decisionChanges: Map<string, TimelineDecisionChange[]>;
  previousStatuses: Map<string, string>;
  previousReports: Map<string, AgentEvent>;
  waitingIntervals?: Map<string, TimelineWaitingInterval>;
  combined?: boolean;
  readControls?: HistoryReadControls;
  onOpenSession: (session: HistorySession) => void;
}) {
  const renderRows = (rows: AgentEvent[]) => rows.map((event) => <HistoryRow key={event.event_id} event={event}
    project={event.project_id ? projectById.get(event.project_id) || null : null} repos={repos}
    decisionChanges={decisionChanges.get(event.event_id)} previousStatus={previousStatuses.get(event.event_id)}
    previousReport={previousReports.get(event.event_id)} waitingInterval={waitingIntervals?.get(event.event_id)}
    showWorktree={combined === true} readControls={readControls} onOpenSession={onOpenSession} />);
  if (combined) return <ol className="agent-timeline-list agent-timeline-history-list agent-timeline-combined-history">{renderRows(events)}</ol>;
  const groups: { date: string | null; events: AgentEvent[] }[] = [];
  for (const event of events) {
    const date = localTimelineCalendarDate(event.occurred_at);
    const group = groups.at(-1);
    if (group?.date === date) group.events.push(event);
    else groups.push({ date, events: [event] });
  }
  return groups.map(({ date, events }) => (
    <details key={date === null ? events[0].event_id : date} open>
      <summary className="agent-timeline-history-date">{date === null ? "日付未取得" : <time dateTime={date}>{date}</time>} <span>· {events.length}件</span></summary>
      <ol className="agent-timeline-list agent-timeline-history-list">
        {renderRows(events)}
      </ol>
    </details>
  ));
}

function SessionIntervals({ intervals }: { intervals: ReturnType<typeof timelineSessionIntervals> }) {
  return <ul className="agent-timeline-list agent-timeline-session-intervals" aria-label="取得済みのセッション開始・終了">
    {intervals.map(({ start, end, seconds }) => {
      const key = start === null ? end?.event_id : start.event_id;
      return <li key={key}>
        {start !== null && <div>開始 <TimeValue value={start.occurred_at} showRelative={false} /></div>}
        {end !== null && <div>終了 <TimeValue value={end.occurred_at} showRelative={false} /></div>}
        {seconds !== null && <strong>経過時間 {Math.floor(seconds / 60)}分{seconds % 60}秒</strong>}
      </li>;
    })}
  </ul>;
}

function sortCurrentRows(rows: CurrentRow[], oldestFirst: boolean) {
  return [...rows].sort((left, right) => {
    const leftPriority = agentStatePriority(agentTaskState(left.task) as string | null) ?? Number.MAX_SAFE_INTEGER;
    const rightPriority = agentStatePriority(agentTaskState(right.task) as string | null) ?? Number.MAX_SAFE_INTEGER;
    const byState = leftPriority - rightPriority;
    if (byState) return byState;
    const leftTime = left.task.occurred_at ? Date.parse(left.task.occurred_at) : 0;
    const rightTime = right.task.occurred_at ? Date.parse(right.task.occurred_at) : 0;
    const byTime = (Number.isFinite(rightTime) ? rightTime : 0) - (Number.isFinite(leftTime) ? leftTime : 0);
    return (oldestFirst ? -byTime : byTime)
      || projectLabel(left.project, left.project.id).localeCompare(projectLabel(right.project, right.project.id))
      || branchLabel(left.task.branch).localeCompare(branchLabel(right.task.branch));
  });
}

function downloadTimelineCsv(events: AgentEvent[], setStatus: (value: string) => void) {
  try {
    const blob = new Blob([timelineHistoryCsv(events)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "gitdash-agent-timeline.csv";
    anchor.click();
    URL.revokeObjectURL(url);
    setStatus(`${events.length}件のCSV保存を開始しました。`);
  } catch {
    setStatus("CSVを保存できませんでした。");
  }
}

export default function AgentTimelineSidebar({
  agentEvents,
  projectSummaries,
  connected,
  loading = false,
  error = null,
}: AgentTimelineProps) {
  const { repos, reposLoading, projectsLoading, projectsError, subscribeAgentEvents, refreshAgentEvents, loadOlderEvents, historyHasMore, historyLoading, historyError } = useRepoStream();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const [isPaused, setIsPaused] = useState(false);
  const liveSnapshot: TimelineSnapshot = {
    events: agentEvents,
    projects: projectSummaries,
    loading,
    error,
    projectsLoading,
    projectsError,
  };
  const [frozenSnapshot, setFrozenSnapshot] = useState(liveSnapshot);
  const [frozenHistorySequence, setFrozenHistorySequence] = useState(0);
  const [newDecisionCount, setNewDecisionCount] = useState(0);
  useEffect(() => {
    if (!isPaused) return;
    const seenIds = new Set(frozenSnapshot.events.map((event) => event.event_id));
    const latestSequence = latestHistorySequence(frozenSnapshot.events);
    return subscribeAgentEvents((event) => {
      if (seenIds.has(event.event_id)) return;
      // An idempotent resend can refer to an older event outside the loaded pages.
      if (typeof event.sequence === "number" && event.sequence <= latestSequence) return;
      seenIds.add(event.event_id);
      if (AGENT_DECISION_STATUSES.includes(agentTaskState(event))) {
        setNewDecisionCount((count) => count + 1);
      }
    });
  }, [isPaused, frozenSnapshot, subscribeAgentEvents]);
  const [acknowledgements, setAcknowledgements] = useState<Acknowledgements>({});
  const [acknowledgementsIssue, setAcknowledgementsIssue] = useState(false);
  const [readPositions, setReadPositions] = useState<TimelineReadPosition[]>([]);
  const [readPositionsIssue, setReadPositionsIssue] = useState(false);
  const readPositionsSummary = useRef<HTMLElement>(null);
  const [onlyCurrentProject, setOnlyCurrentProject] = useState(false);
  const [scopeStorageIssue, setScopeStorageIssue] = useState(false);
  const pathname = usePathname();
  const routePath = useSearchParams().get("path");
  const isProjectPage = pathname === "/project";
  const scoped = isProjectPage && onlyCurrentProject;
  const scopedProjectId = isProjectPage ? timelineProjectId(routePath, repos) : null;
  useEffect(() => {
    const readAcknowledgements = () => {
      try {
        const parsed = parseAcknowledgements(localStorage.getItem(ACKNOWLEDGEMENTS_STORAGE_KEY));
        if (parsed === null) { setAcknowledgementsIssue(true); return; }
        setAcknowledgements(parsed);
        setAcknowledgementsIssue(false);
      } catch { setAcknowledgementsIssue(true); }
    };
    readAcknowledgements();
    const readPositionsFromStorage = () => {
      try {
        setReadPositions(parseTimelineReadPositions(localStorage.getItem(READ_POSITIONS_STORAGE_KEY)));
        setReadPositionsIssue(false);
      } catch { setReadPositionsIssue(true); }
    };
    readPositionsFromStorage();
    try { setOnlyCurrentProject(localStorage.getItem("gitdash.agent-timeline-current-project") === "true"); }
    catch { setScopeStorageIssue(true); }
    const sync = (event: StorageEvent) => {
      if (event.key === ACKNOWLEDGEMENTS_STORAGE_KEY || event.key === null) readAcknowledgements();
      if (event.key === READ_POSITIONS_STORAGE_KEY || event.key === null) readPositionsFromStorage();
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const updateReadPositions = (update: (stored: TimelineReadPosition[]) => TimelineReadPosition[]) => {
    try {
      const stored = parseTimelineReadPositions(localStorage.getItem(READ_POSITIONS_STORAGE_KEY));
      const next = update(stored);
      localStorage.setItem(READ_POSITIONS_STORAGE_KEY, JSON.stringify(next));
      setReadPositions(next);
      setReadPositionsIssue(false);
      return true;
    } catch { setReadPositionsIssue(true); return false; }
  };
  const markRead = (position: TimelineReadPosition) => {
    updateReadPositions((stored) => {
      const previous = stored.find((item) => sameTimelineReadScope(item, position));
      return previous !== undefined && previous.sequence >= position.sequence
        ? stored : [...stored.filter((item) => !sameTimelineReadScope(item, position)), position];
    });
  };
  const clearReadPosition = (position: TimelineReadPosition) => {
    if (updateReadPositions((stored) => stored.filter((item) => !sameTimelineReadScope(item, position)))) {
      readPositionsSummary.current?.focus();
    }
  };
  const saveAcknowledgements = (tasks: AgentTask[], acknowledged: boolean, focusId: string) => {
    const next = updateAcknowledgements(tasks, acknowledgements, acknowledged);
    setAcknowledgements(next);
    try { localStorage.setItem(ACKNOWLEDGEMENTS_STORAGE_KEY, JSON.stringify(next)); setAcknowledgementsIssue(false); window.dispatchEvent(new Event("gitdash-acknowledgements-changed")); }
    catch { setAcknowledgementsIssue(true); }
    window.requestAnimationFrame(() => { document.getElementById(focusId)?.focus(); });
  };
  const acknowledge = (task: AgentTask, acknowledged: boolean) => {
    const key = agentReportKey(task);
    if (key === null || reportIdentity(task) === null) return;
    const unacknowledgedFocusId = !oldDecisionsOpen && agentReportFreshness(task.occurred_at, now) === "old"
      ? "agent-old-decisions-summary"
      : `agent-ack-${encodeURIComponent(key)}`;
    saveAcknowledgements([task], acknowledged, acknowledged ? "agent-acknowledged-summary" : unacknowledgedFocusId);
  };
  const bulkAcknowledge = (rows: CurrentRow[], acknowledged: boolean) => {
    const tasks = rows.map(({ task }) => task).filter((task) => agentReportKey(task) !== null && reportIdentity(task) !== null);
    if (tasks.length === 0) return;
    const description = acknowledged ? "古い判断待ちを確認済み" : "確認済みの報告を未確認";
    if (!window.confirm(`現在の絞り込みに一致する${tasks.length}件の${description}にします。報告の状態は変更しません。よろしいですか？`)) return;
    saveAcknowledgements(tasks, acknowledged, acknowledged ? "agent-acknowledged-summary" : "agent-timeline-current-title");
  };
  const toggleProjectScope = () => {
    const next = !onlyCurrentProject;
    setOnlyCurrentProject(next);
    try { localStorage.setItem("gitdash.agent-timeline-current-project", String(next)); setScopeStorageIssue(false); }
    catch { setScopeStorageIssue(true); }
  };
  const [query, setQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [decisionWorktreeFilter, setDecisionWorktreeFilter] = useState<Parameters<typeof filterTimelineDecisionWorktrees>[1]>("all");
  const [requestedHistory, setRequestedHistory] = useState<ScopedHistory | null>(null);
  const outsideScope = scoped && requestedHistory !== null && requestedHistory.target.projectId !== scopedProjectId;
  const scopedHistory = outsideScope ? null : requestedHistory;
  useEffect(() => {
    if (outsideScope && scopedProjectId !== null) setRequestedHistory(null);
  }, [outsideScope, scopedProjectId]);
  const [historyDateTime, setHistoryDateTime] = useState("");
  const [historyProjectId, setHistoryProjectId] = useState("");
  const [firstWorktree, setFirstWorktree] = useState("");
  const [secondWorktree, setSecondWorktree] = useState("");
  const asOfProjectId = scoped ? scopedProjectId : historyProjectId;
  const [historyDateTimeError, setHistoryDateTimeError] = useState(false);
  const [historySession, setHistorySession] = useState<HistorySession | null>(null);
  const [onlyStatusChanges, setOnlyStatusChanges] = useState(false);
  const [onlyDecisionChanges, setOnlyDecisionChanges] = useState(false);
  const [onlyWorkResumptions, setOnlyWorkResumptions] = useState(false);
  const historyTarget = scopedHistory === null ? null : scopedHistory.target;
  const historyAsOf = historyTarget !== null && "asOf" in historyTarget ? historyTarget : null;
  const historyAfterRead = historyTarget !== null && "readWorktree" in historyTarget ? historyTarget : null;
  const historyPair = historyTarget !== null && "worktrees" in historyTarget ? historyTarget : null;
  const historyLocation = historyTarget !== null && ("branch" in historyTarget
    || "worktree" in historyTarget) ? historyTarget : null;
  const pageRequest = scopedHistory?.request ?? null;
  useEffect(() => {
    if (historyTarget === null || pageRequest === null) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ project_id: historyTarget.projectId });
    if ("asOf" in historyTarget) query.set("as_of", historyTarget.asOf);
    if ("branch" in historyTarget) query.set("branch", historyTarget.branch);
    if ("worktree" in historyTarget) query.set("worktree", historyTarget.worktree);
    if ("readWorktree" in historyTarget) {
      // Without a limit the API returns the complete suffix in sequence order.
      query.set("worktree", historyTarget.readWorktree);
      query.set("after_sequence", String(historyTarget.afterSequence));
    } else {
      query.set("limit", String(HISTORY_PAGE_SIZE + 1));
    }
    if ("worktrees" in historyTarget && historyTarget.through !== null) query.set("as_of", historyTarget.through);
    if (pageRequest.before !== null) query.set("before_sequence", String(pageRequest.before));
    const queries = "worktrees" in historyTarget ? historyTarget.worktrees.map((worktree) => {
      const params = new URLSearchParams(query);
      params.set("worktree", worktree);
      return params;
    }) : [query];
    void Promise.all(queries.map((params) => readAgentEvents(`/api/agent-events?${params}`, controller.signal))).then((pages) => {
      if (controller.signal.aborted) return;
      const { events, before } = "readWorktree" in historyTarget
        ? { events: pages[0], before: null }
        : timelineHistoryPage(pages, HISTORY_PAGE_SIZE);
      setRequestedHistory((current) => current?.request === pageRequest ? {
        ...current,
        events: mergeAgentEvents(current.events, events),
        loaded: true,
        next: before === null ? null : { before },
        request: null,
      } : current);
    }).catch((reason: unknown) => {
      if (controller.signal.aborted) return;
      setRequestedHistory((current) => current?.request === pageRequest ? {
        ...current,
        request: null,
        error: reason instanceof Error ? reason.message : String(reason),
      } : current);
    });
    return () => controller.abort();
  }, [historyTarget, pageRequest]);
  const loadScopedPage = () => {
    setRequestedHistory((current) => {
      if (current === null || current.request !== null || current.next === null) return current;
      return { ...current, request: { ...current.next }, error: null };
    });
  };
  const [statusFilter, setStatusFilter] = useState<string>(TIMELINE_STATUS_ALL);
  const [kindFilter, setKindFilter] = useState<"all" | "status" | "lifecycle">(TIMELINE_KIND_ALL);
  const [lifecycleAction, setLifecycleAction] = useState<string | null>(null);
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [historySort, setHistorySort] = useState<"newest" | "oldest">(TIMELINE_SORT_NEWEST);
  const [oldestDecisionFirst, setOldestDecisionFirst] = useState(false);
  const [oldDecisionsOpen, setOldDecisionsOpen] = useState(false);
  const [oldDecisionsOpened, setOldDecisionsOpened] = useState(false);
  const [decisionProjectsOpen, setDecisionProjectsOpen] = useState(false);
  const [exportStatus, setExportStatus] = useState("");

  const displaySnapshot = isPaused ? frozenSnapshot : liveSnapshot;
  const projects = displaySnapshot.projects;
  const allEvents = useMemo(() => {
    if (scopedHistory === null) return displaySnapshot.events;
    const scopedEvents = isPaused
      ? scopedHistory.events.filter((event) => (event.sequence as number) <= frozenHistorySequence)
      : scopedHistory.events;
    if ("asOf" in scopedHistory.target || "readWorktree" in scopedHistory.target || "worktrees" in scopedHistory.target) return scopedEvents;
    return mergeAgentEvents(scopedEvents, displaySnapshot.events);
  }, [displaySnapshot.events, frozenHistorySequence, isPaused, scopedHistory]);
  const decisionChanges = useMemo(() => timelineDecisionChanges(allEvents), [allEvents]);
  const { previousReports, previousStatuses, workResumptions } = useMemo(() => timelineStatusComparisons(allEvents), [allEvents]);
  const waitingIntervals = useMemo(() => timelineWaitingIntervals(
    historyLocation !== null && scopedHistory !== null
      ? scopedHistory.events.filter((event) => !isPaused || (event.sequence as number) <= frozenHistorySequence)
      : allEvents,
  ), [allEvents, historyLocation, scopedHistory, isPaused, frozenHistorySequence]);
  const events = useMemo(() => historyLocation === null ? allEvents : allEvents.filter((event) =>
    event.project_id === historyLocation.projectId
    && ("branch" in historyLocation ? event.branch === historyLocation.branch : event.worktree === historyLocation.worktree)
  ), [allEvents, historyLocation]);
  const initialHistoryLoading = scopedHistory === null ? displaySnapshot.loading
    : pageRequest !== null && !scopedHistory.loaded;
  const initialHistoryError = scopedHistory === null ? displaySnapshot.error
    : !scopedHistory.loaded ? scopedHistory.error : null;
  const olderHistoryError = scopedHistory === null ? historyError
    : scopedHistory.loaded ? scopedHistory.error : null;
  const olderHistoryLoading = scopedHistory === null ? historyLoading : pageRequest !== null;
  const canLoadOlderHistory = scopedHistory === null ? historyHasMore
    : scopedHistory.loaded && scopedHistory.next !== null;
  const lifecycleActions = useMemo(() => {
    const actions = timelineLifecycleActions(events);
    if (lifecycleAction !== null && !actions.includes(lifecycleAction)) actions.push(lifecycleAction);
    return actions;
  }, [events, lifecycleAction]);
  const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
  const { projectLabels, labelProject } = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, projectLabel(project, project.id)]));
    if (scopedProjectId !== null && !names.has(scopedProjectId)) {
      names.set(scopedProjectId, projectLabel(null, scopedProjectId));
    }
    for (const event of displaySnapshot.events) {
      const id = event.project_id;
      if (typeof id === "string" && id.length > 0 && !names.has(id)) names.set(id, projectLabel(null, id));
    }
    const label = createTimelineProjectLabel(names);
    return {
      projectLabels: new Map([...names].map(([id, name]) => [id, label(id, name)])),
      labelProject: (project: TimelineProject) => label(project.id, projectLabel(project, project.id)),
    };
  }, [displaySnapshot.events, projects, scopedProjectId]);

  const currentRows = useMemo(
    () => sortCurrentRows(currentAgentTasks(projects) as CurrentRow[], false),
    [projects],
  );
  const filterOptions = useMemo<TimelineFilterOptions>(() => ({
    query,
    projectId: scoped ? scopedProjectId : projectFilter || null,
    historyBranch: historyLocation !== null && "branch" in historyLocation ? historyLocation : null,
    historyWorktree: historyLocation !== null && "worktree" in historyLocation ? historyLocation : null,
    historySession,
    status: statusFilter,
    kind: kindFilter,
    lifecycleAction,
    startDate,
    endDate,
    sort: historySort,
  }), [query, projectFilter, scoped, scopedProjectId, historyLocation, historySession, statusFilter, kindFilter, lifecycleAction, startDate, endDate, historySort]);

  const filteredCurrentRows = useMemo(
    () => scoped && scopedProjectId === null ? [] : filterTimelineDecisionWorktrees(
      filterTimelineCurrentRows(currentRows, filterOptions), decisionWorktreeFilter, reposLoading ? null : repos,
    ),
    [currentRows, filterOptions, scoped, scopedProjectId, decisionWorktreeFilter, reposLoading, repos],
  );
  const acknowledgedRows = useMemo(() => filteredCurrentRows.filter(({ task }) =>
    AGENT_DECISION_STATUSES.includes(agentTaskState(task)) && isAcknowledged(task, acknowledgements)), [filteredCurrentRows, acknowledgements]);
  const currentGroups = useMemo(
    () => classifyCurrentAgentRows(filteredCurrentRows.filter(({ task }) => !AGENT_DECISION_STATUSES.includes(agentTaskState(task)) || !isAcknowledged(task, acknowledgements)), now),
    [filteredCurrentRows, acknowledgements, now],
  );
  const openHistory = (target: HistoryTarget | null) => {
    const firstPage = { before: isPaused ? frozenHistorySequence + 1 : null };
    setRequestedHistory(target === null ? null : {
      target, events: [], loaded: false, next: firstPage, request: firstPage, error: null,
    });
    setHistorySession(null);
    window.requestAnimationFrame(() => { document.getElementById("agent-timeline-history-title")?.focus(); });
  };
  const readHistoryDateTime = () => {
    const date = new Date(historyDateTime);
    const time = date.getTime();
    if (!Number.isFinite(time)
      || new Date(time - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) !== historyDateTime.slice(0, 16)) {
      setHistoryDateTimeError(true);
      return null;
    }
    setHistoryDateTimeError(false);
    return date.toISOString();
  };
  const openHistoryAsOf = () => {
    if (asOfProjectId === null || asOfProjectId === "" || historyDateTime === "" || isPaused) return;
    const asOf = readHistoryDateTime();
    if (asOf === null) return;
    setExportStatus("");
    openHistory({ projectId: asOfProjectId, asOf });
  };
  const openSessionHistory = (session: HistorySession) => {
    setHistorySession(session);
    setLifecycleAction(null);
    setOnlyWorkResumptions(false);
    window.requestAnimationFrame(() => { document.getElementById("agent-timeline-history-title")?.focus(); });
  };
  const decisionCount = AGENT_DECISION_STATUSES.reduce((sum, status) => sum + currentGroups.decisionCounts[status], 0);
  const { recent, old, unknown } = currentGroups.decision as Record<"recent" | "old" | "unknown", CurrentRow[]>;
  const recentDecisions = oldestDecisionFirst ? sortCurrentRows(recent, true) : recent;
  const oldDecisions = oldestDecisionFirst ? sortCurrentRows(old, true) : old;
  const visibleDecisions = [...recentDecisions, ...(oldDecisionsOpen ? oldDecisions : []), ...unknown];
  const nextDecisionKeys = new Map(visibleDecisions.slice(0, -1).map(({ task }, index) =>
    [task, agentReportKey(visibleDecisions[index + 1].task)],
  ));
  const renderCurrentRows = (rows: CurrentRow[], group: "oldDecision" | null) => (
    <ul className="agent-timeline-list agent-timeline-current-list">{rows.map(({ project, task }) => {
      const nextKey = nextDecisionKeys.get(task);
      return <CurrentRow key={agentReportKey(task)} project={project} name={labelProject(project)} task={task} repos={reposLoading ? null : repos} group={group} acknowledged={isAcknowledged(task, acknowledgements)} onAcknowledge={acknowledge}
        onAcknowledgeAndNext={typeof nextKey === "string" ? () => saveAcknowledgements([task], true, `agent-current-report-${encodeURIComponent(nextKey)}`) : null}
        onOpenHistory={openHistory} now={now} />;
    })}</ul>
  );
  const decisionCopyText = [...recentDecisions, ...oldDecisions, ...unknown].map(({ project, task }) => timelineDecisionCopy(
    `${labelProject(project)} / ${branchLabel(task.branch)} · ${currentStatus(task)} · ${exactTime(task.occurred_at)}`,
    task,
  )).join("\n\n");
  const explicitHistoryScope = historyAsOf ?? historyAfterRead ?? historyPair;
  const historyProjectScope = !scoped && explicitHistoryScope !== null ? explicitHistoryScope.projectId : filterOptions.projectId;
  const sessionIntervals = useMemo(
    () => historySession === null || ((scoped || historyProjectScope !== null) && historySession.projectId !== historyProjectScope)
      ? [] : timelineSessionIntervals(allEvents, historySession),
    [allEvents, historySession, historyProjectScope, scoped],
  );
  const historyDetails = useMemo(
    () => timelineHistoryDetails(events, { ...filterOptions, projectId: historyProjectScope }, projectById),
    [events, filterOptions, historyProjectScope, projectById],
  );
  const filteredHistory = scoped && scopedProjectId === null ? []
    : historyDetails.filtered.filter((event) =>
      (!onlyStatusChanges || previousStatuses.has(event.event_id))
      && (!onlyDecisionChanges || decisionChanges.has(event.event_id))
      && (!onlyWorkResumptions || workResumptions.has(event.event_id)));
  const historyInSequenceOrder = historyPair !== null || historyAfterRead !== null;
  const history = historyInSequenceOrder
    ? sortTimelineBySequence(filteredHistory, TIMELINE_SORT_OLDEST) : filteredHistory;
  const currentLoading = displaySnapshot.projectsLoading && projects.length === 0;
  const decisionWorktreePending = reposLoading && decisionWorktreeFilter !== "all";
  const currentEmptyMessage = scoped && scopedProjectId === null
    ? null
    : hasNoCurrentReports(projects, filterOptions.projectId)
      ? "agent報告なし"
      : projects.length > 0
        ? "条件に一致する明示された現在の状態はありません。"
        : "明示された現在の状態はありません。";

  const projectOptions = useMemo(() =>
    [...projectLabels.entries()].sort((left, right) => left[1].localeCompare(right[1]) || left[0].localeCompare(right[0])),
  [projectLabels]);
  const worktreeOptions = useMemo(() => timelineWorktreeOptions(
    asOfProjectId, [...allEvents, ...displaySnapshot.events], reposLoading ? [] : repos.values(),
  ), [allEvents, asOfProjectId, displaySnapshot.events, repos, reposLoading]);
  const canOpenPair = !isPaused && firstWorktree !== secondWorktree
    && worktreeOptions.some(([path]) => path === firstWorktree)
    && worktreeOptions.some(([path]) => path === secondWorktree);
  const visibleReadPositions = readPositions.filter((position) => !scoped || position.projectId === scopedProjectId);
  const openHistoryPair = () => {
    if (!canOpenPair || asOfProjectId === null || asOfProjectId === "") return;
    const through = historyDateTime === "" ? null : readHistoryDateTime();
    if (historyDateTime !== "" && through === null) return;
    setExportStatus("");
    openHistory({ projectId: asOfProjectId, worktrees: [firstWorktree, secondWorktree], through });
  };

  const hasFilters = Boolean(scoped || query.trim() || projectFilter || decisionWorktreeFilter !== "all" || historyTarget || historySession || onlyStatusChanges || onlyDecisionChanges || onlyWorkResumptions || statusFilter !== TIMELINE_STATUS_ALL || kindFilter !== TIMELINE_KIND_ALL || startDate || endDate || historySort !== TIMELINE_SORT_NEWEST);
  const [filtersOpen, setFiltersOpen] = useState(hasFilters);
  useEffect(() => {
    if (hasFilters) setFiltersOpen(true);
  }, [hasFilters]);
  const filteredSummary = `取得済み ${events.length}件の履歴を対象 · 現在 ${filteredCurrentRows.length}件 / 履歴 ${history.length}件を表示`;

  const togglePause = () => {
    if (isPaused) {
      setIsPaused(false);
      return;
    }
    setNewDecisionCount(0);
    setFrozenSnapshot(liveSnapshot);
    setFrozenHistorySequence(Math.max(latestHistorySequence(agentEvents), latestHistorySequence(events)));
    setIsPaused(true);
  };

  const clearFilters = () => {
    if (scoped) toggleProjectScope();
    setQuery("");
    setProjectFilter("");
    setDecisionWorktreeFilter("all");
    setRequestedHistory(null);
    setHistoryDateTime("");
    setHistoryProjectId("");
    setFirstWorktree("");
    setSecondWorktree("");
    setHistoryDateTimeError(false);
    setHistorySession(null);
    setOnlyStatusChanges(false);
    setOnlyDecisionChanges(false);
    setOnlyWorkResumptions(false);
    setStatusFilter(TIMELINE_STATUS_ALL);
    setKindFilter(TIMELINE_KIND_ALL);
    setLifecycleAction(null);
    setStartDate("");
    setEndDate("");
    setHistorySort(TIMELINE_SORT_NEWEST);
  };

  return (
    <aside className="agent-timeline-sidebar" aria-label="agentタイムライン">
      <div className="agent-timeline-heading">
        <div><p className="eyebrow">AGENT ACTIVITY</p><h2>agentタイムライン</h2></div>
        <div className="agent-timeline-heading-actions">
          <span className={`agent-timeline-connection${connected ? " is-on" : ""}`} aria-label={connected ? "ライブ接続中" : "再接続中"}><i aria-hidden="true" />{connected ? "ライブ" : "再接続"}</span>
          <button type="button" className={`agent-timeline-pause${isPaused ? " is-paused" : ""}`} onClick={togglePause} aria-pressed={isPaused} aria-label={isPaused ? "ライブ更新へ戻す" : "表示中のタイムラインを固定する"}>
            {isPaused ? "ライブに戻す" : "表示を固定"}
          </button>
        </div>
      </div>
      <DesktopNotifications />
      {isProjectPage && <div className="agent-timeline-scope"><button type="button" className="agent-timeline-pause" aria-pressed={onlyCurrentProject} onClick={toggleProjectScope}>このプロジェクトのみ</button>{scoped && <span>{scopedProjectId === null ? "現在のプロジェクト情報は未取得です" : projectLabels.get(scopedProjectId)}</span>}</div>}
      {scopeStorageIssue && <p role="status" className="agent-timeline-caption">プロジェクト絞り込みの設定を保存・復元できません。この画面でのみ適用します。</p>}
      {acknowledgementsIssue && <p role="status" className="agent-timeline-caption">確認済みの設定を保存・復元できません。この画面でのみ適用します。</p>}
      {isPaused && <p className="agent-timeline-paused" role="status" aria-live="polite"><span aria-hidden="true">Ⅱ</span> 表示を固定中。固定後に届いた判断待ち {newDecisionCount}件（全プロジェクト）。新しい報告は表示していません。</p>}

      <div className="agent-timeline-scroll">
        <details className="agent-timeline-filters" open={filtersOpen} onToggle={(event) => {
          if (event.target === event.currentTarget) setFiltersOpen(event.currentTarget.open);
        }}>
          <summary>絞り込み・表示 <span>{hasFilters ? "条件あり" : "条件なし"}</span></summary>
          <div className="agent-timeline-filter-grid">
            <label className="agent-timeline-filter-search"><span>検索</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="プロジェクト・要約・参照URL・履歴のセッションIDなど" aria-label="プロジェクト、ブランチ、要約、worktree、判断依頼の質問・選択肢・参照URL、履歴のセッションIDを検索" /></label>
            <label><span>プロジェクト</span><select disabled={scoped} value={scoped ? (scopedProjectId === null ? "" : scopedProjectId) : projectFilter} onChange={(event) => setProjectFilter(event.target.value)} aria-label="プロジェクトを完全一致で絞り込み"><option value="">{scoped ? "現在のプロジェクト情報は未取得です" : "すべてのプロジェクト"}</option>{projectOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
            <label><span>明示状態</span><select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="明示されたagent状態で絞り込み"><option value={TIMELINE_STATUS_ALL}>すべての状態</option>{TIMELINE_STATUS_VALUES.map((status) => <option key={status} value={status}>{statusLabels[status] || status}</option>)}<option value={TIMELINE_STATUS_UNKNOWN}>明示状態なし</option></select></label>
            <label><span>判断待ちの報告先</span><select aria-label="判断待ちの報告先" disabled={reposLoading} value={decisionWorktreeFilter} onChange={(event) => setDecisionWorktreeFilter(event.target.value as typeof decisionWorktreeFilter)}>
              <option value="all">{reposLoading ? "現在の台帳を取得中…" : "すべての報告先"}</option>
              <option value="registered">台帳にある</option>
              <option value="missing">台帳にない</option>
            </select></label>
            <label><span>履歴種別</span><select value={kindFilter} onChange={(event) => {
              const kind = event.target.value as "all" | "status" | "lifecycle";
              setKindFilter(kind);
              if (kind !== TIMELINE_KIND_LIFECYCLE) setLifecycleAction(null);
            }} aria-label="履歴イベント種別で絞り込み"><option value={TIMELINE_KIND_ALL}>すべて</option><option value={TIMELINE_KIND_STATUS}>状態報告</option><option value={TIMELINE_KIND_LIFECYCLE}>ライフサイクル</option></select></label>
            {kindFilter === TIMELINE_KIND_LIFECYCLE && <label><span>ライフサイクル操作</span><select value={lifecycleAction === null ? "" : lifecycleAction} onChange={(event) => setLifecycleAction(event.target.value === "" ? null : event.target.value)}>
              <option value="">すべての操作</option>{lifecycleActions.map((action) => <option key={action} value={action}>{lifecycleLabels.get(action) ?? action}</option>)}
            </select></label>}
            <label><span>開始日</span><input type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} aria-label="履歴の開始日" /></label>
            <label><span>終了日</span><input type="date" value={endDate} onChange={(event) => setEndDate(event.target.value)} aria-label="履歴の終了日" /></label>
            <label><span>履歴の順序</span><select disabled={historyInSequenceOrder} value={historyInSequenceOrder ? "sequence" : historySort} onChange={(event) => setHistorySort(event.target.value as "newest" | "oldest")} aria-label="履歴の並び順"><option value={TIMELINE_SORT_NEWEST}>新しい順</option><option value={TIMELINE_SORT_OLDEST}>古い順</option>{historyInSequenceOrder && <option value="sequence">報告番号順</option>}</select></label>
            <button type="button" className="agent-timeline-clear" onClick={clearFilters} disabled={!hasFilters}>条件を解除</button>
          </div>
          {scoped && <p className="agent-timeline-caption">プロジェクト選択は「このプロジェクトのみ」に連動しています。手動で選ぶ場合は上のボタンを解除してください。</p>}
          <p className="agent-timeline-coverage" role="status">{filteredSummary}。検索や日付などの絞り込みは取得済みの履歴に適用します。</p>
        </details>

        <section className="agent-timeline-current" aria-labelledby="agent-timeline-current-title">
          <div className="agent-timeline-section-heading"><h3 id="agent-timeline-current-title" tabIndex={-1}>現在の注意・状態</h3><span>{filteredCurrentRows.length}件</span></div>
          <p className="agent-timeline-caption">最新の明示状態を表示。直近は24時間未満です。確認済みはこのブラウザでの閲覧記録で、報告の状態は変えません。タイトル・ホーム集計・上部の件数は確認済みを含みます。</p>
          {currentLoading && <p className="agent-timeline-empty" role="status">現在の状態を取得中…</p>}
          {displaySnapshot.projectsError && <p className="agent-timeline-empty agent-timeline-error" role="alert">現在の状態を取得できませんでした。{displaySnapshot.projectsError}。表示中の情報は最新ではない可能性があります。</p>}
          {decisionWorktreePending && <p className="agent-timeline-empty" role="status">現在の台帳を取得中です。報告先の判定を保留しています。</p>}
          {!currentLoading && !decisionWorktreePending && !displaySnapshot.projectsError && filteredCurrentRows.length === 0 && currentEmptyMessage !== null && <p className="agent-timeline-empty" role="status">{currentEmptyMessage}</p>}
          {filteredCurrentRows.length > 0 && <>
            <div className="agent-timeline-current-group">
              <h4>未確認の判断待ち · {decisionCount}件<span className="agent-timeline-decision-counts">{AGENT_DECISION_STATUSES.map((status) => `${statusLabels[status]} ${currentGroups.decisionCounts[status]}件`).join(" · ")}</span></h4>
              {decisionCount > 0 && <details className="agent-timeline-decision-projects" open={decisionProjectsOpen} onToggle={(event) => setDecisionProjectsOpen(event.currentTarget.open)}>
                <summary>プロジェクト別の未確認件数</summary>
                {decisionProjectsOpen && <ul className="agent-timeline-list">
                  {projectOptions.filter(([id]) => currentGroups.decisionCountsByProject.has(id)).map(([id, label]) => <li key={id}>
                    <button type="button" className="agent-timeline-pause agent-timeline-decision-project-filter" title="このプロジェクトで絞り込む" disabled={scoped} aria-pressed={filterOptions.projectId === id} onClick={() => setProjectFilter(id)}>
                      {label} · {currentGroups.decisionCountsByProject.get(id)}件
                    </button>
                  </li>)}
                </ul>}
              </details>}
              {decisionCount > 0 && <div className="agent-timeline-decision-controls">
                <label><span>同じ状態内の順序（最終報告時刻）</span><select value={oldestDecisionFirst ? TIMELINE_SORT_OLDEST : TIMELINE_SORT_NEWEST} onChange={(event) => setOldestDecisionFirst(event.target.value === TIMELINE_SORT_OLDEST)}>
                  <option value={TIMELINE_SORT_NEWEST}>新しい順</option>
                  <option value={TIMELINE_SORT_OLDEST}>古い順</option>
                </select></label>
                <CopyButton value={decisionCopyText} label="未確認の判断待ちをコピー" />
              </div>}
              {recentDecisions.length > 0 && <><h5>直近 · {recentDecisions.length}件</h5>{renderCurrentRows(recentDecisions, null)}</>}
              {oldDecisions.length > 0 && <details className="agent-timeline-old-reports" open={oldDecisionsOpen} onToggle={(event) => {
                if (event.target !== event.currentTarget) return;
                const open = event.currentTarget.open;
                setOldDecisionsOpen(open);
                if (open) setOldDecisionsOpened(true);
              }}>
                <summary id="agent-old-decisions-summary">古い判断待ち · {oldDecisions.length}件（最終報告から24時間以上）</summary>
                {oldDecisionsOpened && <>
                  <div className="agent-timeline-bulk-actions"><button type="button" className="agent-timeline-pause" onClick={() => bulkAcknowledge(oldDecisions, true)}>このグループを一括で確認済みにする</button><span>現在の絞り込みに一致する古い判断待ちが対象です。</span></div>
                  {renderCurrentRows(oldDecisions, "oldDecision")}
                </>}
              </details>}
              {unknown.length > 0 && <><h5>報告時刻未取得 · {unknown.length}件</h5>{renderCurrentRows(unknown, null)}</>}
            </div>
            {acknowledgedRows.length > 0 && <details className="agent-timeline-acknowledged"><summary id="agent-acknowledged-summary">確認済み · {acknowledgedRows.length}件</summary><div className="agent-timeline-bulk-actions"><button type="button" className="agent-timeline-pause" onClick={() => bulkAcknowledge(acknowledgedRows, false)}>このグループを一括で未確認に戻す</button><span>現在の絞り込みに一致する確認済みの報告が対象です。</span></div>{renderCurrentRows(acknowledgedRows, null)}</details>}
            <div className="agent-timeline-current-group"><h4>実行中として報告 · {currentGroups.active.length}件</h4>{renderCurrentRows(currentGroups.active, null)}</div>
            {currentGroups.finished.length > 0 && <div className="agent-timeline-current-group"><h4>直近の完了・中断 · {currentGroups.finished.length}件</h4>{renderCurrentRows(currentGroups.finished, null)}</div>}
            {currentGroups.old.length > 0 && <details className="agent-timeline-old-reports"><summary>古い報告 · {currentGroups.old.length}件</summary>{renderCurrentRows(currentGroups.old, null)}</details>}
            {currentGroups.unknown.length > 0 && <div className="agent-timeline-current-group"><h4>報告時刻未取得 · {currentGroups.unknown.length}件</h4>{renderCurrentRows(currentGroups.unknown, null)}</div>}
          </>}
        </section>

        <section className="agent-timeline-history" aria-labelledby="agent-timeline-history-title">
          <div className="agent-timeline-section-heading">
            <h3 id="agent-timeline-history-title" tabIndex={-1}>履歴
              {historyTarget !== null && <span title={historyTarget.projectId}> · {projectLabel(projectById.get(historyTarget.projectId), historyTarget.projectId)} · {
                "asOf" in historyTarget ? <><time dateTime={historyTarget.asOf}>{exactTime(historyTarget.asOf)}</time>以前</>
                  : "readWorktree" in historyTarget ? <>読了位置 #{historyTarget.afterSequence} の後 · <code>{historyTarget.readWorktree}</code></>
                  : "worktrees" in historyTarget ? <>2つのworktree{historyTarget.through !== null && <> · <time dateTime={historyTarget.through}>{exactTime(historyTarget.through)}</time>以前</>}</>
                  : "branch" in historyTarget ? historyTarget.branch : <code>{historyTarget.worktree}</code>
              }</span>}
            </h3>
            <span>{history.length} / {events.length}件</span>
          </div>
          {historyLocation !== null && <button type="button" className="agent-timeline-pause" onClick={() => openHistory(null)}>{"branch" in historyLocation ? "ブランチ条件を解除" : "worktree条件を解除"}</button>}
          {historyAfterRead !== null && <button type="button" className="agent-timeline-pause" onClick={() => openHistory(null)}>読了位置の条件を解除</button>}
          <details className="agent-timeline-read-positions">
            <summary ref={readPositionsSummary}>読了位置から再開</summary>
            {visibleReadPositions.length === 0
              ? <p className="agent-timeline-caption">この表示範囲に保存された読了位置はありません。</p>
              : <ul className="agent-timeline-list">
                {visibleReadPositions.map((position) => <li key={JSON.stringify([position.projectId, position.worktree])}>
                  <button type="button" className="agent-timeline-pause agent-timeline-resume-reading" disabled={isPaused}
                    onClick={() => openHistory({ projectId: position.projectId, readWorktree: position.worktree, afterSequence: position.sequence })}>
                    {projectLabels.get(position.projectId) ?? "プロジェクト名未取得"} · <code>{position.worktree}</code> · #{position.sequence} の後を読む
                  </button>
                  <button type="button" className="agent-timeline-pause" aria-label={`読了位置を解除 ${position.projectId} · ${position.worktree}`}
                    onClick={() => clearReadPosition(position)}>読了位置を解除</button>
                </li>)}
              </ul>}
          </details>
          {readPositionsIssue && <p className="agent-timeline-caption" role="status">読了位置を更新・復元できませんでした。</p>}
          <form className="agent-timeline-filter-grid agent-timeline-history-form" onSubmit={(event) => {
            event.preventDefault();
            openHistoryAsOf();
          }}>
            <label className="agent-timeline-filter-search"><span>履歴を読み始めるプロジェクト</span>
              <select required disabled={scoped} value={asOfProjectId === null ? "" : asOfProjectId} onChange={(event) => {
                setHistoryProjectId(event.target.value);
                setFirstWorktree("");
                setSecondWorktree("");
              }}>
                <option value="">プロジェクトを選択</option>
                {projectOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
            <label className="agent-timeline-filter-search"><span>基準日時（ブラウザの現地時刻）</span>
              <input type="datetime-local" required value={historyDateTime} onChange={(event) => {
                setHistoryDateTime(event.target.value);
                setHistoryDateTimeError(false);
              }} />
            </label>
            <div className="agent-timeline-history-actions agent-timeline-filter-search">
              <button type="submit" className="agent-timeline-pause" disabled={isPaused || asOfProjectId === null}>指定日時から読み込む</button>
              {historyAsOf !== null && <button type="button" className="agent-timeline-pause" onClick={() => openHistory(null)}>指定日時を解除</button>}
            </div>
            <fieldset className="agent-timeline-worktree-pair agent-timeline-filter-search">
              <legend>2つのworktreeの履歴</legend>
              {[
                { label: "1つ目のworktree", selected: firstWorktree, other: secondWorktree, setSelected: setFirstWorktree },
                { label: "2つ目のworktree", selected: secondWorktree, other: firstWorktree, setSelected: setSecondWorktree },
              ].map(({ label, selected, other, setSelected }) => (
                <label key={label}><span>{label}</span>
                  <select value={selected} onChange={(event) => setSelected(event.target.value)}>
                    <option value="">{asOfProjectId === null || asOfProjectId === "" ? "先にプロジェクトを選択" : worktreeOptions.length === 0 ? "worktree未取得" : "worktreeを選択"}</option>
                    {worktreeOptions.map(([path, branch]) => <option key={path} value={path} disabled={path === other}>{branchLabel(branch)} · {path}</option>)}
                  </select>
                </label>
              ))}
              <div className="agent-timeline-history-actions">
                <button type="button" className="agent-timeline-pause agent-timeline-compare-worktrees" disabled={!canOpenPair} onClick={openHistoryPair}>2つのworktreeを読み込む</button>
                {historyPair !== null && <button type="button" className="agent-timeline-pause" onClick={() => openHistory(null)}>2つのworktreeの条件を解除</button>}
              </div>
            </fieldset>
          </form>
          {historyDateTimeError && <p className="agent-timeline-empty agent-timeline-error" role="alert">基準日時を有効な現地時刻で指定してください。</p>}
          <div className="agent-timeline-history-actions">
            <label className="agent-timeline-history-check"><input type="checkbox" checked={onlyStatusChanges} onChange={(event) => {
              setOnlyStatusChanges(event.target.checked);
              if (event.target.checked) setHistorySession(null);
            }} />作業状態が変わった報告のみ</label>
            <label className="agent-timeline-history-check"><input type="checkbox" checked={onlyDecisionChanges} onChange={(event) => {
              setOnlyDecisionChanges(event.target.checked);
              if (event.target.checked) setHistorySession(null);
            }} />判断依頼が変わった報告のみ</label>
            <label className="agent-timeline-history-check agent-timeline-work-resumption-filter"><input type="checkbox" checked={onlyWorkResumptions} onChange={(event) => {
              setOnlyWorkResumptions(event.target.checked);
              if (event.target.checked) setHistorySession(null);
            }} />作業再開の報告のみ</label>
            {historySession !== null && <button type="button" className="agent-timeline-pause" title={historySession.taskId} onClick={() => {
              setHistorySession(null);
              window.requestAnimationFrame(() => { document.getElementById("agent-timeline-history-title")?.focus(); });
            }}>セッション条件を解除</button>}
          </div>
          <p className="agent-timeline-caption">
            {historyAfterRead !== null ? "保存した読了位置より後の報告を報告番号順に表示します。"
              : historyPair !== null ? <>選んだworktreeの履歴を報告番号の小さい順に表示します。<br /><code>{historyPair.worktrees[0]}</code><br /><code>{historyPair.worktrees[1]}</code><br /></>
              : historyAsOf !== null ? "指定日時以前の履歴を取得します。"
              : historyLocation === null
              ? "全体の履歴を新しいものから読み込みます。"
              : "branch" in historyLocation ? "このブランチの履歴を取得します。" : "このworktreeの履歴を取得します。"}
            検索・日付などの条件は、読み込んだ履歴に適用します。ライフサイクルは状態報告と区別しています。
          </p>
          {historyDetails.dateWindow.error && <p className="agent-timeline-empty agent-timeline-error" role="alert">{historyDetails.dateWindow.error}</p>}
          {history.length === 0 && initialHistoryLoading && events.length === 0 && <p className="agent-timeline-empty" role="status">履歴を取得中…</p>}
          {!initialHistoryLoading && initialHistoryError && <>
            <p className="agent-timeline-empty agent-timeline-error" role="alert">履歴を取得できませんでした。{initialHistoryError}</p>
            <button type="button" disabled={isPaused && scopedHistory === null} onClick={scopedHistory === null ? refreshAgentEvents : loadScopedPage}>再取得</button>
          </>}
          {history.length === 0 && !initialHistoryLoading && !initialHistoryError && !historyDetails.dateWindow.error && events.length === 0 && <p className="agent-timeline-empty" role="status">{historyTarget === null ? "保存されたagentイベントはありません。" : "この対象のagentイベントはありません。"}</p>}
          {history.length === 0 && !initialHistoryLoading && !initialHistoryError && !historyDetails.dateWindow.error && events.length > 0 && <p className="agent-timeline-empty" role="status">条件に一致する取得済み履歴はありません。</p>}
          {sessionIntervals.length > 0 && <SessionIntervals intervals={sessionIntervals} />}
          {history.length > 0 && <HistoryList events={history} projectById={projectById} repos={reposLoading ? null : repos} decisionChanges={decisionChanges} previousStatuses={previousStatuses} previousReports={previousReports} waitingIntervals={waitingIntervals} combined={historyPair !== null} readControls={{ positions: readPositions, onMarkRead: markRead }} onOpenSession={openSessionHistory} />}
          {olderHistoryError && <p className="agent-timeline-empty agent-timeline-error" role="alert">古い履歴を取得できませんでした。{olderHistoryError}</p>}
          {canLoadOlderHistory && <button type="button" disabled={olderHistoryLoading || isPaused} onClick={scopedHistory === null ? loadOlderEvents : loadScopedPage}>{olderHistoryLoading ? "履歴を取得中…" : "さらに読み込む"}</button>}
          <div className="agent-timeline-history-actions">
            <button type="button" className="agent-timeline-export" disabled={history.length === 0} onClick={() => downloadTimelineCsv(history, setExportStatus)} aria-label="絞り込み済み履歴をCSV保存">絞り込み済み履歴をCSV保存</button>
            <span className="agent-timeline-export-status" role={exportStatus === "CSVを保存できませんでした。" ? "alert" : "status"} aria-live="polite">{exportStatus}</span>
          </div>
        </section>
      </div>
    </aside>
  );
}
