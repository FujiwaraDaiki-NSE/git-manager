"use client";

import { AgentDecisionDetails } from "./agent-decision";
import { resolveBranchCommits } from "./branch-commits.mjs";
import { WorktreeOverlaps, CommitSearch, RecoveryCandidates, PatchEquivalence } from "./repository-investigations";
import { projectSnapshotFreshness } from "./agent-attention.mjs";
import { FetchFacts, OperationFacts, DestinationFacts } from "./git-state-facts";
import PatchView from "./patch-view";
import StashExplorer from "./stash-explorer";
import TagExplorer from "./tag-explorer";
import RepositoryFiles from "./repository-files";
import ContentSearch from "./content-search";
import IgnoreInspector from "./ignore-inspector";
import FileAttributes from "./file-attributes";
import ConflictInspector from "./conflict-inspector";
import CommitContainment from "./commit-containment";
import { isContainmentHash } from "./commit-containment-tools.mjs";
import TreeSizes from "./tree-sizes";
import ReflogExplorer from "./reflog-explorer";
import CommitCompare from "./commit-compare";
import FileHistoryExplorer from "./file-history-explorer";
import WorktreeExplorer from "./worktree-explorer";
import PrExplorer from "./pr-explorer";
import { openPullRequestLabels, validHttpUrl } from "./pr-tools.mjs";
import BranchFlowSections from "./branch-flow-sections";
import { commitHeader } from "./branch-history-tools.mjs";
import CommitFiles from "./commit-files";
import GitGuide from "./git-guide";
import BranchTimeline from "./branch-timeline";
import { laneRecordedMerges } from "./lane-relations.mjs";
import { edgeDisplayLabel } from "./branch-relations-tools.mjs";

import Link from "next/link";
import { homeReturnHref } from "./home-overview.mjs";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { missingLocalTrackingRefLabel, upstreamLabel } from "./upstream-label.mjs";
import { PaneSeparator, paneStyle, usePaneWidth } from "./ui-preferences";
import CopyButton from "./copy-button";
import { commandTarget, worktreeCommand } from "./next-command-tools.mjs";
import "./activity-explorer.css";
import "./lane-explorer.css";
import ShortcutHelp from "./shortcut-help";
import ProjectSwitcher from "./project-switcher";
import ThemeControl from "./theme-control";
import RescanControl from "./rescan-control";
import RepoDetail, { type DetailTab } from "./repo-detail";
import { fetchCommitDetail } from "./repo-detail-tools.mjs";
import { agentDecisionReportTimes, agentReportKey, agentStateLabel, agentTaskState, mergeProjectAgentEvent } from "./agent-overview.mjs";
import { canDisplayProject, parseProjectUrl, projectRequestRange, resolveGitDetail, shouldFoldMergedLane, updateProjectUrl } from "./project-flow.mjs";
import { activityMatchesSearch, checkedOutWorktreePaths, compareActivityEvents, laneMatchesFilter, normalizedSearchQuery, sortWorkLanes } from "./project-search.mjs";
import {
  activityAuthors,
  activityBranches,
  activityCsv,
  activityDateRangeError,
  activityMarkdown,
  AUTHOR_FILTER_PREFIX,
  BRANCH_FILTER_PREFIX,
  decodeFilterValue,
  encodeActivityAuthor,
  encodeActivityBranch,
  filterActivityDetails,
  hasUnknownAuthor,
  hasUnknownBranch,
  localCalendarDate,
  UNKNOWN_AUTHOR_FILTER,
  UNKNOWN_BRANCH_FILTER,
} from "./activity-explorer-tools.mjs";
import { type LaneUpstreamFilter, type LaneAgentFilter, decodeAuthorFilter, filterWorkLanes, LANE_AGENT_FILTERS, encodeLaneAuthor, hasUnknownLaneAuthor, laneCsv, laneAuthors, laneMatchesUpstream, laneSummaryMarkdown, laneUpstreamState, LANE_UPSTREAM_FILTERS, LANE_UPSTREAM_LABELS, UNKNOWN_LANE_AUTHOR_FILTER } from "./lane-explorer-tools.mjs";
import { useRepoStream } from "./repo-stream";
import type {
  CommitDetail,
  ProjectBranchCommit,
  ProjectEvent,
  ProjectLane,
  ProjectResponse,
  Repo,
  AgentEvent,
  AgentTask,
} from "./types";

type ControlTab = "flow" | "lanes" | "activity" | "files" | "info";
type TimeRange = "current" | "24h" | "7d" | "all";
type ActivityFilter = "all" | "commit" | "edit" | "test" | "review" | "input";
type ActivityOrder = "newest" | "oldest";
type LaneFilter = "all" | "dirty" | "conflict" | "ahead" | "behind" | "worktree";
type LaneOrder = "name" | "latest" | "attention";
type LoadState = "idle" | "loading" | "ready" | "error";
type CopyStatus = "idle" | "success" | "error";
type ProjectUrlChanges = Record<string, string | number | boolean | null | undefined>;

const tabs: { id: ControlTab; label: string; short: string }[] = [
  { id: "flow", label: "ブランチ", short: "BRANCHES" },
  { id: "lanes", label: "作業一覧", short: "LANES" },
  { id: "activity", label: "アクティビティ", short: "ACTIVITY" },
  { id: "files", label: "ファイル", short: "FILES" },
  { id: "info", label: "プロジェクト情報", short: "INFO" },
];

const ranges: { id: TimeRange; label: string }[] = [
  { id: "current", label: "各ブランチの先端" },
  { id: "24h", label: "24時間" },
  { id: "7d", label: "7日" },
  { id: "all", label: "全期間" },
];

const activityFilters: { id: ActivityFilter; label: string }[] = [
  { id: "all", label: "すべて" },
  { id: "commit", label: "コミット" },
  { id: "edit", label: "編集" },
  { id: "test", label: "テスト" },
  { id: "review", label: "レビュー" },
  { id: "input", label: "入力待ち" },
];

async function writeClipboard(value: string) {
  if (typeof navigator === "undefined" || !navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

function relativeTime(iso: string | null | undefined) {
  if (!iso) return "未取得";
  const value = new Date(iso).getTime();
  if (Number.isNaN(value)) return "未取得";
  const seconds = Math.max(0, Math.floor((Date.now() - value) / 1000));
  if (seconds < 60) return "たった今";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分前`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}時間前`;
  if (seconds < 2_592_000) return `${Math.floor(seconds / 86_400)}日前`;
  return `${Math.floor(seconds / 2_592_000)}ヶ月前`;
}

function exactDate(iso: string | null | undefined) {
  if (!iso) return "未取得";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "未取得" : date.toLocaleString("ja-JP");
}

function shortHash(hash: string | null | undefined) {
  return hash ? hash.slice(0, 8) : "未取得";
}

function laneLabel(lane: ProjectLane) {
  return lane.historical ? lane.name : lane.branch || "detached HEAD";
}

function laneMergeSummary(lane: ProjectLane, project: ProjectResponse) {
  if (!project.branch_connections) return "取り込み記録未取得";
  const { incoming, outgoing } = laneRecordedMerges(project.branch_connections, lane);
  return [...outgoing, ...incoming].map((edge) => edgeDisplayLabel(edge, project.branch_connections?.refs ?? [])).join(" / ") || "確定した取り込み記録なし";
}

function laneState(lane: ProjectLane, defaultBranch: string | null = null) {
  if (lane.historical) return "履歴";
  if (lane.conflict === true) return "競合";
  if (lane.dirty === true) return "変更あり";
  if (lane.worktree_state === "prunable") return "作業先なし";
  if (lane.worktree_state === "locked") return "ロック中";
  if (defaultBranch && lane.branch === defaultBranch) return "既定";
  if (lane.merged === true) return "統合済み";
  if (lane.unborn === true) return "初回コミット前";
  if (lane.detached === true) return "ブランチ未接続";
  if (lane.error) return "Git情報未取得";
  if (lane.dirty === false) return "変更なし";
  return "作業状態 未取得";
}

function laneStateClass(lane: ProjectLane, defaultBranch: string | null = null) {
  if (lane.conflict === true) return "lane-state-danger";
  if (lane.dirty === true || lane.worktree_state === "prunable" || lane.worktree_state === "locked")
    return "lane-state-warn";
  if (defaultBranch && lane.branch === defaultBranch) return "lane-state-ok";
  if (lane.merged === true || lane.dirty === null) return "lane-state-muted";
  if (lane.error) return "lane-state-warn";
  return "lane-state-ok";
}

function isFoldedMerged(lane: ProjectLane) {
  // A branch tip can be reachable from HEAD while its linked worktree still
  // contains uncommitted/conflicting Git facts. Prunable worktrees are the
  // exception: Git has explicitly reported that their checkout is gone, so
  // they belong in the completed/default folded group even if is_worktree is
  // still true in the stale snapshot.
  return shouldFoldMergedLane(lane);
}

function currentLaneAgent(lane: ProjectLane) {
  return lane.agent;
}

function laneNextPhaseOrAttention(lane: ProjectLane) {
  const attention = currentLaneAgent(lane)?.attention;
  return lane.next_phase || (attention ? agentStateLabel(attention) : "未取得");
}


function agentElapsed(occurredAt: string | null | undefined) {
  if (!occurredAt) return "経過時間 未取得";
  const time = new Date(occurredAt).getTime();
  if (Number.isNaN(time)) return "経過時間 未取得";
  const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (seconds < 60) return "経過 1分未満";
  if (seconds < 3600) return `経過 ${Math.floor(seconds / 60)}分`;
  if (seconds < 86400) return `経過 ${Math.floor(seconds / 3600)}時間`;
  return `経過 ${Math.floor(seconds / 86400)}日`;
}

function AgentFact({ task, branch }: { task: AgentTask | null | undefined; branch?: string | null }) {
  if (!task) return <span className="agent-unknown">agent報告なし</span>;
  const state = agentTaskState(task);
  return (
    <div className="agent-fact">
      <AgentDecisionDetails decision={task.decision} />
      <strong title={state === "merge_ready" ? "agentによる準備完了の報告です。実際のマージ可否を保証しません。" : undefined}>{agentStateLabel(state)}</strong>
      <span>{branch || task.branch || "ブランチ未取得"}</span>
      {task.phase && task.phase !== state && <span>{agentStateLabel(task.phase)}</span>}
      <span>{task.summary || "報告内容なし"}</span>
      <time dateTime={task.occurred_at ?? undefined}>{agentElapsed(task.occurred_at)}</time>
      {task.attention && task.attention !== task.status && <em>{agentStateLabel(task.attention)}</em>}
    </div>
  );
}

function valueOrUnknown(value: string | number | null | undefined) {
  return value === null || value === undefined || value === "" ? "未取得" : String(value);
}

function agentCount(project: ProjectResponse, key: keyof ProjectResponse["agent_priority_counts"]) {
  const value = project.agent_priority_counts?.[key];
  return value === null || value === undefined ? "未取得" : value;
}

function projectFromUrl() {
  return projectFromSearch(typeof window === "undefined" ? "" : window.location.search);
}

function projectFromSearch(search: string) {
  const parsed = parseProjectUrl(search);
  return {
    path: parsed.path,
    tab: parsed.tab as ControlTab,
    flowSection: parsed.flowSection,
    range: parsed.range as TimeRange,
    merged: parsed.merged,
    event: parsed.event,
    lane: parsed.lane,
    branchRow: parsed.branchRow,
    relationRef: parsed.relationRef,
    gitPath: parsed.gitPath,
    gitTab: parsed.gitTab,
    at: parsed.at,
    laneQuery: parsed.laneQuery,
    laneFilter: parsed.laneFilter as LaneFilter,
    laneOrder: parsed.laneOrder as LaneOrder,
    laneAuthorFilter: parsed.laneAuthorFilter,
    laneUpstreamFilter: parsed.laneUpstreamFilter as LaneUpstreamFilter,
    laneAgentFilter: parsed.laneAgentFilter as LaneAgentFilter,
    activityQuery: parsed.activityQuery,
    activityFilter: parsed.activityFilter as ActivityFilter,
    activityOrder: parsed.activityOrder as ActivityOrder,
    activityAuthorFilter: parsed.activityAuthorFilter,
    activityBranchFilter: parsed.activityBranchFilter,
    activityStartDate: parsed.activityStartDate,
    activityEndDate: parsed.activityEndDate,
    invalidParams: parsed.invalidParams,

  };
}

function useProjectUrl() {
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  const [state, setState] = useState(projectFromUrl);
  useEffect(() => {
    const sync = () => setState(projectFromUrl());
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  useEffect(() => {
    // Next's soft navigation updates searchParams without dispatching a
    // browser popstate event.  Subscribe to the router-owned URL as well as
    // the native history event so a Link always supplies its path on mount.
    setState(projectFromSearch(search));
  }, [search]);
  const update = useCallback((changes: ProjectUrlChanges, historyMode: "push" | "replace" = "push") => {
    const nextHref = updateProjectUrl(window.location.href, changes);
    const nextState = projectFromSearch(new URL(nextHref, window.location.origin).search);
    // Keep tab/range/selection navigable with browser back/forward. Slider
    // drags are the high-frequency exception and replace only the observation
    // point until the user chooses another URL-level control.
    const replace = historyMode === "replace" || (Object.keys(changes).length === 1 && Object.prototype.hasOwnProperty.call(changes, "at"));
    const gitDetailPushed = nextState.gitPath !== null && nextState.gitTab !== null
      && (replace ? window.history.state?.gitDetailPushed === true : typeof changes.gitPath === "string");
    window.history[replace ? "replaceState" : "pushState"](gitDetailPushed ? { gitDetailPushed } : {}, "", nextHref);
    setState(nextState);
  }, []);
  return { state, update };
}

const laneFilters: { id: LaneFilter; label: string }[] = [
  { id: "all", label: "すべて" },
  { id: "dirty", label: "変更あり" },
  { id: "conflict", label: "競合" },
  { id: "ahead", label: "未push" },
  { id: "behind", label: "未pull" },
  { id: "worktree", label: "チェックアウト中" },
];

function commitEventForBranch(project: ProjectResponse, hash: string, branch: string | null, lane: ProjectLane | null, metadata: ProjectBranchCommit | null = null): ProjectEvent {
  const existing = project.events.find((event) => event.type === "commit" && event.commit_hash === hash);
  return {
    ...(existing ?? {}),
    id: existing?.id ?? `branch-row:${hash}`,
    occurred_at: metadata?.date ?? existing?.occurred_at ?? null,
    observed_at: existing?.observed_at ?? project.observed_at,
    type: "commit",
    source: "git",
    project_id: project.id,
    worktree: lane?.path ?? null,
    branch,
    lane_id: lane?.id ?? null,
    lane_names: branch ? [branch] : lane?.branch ? [lane.branch] : [],
    commit_hash: hash,
    subject: metadata?.subject ?? existing?.subject ?? null,
    author: metadata?.author ?? existing?.author ?? null,
    parents: metadata?.parents ?? existing?.parents ?? [],
    stats: existing?.stats ?? null,
  };
}

function LaneSummary({ lane, defaultBranch }: { lane: ProjectLane; defaultBranch: string | null }) {
  const upstreamState = laneUpstreamState(lane);
  return <><span className={`lane-state ${laneStateClass(lane, defaultBranch)}`}>{laneState(lane, defaultBranch)}</span><span className={`lane-sync-state lane-sync-${upstreamState}`}>{LANE_UPSTREAM_LABELS[upstreamState]}</span><AgentFact branch={lane.branch} task={currentLaneAgent(lane)} /></>;
}

function WorkLanes({
  searchQuery, onSearch, filter, onFilter, order, onOrder,
  authorFilter, onAuthorFilter, upstreamFilter, onUpstreamFilter, agentFilter, onAgentFilter, onResetFilters,
  project,
  selectedLane,
  onSelectLane,
  onOpenGit,
  showMerged,
  onShowMergedChange,
}: {
  searchQuery: string; onSearch: (query: string) => void; filter: LaneFilter; onFilter: (filter: LaneFilter) => void; order: LaneOrder; onOrder: (order: LaneOrder) => void;
  authorFilter: string; onAuthorFilter: (value: string) => void;
  upstreamFilter: LaneUpstreamFilter; onUpstreamFilter: (value: LaneUpstreamFilter) => void;
  agentFilter: LaneAgentFilter; onAgentFilter: (value: LaneAgentFilter) => void;
  onResetFilters: () => void;
  project: ProjectResponse;
  selectedLane: string | null;
  onSelectLane: (lane: ProjectLane) => void;
  onOpenGit: (lane: ProjectLane) => void;
  showMerged: boolean;
  onShowMergedChange: (value: boolean) => void;
}) {
  const [exportStatus, setExportStatus] = useState("");
  const laneTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (selectedLane !== null || !laneTrigger.current) return;
    laneTrigger.current.focus({ preventScroll: true });
    laneTrigger.current.scrollIntoView({ block: "center" });
    laneTrigger.current = null;
  }, [selectedLane]);
  const openLane = (lane: ProjectLane, trigger: HTMLButtonElement) => {
    onSelectLane(lane);
    laneTrigger.current = window.matchMedia("(max-width: 1199px)").matches ? trigger : null;
    if (!laneTrigger.current) return;
    requestAnimationFrame(() => {
      const heading = document.getElementById("lane-detail-heading");
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView({ block: "center" });
    });
  };
  const normalizedQuery = normalizedSearchQuery(searchQuery);
  const checkoutPaths = useMemo(() => checkedOutWorktreePaths(project.worktrees), [project.worktrees]);
  const upstreamFilters = useMemo(() => LANE_UPSTREAM_FILTERS.map((id) => ({ id: id as LaneUpstreamFilter, label: LANE_UPSTREAM_LABELS[id] })), []);
  const relationLaneIds = useMemo(() => new Set(project.merge_relations.flatMap((relation) => (
    [relation.source_lane_id, relation.target_lane_id].filter((id): id is string => id !== null)
  ))), [project.merge_relations]);
  const visibleLanes = useMemo(
    () => project.lanes.filter((lane) => showMerged || relationLaneIds.has(lane.id) || lane.branch === project.default_branch || !isFoldedMerged(lane)),
    [project.lanes, relationLaneIds, showMerged, project.default_branch],
  );
  const { matchingGit, matchingUpstream, matchingBoth } = useMemo(
    () => filterWorkLanes(visibleLanes, checkoutPaths, { query: normalizedQuery, filter, authorFilter, upstreamFilter, agentFilter }),
    [agentFilter, authorFilter, checkoutPaths, filter, normalizedQuery, upstreamFilter, visibleLanes],
  );
  const lanes = useMemo(() => sortWorkLanes(matchingBoth, order), [matchingBoth, order]);
  const authors = useMemo(() => laneAuthors(visibleLanes), [visibleLanes]);
  const includesUnknownAuthor = useMemo(() => hasUnknownLaneAuthor(visibleLanes), [visibleLanes]);
  const handoffSummary = useMemo(() => laneSummaryMarkdown(project, lanes), [lanes, project]);
  const activeFilters = normalizedQuery.length > 0 || filter !== "all" || authorFilter !== "" || upstreamFilter !== "all" || agentFilter !== "all";
  useEffect(() => {
    setExportStatus("");
  }, [project.id, project.main_path]);
  useEffect(() => {
    setExportStatus("");
  }, [agentFilter, authorFilter, filter, normalizedQuery, upstreamFilter]);
  const exportCsv = useCallback(() => {
    if (lanes.length === 0) return;
    const url = URL.createObjectURL(new Blob([laneCsv(lanes)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${project.name.replace(/[^A-Za-z0-9._-]+/g, "-") || "gitdash"}-lanes.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setExportStatus(`${lanes.length}件のCSV保存を開始しました`);
  }, [lanes, project.name]);
  const mergedCount = project.lanes.filter((lane) => lane.branch !== project.default_branch && !relationLaneIds.has(lane.id) && isFoldedMerged(lane)).length;
  return (
    <section className="lanes-section" aria-labelledby="lanes-title">
      <div className="section-heading-row">
        <div>

          <h3 id="lanes-title">作業一覧</h3>
          <p className="section-copy">ブランチごとの状態と、次に確認したいことをまとめています。Git状態は取得時点の情報です。ターミナル操作後は「再走査」で更新できます。</p>
        </div>
        {mergedCount > 0 && <button className="subtle-button" type="button" onClick={() => onShowMergedChange(!showMerged)}>{showMerged ? "統合済みを折り畳む" : `統合済み・完了を表示 (${mergedCount})`}</button>}
      </div>
      <div className="project-search-toolbar lane-explorer-tools" role="search" aria-label="作業レーンを検索・絞り込み">
        <label>
          <span>検索</span>
          <input aria-label="作業レーンを検索" type="search" value={searchQuery} onChange={(event) => onSearch(event.target.value)} placeholder="ブランチ・パス・名前・agent報告" />
        </label>
        <button className="subtle-button" type="button" disabled={!searchQuery} onClick={() => onSearch("")}>検索をクリア</button>
        <label><span>並び順</span><select aria-label="作業一覧の並び順" value={order} onChange={(event) => onOrder(event.target.value as LaneOrder)}><option value="name">名前</option><option value="attention">要確認順</option><option value="latest">最新コミット順</option></select></label>
        <label className="lane-explorer-author-filter"><span>最終コミット作成者（完全一致）</span><select aria-label="最終コミット作成者で絞り込み" value={authorFilter} onChange={(event) => onAuthorFilter(event.target.value)}><option value="">すべて</option>{authors.map((author) => <option key={author} value={encodeLaneAuthor(author)}>{author}</option>)}{authorFilter !== "" && authorFilter !== UNKNOWN_LANE_AUTHOR_FILTER && !authors.some((author) => encodeLaneAuthor(author) === authorFilter) && <option value={authorFilter}>{decodeAuthorFilter(authorFilter).value}（候補なし）</option>}{(includesUnknownAuthor || authorFilter === UNKNOWN_LANE_AUTHOR_FILTER) && <option value={UNKNOWN_LANE_AUTHOR_FILTER}>作成者未取得</option>}</select></label>
        <label><span>agent状態（完全一致）</span><select aria-label="agent状態で絞り込み" value={agentFilter} onChange={(event) => onAgentFilter(event.target.value as LaneAgentFilter)}>{LANE_AGENT_FILTERS.map((value) => <option key={value} value={value}>{value === "all" ? "すべて" : agentStateLabel(value === "unknown" ? null : value)}</option>)}</select></label>
        <div className="lane-explorer-actions">
          <span className="lane-explorer-status" role="status">{lanes.length} / {visibleLanes.length} 件</span>
          {activeFilters && <button className="subtle-button" type="button" onClick={onResetFilters}>絞り込みをすべて解除</button>}
          <button className="subtle-button" type="button" disabled={lanes.length === 0} onClick={exportCsv}>一致するレーンをCSV保存</button>
          {lanes.length > 0 && <CopyButton value={handoffSummary} label="一致する作業レーンの概要をコピー" />}
          {exportStatus && <span className="lane-explorer-status" role="status">{exportStatus}</span>}
        </div>
      </div>
      <div className="lane-filters" role="group" aria-label="作業の状態で絞り込み">{laneFilters.map((item) => <button className="filter-button" type="button" key={item.id} aria-pressed={filter === item.id} onClick={() => onFilter(item.id)}>{item.label}<span>{matchingUpstream.filter((lane) => laneMatchesFilter(lane, item.id, checkoutPaths)).length}</span></button>)}</div>
      <div className="lane-explorer-upstream-filters" role="group" aria-label="upstream の同期状態で絞り込み"><span>upstream</span>{upstreamFilters.map((item) => <button className="filter-button" type="button" key={item.id} aria-pressed={upstreamFilter === item.id} onClick={() => onUpstreamFilter(item.id)}>{item.label}<span>{matchingGit.filter((lane) => laneMatchesUpstream(lane, item.id)).length}</span></button>)}</div>
      <div className="lane-table-wrap">
        <table className="lane-table">
          <thead>
            <tr><th scope="col">作業</th><th scope="col">Git状態 / ブランチ作業</th><th scope="col">最終コミット</th><th scope="col">既定ブランチとの差</th><th scope="col">最新メッセージ</th><th scope="col">合流関係</th><th scope="col">次の工程 / 注意</th><th scope="col" aria-label="操作" /></tr>
          </thead>
          <tbody id="project-lane-results">
            {lanes.map((lane) => (
              <tr className={selectedLane === lane.id ? "is-selected" : ""} key={lane.id}>
                <td data-label="作業">
                  <button className="lane-name-button" type="button" onClick={(event) => openLane(lane, event.currentTarget)}>
                    <strong>{laneLabel(lane)}</strong>
                    <code>{shortHash(lane.head)}</code>
                    <span title={lane.path ?? undefined}>{lane.path ?? "作業ディレクトリなし"}</span>
                  </button>
                </td>
                <td data-label="Git状態 / ブランチ作業"><LaneSummary defaultBranch={project.default_branch} lane={lane} /></td>
                <td data-label="最終コミット">
                  <time dateTime={lane.last_commit?.date ?? undefined} title={exactDate(lane.last_commit?.date)}>{relativeTime(lane.last_commit?.date)}</time>
                  <span className="table-subvalue">{exactDate(lane.last_commit?.date)}</span>
                  <span className="table-subvalue">{lane.last_commit?.author ?? "作成者未取得"}</span>
                </td>
                <td className="mono-cell" data-label="既定ブランチとの差">{lane.default_ahead === null || lane.default_behind === null ? "未取得" : `ahead ${lane.default_ahead} · behind ${lane.default_behind}`}</td>
                <td className="lane-message" data-label="最新メッセージ"><span title={lane.last_commit?.subject}>{lane.unborn ? "まだコミットがありません" : lane.last_commit?.subject ?? "コミット未取得"}</span>{currentLaneAgent(lane)?.summary && <small>報告: {currentLaneAgent(lane)?.summary}</small>}</td>
                <td className="unknown-cell" data-label="合流関係">{laneMergeSummary(lane, project)}</td>
                <td className="unknown-cell" data-label="次の工程 / 注意">{laneNextPhaseOrAttention(lane)}</td>
                <td data-label="操作"><button className="table-action" type="button" disabled={!lane.path} title={!lane.path ? "このブランチには作業ディレクトリがありません" : undefined} onClick={() => onOpenGit(lane)}>Git詳細</button>{!lane.path && <small className="no-checkout">作業ディレクトリなし</small>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {lanes.length === 0 && <div className="empty-flow">{normalizedQuery ? "検索に一致する作業レーンはありません。" : "この条件に一致する作業レーンはありません。"}{activeFilters && <button className="subtle-button" type="button" onClick={onResetFilters}>絞り込みを解除</button>}</div>}
    </section>
  );
}

function ActivityBranches({ names }: { names: string[] }) {
  const [expanded, setExpanded] = useState(false);
  return <details className="activity-branches" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary>関連ブランチ {names.length} 件</summary>
    {expanded && <div>{names.map((name) => <code key={name}>{name}</code>)}</div>}
  </details>;
}

function activityAgentLabel(event: { kind?: string | null; status?: string | null; run_state?: string | null }) {
  if (event.kind === "lifecycle") return `ライフサイクル · ${event.run_state || "状態未取得"}`;
  return event.status ? agentStateLabel(event.status) : "ブランチ状態不明";
}

function ActivityView({ urlState, updateUrl, project, onSelect }: {
  urlState: ReturnType<typeof projectFromSearch>;
  updateUrl: ReturnType<typeof useProjectUrl>["update"];
  project: ProjectResponse;
  onSelect: (event: ProjectEvent) => void;
}) {
  const {
    activityQuery: searchQuery, activityOrder: order, activityFilter: filter,
    activityAuthorFilter: authorFilter, activityBranchFilter: branchFilter,
    activityStartDate: startDate, activityEndDate: endDate,
  } = urlState;
  const onSearch = (value: string) => updateUrl({ activityQuery: value }, "replace");
  const unifiedEvents = useMemo(() => project.events.map((event) => ({
    ...event,
    commit_hash: event.commit_hash ?? null,
    subject: event.source === "agent" ? event.summary ?? null : event.subject ?? null,
    author: event.source === "agent" ? event.agent_id ?? null : event.author ?? null,
    agent_state: event.source === "agent" ? event.status ?? null : null,
    task_id: event.source === "agent" ? event.task_id ?? null : null,
    status: event.source === "agent" ? event.status ?? null : null,
    kind: event.source === "agent" ? event.kind ?? null : null,
    agent_phase: event.source === "agent" ? event.phase ?? null : null,
    attention: event.source === "agent" ? event.attention ?? null : null,
  })), [project.events]);
  const projectIdentity = `${project.id}|${project.main_path}`;
  const normalizedQuery = normalizedSearchQuery(searchQuery);
  const filterEvents = useMemo(() => unifiedEvents.filter((event) => {
    if (filter === "all") return true;
    if (filter === "commit") return event.type === "commit";
    if (filter === "edit") return event.status === "implementing" || event.agent_phase === "implementing";
    if (filter === "test") return event.status === "testing" || event.agent_phase === "testing";
    if (filter === "review") return event.status === "review_required" || event.status === "reviewing" || event.agent_state === "review_required" || event.agent_state === "reviewing";
    return event.status === "waiting_for_user" || event.agent_state === "waiting_for_user";
  }), [filter, unifiedEvents]);
  const dateRangeError = activityDateRangeError(startDate, endDate);
  const detail = useMemo(() => filterActivityDetails(filterEvents, {
    authorFilter, branchFilter, startDate, endDate,
  }), [authorFilter, branchFilter, startDate, endDate, filterEvents]);
  const events = useMemo(() => detail.records
    .filter((event) => activityMatchesSearch(event, normalizedQuery))
    .sort((a, b) => compareActivityEvents(a, b, order)), [detail.records, normalizedQuery, order]);
  const authors = useMemo(() => activityAuthors(unifiedEvents), [unifiedEvents]);
  const branches = useMemo(() => activityBranches(unifiedEvents), [unifiedEvents]);
  const includesUnknownAuthor = useMemo(() => hasUnknownAuthor(unifiedEvents), [unifiedEvents]);
  const includesUnknownBranch = useMemo(() => hasUnknownBranch(unifiedEvents), [unifiedEvents]);
  const decodedAuthor = authorFilter && authorFilter !== UNKNOWN_AUTHOR_FILTER ? decodeFilterValue(authorFilter, AUTHOR_FILTER_PREFIX).value : null;
  const hasAuthor = decodedAuthor !== null && authors.includes(decodedAuthor);
  const decodedBranch = branchFilter && branchFilter !== UNKNOWN_BRANCH_FILTER ? decodeFilterValue(branchFilter, BRANCH_FILTER_PREFIX).value : null;
  const hasBranch = decodedBranch !== null && branches.includes(decodedBranch);
  const hasActiveFilters = Boolean(normalizedQuery || filter !== "all" || order !== "newest" || authorFilter || branchFilter || startDate || endDate);
  const viewKey = JSON.stringify([
    projectIdentity, project.range, normalizedQuery, filter, order,
    authorFilter, branchFilter,
    startDate, endDate,
  ]);
  const [page, setPage] = useState({ key: viewKey, limit: 100 });
  useEffect(() => { setPage({ key: viewKey, limit: 100 }); }, [viewKey]);
  const limit = page.key === viewKey ? page.limit : 100;
  const shown = events.slice(0, limit);
  const listRef = useRef<HTMLOListElement>(null);
  const nextRowRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (nextRowRef.current === null) return;
    const row = listRef.current?.children[nextRowRef.current] as HTMLElement | undefined;
    nextRowRef.current = null;
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "start" });
  }, [page]);
  const showMore = (nextLimit: number) => {
    nextRowRef.current = shown.length;
    setPage({ key: viewKey, limit: nextLimit });
  };
  const resetFilters = () => updateUrl({
    activityQuery: null, activityFilter: null, activityOrder: null, event: null,
    activityAuthorFilter: null, activityBranchFilter: null, activityStartDate: null, activityEndDate: null,
  });
  const downloadCsv = () => {
    if (!events.length) return;
    const blob = new Blob([activityCsv(events)], { type: "text/csv;charset=utf-8" });
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const safeName = project.name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").trim();
    link.href = href;
    link.download = `${safeName || "gitdash"}-activity.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 1000);
  };
  return (
    <section className="activity-section" aria-labelledby="activity-title">
      <div className="section-heading-row">
        <div><h3 id="activity-title">アクティビティ</h3><p className="section-copy">このプロジェクトで起きたことを、見やすい順番で確認できます。</p></div>
      </div>
      <div className="project-search-toolbar activity-explorer-toolbar" role="search" aria-label="アクティビティを絞り込む">
        <label>
          <span>検索</span>
          <input aria-label="アクティビティを検索" type="search" value={searchQuery} onChange={(event) => onSearch(event.target.value)} placeholder="件名・概要・担当者・ブランチ・セッションID・コミットSHA（前方一致）" />
        </label>
        <button className="subtle-button" type="button" disabled={!searchQuery} onClick={() => onSearch("")}>クリア</button>
        <label>
          <span>作成者（完全一致）</span>
          <select aria-label="作成者で完全一致の絞り込み" value={hasAuthor ? encodeActivityAuthor(decodedAuthor) : authorFilter ?? ""} onChange={(event) => updateUrl({ activityAuthorFilter: event.target.value })}>
            <option value="">すべての作成者</option>
            {authors.map((author) => <option key={author} value={encodeActivityAuthor(author)}>{author}</option>)}
            {authorFilter && authorFilter !== UNKNOWN_AUTHOR_FILTER && !hasAuthor && (
              <option value={authorFilter}>{decodedAuthor}（候補なし）</option>
            )}
            {(includesUnknownAuthor || authorFilter === UNKNOWN_AUTHOR_FILTER) && <option value={UNKNOWN_AUTHOR_FILTER}>作成者未取得</option>}
          </select>
        </label>
        <label>
          <span>関連ブランチ（完全一致）</span>
          <select aria-label="関連ブランチで完全一致の絞り込み" value={hasBranch ? encodeActivityBranch(decodedBranch) : branchFilter ?? ""} onChange={(event) => updateUrl({ activityBranchFilter: event.target.value })}>
            <option value="">すべての関連ブランチ</option>
            {branches.map((branch) => <option key={branch} value={encodeActivityBranch(branch)}>{branch}</option>)}
            {branchFilter && branchFilter !== UNKNOWN_BRANCH_FILTER && !hasBranch && (
              <option value={branchFilter}>{decodedBranch}（候補なし）</option>
            )}
            {(includesUnknownBranch || branchFilter === UNKNOWN_BRANCH_FILTER) && <option value={UNKNOWN_BRANCH_FILTER}>ブランチ未取得</option>}
          </select>
        </label>
        <label>
          <span>開始日（ローカル）</span>
          <input aria-describedby={dateRangeError ? "activity-date-error" : undefined} aria-invalid={Boolean(dateRangeError)} aria-label="アクティビティの開始日" type="date" value={startDate ?? ""} onChange={(event) => updateUrl({ activityStartDate: event.target.value })} />
        </label>
        <label>
          <span>終了日（ローカル）</span>
          <input aria-describedby={dateRangeError ? "activity-date-error" : undefined} aria-invalid={Boolean(dateRangeError)} aria-label="アクティビティの終了日" type="date" value={endDate ?? ""} onChange={(event) => updateUrl({ activityEndDate: event.target.value })} />
        </label>
        <button className="subtle-button" type="button" onClick={() => {
          const today = localCalendarDate(new Date().toISOString());
          updateUrl({ activityStartDate: today, activityEndDate: today });
        }}>今日</button>
        <label>
          <span>並び順</span>
          <select aria-label="アクティビティの並び順" value={order} onChange={(event) => updateUrl({ activityOrder: event.target.value === "newest" ? null : event.target.value })}>
            <option value="newest">新しい順</option>
            <option value="oldest">古い順</option>
          </select>
        </label>
        <button className="subtle-button" type="button" onClick={resetFilters} disabled={!hasActiveFilters}>条件をすべて解除</button>
        {events.length > 0 && <CopyButton value={activityMarkdown(events)} label={`一致する${events.length}件のアクティビティをMarkdownでコピー`} />}
        <button className="subtle-button" type="button" onClick={downloadCsv} disabled={!events.length} title={events.length ? "一致するイベントをCSVで保存" : "保存するイベントがありません"}>一致するイベントをCSV保存</button>
        <span role="status">{events.length} / {filterEvents.length} 件一致{shown.length < events.length ? ` · ${shown.length}件を表示` : ""}</span>
      </div>
      {dateRangeError && <p className="activity-explorer-date-error" id="activity-date-error" role="alert">期間を適用できません。{dateRangeError}</p>}
      {detail.finiteRangeUnknownDatesExcluded && detail.unknownDates > 0 && <p className="activity-explorer-date-note" role="status">日付が未取得または不正な {detail.unknownDates} 件は、指定期間に含まれると判定できないため除外しています。</p>}
      <div className="activity-filters" role="toolbar" aria-label="イベント種別">
        {activityFilters.map((item) => (
          <button className="filter-button" aria-pressed={filter === item.id} type="button" key={item.id} onClick={() => updateUrl({ activityFilter: item.id === "all" ? null : item.id, event: null })}>
            {item.label}
          </button>
        ))}
      </div>
      {events.length === 0 ? (
        <div className="empty-activity">{dateRangeError ? "日付範囲が無効なため、イベントを表示できません。" : normalizedQuery ? "検索に一致するイベントはありません。" : "この条件に一致するイベントはありません。"}{hasActiveFilters && <button className="subtle-button" type="button" onClick={resetFilters}>絞り込みを解除</button>}</div>
      ) : (
        <ol className="activity-list" ref={listRef}>
          {shown.map((event) => (
            <li key={event.id} tabIndex={-1}>
              <div className="activity-time"><time dateTime={event.occurred_at ?? undefined}>{exactDate(event.occurred_at)}</time><span>{relativeTime(event.occurred_at)}</span></div>
              <span className="activity-source"><i aria-hidden="true" />{event.source === "agent" ? "agent" : event.source} · {event.type === "commit" ? "コミット" : event.source === "agent" ? activityAgentLabel(event) : event.type}</span>
              <div className="activity-content">
                <strong>{event.subject || (event.type === "agent" ? "報告内容なし" : "件名なし")}</strong>
                <span>{event.author ?? "作成者未取得"}{event.kind === "lifecycle" && event.task_id ? ` · セッション ${event.task_id}` : ""}</span>
                {event.lane_names && event.lane_names.length > 3 ? <ActivityBranches names={event.lane_names} /> : <span>{event.lane_names?.length ? event.lane_names.join(" / ") : event.branch ?? "対象ブランチ未取得"}</span>}
                {event.attention && <span className="activity-attention">注意: {agentStateLabel(event.attention)}</span>}
              </div>
              {event.commit_hash && <button className="activity-commit" type="button" onClick={() => onSelect(event)}>{shortHash(event.commit_hash)} 詳細</button>}
            </li>
          ))}
        </ol>
      )}
      {shown.length < events.length && <div className="activity-more"><span>一致する{events.length}件のうち、{shown.length}件を表示しています。検索は取得済みの全件が対象です。</span><button className="secondary-action" type="button" onClick={() => showMore(limit + 100)}>次の{Math.min(100, events.length - shown.length)}件を表示</button><button className="subtle-button" type="button" onClick={() => showMore(events.length)}>全{events.length}件を表示</button></div>}
    </section>
  );
}

function ProjectInfo({ project, onOpenGit, onSelectLane }: { project: ProjectResponse; onOpenGit: (lane: ProjectLane) => void; onSelectLane: (lane: ProjectLane) => void }) {
  return (
    <section className="info-section" aria-labelledby="info-title">
      <div className="section-heading-row"><div><h3 id="info-title">プロジェクト情報</h3><p className="section-copy">このプロジェクトの基本情報と、今わかっている管理状況です。</p></div></div>
      <FetchFacts fetchedAt={project.fetched_at} status={project.fetch_status} />
      <div className="info-grid">
        <div className="info-card info-card-wide"><span className="eyebrow">説明</span><p>{project.description || "説明なし"}</p></div>
        <InfoField label="リモート URL" value={project.remote} code />
        <InfoField label="既定ブランチ" value={project.default_branch} code />
        <InfoField label="メインの作業パス" value={project.main_path} code />
        <InfoField label="最終 fetch" value={project.fetched_at ? exactDate(new Date(project.fetched_at * 1000).toISOString()) : null} />
        <InfoField label="ローカルブランチ" value={project.branch_counts.local} />
        <InfoField label="リモートブランチ" value={project.branch_counts.remote} />
        <InfoField label="統合済みブランチ" value={project.maintenance.merged} />
        <InfoField label="整理対象のworktree登録（prunable）" value={project.maintenance.prunable} />
        <InfoField label="ロック中のworktree" value={project.maintenance.locked} />
        <InfoField label="使用言語" value={project.languages ? project.languages.join(", ") : null} />
        <InfoField label="主要ディレクトリ" value={project.directories ? project.directories.join(", ") : null} />
        <InfoField label="テストコマンド" value={project.test_commands ? project.test_commands.join(" / ") : null} />
        <InfoField label="ブランチの作業状況" value={project.agent_tasks === null ? null : `${project.agent_tasks.length} 件`} />
      </div>
      <div className="info-subsection"><h4>ブランチの作業状況</h4>{project.agent_tasks === null ? <div className="info-unavailable" role="status">agent報告なし</div> : project.agent_tasks.length ? <div className="related-agent-tasks">{project.agent_tasks.map((task) => <div className="related-agent-task" key={agentReportKey(task) || task.branch || task.worktree || "agent-report"}><div><strong>{task.branch || "ブランチ未取得"}</strong><span>{agentStateLabel(agentTaskState(task))}</span></div><AgentDecisionDetails decision={task.decision} /><p>{task.summary || "報告内容なし"}</p><time dateTime={task.occurred_at ?? undefined}>{exactDate(task.occurred_at)} · {agentElapsed(task.occurred_at)}</time></div>)}</div> : <div className="info-unavailable" role="status">明示されたブランチ報告はありません。</div>}</div>
      <div className="info-subsection"><h4>Gitの変更を調べる</h4><CommitContainment key={`containment:${project.main_path}`} path={project.main_path} initialRevision={null} /><TagExplorer key={`tags:${project.main_path}`} path={project.main_path} projectWorktrees={project.worktrees} projectLanes={project.lanes} /><CommitSearch path={project.main_path} /><RecoveryCandidates path={project.main_path} /><ReflogExplorer key={`reflog:${project.main_path}`} path={project.main_path} projectWorktrees={project.worktrees} /><StashExplorer key={`stash:${project.main_path}`} path={project.main_path} projectWorktrees={project.worktrees} /><PatchEquivalence path={project.main_path} /><CommitCompare key={`compare:${project.main_path}`} path={project.main_path} laneComparison={null} /><FileHistoryExplorer key={`history:${project.main_path}`} path={project.main_path} projectWorktrees={project.worktrees} /></div>
      <WorktreeExplorer project={project} onOpenGit={onOpenGit} onSelectLane={onSelectLane} />
      <PrExplorer project={project} />
      <div className="info-unavailable" role="status">PR・レビュー・CI の情報は、明示された値のみ表示します。</div>
    </section>
  );
}

function InfoField({ label, value, code = false }: { label: string; value: string | number | null | undefined; code?: boolean }) {
  return <div className="info-field"><span>{label}</span>{code ? <code title={valueOrUnknown(value)}>{valueOrUnknown(value)}</code> : <strong>{valueOrUnknown(value)}</strong>}{code && typeof value === "string" && value.length > 0 && <CopyButton value={value} label={`${label}をコピー`} />}</div>;
}

function LaneDetail({ lane, project, defaultBranch, onOpenGit }: { lane: ProjectLane; project: ProjectResponse; defaultBranch: string | null; onOpenGit: (lane: ProjectLane) => void }) {
  const agent = currentLaneAgent(lane);
  const agentState = agentStateLabel(agentTaskState(agent));
  const reportTimes = agentDecisionReportTimes(agent, project.agent_events);
  const open = project.github.open;
  const row = project.branch_rows?.find((item) => item.locals.some((local) => local.id === lane.id));
  const openPulls = open?.status === "available" ? row?.open_pull_requests : null;
  const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
  const head = lane.head !== null && fullSha.test(lane.head) ? lane.head.toLowerCase() : null;
  const mergedPulls = head === null ? null : row?.pull_requests?.filter((pr) =>
    pr.head_hash?.toLowerCase() === head && pr.merged_at);
  const checkedAt = open && open.checked_at !== null ? new Date(open.checked_at * 1000).toISOString() : null;
  const nextCommand = lane.next_command === null ? null : worktreeCommand(lane.next_command.command, lane.path, project.main_path);
  const nextTarget = lane.next_command === null ? null : commandTarget(lane.next_command.command, lane.path, project.main_path);
  const destinations = lane.destinations;
  const laneComparison = destinations?.upstream_state === "configured"
    && destinations.upstream !== null && destinations.upstream_head !== null && lane.head !== null
    ? { base: destinations.upstream_head, target: lane.head, baseLabel: destinations.upstream, supportsMergeBase: laneUpstreamState(lane) === "diverged" } : null;
  const comparisonUnavailable = lane.branch === null || destinations?.upstream_state === "unset" ? "追跡先が設定されていません。"
    : destinations?.upstream_gone === true ? missingLocalTrackingRefLabel
    : lane.head === null ? "差分を表示できる作業先端がありません。"
    : "差分を表示できる追跡先の参照を取得できませんでした。";
  const searchParams = useSearchParams();
  const { incoming, outgoing } = laneRecordedMerges(project.branch_connections, lane);
  const relationText = (edges: typeof incoming) => !project.branch_connections ? "取り込み記録未取得" : edges.map((edge) => `${edgeDisplayLabel(edge, project.branch_connections?.refs ?? [])} (${shortHash(edge.commit_hash)})`).join(" / ") || "確定した取り込み記録なし";
  const localRef = lane.branch !== null ? `refs/heads/${lane.branch}` : lane.path !== null ? `detached:${lane.path}` : null;
  const relationHref = updateProjectUrl(`/project?${searchParams.toString()}`, { tab: "flow", flowSection: "relations", lane: null, event: null, branchRow: null, relationRef: localRef });
  return (
    <div className="selection-content">
      <div className="selection-kicker">作業レーン</div>
      <h3 id="lane-detail-heading" tabIndex={-1}>{laneLabel(lane)}</h3>
      <div className="selection-badges"><span className={`lane-state ${laneStateClass(lane, defaultBranch)}`}>{laneState(lane, defaultBranch)}</span><AgentFact branch={lane.branch} task={agent} /></div>
      <dl className="selection-list">
        <div><dt>作業パス</dt><dd><code>{lane.path ?? "未取得"}</code>{lane.path && <CopyButton value={lane.path} label="作業パスをコピー" />}</dd></div>
        <div><dt>作業先端</dt><dd><code>{lane.unborn ? "初回コミット前" : lane.head ?? "未取得"}</code></dd></div>
        <div><dt>既定ブランチとの共通祖先</dt><dd><code>{lane.merge_base ?? "未取得"}</code></dd></div>
        <div><dt>最終イベント</dt><dd>{lane.unborn ? "まだコミットがありません" : lane.last_commit?.subject ?? "未取得"}{!lane.unborn && <small>{exactDate(lane.last_commit?.date)}</small>}</dd></div>
        <div><dt>既定ブランチとの差</dt><dd>{lane.default_ahead === null || lane.default_behind === null ? "未取得" : `ahead ${lane.default_ahead} · behind ${lane.default_behind}`}</dd></div>
        <div><dt>ブランチの作業状況</dt><dd>{agentState}</dd></div>
        {reportTimes !== null && <>
          <div><dt>{agentState}の最初の連続報告</dt><dd><time dateTime={reportTimes.first ?? undefined}>{exactDate(reportTimes.first)}</time></dd></div>
          <div><dt>最終報告</dt><dd><time dateTime={reportTimes.latest ?? undefined}>{exactDate(reportTimes.latest)}</time></dd></div>
        </>}
        {mergedPulls?.map((pr) => {
          const href = validHttpUrl(pr.url);
          const label = `PR #${pr.number}`;
          return <div key={pr.number}>
            <dt>このHEADのマージ済みPR</dt>
            <dd>
              {href ? <a href={href} target="_blank" rel="noreferrer">{label}</a> : label}
              <small>マージ日時 <time dateTime={pr.merged_at ?? undefined}>{exactDate(pr.merged_at)}</time></small>
            </dd>
          </div>;
        })}
        {lane.branch !== null && <>
          <div>
            <dt>オープンPR{row && `（${row.remote_ref ?? row.name} に対応）`}</dt>
            <dd>
              {open?.status === "unavailable" ? "オープンPRの照会に失敗しました"
                : open?.status === "pending" ? "オープンPRを照会中"
                : open?.status === "not_applicable" ? "オープンPRの照会対象外"
                : openPulls ? `${openPulls.length} 件` : "オープンPRの対応付け未取得"}
              {open?.reason && <small>{open.reason}</small>}
              <small>照会時刻 <time dateTime={checkedAt ?? undefined}>{exactDate(checkedAt)}</time></small>
            </dd>
          </div>
          {openPulls?.map((pr) => {
            const href = validHttpUrl(pr.url);
            const label = `PR #${pr.number}`;
            const comparison = lane.head && pr.headRefOid && fullSha.test(lane.head) && fullSha.test(pr.headRefOid)
              ? lane.head.toLowerCase() === pr.headRefOid.toLowerCase() ? "先端一致" : "先端が異なる"
              : "先端を比較できません";
            return <div key={pr.number}>
              <dt>{href ? <a href={href} target="_blank" rel="noreferrer">{label}</a> : label}</dt>
              <dd>
                <strong>{comparison}</strong>
                <small>{openPullRequestLabels(pr).join(" · ")}</small>
                <small>ローカル先端 <code>{valueOrUnknown(lane.head)}</code></small>
                <small>PRの先端コミット <code>{valueOrUnknown(pr.headRefOid)}</code></small>
              </dd>
            </div>;
          })}
        </>}
        <div><dt>このローカルブランチからの取り込み記録</dt><dd>{relationText(outgoing)}</dd></div>
        <div><dt>このローカルブランチへの取り込み記録</dt><dd>{relationText(incoming)}</dd></div>
        <div><dt>次の工程 / 注意</dt><dd>{laneNextPhaseOrAttention(lane)}</dd></div>
        <div><dt>追跡先との差</dt><dd>{upstreamLabel(lane)}{laneComparison === null && <small>{comparisonUnavailable}</small>}</dd></div>
      </dl>
      {laneComparison !== null && <CommitCompare key={JSON.stringify([project.main_path, lane.id])} path={project.main_path} laneComparison={{ ...laneComparison, directLabel: "追跡先 → ローカル先端の差分" }} />}
      <OperationFacts operations={lane.operations} path={lane.path} />
      {lane.branch !== null && <DestinationFacts destinations={lane.destinations} projectPath={project.main_path} />}
      <p>記録がない場合も、取り込まれていないとは限りません。<Link href={`${relationHref.split("#")[0]}#branch-relations-title`}>現在の包含関係・未解決の記録を確認</Link></p>
      <details className="flow-help selection-help">
        <summary>Git状態と比較先の見方</summary>
        <p>「変更なし」は作業ディレクトリに未コミットの変更がない状態です。追跡先にまだ送っていないコミットがある場合もあります。</p>
        <p><code>ahead</code> は比較先にない、このブランチのコミット数です。<code>behind</code> はこのブランチにない、比較先のコミット数です。</p>
        <p>「既定ブランチとの差」と「追跡先との差」は比較する相手が異なることがあります。追跡先がリモートブランチなら、ahead は未push、behind は未pullの目安です。リモートの情報は直近のfetch時点のものです。</p>
      </details>
      {lane.next_command && nextCommand !== null && <div className="selection-command"><span>Git 次コマンド</span><code>{nextCommand}</code><CopyButton value={nextCommand} label="コマンドをコピー" /><small>実行先: {nextTarget === null ? "未取得" : nextTarget === lane.path ? `${lane.branch === null ? "detached HEAD" : lane.branch} · ${lane.path}` : `メインのチェックアウト · ${nextTarget}`}</small><small>{lane.next_command.reason}</small></div>}
      <button className="primary-action" type="button" disabled={!lane.path} onClick={() => onOpenGit(lane)}>Git 詳細を開く</button>{!lane.path && <p className="no-checkout">このブランチには作業ディレクトリがないため、Git状態の詳細は表示できません。</p>}
    </div>
  );
}

function CommitDetail({
  project,
  event,
  lane,
  onOpenGit,
}: {
  project: ProjectResponse;
  event: ProjectEvent;
  lane: ProjectLane | null;
  onOpenGit: (lane: ProjectLane) => void;
}) {
  const hash = event.commit_hash;
  const path = project.main_path;
  const [state, setState] = useState<LoadState>("loading");
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    if (!hash || !path) {
      setError("コミットIDまたはリポジトリのパスがありません。");
      setState("error");
      return;
    }
    const controller = new AbortController();
    setState("loading");
    setDetail(null);
    setError(null);
    void fetchCommitDetail(path, hash, controller.signal)
      .then((value) => { if (controller.signal.aborted) return; setDetail(value); setState("ready"); })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : "コミット詳細を取得できませんでした。");
        setState("error");
      });
    return () => controller.abort();
  }, [hash, path, retryToken]);
  const header = commitHeader(event, detail);
  return (
    <div className="selection-content">
      <div className="selection-kicker">Git コミット</div>
      <h3>{header.subject ?? "コミット詳細"}</h3>
      <div className="selection-commit-meta">
        <code>{hash ?? "未取得"}</code>
        {hash && <CopyButton value={hash} label="コミットIDをコピー" />}
        <span>{header.author ?? "author 未取得"}</span>
        {detail && detail.author_date !== detail.date && <span>作成日時 <time dateTime={detail.author_date}>{exactDate(detail.author_date)}</time></span>}
        <span>コミット日時 <time dateTime={header.date ?? undefined}>{exactDate(header.date)}</time></span>
      </div>
      {typeof hash === "string" && isContainmentHash(hash) && <CommitContainment path={path} initialRevision={hash} />}
      {state === "loading" && <div className="selection-loading" role="status">完全なコミット詳細を取得中…</div>}
      {state === "error" && <div className="selection-error" role="alert">{error}<button className="subtle-button" type="button" onClick={() => setRetryToken((value) => value + 1)}>再試行</button></div>}
      {state === "ready" && detail && <>
        {detail.body && <details className="commit-message">
          <summary>コミット本文</summary>
          <p>{detail.body}</p>
        </details>}
        <CommitFiles
          key={detail.hash}
          files={detail.files}
          downloadName={`${detail.hash}-files.tsv`}
          fileHistoryContext={{ repoPath: path, hash: detail.hash }}
          fileDiffContext={detail.patch_truncated && path ? { repoPath: path, hash: detail.hash } : undefined}
        />
        <PatchView key={`patch:${detail.hash}`} patch={detail.patch} patchComplete={!detail.patch_truncated} />
        {detail.patch_truncated && <p className="inline-note" role="status">差分が大きいため、一部を省略しています。全体は <code>git show {hash}</code> で確認できます。</p>}
      </>}
      {lane?.path && <button className="secondary-action" type="button" onClick={() => onOpenGit(lane)}>このレーンの Git 詳細</button>}
    </div>
  );
}

function dialogFocusables(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>(
    "a[href], button, input, select, textarea, details > summary:first-of-type, [tabindex]",
  )).filter((element) => {
    if (element.hasAttribute("tabindex") && element.tabIndex < 0) return false;
    if (element.matches(":disabled") || element.closest("[inert]")) return false;
    for (let details = element.closest("details:not([open])"); details; details = details.parentElement?.closest("details:not([open])") ?? null) {
      // A closed details exposes only its first summary and that summary's contents.
      if (!details.querySelector(":scope > summary")?.contains(element)) return false;
    }
    return element.getClientRects().length > 0 && window.getComputedStyle(element).visibility === "visible";
  });
}

type DialogEntry = { root: HTMLElement; onClose: () => void };
const dialogStack: DialogEntry[] = [];

function useDialogKeyboard(
  rootRef: React.RefObject<HTMLElement>,
  closeRef: React.RefObject<HTMLElement>,
  onClose: () => void,
  modal = true,
) {
  useEffect(() => {
    if (!modal) return;
    const root = rootRef.current;
    if (!root) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const entry: DialogEntry = { root, onClose };
    dialogStack.push(entry);
    // The selection becomes modal at the mobile breakpoint, potentially
    // after Git details have opened. These layers follow DOM order, not the
    // order in which resize effects registered their keyboard handlers.
    dialogStack.sort((a, b) => a.root.compareDocumentPosition(b.root) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    const frame = window.requestAnimationFrame(() => {
      if (dialogStack.at(-1) === entry && !document.querySelector("dialog[open]")) closeRef.current?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      // Nested Git details share the document listener. Only the topmost
      // dialog may consume Escape or trap Tab; lower selection state and its
      // URL remain intact until the nested dialog is closed.
      if (dialogStack.at(-1) !== entry || document.querySelector("dialog[open]")) return;
      if (event.key === "Escape") {
        if (event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !rootRef.current) return;
      const focusables = dialogFocusables(rootRef.current);
      if (!focusables.length) {
        event.preventDefault();
        closeRef.current?.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown, true);
      const wasTop = dialogStack.at(-1) === entry;
      const index = dialogStack.indexOf(entry);
      if (index >= 0) dialogStack.splice(index, 1);
      if (wasTop && previous?.isConnected && !rootRef.current?.contains(previous)) previous.focus();
    };
  }, [closeRef, onClose, rootRef, modal]);
}

function SelectionPane({
  project,
  selectedHash,
  selectedLane,
  selectedEvent,
  onClose,
  onOpenGit,
}: {
  project: ProjectResponse;
  selectedHash: string | null;
  selectedLane: string | null;
  selectedEvent: ProjectEvent | null;
  onClose: () => void;
  onOpenGit: (lane: ProjectLane) => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const modal = false; // Details remain in-flow beside the persistent workspace timeline.
  useDialogKeyboard(panelRef, closeRef, onClose, modal);
  useEffect(() => {
    // Keep the original trigger across responsive changes between a side panel
    // and a modal. Recapturing on resize can point to a disappearing child.
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const lane = project.lanes.find((item) => item.id === selectedLane) ?? null;
  return (
    <aside ref={panelRef} className="control-selection" aria-label="選択詳細" aria-modal={modal ? true : undefined} role={modal ? "dialog" : "complementary"} tabIndex={-1}>
      <div className="selection-head"><span className="selection-title">選択した項目の詳細</span><button ref={closeRef} className="icon-close" type="button" aria-label="詳細を閉じる" onClick={onClose}>×</button></div>
      {selectedEvent && selectedHash ? <CommitDetail key={selectedHash} event={selectedEvent} lane={lane} onOpenGit={onOpenGit} project={project} /> : lane ? <LaneDetail defaultBranch={project.default_branch} project={project} lane={lane} onOpenGit={onOpenGit} /> : <div className="selection-content"><p>選択対象はありません。</p></div>}
    </aside>
  );
}

function LegacyGitModal({
  repos,
  onOpenLane,
  onOpenWorktree,
  repo,
  tab,
  copied,
  copyError,
  onClose,
  onCopy,
  onCopyUrl,
  onTabChange,
  urlCopyState,
}: {
  repos: ReadonlyMap<string, Repo>;
  onOpenLane: (() => void) | null;
  onOpenWorktree: (path: string) => void;
  repo: Repo;
  tab: DetailTab;
  copied: string | null;
  copyError: string | null;
  onClose: () => void;
  onCopy: (value: string) => void;
  onCopyUrl: () => void;
  onTabChange: (tab: DetailTab) => void;
  urlCopyState: CopyStatus;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useDialogKeyboard(panelRef, closeRef, onClose);
  return (
    <div className="legacy-overlay">
      <div ref={panelRef} className="legacy-panel" role="dialog" aria-modal="true" aria-label="Git詳細" tabIndex={-1}>
        <div className="legacy-panel-head">
          <div>
            <span className="eyebrow">GIT DETAIL</span>
            <strong>{repo.branch ?? repo.name}</strong>
            {onOpenLane !== null && <button className="subtle-button" type="button" onClick={onOpenLane}>このworktreeの作業レーンを開く</button>}
            <button className="subtle-button" type="button" onClick={onCopyUrl}>
              {urlCopyState === "success" ? "URLをコピーしました" : "この画面のURLをコピー"}
            </button>
            {urlCopyState === "error" && <span>URLをコピーできませんでした。</span>}
          </div>
          <button ref={closeRef} className="icon-close" type="button" aria-label="Git詳細を閉じる" onClick={onClose}>×</button>
        </div>
        <RepoDetail repos={repos} onOpenWorktree={onOpenWorktree} activeTab={tab} copied={copied} onCopy={onCopy} onTabChange={onTabChange} repo={repo} />
        {copyError && <div className="inline-error" role="alert">{copyError}</div>}
      </div>
    </div>
  );
}

function LegacyUnavailableModal({ onClose }: { onClose: () => void }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useDialogKeyboard(panelRef, closeRef, onClose);
  return (
    <div className="legacy-overlay">
      <div ref={panelRef} className="legacy-panel legacy-unavailable" role="dialog" aria-modal="true" aria-label="Git詳細" tabIndex={-1}>
        <button ref={closeRef} className="icon-close" type="button" aria-label="Git詳細を閉じる" onClick={onClose}>×</button>
        <p>この Git checkout の状態は未取得です。</p>
      </div>
    </div>
  );
}

function ProjectSnapshotFreshness({ snapshot }: { snapshot: ProjectResponse["snapshot"] }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!snapshot) return null;
  return <> · {projectSnapshotFreshness(snapshot, now)}</>;
}

export default function ProjectControl() {
  const [detailWidth, setDetailWidth] = usePaneWidth("gitdash.detail-width", 380);
  const { repos, scanning, connected, subscribeAgentEvents, projectUpdates } = useRepoStream();
  const { state: urlState, update: updateUrl } = useProjectUrl();
  const searchParams = useSearchParams();
  const homeQuery = searchParams.get("home");
  const homeHref = homeReturnHref(homeQuery);
  const [project, setProject] = useState<ProjectResponse | null>(null);
  const [loadedRequest, setLoadedRequest] = useState<{ path: string; range: string } | null>(null);
  const isCurrentProject = loadedRequest?.path === urlState.path;
  const projectName = isCurrentProject ? project?.name : undefined;
  useEffect(() => {
    document.title = projectName === undefined ? "gitdash" : `${projectName} · gitdash`;
    return () => { document.title = "gitdash"; };
  }, [projectName]);
  const [projectLoading, setProjectLoading] = useState(false);
  const [projectError, setProjectError] = useState<{ path: string | null; range: string; message: string } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  // Branch rows filter and page their row-level histories locally. Keep their
  // initial project snapshot at the compact current range; Activity still
  // requests the selected range because it consumes the global event history.
  // Files need the selected range only when restoring a commit from the URL.
  const projectFetchRange = projectRequestRange(urlState);
  const panelReady = canDisplayProject(urlState, loadedRequest);
  const requestError = projectError?.path === urlState.path && projectError.range === projectFetchRange ? projectError.message : null;
  const invalidUrlKey = urlState.invalidParams.join(",");
  const retryProject = () => setReloadToken((value) => value + 1);
  const { laneQuery, laneFilter, laneOrder, laneAuthorFilter, laneUpstreamFilter, laneAgentFilter } = urlState;
  const setLaneQuery = (value: string) => updateUrl({ laneQuery: value }, "replace");
  const setLaneFilter = (value: LaneFilter) => updateUrl({ laneFilter: value === "all" ? null : value });
  const setLaneOrder = (value: LaneOrder) => updateUrl({ laneOrder: value === "name" ? null : value });
  const gitDetail = project && panelReady ? resolveGitDetail(urlState, project.worktrees) : null;
  const gitPath = gitDetail === null ? null : gitDetail.path;
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [projectUrlCopyState, setProjectUrlCopyState] = useState<CopyStatus>("idle");
  const copyRequestRef = useRef(0);
  const projectUrlCopyRequestRef = useRef(0);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setShowMerged = useCallback((value: boolean) => updateUrl({ merged: value ? true : null }), [updateUrl]);
  const clearBranchFilters = useCallback((showHistory: boolean) => {
    updateUrl({ laneQuery: null, laneFilter: null, laneAuthorFilter: null, laneUpstreamFilter: null, laneAgentFilter: null, ...(showHistory ? { merged: true } : {}) }, "replace");
    if (window.location.hash) {
      const url = new URL(window.location.href);
      url.hash = "";
      window.history.replaceState({}, "", `${url.pathname}${url.search}`);
    }
  }, [updateUrl]);

  useEffect(() => () => {
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
  }, []);

  useEffect(() => {
    setProjectUrlCopyState("idle");
  }, [urlState]);


  const projectUpdateToken = project ? projectUpdates.get(project.id) : undefined;
  useEffect(() => {
    if (connected) setReloadToken((value) => value + 1);
  }, [connected]);

  // STATE fields change independently from refs. Recompose without using
  // checked_at, which changes even when an observation has no new facts.
  const projectStateKey = useMemo(() => {
    if (!urlState.path) return "";
    const common = repos.get(urlState.path)?.common_dir;
    return JSON.stringify([...repos.values()]
      .filter((repo) => repo.path === urlState.path || (common && repo.common_dir === common))
      .map(({ checked_at: _checkedAt, ...repo }) => repo)
      .sort((a, b) => a.path.localeCompare(b.path)));
  }, [repos, urlState.path]);

  useEffect(() => subscribeAgentEvents((event) => {
    setProject((current) => current === null ? null : mergeProjectAgentEvent(current, event));
  }), [subscribeAgentEvents]);

  // Only navigation or teardown should cancel the active request.
  const refreshProjectRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (invalidUrlKey) return;
    if (!urlState.path) {
      setProject(null);
      setLoadedRequest(null);
      setProjectLoading(false);
      setProjectError({ path: urlState.path, range: projectFetchRange, message: "プロジェクトが指定されていません。一覧からプロジェクトを選択してください。" });
      return;
    }
    const projectPath = urlState.path;
    let timer: number | null = null;
    let controller: AbortController | null = null;
    let hasStarted = false;
    let refreshPending = false;

    function startRequest() {
      timer = null;
      hasStarted = true;
      const request = new AbortController();
      controller = request;
      setProjectLoading(true);
      setProjectError(null);
      // Replay every report delivered while the response was in flight.
      const reports: AgentEvent[] = [];
      const unsubscribe = subscribeAgentEvents((event) => reports.push(event));
      request.signal.addEventListener("abort", unsubscribe, { once: true });
      void fetch(`/api/project?path=${encodeURIComponent(projectPath)}&range=${encodeURIComponent(projectFetchRange)}`, { cache: "no-store", signal: request.signal })
        .then(async (response) => { if (!response.ok) throw new Error(response.status === 404 ? "指定されたプロジェクトが見つかりません。一覧から選び直してください。" : `サーバーから情報を取得できませんでした（HTTP ${response.status}）。`); return (await response.json()) as ProjectResponse; })
        .then((value) => {
          if (request.signal.aborted) return;
          setProject(reports.reduce(mergeProjectAgentEvent, value));
          setLoadedRequest({ path: projectPath, range: projectFetchRange });
        })
        .catch((reason: unknown) => {
          if (request.signal.aborted) return;
          const message = reason instanceof TypeError ? "サーバーとの通信を確認してから再試行してください。" : reason instanceof Error ? reason.message : "情報の取得に失敗しました。";
          setProjectError({ path: projectPath, range: projectFetchRange, message });
        })
        .finally(() => {
          request.signal.removeEventListener("abort", unsubscribe);
          unsubscribe();
          if (request.signal.aborted) return;
          controller = null;
          setProjectLoading(false);
          if (refreshPending) {
            refreshPending = false;
            refresh();
          }
        });
    }

    function refresh() {
      if (controller !== null) {
        refreshPending = true;
        return;
      }
      if (timer !== null) {
        if (!hasStarted) return;
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(startRequest, hasStarted ? 180 : 0);
    }

    refreshProjectRef.current = refresh;
    return () => {
      refreshProjectRef.current = null;
      if (timer !== null) window.clearTimeout(timer);
      controller?.abort();
    };
  }, [invalidUrlKey, projectFetchRange, subscribeAgentEvents, urlState.path]);

  useEffect(() => {
    refreshProjectRef.current?.();
  }, [invalidUrlKey, projectFetchRange, projectStateKey, projectUpdateToken, reloadToken, subscribeAgentEvents, urlState.path]);

  const selectedHash = urlState.event;
  const selectedLane = urlState.lane;
  useEffect(() => {
    if (!selectedHash && !selectedLane && !urlState.branchRow) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      if (event.defaultPrevented || gitPath || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      updateUrl({ event: null, lane: null, branchRow: null });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedHash, selectedLane, updateUrl, gitPath, urlState.branchRow]);
  const selectedEvent = useMemo(() => {
    if (!project || !selectedHash) return null;
    const event = project.events.find((item) => item.commit_hash === selectedHash);
    const commitIndex = urlState.branchRow || selectedLane
      ? undefined
      : project.branch_commits?.findIndex((item) => item.hash === selectedHash);
    const branch = urlState.branchRow
      ? project.branch_rows?.find((item) => item.id === urlState.branchRow) ?? null
      : selectedLane
        ? project.branch_rows?.find((item) => item.locals.some((lane) => lane.id === selectedLane)) ?? null
        : commitIndex === undefined || commitIndex === -1
          ? null
          : project.branch_rows?.find((item) => item.commit_indices.includes(commitIndex)) ?? null;
    // A row is authoritative for the local context. Never reuse an unrelated
    // lane merely because its branch name or commit hash happens to match.
    const lane = branch
      ? branch.locals.find((item) => item.id === selectedLane) ?? null
      : project.lanes.find((item) => item.id === selectedLane) ?? null;
    const metadata = branch?.tip_commits.find((item) => item.hash === selectedHash)
      ?? (branch ? resolveBranchCommits(project, branch).find((item) => item.hash === selectedHash) : undefined)
      ?? null;
    return event || branch ? commitEventForBranch(project, selectedHash, branch?.name ?? lane?.branch ?? null, lane, metadata) : null;
  }, [project, selectedHash, selectedLane, urlState.branchRow]);
  const copy = useCallback((value: string) => {
    const request = copyRequestRef.current + 1;
    copyRequestRef.current = request;
    if (copyResetTimerRef.current) {
      clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    setCopied(null);
    setCopyError(null);
    void writeClipboard(value).then((success) => {
      if (request !== copyRequestRef.current) return;
      if (!success) {
        setCopyError("コピーできませんでした。ブラウザのクリップボード機能を利用できません。");
        return;
      }
      setCopied(value);
      copyResetTimerRef.current = setTimeout(() => {
        if (request !== copyRequestRef.current) return;
        setCopied((current) => current === value ? null : current);
        copyResetTimerRef.current = null;
      }, 1500);
    });
  }, []);
  const copyCurrentProjectUrl = useCallback(() => {
    const request = projectUrlCopyRequestRef.current + 1;
    projectUrlCopyRequestRef.current = request;
    setProjectUrlCopyState("idle");
    void writeClipboard(window.location.href).then((success) => {
      if (request !== projectUrlCopyRequestRef.current) return;
      setProjectUrlCopyState(success ? "success" : "error");
    });
  }, []);
  const legacyRepo = gitPath ? repos.get(gitPath) ?? null : null;

  const selectEvent = useCallback((event: ProjectEvent, branchRowId?: string) => {
    const hash = event.commit_hash;
    if (!hash) return;
    // A branch row sets lane_id explicitly. Branch names are not identity:
    // remote-only rows and local branches may share a name, and multiple
    // locals may intentionally track one remote row.
    const lane = event.lane_id ? project?.lanes.find((item) => item.id === event.lane_id) : null;
    updateUrl({ event: hash, lane: lane?.id ?? null, branchRow: branchRowId ?? null, relationRef: null });
  }, [project?.lanes, updateUrl]);
  const selectLane = useCallback((lane: ProjectLane) => updateUrl({ lane: lane.id, event: null, branchRow: null, relationRef: null }), [updateUrl]);
  const openWorktreeGit = useCallback((path: string) => {
    setCopyError(null);
    updateUrl({ gitPath: path, gitTab: "status" }, gitPath === null ? "push" : "replace");
  }, [gitPath, updateUrl]);
  const openGit = useCallback((lane: ProjectLane) => {
    if (lane.path) openWorktreeGit(lane.path);
  }, [openWorktreeGit]);
  const closeGit = useCallback(() => {
    setCopyError(null);
    if (window.history.state?.gitDetailPushed === true) {
      window.history.back();
    } else {
      updateUrl({ gitPath: null, gitTab: null }, "replace");
    }
  }, [updateUrl]);
  const closeSelection = useCallback(() => updateUrl({ event: null, lane: null, branchRow: null }), [updateUrl]);
  const topbar = (
    <header className="control-topbar">
      <Link className="back-link" href={homeHref}>← プロジェクト一覧</Link>
      <div className="control-status">
        <span className={`connection-dot${connected ? " is-on" : ""}`} aria-hidden="true" />{connected ? "ライブ更新" : "再接続中"}
        {isCurrentProject && project && <>
          {((panelReady && projectLoading) || project.snapshot?.status === "refreshing") && " · 情報を更新中"}
          <ProjectSnapshotFreshness snapshot={project.snapshot} />
        </>}
      </div>
      <div className="control-topbar-tools"><ProjectSwitcher currentPath={isCurrentProject && project ? project.main_path : null} homeQuery={homeQuery} /><ThemeControl /><ShortcutHelp /><RescanControl scanning={scanning} /></div>
    </header>
  );
  if (urlState.invalidParams.length) {
    return <main className="control-shell" id="main-content" tabIndex={-1}>
      {topbar}
      <div className="control-state control-error" role="alert">
        <strong>URLの表示条件を認識できませんでした。</strong>
        {urlState.invalidParams.includes("gitPath") && <span>{!urlState.gitPath?.trim() || !searchParams.get("gitTab")
          ? "Git詳細を開くには、gitPath と gitTab の両方が必要です。"
          : "Git詳細のタブ名が不正です。gitTab には status、graph、branches のいずれかを指定してください。"}</span>}
        <span>確認が必要な条件: {urlState.invalidParams.join("、")}</span>
        <button className="subtle-button" type="button" onClick={() => updateUrl(Object.fromEntries(urlState.invalidParams.map((key) => [key, null])))}>認識できない条件を解除</button>
      </div>
    </main>;
  }

  const projectRequestStatus = requestError !== null
    ? <div className="control-state control-error" role="alert"><strong>プロジェクト情報を取得できませんでした。</strong><span>{requestError}</span>{urlState.path && <button className="subtle-button" type="button" onClick={retryProject}>再試行</button>}</div>
    : <div className="control-state" role="status">プロジェクトを読み込み中…</div>;

  if (!project || !isCurrentProject) {
    return (
      <main className="control-shell" id="main-content" tabIndex={-1}>
        {topbar}
        {projectRequestStatus}
      </main>
    );
  }

  const selectTab = (tab: ControlTab) => {
    if (tab === urlState.tab) return;
    updateUrl({ tab });
  };
  const hasSelection = panelReady && (selectedEvent !== null || Boolean(selectedLane));
  const gitLanes = gitPath === null ? [] : project.lanes.filter((lane) => lane.path === gitPath);
  const gitLane = gitLanes.length === 1 ? gitLanes[0] : null;

  return (
    <main className="control-shell" id="main-content" tabIndex={-1}>
      {topbar}
      {panelReady && requestError !== null && <div className="project-refresh-error" role="alert"><span>最新情報を取得できませんでした。前回取得した内容を表示しています。</span><button className="subtle-button" type="button" onClick={retryProject}>再試行</button></div>}
      {panelReady && urlState.gitPath !== null && gitDetail === null && (
        <div className="project-refresh-error" role="alert">
          <span>指定されたパスはこのプロジェクトのworktreeに含まれていないため、Git詳細を開けません。</span>
          <button className="subtle-button" type="button" onClick={() => updateUrl({ gitPath: null, gitTab: null }, "replace")}>Git詳細の指定を解除</button>
        </div>
      )}
      <section className="control-hero" aria-labelledby="project-title">
        <div className="control-hero-main"><div className="project-identity"><h1 id="project-title">{project.name}</h1><span className="project-baseline">既定 <strong>{project.default_branch ?? "未取得"}</strong></span><span className="project-lane-count">{project.lanes.length} 作業レーン</span><span className="project-url-control"><button aria-describedby={projectUrlCopyState !== "idle" ? "project-url-copy-feedback" : undefined} className="subtle-button project-url-copy" type="button" onClick={copyCurrentProjectUrl}>{projectUrlCopyState === "success" ? "URLをコピーしました" : "この画面のURLをコピー"}</button><span aria-live="polite" className="project-url-feedback" id="project-url-copy-feedback" role={projectUrlCopyState === "error" ? "alert" : projectUrlCopyState === "success" ? "status" : undefined}>{projectUrlCopyState === "success" ? "現在のプロジェクト画面URLをコピーしました。" : projectUrlCopyState === "error" ? "URLをコピーできませんでした。ブラウザのクリップボード機能を利用できません。" : "\u00a0"}</span></span></div><details className="project-context"><summary>プロジェクトの概要・集計</summary><p className="control-description">{project.description || "説明なし"}</p><div className="control-identifiers"><code title={project.remote ?? undefined}>{project.remote ?? "リモート未取得"}</code><span>既定 <strong>{project.default_branch ?? "未取得"}</strong></span><code title={project.main_path}>{project.main_path}</code></div><div className="control-latest-git" aria-label="Git最終イベント"><span className="eyebrow">最新コミット</span>{project.latest_event ? <><strong>{project.latest_event.subject || "(no subject)"}</strong><time dateTime={project.latest_event.occurred_at ?? undefined}>{relativeTime(project.latest_event.occurred_at)} · {exactDate(project.latest_event.occurred_at)}</time><span>Git · コミット · {shortHash(project.latest_event.commit_hash)}</span></> : <span>Git · 最終イベント 未取得</span>}</div>
        <div className="control-metrics" aria-label="プロジェクト集計"><div><strong>{agentCount(project, "waiting_for_user")}</strong><span>入力待ち</span></div><div><strong>{agentCount(project, "blocked")}</strong><span>問題あり</span></div><div><strong>{agentCount(project, "active")}</strong><span>実行中</span></div><div><strong>{agentCount(project, "review_required")}</strong><span>レビュー待ち</span></div><div><strong>{agentCount(project, "merge_ready")}</strong><span title="agentによる準備完了の報告です。実際のマージ可否を保証しません。">マージ準備完了</span></div><div><strong>{project.lanes.length}</strong><span>Gitレーン</span></div></div></details></div>
      </section>
      <nav className="control-tabs" role="tablist" aria-label="プロジェクト管制画面">
        {tabs.map((tab) => <button aria-selected={urlState.tab === tab.id} className="control-tab" key={tab.id} role="tab" id={`project-tab-${tab.id}`} aria-controls={`project-panel-${tab.id}`} tabIndex={urlState.tab === tab.id ? 0 : -1} type="button" onKeyDown={(event) => {
          const index = tabs.findIndex((item) => item.id === tab.id);
          const next = event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
          if (next === null) return;
          event.preventDefault();
          selectTab(tabs[next].id);
          document.getElementById(`project-tab-${tabs[next].id}`)?.focus();
        }} onClick={() => selectTab(tab.id)}><span>{tab.label}</span></button>)}
      </nav>
      <div style={paneStyle("--detail-width", detailWidth)} className={`control-layout${hasSelection ? " has-selection" : ""}`}>
        <section className="control-main" role="tabpanel" id={`project-panel-${urlState.tab}`} aria-labelledby={`project-tab-${urlState.tab}`} tabIndex={0}>
          {panelReady ? <>
            {urlState.tab === "flow" && <><BranchTimeline onOpenGit={openGit} onRangeChange={(range) => updateUrl({ range, at: 100 })} onSelect={selectEvent} onSelectLane={selectLane} onShowMergedChange={setShowMerged} onTimelineChange={(value) => updateUrl({ at: value }, "replace")} project={project} range={urlState.range} renderSections={(notes) => <BranchFlowSections key={project.main_path} project={project} section={urlState.flowSection} onSectionChange={(flowSection) => updateUrl({ flowSection })} relationRef={urlState.relationRef} selectedLane={selectedLane} selectedRowId={urlState.branchRow} onSelect={selectEvent}>{notes}</BranchFlowSections>} selectedKey={selectedHash} selectedLane={selectedLane} selectedRowId={urlState.branchRow} showMerged={urlState.merged} timeline={urlState.at} /></>}
            {urlState.tab === "lanes" && <><WorktreeOverlaps path={project.main_path} agentTasks={project.agent_tasks} onOpenWorktree={openWorktreeGit} /><WorkLanes authorFilter={laneAuthorFilter} onAuthorFilter={(value) => updateUrl({ laneAuthorFilter: value })} upstreamFilter={laneUpstreamFilter} onUpstreamFilter={(value) => updateUrl({ laneUpstreamFilter: value === "all" ? null : value })} agentFilter={laneAgentFilter} onAgentFilter={(value) => updateUrl({ laneAgentFilter: value === "all" ? null : value })} onResetFilters={() => updateUrl({ laneQuery: null, laneFilter: null, laneAuthorFilter: null, laneUpstreamFilter: null, laneAgentFilter: null })} searchQuery={laneQuery} onSearch={setLaneQuery} filter={laneFilter} onFilter={setLaneFilter} order={laneOrder} onOrder={setLaneOrder} onOpenGit={openGit} onSelectLane={selectLane} onShowMergedChange={setShowMerged} project={project} selectedLane={selectedLane} showMerged={urlState.merged} /></>}
            {urlState.tab === "activity" && <><div className="activity-toolbar-spacer" /> <ActivityView urlState={urlState} updateUrl={updateUrl} onSelect={selectEvent} project={project} /></>}
            {urlState.tab === "files" && <section className="info-section" aria-labelledby="project-files-title"><div className="section-heading-row"><div><h3 id="project-files-title">ファイルを調べる</h3><p className="section-copy">指定した版の内容や変更元を確認し、無視ルール・改行・Git属性の扱いを調べられます。</p></div></div><ConflictInspector key={`conflicts:${project.main_path}`} path={project.main_path} /><TreeSizes key={`sizes:${project.main_path}`} path={project.main_path} /><ContentSearch key={`content:${project.main_path}`} path={project.main_path} /><RepositoryFiles key={`files:${project.main_path}`} path={project.main_path} remote={project.remote} /><IgnoreInspector key={`ignore:${project.main_path}`} path={project.main_path} /><FileAttributes key={`attributes:${project.main_path}`} path={project.main_path} /></section>}
            {urlState.tab === "info" && <ProjectInfo project={project} onOpenGit={openGit} onSelectLane={selectLane} />}
          </> : projectRequestStatus}
        </section>
        {hasSelection && <PaneSeparator width={detailWidth} onChange={setDetailWidth} minimum={320} maximum={900} label="選択詳細の幅" />}
        {hasSelection && <SelectionPane onClose={closeSelection} onOpenGit={openGit} project={project} selectedEvent={selectedEvent} selectedHash={selectedHash} selectedLane={selectedLane} />}
      </div>
      {panelReady && <GitGuide key={project.main_path} path={project.main_path} worktrees={project.worktrees} />}
      {gitDetail && (legacyRepo
        ? <LegacyGitModal repos={repos} onOpenLane={gitLane === null ? null : () => updateUrl({ tab: "lanes", lane: gitLane.id, event: null, branchRow: null, relationRef: null, gitPath: null, gitTab: null })} onOpenWorktree={openWorktreeGit} copied={copied} copyError={copyError} onClose={closeGit} onCopy={copy} onCopyUrl={copyCurrentProjectUrl} onTabChange={(gitTab) => updateUrl({ gitTab }, "replace")} repo={legacyRepo} tab={gitDetail.tab} urlCopyState={projectUrlCopyState} />
        : <LegacyUnavailableModal onClose={closeGit} />)}
    </main>
  );
}
