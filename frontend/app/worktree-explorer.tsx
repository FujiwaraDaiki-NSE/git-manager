"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import CopyButton from "./copy-button";
import { agentStateLabel } from "./agent-overview.mjs";
import { buildInvestigationShareUrl } from "./investigation-presets-tools.mjs";
import { CommitPane } from "./repo-detail";
import type { ProjectLane, ProjectResponse } from "./types";
import {
  basename,
  buildWorktreeInventory,
  buildWorktreeShareUrl,
  parseWorktreeUrl,
  duplicateWorktreeHeadKeys,
  worktreeHeadMatches,
  filterWorktreeInventory,
  groupWorktreesByDirectory,
  hasComparableWorktreeHead,
  worktreeAgentReport,
  worktreeAgentReportDate,
  worktreeBranchKey,
  worktreeBranchLabel,
  worktreeCdCommands,
  sortWorktreeInventory,
  summarizeWorktreeInventory,
  summarizeWorktreeDirectory,
  worktreeCdCommand,
  worktreeHealth,
  worktreeHealthTokens,
  worktreeHeadLabel,
  worktreeInventoryJson,
  worktreeInventoryMarkdown,
  worktreeInventoryTsv,
  worktreePathHeadJson,
  worktreePathsByUnpushedCommit,
  worktreePrunePreviewCommand,
  parseWorktreeSyncThreshold,
  sharedWorktreeUpstreams,
  summarizeWorktreeHeads,
  worktreeLastCommitDate,
  worktreeUpstreamKey,
  worktreeUrlFilters,
  worktreeState,
  worktreeStateTokens,
  worktreeSync,
  worktreeSyncLabel,
  worktreeUnpushedCommits,
  WORKTREE_DEFAULT_FILTERS,
  WORKTREE_ORDER_LABELS,
  WORKTREE_STATE_FILTERS,
  WORKTREE_STATE_LABELS,
  WORKTREE_SYNC_FILTERS,
  WORKTREE_SYNC_LABELS,
} from "./worktree-tools.mjs";

type WorktreeHealthFilter = "all" | "dirty" | "conflict" | "clean" | "unknown";
type WorktreeBranchFilter = "all" | "detached" | "unknown" | `branch:${string}`;
type WorktreeUpstreamFilter = "all" | "no-upstream" | "unknown" | `upstream:${string}`;
type WorktreeOrder = keyof typeof WORKTREE_ORDER_LABELS;
type WorktreeView = "list" | "directory";
type WorktreeDensity = "comfortable" | "compact";
type WorktreeInventoryRow = {
  worktree: ProjectResponse["worktrees"][number];
  lane: ProjectLane | null;
};

function WorktreeUnpushedCommits({ lane, path, repoPath, commitSubjects, pathsByHash, selectedHash, onSelectHash }: {
  lane: ProjectLane | null;
  path: string;
  repoPath: string;
  commitSubjects: ReadonlyMap<string, string>;
  pathsByHash: ReadonlyMap<string, ReadonlySet<string>>;
  selectedHash: string | null;
  onSelectHash: (hash: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  if (lane?.upstream === null) return <span><b>追跡先にないコミット</b> 追跡先がないため比較対象なし</span>;
  const hashes = lane?.unpushed_commits;
  if (!Array.isArray(hashes)) return <span><b>追跡先にないコミット</b> 未取得</span>;
  if (hashes.length === 0) return <span><b>追跡先にないコミット</b> 0件</span>;

  return (
    <details open={open} onToggle={(event) => {
      const nextOpen = event.currentTarget.open;
      setOpen(nextOpen);
      if (!nextOpen && selectedHash !== null) onSelectHash(null);
    }}>
      <summary>追跡先にないコミット（{hashes.length}件）</summary>
      {open && <ul>
        {worktreeUnpushedCommits(lane, commitSubjects)?.map(({ hash, subject }) => {
          const paths = pathsByHash.get(hash);
          const selected = selectedHash === hash;
          return <li key={hash}>
            <code>{hash}</code>{subject && <> {subject}</>}
            {" "}<button className="worktree-explorer-action" type="button" aria-expanded={selected} onClick={() => onSelectHash(selected ? null : hash)}>{selected ? "変更を閉じる" : "変更を見る"}</button>
            {selected && <CommitPane repoPath={repoPath} hash={hash} fromArrow={false} onCopy={null} />}
            {paths !== undefined && paths.size > 1 && <div>
              <b>同じ未pushコミットを持つ作業場所</b>
              <ul>
                {[...paths].filter((otherPath) => otherPath !== path).map((otherPath) => <li key={otherPath}><code>{otherPath}</code></li>)}
              </ul>
            </div>}
          </li>;
        })}
      </ul>}
    </details>
  );
}

function WorktreeDirectory({ directory, count, decisionCount, dirtyCount, renderRows }: {
  directory: string | null;
  renderRows: () => ReactNode;
} & ReturnType<typeof summarizeWorktreeDirectory>) {
  const [open, setOpen] = useState(false);
  return (
    <details className="worktree-explorer-directory" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <code>{directory === null ? "配置ディレクトリ未取得" : directory}</code> <span>（{count}件）</span>{" "}
        <span>判断待ち {decisionCount}件</span>{" "}<span>未コミット変更あり {dirtyCount}件</span>
      </summary>
      {open && <div className="worktree-explorer-directory-rows">{renderRows()}</div>}
    </details>
  );
}

export type WorktreeExplorerProps = {
  project: ProjectResponse;
  onOpenGit: (lane: ProjectLane) => void;
  onSelectLane: (lane: ProjectLane) => void;
};

const stateFilters = WORKTREE_STATE_FILTERS.map((key) => ({ key, label: WORKTREE_STATE_LABELS[key] }));

const healthFilters: Array<{ key: WorktreeHealthFilter; label: string }> = [
  { key: "all", label: "すべて" },
  { key: "dirty", label: "変更あり" },
  { key: "conflict", label: "競合" },
  { key: "clean", label: "変更なし" },
  { key: "unknown", label: "未取得" },
];

function healthLabel(health: string) {
  switch (health) {
    case "dirty": return "変更あり";
    case "conflict": return "競合";
    case "clean": return "変更なし";
    default: return "未取得";
  }
}

function branchOptionLabel(key: WorktreeBranchFilter) {
  if (key === "all") return "すべて";
  if (key === "detached") return "detached HEAD";
  if (key === "unknown") return "ブランチ未取得";
  return key.slice("branch:".length);
}

function upstreamOptionLabel(key: WorktreeUpstreamFilter) {
  if (key === "all") return "すべて";
  if (key === "no-upstream") return "追跡先なし";
  if (key === "unknown") return "追跡先未取得";
  return key.slice("upstream:".length);
}

function canCompareWorktreeHead({ worktree }: WorktreeInventoryRow) {
  return worktree.path.length > 0 && hasComparableWorktreeHead(worktree.head);
}

function WorktreeHeadComparison({ inventory, basePath, targetPath, setBasePath, setTargetPath }: {
  inventory: WorktreeInventoryRow[];
  basePath: string;
  targetPath: string;
  setBasePath: (path: string) => void;
  setTargetPath: (path: string) => void;
}) {
  const options = inventory.filter(canCompareWorktreeHead);
  const baseRow = options.find((row) => row.worktree.path === basePath);
  const targetRow = options.find((row) => row.worktree.path === targetPath);
  const base = baseRow?.worktree.head;
  const target = targetRow?.worktree.head;
  const sameWorktree = Boolean(base && target && basePath === targetPath);
  let href = null;
  if (typeof window !== "undefined" && base && target && !sameWorktree) {
    const url = new URL(window.location.href);
    url.hash = "commit-compare";
    href = buildInvestigationShareUrl(url.href, "compare", { base, target, mode: "direct" });
  }
  const worktreeOptions = options.map((row) => (
    <option key={row.worktree.path} value={row.worktree.path}>
      {worktreeBranchLabel(row)} · {worktreeHeadLabel(row)} · {row.worktree.path}
    </option>
  ));
  const dirtyLabel = (row: WorktreeInventoryRow) => {
    const dirty = row.lane?.dirty;
    return dirty === true ? "変更あり" : dirty === false ? "変更なし" : "未取得";
  };

  return (
    <div className="worktree-explorer-head-compare" role="group" aria-label="worktreeのHEAD差分">
      <label className="worktree-explorer-order">
        比較元
        <select value={base ? basePath : ""} onChange={(event) => setBasePath(event.target.value)}>
          <option value="">worktreeを選択</option>
          {worktreeOptions}
        </select>
      </label>
      <label className="worktree-explorer-order">
        比較先
        <select value={target ? targetPath : ""} onChange={(event) => setTargetPath(event.target.value)}>
          <option value="">worktreeを選択</option>
          {worktreeOptions}
        </select>
      </label>
      {(baseRow !== undefined || targetRow !== undefined) && <span role="status">
        未コミット変更（
        {baseRow !== undefined && <>比較元 {dirtyLabel(baseRow)}</>}
        {baseRow !== undefined && targetRow !== undefined && " ／ "}
        {targetRow !== undefined && <>比較先 {dirtyLabel(targetRow)}</>}
        ）
      </span>}
      {href
        ? <a className="worktree-explorer-action" href={href}>HEADの差分を開く</a>
        : <button className="worktree-explorer-action" type="button" disabled>HEADの差分を開く</button>}
      {sameWorktree && <span role="status">同じ作業場所を選んでいます。別のworktreeを選んでください</span>}
    </div>
  );
}

function upstreamFactLabel(row: WorktreeInventoryRow, sync: ReturnType<typeof worktreeSync>) {
  const lane = row.lane;
  if (sync === "upstream-gone") return lane?.upstream
    ? `${lane.upstream} · ${WORKTREE_SYNC_LABELS[sync]}`
    : WORKTREE_SYNC_LABELS[sync];
  if (lane?.upstream === null) return "なし";
  if (!lane?.upstream) return "未取得";
  if (sync === "unknown") return `${lane.upstream} · 同期数未取得`;
  return `${lane.upstream} · ahead ${lane.upstream_ahead} · behind ${lane.upstream_behind}`;
}

function defaultBranchFactLabel(lane: ProjectLane | null, defaultBranch: string | null) {
  if (!defaultBranch) return "未取得";
  // The project API measures this relation against refs/remotes/origin/<default_branch>.
  const ref = `origin/${defaultBranch}`;
  const ahead = lane?.default_ahead;
  const behind = lane?.default_behind;
  if (!Number.isInteger(ahead) || !Number.isInteger(behind)) return `${ref} · 同期数未取得`;
  return `${ref} · ahead ${ahead} · behind ${behind}`;
}

function downloadTsv(projectName: string, value: string) {
  downloadText(projectName, "worktrees.tsv", value, "text/tab-separated-values;charset=utf-8");
}

function downloadText(projectName: string, suffix: string, value: string, type: string) {
  const blob = new Blob([value], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  const safeName = projectName.replace(/[^A-Za-z0-9._-]+/g, "-");
  anchor.href = url;
  anchor.download = `${safeName}-${suffix}`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function SummaryMetric({
  label,
  value,
  tone,
  onClick,
  pressed,
}: {
  label: string;
  value: number;
  tone?: string;
  onClick?: () => void;
  pressed?: boolean;
}) {
  const content = <><span className="worktree-explorer-metric-label">{label}</span><strong>{value}</strong></>;
  if (!onClick) return <div className={`worktree-explorer-metric${tone ? ` is-${tone}` : ""}`}>{content}</div>;
  return <button className={`worktree-explorer-metric${tone ? ` is-${tone}` : ""}`} type="button" aria-pressed={pressed} onClick={onClick}>{content}</button>;
}

export default function WorktreeExplorer({ project, onOpenGit, onSelectLane }: WorktreeExplorerProps) {
  const [filters, setFilters] = useState<Record<keyof typeof WORKTREE_DEFAULT_FILTERS, string>>({ ...WORKTREE_DEFAULT_FILTERS });
  const [invalidUrlParams, setInvalidUrlParams] = useState<string[]>([]);
  const [pageUrl, setPageUrl] = useState<string | null>(null);
  const [order, setOrder] = useState<WorktreeOrder>("status");
  const [selectedCommit, setSelectedCommit] = useState<{ path: string; hash: string } | null>(null);
  const [view, setView] = useState<WorktreeView>("list");
  const searchInput = useRef<HTMLInputElement>(null);
  const thresholdsForm = useRef<HTMLFormElement>(null);
  const [badThresholdInput, setBadThresholdInput] = useState({ minAhead: false, minBehind: false });
  const thresholdErrorId = useId();
  useEffect(() => {
    const url = new URL(window.location.href);
    const parsed = parseWorktreeUrl(url.search);
    thresholdsForm.current?.reset();
    setBadThresholdInput({ minAhead: false, minBehind: false });
    setFilters(parsed.filters);
    if (parsed.order !== null) setOrder(parsed.order);
    if (parsed.view !== null) setView(parsed.view);
    setInvalidUrlParams(parsed.invalidParams);
    setPageUrl(url.href);
    if (url.hash === "#worktree-explorer-title") {
      document.getElementById("worktree-explorer-title")?.scrollIntoView();
    }
  }, [project.main_path]);

  const {
    query, state: stateFilter, health: healthFilter, sync: syncFilter, branch: branchFilter,
    upstream: upstreamFilter, head: headFilter, agent: agentFilter, operation: operationFilter, cleanup: cleanupFilter,
    reportTime: reportTimeFilter,
    minAhead: minAheadInput, minBehind: minBehindInput,
  } = filters;
  const updateFilters = (updates: Partial<typeof filters>) => {
    setFilters((current) => ({ ...current, ...updates }));
    const updatedParams = new Set(worktreeUrlFilters
      .filter(([, key]) => Object.hasOwn(updates, key))
      .map(([param]) => param));
    setInvalidUrlParams((current) => current.filter((param) => !updatedParams.has(param)));
  };
  const updateThreshold = (key: "minAhead" | "minBehind", input: HTMLInputElement) => {
    // A number input reports an empty value while the user is typing a standalone minus sign.
    setBadThresholdInput((current) => ({ ...current, [key]: input.validity.badInput }));
    updateFilters({ [key]: input.value });
  };
  const updateOrder = (order: WorktreeOrder) => {
    setOrder(order);
    setInvalidUrlParams((current) => current.filter((param) => param !== "worktreeOrder"));
  };
  const updateView = (view: WorktreeView) => {
    setView(view);
    setInvalidUrlParams((current) => current.filter((param) => param !== "worktreeView"));
  };
  const [density, setDensity] = useState<WorktreeDensity>("comfortable");
  const [comparison, setComparison] = useState({ projectPath: project.main_path, basePath: "", targetPath: "" });
  if (comparison.projectPath !== project.main_path) {
    setComparison({ projectPath: project.main_path, basePath: "", targetPath: "" });
  }
  const { basePath, targetPath } = comparison;
  const setBasePath = (path: string) => setComparison((current) => ({ ...current, basePath: path }));
  const setTargetPath = (path: string) => setComparison((current) => ({ ...current, targetPath: path }));

  const inventory = useMemo<WorktreeInventoryRow[]>(() => buildWorktreeInventory(project), [project]);
  const pathsByUnpushedCommit = useMemo(() => worktreePathsByUnpushedCommit(inventory), [inventory]);
  const commitSubjects = useMemo(() => {
    const subjects = new Map<string, string>();
    project.branch_commits?.forEach(({ hash, subject }) => subjects.set(hash, subject));
    return subjects;
  }, [project.branch_commits]);
  const summary = useMemo(() => summarizeWorktreeInventory(inventory), [inventory]);
  const sharedUpstreams = useMemo(() => sharedWorktreeUpstreams(inventory), [inventory]);
  const branchOptions = useMemo<Array<{ key: WorktreeBranchFilter; label: string }>>(() => {
    const branches = [...new Set(inventory
      .map((row) => row.worktree.branch)
      .filter((branch): branch is string => typeof branch === "string" && branch.length > 0))]
      .sort((a, b) => a.localeCompare(b));
    const options: Array<{ key: WorktreeBranchFilter; label: string }> = [
      { key: "all", label: branchOptionLabel("all") },
      ...branches.map((branch) => ({ key: `branch:${branch}` as const, label: branch })),
    ];
    if (inventory.some((row) => worktreeBranchKey(row) === "detached")) {
      options.push({ key: "detached", label: branchOptionLabel("detached") });
    }
    if (inventory.some((row) => worktreeBranchKey(row) === "unknown")) {
      options.push({ key: "unknown", label: branchOptionLabel("unknown") });
    }
    return options;
  }, [inventory]);
  const upstreamOptions = useMemo<Array<{ key: WorktreeUpstreamFilter; label: string }>>(() => {
    const upstreams = [...new Set(inventory
      .map((row) => worktreeUpstreamKey(row))
      .filter((key): key is `upstream:${string}` => key.startsWith("upstream:")))]
      .sort((a, b) => a.localeCompare(b));
    return [
      { key: "all", label: upstreamOptionLabel("all") },
      ...upstreams.map((key) => ({ key, label: upstreamOptionLabel(key) })),
      ...(inventory.some((row) => worktreeUpstreamKey(row) === "no-upstream") ? [{ key: "no-upstream" as const, label: upstreamOptionLabel("no-upstream") }] : []),
      ...(inventory.some((row) => worktreeUpstreamKey(row) === "unknown") ? [{ key: "unknown" as const, label: upstreamOptionLabel("unknown") }] : []),
    ];
  }, [inventory]);
  const aheadThreshold = parseWorktreeSyncThreshold(minAheadInput);
  const behindThreshold = parseWorktreeSyncThreshold(minBehindInput);
  const minAhead = aheadThreshold.value;
  const minBehind = behindThreshold.value;
  const minAheadError = !aheadThreshold.valid || badThresholdInput.minAhead;
  const minBehindError = !behindThreshold.valid || badThresholdInput.minBehind;
  const thresholdsValid = !minAheadError && !minBehindError;
  const invalidUrl = invalidUrlParams.length > 0;
  const resultsValid = thresholdsValid && !invalidUrl;
  const inventoryFilters = useMemo(() => ({ ...filters, minAhead, minBehind }), [filters, minAhead, minBehind]);
  const matchingRows = useMemo(() => {
    if (!resultsValid) return [];
    return filterWorktreeInventory(inventory, { ...inventoryFilters, head: "all" });
  }, [inventory, inventoryFilters, resultsValid]);
  const duplicateHeads = useMemo(() => duplicateWorktreeHeadKeys(inventory), [inventory]);
  const matchingDuplicateRows = useMemo(
    () => matchingRows.filter((row: WorktreeInventoryRow) => worktreeHeadMatches(row, "duplicate", duplicateHeads, query)),
    [matchingRows, duplicateHeads, query],
  );
  const visible = useMemo(
    () => sortWorktreeInventory(headFilter === "duplicate" ? matchingDuplicateRows : matchingRows, order),
    [headFilter, matchingDuplicateRows, matchingRows, order],
  );
  const directories = useMemo(
    () => view === "directory" ? groupWorktreesByDirectory(visible) : null,
    [view, visible],
  );
  const shareUrl = pageUrl !== null && resultsValid
    ? buildWorktreeShareUrl(pageUrl, project.main_path, filters, order, view)
    : null;
  const visibleCdCommands = useMemo(() => worktreeCdCommands(visible), [visible]);
  const headSummary = useMemo(() => resultsValid ? summarizeWorktreeHeads(visible) : null, [resultsValid, visible]);
  const prunePreview = worktreePrunePreviewCommand(project.main_path);
  const summaryFilterContextClear = resultsValid && query.trim().length === 0
    && syncFilter === "all" && branchFilter === "all" && upstreamFilter === "all"
    && headFilter === "all" && agentFilter === "all" && reportTimeFilter === "all" && operationFilter === "all" && cleanupFilter === "all"
    && minAheadInput.trim().length === 0 && minBehindInput.trim().length === 0;
  const hasActiveFilters = !summaryFilterContextClear || stateFilter !== "all" || healthFilter !== "all";
  const resetFilters = (updates: Partial<typeof filters> = {}) => {
    thresholdsForm.current?.reset();
    setBadThresholdInput({ minAhead: false, minBehind: false });
    setFilters({ ...WORKTREE_DEFAULT_FILTERS, ...updates });
    setInvalidUrlParams([]);
  };

  const exportVisible = () => {
    if (visible.length === 0) return;
    downloadTsv(project.name, worktreeInventoryTsv(visible));
  };
  const exportContext = {
    project: project.name,
    mainPath: project.main_path,
    order,
    filters: inventoryFilters,
  };
  const exportJson = () => {
    if (visible.length === 0) return;
    downloadText(project.name, "worktrees.json", worktreeInventoryJson(visible, exportContext), "application/json;charset=utf-8");
  };

  const renderRows = (rows: WorktreeInventoryRow[]) => rows.map((row) => {
    const state = worktreeState(row.worktree);
    const health = worktreeHealth(row);
    const sync = worktreeSync(row);
    const healthTokens = worktreeHealthTokens(row);
    const tokens = worktreeStateTokens(row.worktree);
    const cd = worktreeCdCommand(row.worktree);
    const lane = row.lane;
    const operations = lane?.operations;
    const lastCommitDate = worktreeLastCommitDate(row);
    const reportDate = worktreeAgentReportDate(row);
    const agent = worktreeAgentReport(row);
    const { branch, detached, head, path } = row.worktree;
    const branchLabel = worktreeBranchLabel(row);
    const canSelectHead = canCompareWorktreeHead(row);
    const isBase = canSelectHead && basePath === path;
    const isTarget = canSelectHead && targetPath === path;
    return (
      <article className={`worktree-explorer-card state-${state} health-${health} sync-${sync}`} key={path}>
        <div className="worktree-explorer-card-marker" aria-hidden="true" />
        <div className="worktree-explorer-card-main">
          <div className="worktree-explorer-card-topline">
            <div className="worktree-explorer-state-badges" aria-label="worktree の状態">
              {tokens.map((token) => <span className={`worktree-explorer-state state-${token}`} key={token}>{WORKTREE_STATE_LABELS[token]}</span>)}
              {row.worktree.state === "locked" && row.worktree.lock_reason && (
                <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{row.worktree.lock_reason}</span>
              )}
              {healthTokens.map((token: string) => <span className={`worktree-explorer-health health-${token}`} key={token}>{healthLabel(token)}</span>)}
              <span className={`worktree-explorer-sync sync-${sync}`}>{worktreeSyncLabel(row)}</span>
            </div>
            <span className="worktree-explorer-basename">{basename(row.worktree.path) || "パス未取得"}</span>
          </div>
          <h3 title={branchLabel}>{branchLabel}</h3>
          <code className="worktree-explorer-path" title={row.worktree.path}>{row.worktree.path || "パス未取得"}</code>
          {row.worktree.prunable_reason && (
            <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{row.worktree.prunable_reason}</span>
          )}
          <div className="worktree-explorer-facts">
            <span><b>HEAD</b> {worktreeHeadLabel(row)}</span>
            <span className={lastCommitDate === null ? "is-unknown" : undefined}><b>HEADのコミット日時</b> {lastCommitDate === null
              ? "日時未取得"
              : <time dateTime={lastCommitDate.toISOString()}>{lastCommitDate.toLocaleString("ja-JP")}</time>}</span>
            {reportDate !== null && <span className="worktree-explorer-report-time"><b>agent最終報告</b> <time dateTime={reportDate.toISOString()}>{reportDate.toLocaleString("ja-JP")}</time></span>}
            {lane ? <span title={lane.path ?? undefined}><b>作業ブランチ</b> {lane.name}</span> : <span className="is-unknown"><b>作業ブランチ</b> 対応する作業情報なし</span>}
            {operations == null ? <span className="is-unknown"><b>Git操作</b> 未取得</span>
              : operations.map(({ kind, marker, step, total }) => (
                <span key={marker}><b>Git操作</b> {kind === "unknown" ? "操作途中（種別未取得）" : `${kind}途中`}{step != null && total != null && `（${step}/${total}）`}</span>
              ))}
            {agent !== null && <span className="worktree-explorer-agent"><b>agent</b> {agentStateLabel(agent.status)}{agent.summary && <> · {agent.summary}</>}</span>}
            <div className="worktree-explorer-sync-facts">
              <span><b>追跡先</b> {upstreamFactLabel(row, sync)}</span>
              <span><b>既定ブランチ</b> {defaultBranchFactLabel(lane, project.default_branch)}</span>
              <WorktreeUnpushedCommits
                lane={lane}
                path={path}
                repoPath={project.main_path}
                commitSubjects={commitSubjects}
                pathsByHash={pathsByUnpushedCommit}
                selectedHash={selectedCommit?.path === path ? selectedCommit.hash : null}
                onSelectHash={(hash) => setSelectedCommit(hash === null ? null : { path, hash })}
              />
            </div>
          </div>
        </div>
        <div className="worktree-explorer-card-actions">
          {typeof head === "string" && hasComparableWorktreeHead(head) && duplicateHeads.has(head) && (
            <button className="worktree-explorer-action" type="button" onClick={() => {
              resetFilters({ query: head, head: "duplicate" });
              searchInput.current?.focus();
            }}>このHEADの作業場所を見る</button>
          )}
          <button className={isBase ? "worktree-explorer-action is-primary" : "worktree-explorer-action"} type="button" disabled={!canSelectHead} aria-pressed={isBase} onClick={() => setBasePath(path)}>比較元にする</button>
          <button className={isTarget ? "worktree-explorer-action is-primary" : "worktree-explorer-action"} type="button" disabled={!canSelectHead} aria-pressed={isTarget} onClick={() => setTargetPath(path)}>比較先にする</button>
          {row.worktree.path.length > 0 && <CopyButton value={row.worktree.path} label="パスをコピー" />}
          {detached !== true && typeof branch === "string" && branch.length > 0 && (
            <CopyButton value={branch} label="ブランチ名をコピー" />
          )}
          {cd ? <CopyButton value={cd} label="cd をコピー" /> : state === "prunable" && (
            <button className="worktree-explorer-action" type="button" disabled>cd をコピー</button>
          )}
          {state === "prunable" && <div className="worktree-explorer-prune-preview">
            <span>このリポジトリ全体が確認対象</span>
            <CopyButton value={prunePreview} label="prune の確認コマンドをコピー" />
          </div>}
          {lane ? <>
            <button className="worktree-explorer-action" type="button" onClick={() => onSelectLane(lane)}>作業ブランチ詳細</button>
            <button className="worktree-explorer-action is-primary" type="button" onClick={() => onOpenGit(lane)}>Gitを開く</button>
          </> : <span className="worktree-explorer-no-lane">対応する作業情報なし</span>}
        </div>
      </article>
    );
  });

  return (
    <section className={`worktree-explorer density-${density}`} aria-labelledby="worktree-explorer-title">
      <header className="worktree-explorer-heading">
        <div>
          <p className="worktree-explorer-kicker">WORKTREE INVENTORY</p>
          <h2 id="worktree-explorer-title">作業ツリーの一覧</h2>
          <code className="worktree-explorer-project-path" title={project.main_path}>{project.main_path}</code>
        </div>
        <div className="worktree-explorer-heading-actions">
          {resultsValid && <span className="worktree-explorer-result-count" role="status">{visible.length} / {summary.total} 件</span>}
          {visibleCdCommands && <CopyButton value={visibleCdCommands} label="表示中の cd をコピー" />}
          {visible.length > 0 && <CopyButton value={worktreeInventoryMarkdown(visible, exportContext)} label="表示中の一覧をMarkdownでコピー" />}
          {visible.length > 0 && <CopyButton value={worktreePathHeadJson(visible)} label="パスとHEADのJSONをコピー" />}
          <button className="worktree-explorer-export" type="button" disabled={visible.length === 0} onClick={exportVisible}>
            TSVを書き出す
          </button>
          <button className="worktree-explorer-export is-secondary" type="button" disabled={visible.length === 0} onClick={exportJson}>
            メタデータJSONを書き出す
          </button>
        </div>
      </header>

      <div className="worktree-explorer-summary" aria-label="作業ツリー集計">
        <SummaryMetric label="worktree" value={summary.total} tone="total" onClick={() => resetFilters()} pressed={summaryFilterContextClear && stateFilter === "all" && healthFilter === "all"} />
        <SummaryMetric label="メイン作業場所" value={summary.main} tone="main" onClick={() => resetFilters({ state: "main" })} pressed={summaryFilterContextClear && stateFilter === "main" && healthFilter === "all"} />
        <SummaryMetric label="変更あり" value={summary.dirty} tone="dirty" onClick={() => resetFilters({ health: "dirty" })} pressed={summaryFilterContextClear && healthFilter === "dirty" && stateFilter === "all"} />
        <SummaryMetric label="競合" value={summary.conflict} tone="conflict" onClick={() => resetFilters({ health: "conflict" })} pressed={summaryFilterContextClear && healthFilter === "conflict" && stateFilter === "all"} />
        <SummaryMetric label="参照先なし" value={summary.prunable} tone="prunable" onClick={() => resetFilters({ state: "prunable" })} pressed={summaryFilterContextClear && stateFilter === "prunable" && healthFilter === "all"} />
        <SummaryMetric label="状態未取得" value={summary.unknown} tone="unknown" onClick={() => resetFilters({ state: "unknown" })} pressed={summaryFilterContextClear && stateFilter === "unknown" && healthFilter === "all"} />
      </div>

      <div className="worktree-explorer-toolbar">
        <label className="worktree-explorer-search">
          <span className="sr-only">作業ツリーを検索</span>
          <input ref={searchInput} type="search" value={query} placeholder="パス・ブランチ・HEAD・agentの要約・質問を検索" onChange={(event) => updateFilters({ query: event.target.value })} />
        </label>
        <div className="worktree-explorer-toolbar-controls">
          <label className="worktree-explorer-order">
            <span>ブランチ</span>
            <select aria-label="worktree のブランチで絞り込み" value={branchFilter} onChange={(event) => updateFilters({ branch: event.target.value })}>
              {!branchOptions.some((option) => option.key === branchFilter) && <option value={branchFilter}>{branchOptionLabel(branchFilter as WorktreeBranchFilter)}</option>}
              {branchOptions.map((option) => <option value={option.key} key={option.key}>{option.label}</option>)}
            </select>
          </label>
          <label className="worktree-explorer-order">
            <span>追跡先</span>
            <select aria-label="worktree の upstream で絞り込み" value={upstreamFilter} onChange={(event) => updateFilters({ upstream: event.target.value })}>
              {!upstreamOptions.some((option) => option.key === upstreamFilter) && <option value={upstreamFilter}>{upstreamOptionLabel(upstreamFilter as WorktreeUpstreamFilter)}</option>}
              {upstreamOptions.map((option) => <option value={option.key} key={option.key}>{option.label}</option>)}
            </select>
          </label>
          <label className="worktree-explorer-order">
            <span>並び順</span>
            <select value={order} onChange={(event) => updateOrder(event.target.value as WorktreeOrder)}>
              {Object.entries(WORKTREE_ORDER_LABELS).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select>
          </label>
          <div className="worktree-explorer-density" role="group" aria-label="worktreeの表示方法">
            <span>表示方法</span>
            <button type="button" aria-pressed={view === "list"} onClick={() => updateView("list")}>一覧</button>
            <button type="button" aria-pressed={view === "directory"} onClick={() => updateView("directory")}>配置ディレクトリ別</button>
          </div>
          <div className="worktree-explorer-density" role="group" aria-label="一覧の表示密度">
            <span>表示密度</span>
            <button type="button" aria-pressed={density === "comfortable"} onClick={() => setDensity("comfortable")}>ゆったり</button>
            <button type="button" aria-pressed={density === "compact"} onClick={() => setDensity("compact")}>コンパクト</button>
          </div>
          <form ref={thresholdsForm} className="worktree-explorer-thresholds" role="group" aria-label="upstream の差分数で絞り込み" onSubmit={(event) => event.preventDefault()}>
            <span>最低差分</span>
            <label>ahead <input aria-label="最低 ahead 数" inputMode="numeric" type="number" min="0" step="1" value={minAheadInput} aria-invalid={minAheadError} aria-describedby={minAheadError ? thresholdErrorId : undefined} onInput={(event) => updateThreshold("minAhead", event.currentTarget)} /></label>
            <label>behind <input aria-label="最低 behind 数" inputMode="numeric" type="number" min="0" step="1" value={minBehindInput} aria-invalid={minBehindError} aria-describedby={minBehindError ? thresholdErrorId : undefined} onInput={(event) => updateThreshold("minBehind", event.currentTarget)} /></label>
          </form>
          {shareUrl && <CopyButton value={shareUrl} label="台帳の共有URLをコピー" />}
          {hasActiveFilters && <button className="worktree-explorer-clear" type="button" onClick={(event) => {
            resetFilters();
            if (event.detail === 0) searchInput.current?.focus();
          }}>絞り込みを解除</button>}
        </div>
      </div>
      {invalidUrl && <p className="worktree-explorer-filter-error" role="alert">URLの台帳設定が無効です（{invalidUrlParams.join("、")}）。</p>}
      {!thresholdsValid && <p className="worktree-explorer-filter-error" id={thresholdErrorId} role="alert">ahead / behind は0以上の整数で指定してください。</p>}

      <div className="worktree-explorer-filters">
        <div className="worktree-explorer-filter-group" role="group" aria-label="worktree の状態で絞り込み">
          <span className="worktree-explorer-filter-title">Git worktree</span>
          {stateFilters.map((option) => <button type="button" key={option.key} aria-pressed={stateFilter === option.key} onClick={() => updateFilters({ state: option.key })}>{option.label}</button>)}
        </div>
        <div className="worktree-explorer-filter-group" role="group" aria-label="Git の変更状態で絞り込み">
          <span className="worktree-explorer-filter-title">Git 状態</span>
          {healthFilters.map((option) => <button type="button" key={option.key} aria-pressed={healthFilter === option.key} onClick={() => updateFilters({ health: option.key })}>{option.label}</button>)}
        </div>
        <div className="worktree-explorer-filter-group" role="group" aria-label="Git操作の途中状態で絞り込み">
          <span className="worktree-explorer-filter-title">Git操作</span>
          <button type="button" aria-pressed={operationFilter === "in-progress"} onClick={() => updateFilters({ operation: operationFilter === "in-progress" ? "all" : "in-progress" })}>操作途中のみ</button>
        </div>
        <div className="worktree-explorer-filter-group" role="group" aria-label="upstream の同期状態で絞り込み">
          <span className="worktree-explorer-filter-title">upstream</span>
          {WORKTREE_SYNC_FILTERS.map((key) => <button type="button" key={key} aria-pressed={syncFilter === key} onClick={() => updateFilters({ sync: key })}>{WORKTREE_SYNC_LABELS[key]}</button>)}
        </div>
        <div className="worktree-explorer-filter-group" role="group" aria-label="agentの判断待ちで絞り込み">
          <span className="worktree-explorer-filter-title">agent</span>
          <button type="button" aria-pressed={agentFilter === "all"} onClick={() => updateFilters({ agent: "all" })}>すべて</button>
          <button type="button" aria-pressed={agentFilter === "decision"} onClick={() => updateFilters({ agent: "decision" })}>判断待ちのみ</button>
          <button type="button" aria-pressed={agentFilter === "waiting_for_user"} onClick={() => updateFilters({ agent: "waiting_for_user" })}>入力待ち</button>
        </div>
        <div className="worktree-explorer-filter-group" role="group" aria-label="agent最終報告とHEADの日時で絞り込み">
          <span className="worktree-explorer-filter-title">報告とHEADの日時</span>
          <button type="button" aria-pressed={reportTimeFilter === "head-newer"} onClick={() => updateFilters({ reportTime: reportTimeFilter === "head-newer" ? "all" : "head-newer" })}>HEADのコミット日時がagent最終報告より新しい</button>
        </div>
        <div className="worktree-explorer-filter-group" role="group" aria-label="同じHEADのworktreeで絞り込み">
          <span className="worktree-explorer-filter-title">HEAD比較</span>
          <button type="button" aria-pressed={headFilter === "all"} onClick={() => updateFilters({ head: "all" })}>すべて</button>
          <button type="button" aria-pressed={headFilter === "duplicate"} onClick={() => updateFilters({ head: "duplicate" })}>同じHEADのみ{resultsValid && `（${matchingDuplicateRows.length}件）`}</button>
        </div>
        <div className="worktree-explorer-filter-group" role="group" aria-label="同じ追跡先を持つworktreeで絞り込み">
          <span className="worktree-explorer-filter-title">共通の追跡先</span>
          {sharedUpstreams.length === 0 && <span>該当なし</span>}
          {sharedUpstreams.map(({ key, count }) => (
            <button type="button" key={key} aria-pressed={upstreamFilter === key} onClick={() => updateFilters({ upstream: upstreamFilter === key ? "all" : key })}>
              {upstreamOptionLabel(key)}（全台帳で{count}件）
            </button>
          ))}
        </div>
        <div className="worktree-explorer-filter-group" role="group" aria-label="整理候補で絞り込み">
          <span className="worktree-explorer-filter-title">整理候補</span>
          <button type="button" aria-pressed={cleanupFilter === "all"} onClick={() => updateFilters({ cleanup: "all" })}>すべて</button>
          <button type="button" aria-pressed={cleanupFilter === "merged-clean"} onClick={() => updateFilters({ cleanup: "merged-clean" })}>統合済み・変更なしの追加worktree</button>
          <button type="button" aria-pressed={cleanupFilter === "merged-dirty"} onClick={() => updateFilters({ cleanup: "merged-dirty" })}>統合済み・変更ありの追加worktree</button>
        </div>
      </div>

      <section className="worktree-explorer-head-summary" aria-label="同じHEADの比較">
        <div className="worktree-explorer-head-summary-heading">
          <strong>HEAD比較</strong>
          {headSummary !== null && <span>表示中の異なるHEAD {headSummary.uniqueCount}件・複数worktreeで共有 {headSummary.duplicateCount}組 · {headSummary.unknownCount} 未取得{headSummary.unbornCount > 0 && ` · ${headSummary.unbornCount} 初回コミット前`}</span>}
        </div>
        {headSummary !== null && (headSummary.groups.some((group: { count: number }) => group.count > 1) ? <div className="worktree-explorer-head-groups">
          {headSummary.groups.filter((group: { count: number }) => group.count > 1).map((group: { head: string; paths: string[]; count: number }) => <div className="worktree-explorer-head-group" key={group.head}>
            <code>{group.head}</code>
            <span>{group.paths.join(" · ")}</span>
          </div>)}
        </div> : <p>表示中のworktreeに同じHEADはありません。</p>)}
        <WorktreeHeadComparison
          inventory={inventory}
          basePath={basePath}
          targetPath={targetPath}
          setBasePath={setBasePath}
          setTargetPath={setTargetPath}
        />
      </section>

      <div className="worktree-explorer-list" aria-live="polite">
        {directories === null ? renderRows(visible) : [...directories].map(([directory, rows]) => (
          <WorktreeDirectory
            key={JSON.stringify([project.main_path, directory])}
            directory={directory}
            {...summarizeWorktreeDirectory(rows)}
            renderRows={() => renderRows(rows)}
          />
        ))}
        {resultsValid && visible.length === 0 && <div className="worktree-explorer-empty" role="status">
          {summary.total === 0 ? "worktree はありません。" : "条件に一致する worktree はありません。"}
        </div>}
      </div>
    </section>
  );
}
