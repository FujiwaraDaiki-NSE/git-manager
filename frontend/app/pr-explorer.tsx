"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { agentStateLabel, agentTaskState } from "./agent-overview.mjs";
import ScrollShadow from "./scroll-shadow";
import CopyButton from "./copy-button";
import { buildComparisonQuery, comparisonReproductionCommand } from "./commit-compare-tools.mjs";
import { buildInvestigationShareUrl } from "./investigation-presets-tools.mjs";
import PatchView from "./patch-view";
import { pullRequestFilePatch } from "./pr-file-patch.mjs";
import { CommitPane } from "./repo-detail";
import {
  buildPullRequestExplorerData,
  commonPullRequestFilePaths,
  filterOpenPullRequests,
  limitedMergedPullRequestCoverage,
  localCalendarDate,
  openPullRequestBasePulls,
  openPullRequestCiOptions,
  openPullRequestLocalLanes,
  openPullRequestMatchingWorktrees,
  openPullRequestReviewOptions,
  openPullRequestStatusLabels,
  openPullRequestsNeedingAttention,
  openPullRequestsToMarkdown,
  openPullRequestSource,
  openPullRequestSourceKey,
  openPullRequestSourceOptions,
  pullRequestComparisonRevisions,
  pullRequestsToCsv,
  sortOpenPullRequestsByUpdate,
  targetBranchName,
  validHttpUrl,
} from "./pr-tools.mjs";
import { updateProjectUrl } from "./project-flow.mjs";
import { useRepoStream } from "./repo-stream";
import type { Numstat, OpenPullRequest, ProjectResponse } from "./types";

type PrRange = "7" | "30" | "all" | "custom";
type PrSort = "newest" | "oldest" | "number";
type PrView = "cards" | "table";
type PullRequestRecord = {
  number: number;
  url: string;
  title: string | null;
  source: string;
  target: string;
  commit_hash: string | null;
  head_hash: string | null;
  merged_at: string | null;
};

const githubPendingTitle = "GitHubに照会中";
const openPullRequestCopyLabel = "表示中のPRをMarkdownでコピー";
const mergedPullRequestPageSize = 50;

const rangeOptions: { id: PrRange; label: string }[] = [
  { id: "7", label: "7日" },
  { id: "30", label: "30日" },
  { id: "all", label: "全期間" },
  { id: "custom", label: "指定範囲" },
];

const sortOptions: { id: PrSort; label: string }[] = [
  { id: "newest", label: "新しい順" },
  { id: "oldest", label: "古い順" },
  { id: "number", label: "PR番号順" },
];

function exactDate(value: string | null) {
  if (!value) return "日付未取得";
  if (localCalendarDate(value) === null) return "日付未取得";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "日付未取得";
  return date.toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" });
}

function recordNumber(value: number) {
  return `PR #${value}`;
}

function exportFilename(name: string) {
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").trim();
  return `${safe || "gitdash"}-merged-prs.csv`;
}

function githubStatusMessage(status: string) {
  switch (status) {
    case "available":
    case "pending":
      return null;
    case "unavailable":
      return "GitHubのPR情報を取得できないため、このスナップショットだけではPR履歴の全体を確認できません。認証・接続を確認してください。";
    case "not_applicable":
      return "GitHubのoriginがないため、PR情報はこのプロジェクトの対象外です。";
    default:
      return "GitHubのPR情報の取得状態が未取得です。表示できるPRだけを確認してください。";
  }
}

type OpenPullRequestRevisions = { number: number; base: string; target: string };
type OpenPullRequestFileList = { files: Numstat[] };
type OpenPullRequestFiles = OpenPullRequestFileList & { patch: string; patch_truncated: boolean; command: string };
type CommonFilesResult = { state: "loading" } | { state: "error"; message: string }
  | { state: "ready"; paths: string[] };
type CommonFilesPatches = { state: "loading" } | { state: "error"; message: string }
  | { state: "ready"; left: OpenPullRequestFiles; right: OpenPullRequestFiles };

function fetchOpenPullRequestComparison(path: string, revisions: OpenPullRequestRevisions, signal: AbortSignal, content: "files"): Promise<OpenPullRequestFileList>;
function fetchOpenPullRequestComparison(path: string, revisions: OpenPullRequestRevisions, signal: AbortSignal, content: "patch"): Promise<OpenPullRequestFiles>;
async function fetchOpenPullRequestComparison(path: string, revisions: OpenPullRequestRevisions, signal: AbortSignal, content: "files" | "patch") {
  let status: number | null = null;
  try {
    const query = buildComparisonQuery(path, revisions.base, revisions.target, "merge-base");
    const endpoint = content === "files" ? "/api/repo/compare-files" : "/api/repo/compare";
    const response = await fetch(`${endpoint}?${query}`, { cache: "no-store", signal });
    if (!response.ok) {
      status = response.status;
      throw new Error();
    }
    const data = await response.json() as OpenPullRequestFiles;
    if (!Array.isArray(data.files) || data.files.some((file) => typeof file?.path !== "string")) throw new Error();
    if (content === "files") return { files: data.files };
    if (typeof data.patch !== "string" || typeof data.patch_truncated !== "boolean" || typeof data.command !== "string") throw new Error();
    return data;
  } catch {
    const detail = status === null ? "" : `（HTTP ${status}）`;
    const label = content === "files" ? "変更ファイル" : "差分本文";
    throw new Error(`PR #${revisions.number} の${label}を取得できませんでした${detail}。`);
  }
}

function OpenPullRequestFilePatch({ path, file, number, comparison }: {
  path: string; file: string; number: number; comparison: OpenPullRequestFiles;
}) {
  const changes = comparison.files.filter((change) => change.path === file || change.old_path === file);
  const patches = changes.map((change) => ({ change, ...pullRequestFilePatch(comparison.patch, change, comparison.patch_truncated) }));
  return <section className="pr-explorer-common-file-side">
    <h5>{recordNumber(number)}</h5>
    {patches.map(({ change, patch, truncated }) => <div key={change.path}>
      <p className="pr-explorer-inline-note">
        {changes.length > 1 && <><code>{change.path}</code>{" · "}</>}
        {change.binary ? "バイナリ" : <>+{change.additions} / −{change.deletions}</>}
      </p>
      {patch !== null && <PatchView patch={patch} patchComplete={!truncated} />}
      {truncated ? <p className="pr-explorer-inline-note" role="status">
        {patch === null ? "パッチの取得上限に達したため、このファイルの差分本文は未取得です。" : "パッチの取得上限に達したため、このファイルの差分本文は一部のみです。"}
      </p> : patch === null && <p className="pr-explorer-inline-note">差分本文は未取得です。</p>}
    </div>)}
    {patches.some(({ truncated }) => truncated) && <CopyButton
      value={comparisonReproductionCommand(path, comparison.command)} label="比較の再現コマンドをコピー" />}
  </section>;
}

function OpenPullRequestCommonFile({ path, file, patches, loadPatches, firstNumber, secondNumber }: {
  path: string; file: string; patches: CommonFilesPatches | null; loadPatches: () => void; firstNumber: number; secondNumber: number;
}) {
  const [expanded, setExpanded] = useState(false);
  return <li>
    <details className="pr-explorer-common-file" onToggle={(event) => {
      const open = event.currentTarget.open;
      setExpanded(open);
      if (open) loadPatches();
    }}>
      <summary><code>{file}</code></summary>
      {expanded && (patches?.state === "ready" ? <div className="pr-explorer-common-file-patches">
        <OpenPullRequestFilePatch path={path} file={file} number={firstNumber} comparison={patches.left} />
        <OpenPullRequestFilePatch path={path} file={file} number={secondNumber} comparison={patches.right} />
      </div> : patches?.state === "error" ? <>
        <p className="pr-explorer-inline-note pr-explorer-inline-error" role="alert">{patches.message}</p>
        <button className="subtle-button" type="button" onClick={loadPatches}>差分本文を再取得</button>
      </> : <p className="pr-explorer-inline-note" role="status">差分本文を取得中…</p>)}
    </details>
  </li>;
}

function OpenPullRequestFileResult({ path, first, second }: {
  path: string;
  first: OpenPullRequestRevisions | null;
  second: OpenPullRequestRevisions | null;
}) {
  const [result, setResult] = useState<CommonFilesResult | null>(null);
  const [patches, setPatches] = useState<CommonFilesPatches | null>(null);
  const request = useRef<AbortController | null>(null);
  // Keep the completed request until the pair changes so opening another file reuses its patches.
  const patchRequest = useRef<AbortController | null>(null);
  useEffect(() => () => {
    request.current?.abort();
    patchRequest.current?.abort();
  }, []);

  const compare = async () => {
    if (first === null || second === null || request.current !== null) return;
    const controller = new AbortController();
    request.current = controller;
    setResult({ state: "loading" });
    try {
      const [left, right] = await Promise.all([
        fetchOpenPullRequestComparison(path, first, controller.signal, "files"),
        fetchOpenPullRequestComparison(path, second, controller.signal, "files"),
      ]);
      if (!controller.signal.aborted) setResult({ state: "ready", paths: commonPullRequestFilePaths(left.files, right.files) });
    } catch (error) {
      if (!controller.signal.aborted) {
        setResult({ state: "error", message: (error as Error).message });
        controller.abort();
      }
    } finally {
      request.current = null;
    }
  };

  const loadPatches = async () => {
    if (first === null || second === null || patchRequest.current !== null) return;
    const controller = new AbortController();
    patchRequest.current = controller;
    setPatches({ state: "loading" });
    try {
      const [left, right] = await Promise.all([
        fetchOpenPullRequestComparison(path, first, controller.signal, "patch"),
        fetchOpenPullRequestComparison(path, second, controller.signal, "patch"),
      ]);
      if (!controller.signal.aborted) setPatches({ state: "ready", left, right });
    } catch (error) {
      if (!controller.signal.aborted) {
        setPatches({ state: "error", message: (error as Error).message });
        controller.abort();
        patchRequest.current = null;
      }
    }
  };

  return <>
    <button className="subtle-button pr-explorer-compare-common" type="button" disabled={first === null || second === null || result?.state === "loading"} onClick={compare}>共通ファイルを比較</button>
    {result?.state === "loading" && <p className="pr-explorer-inline-note" role="status">変更ファイルを取得中…</p>}
    {result?.state === "error" && <p className="pr-explorer-inline-note pr-explorer-inline-error" role="alert">{result.message}</p>}
    {result?.state === "ready" && first !== null && second !== null && <div className="pr-explorer-common-files-result">
      <p className="pr-explorer-inline-note" role="status">共通ファイル {result.paths.length}件</p>
      {result.paths.length > 0 && <ul className="pr-explorer-open-list">{result.paths.map((file) => <OpenPullRequestCommonFile
        key={file} path={path} file={file} patches={patches} loadPatches={loadPatches} firstNumber={first.number} secondNumber={second.number} />)}</ul>}
    </div>}
  </>;
}

function DirectPullRequestComparisonLink({ path, revisions, className, label }: {
  path: string; revisions: { base: string; target: string }; className: string; label: string;
}) {
  const href = buildInvestigationShareUrl(`/project?${new URLSearchParams({ path, tab: "info" })}#commit-compare`, "compare", {
    ...revisions, mode: "direct",
  });
  return <a className={`subtle-button ${className}`} href={href} target="_blank" rel="noreferrer">
    {label} <span aria-label="新しいタブで開く">↗</span>
  </a>;
}

function OpenPullRequestFileComparison({ path, pulls }: { path: string; pulls: OpenPullRequest[] }) {
  const [firstNumber, setFirstNumber] = useState("");
  const [secondNumber, setSecondNumber] = useState("");
  const first = pulls.find((pr) => String(pr.number) === firstNumber);
  const second = pulls.find((pr) => String(pr.number) === secondNumber);
  const firstRevisions = first === undefined ? null : pullRequestComparisonRevisions(first.baseRefOid, first.headRefOid);
  const secondRevisions = second === undefined ? null : pullRequestComparisonRevisions(second.baseRefOid, second.headRefOid);
  const baseRevisions = first === undefined || second === undefined ? null : pullRequestComparisonRevisions(first.baseRefOid, second.baseRefOid);
  const selectOptions = (otherNumber: number | undefined) => <>
    <option value="">PRを選択</option>
    {pulls.map((pr) => <option key={pr.number} value={pr.number} disabled={pr.number === otherNumber}>#{pr.number} {pr.title}</option>)}
  </>;

  return <>
    <p className="pr-explorer-inline-note">各PRの共通祖先から提出側の先端までの差分（<code>git diff base...head</code>）を照合します。</p>
    <div className="pr-explorer-toolbar">
      <label className="pr-explorer-select"><span>1本目のPR</span><select value={first === undefined ? "" : firstNumber} onChange={(event) => setFirstNumber(event.target.value)}>{selectOptions(second?.number)}</select></label>
      <label className="pr-explorer-select"><span>2本目のPR</span><select value={second === undefined ? "" : secondNumber} onChange={(event) => setSecondNumber(event.target.value)}>{selectOptions(first?.number)}</select></label>
    </div>
    {[first, second].map((pr, index) => pr === undefined ? null : <div className="pr-explorer-inline-note pr-explorer-common-files-sha" key={index}>
      PR #{pr.number}　取り込み先 <code>{pr.baseRefName || "未取得"}</code> <code>{pr.baseRefOid || "SHA未取得"}</code> → 提出側 <code>{pr.headRefOid || "SHA未取得"}</code>
      {(index === 0 ? firstRevisions : secondRevisions) === null && "（共通ファイルの比較には両端のSHAが必要です）"}
    </div>)}
    <div className="pr-explorer-compare-controls">
      {first !== undefined && second !== undefined && (baseRevisions === null
        ? <p className="pr-explorer-inline-note">取り込み先の比較に必要なSHAが未取得です。</p>
        : <DirectPullRequestComparisonLink path={path} revisions={baseRevisions} className="pr-explorer-compare-bases"
          label={`PR #${first.number} の取り込み先 → PR #${second.number} の取り込み先を比較`} />)}
    </div>
    <OpenPullRequestFileResult key={JSON.stringify([path, first?.number, firstRevisions, second?.number, secondRevisions])} path={path}
      first={first !== undefined && firstRevisions !== null ? { number: first.number, ...firstRevisions } : null}
      second={second !== undefined && secondRevisions !== null ? { number: second.number, ...secondRevisions } : null} />
  </>;
}

function OpenPullRequestCommonFiles({ path, pulls }: { path: string; pulls: OpenPullRequest[] }) {
  const [hasOpened, setHasOpened] = useState(false);
  return <details className="pr-explorer-common-files" onToggle={(event) => {
    if (event.currentTarget.open) setHasOpened(true);
  }}>
    <summary>2本のオープンPRの共通ファイル</summary>
    {hasOpened && <OpenPullRequestFileComparison path={path} pulls={pulls} />}
  </details>;
}

function untrackedDirectoryCandidates(files: Numstat[], directories: string[], commonPaths: string[]) {
  if (directories.length === 0) return [];
  const matched = new Set(commonPaths);
  const paths = files.flatMap(({ path, old_path }) => typeof old_path === "string" ? [path, old_path] : [path]);
  return [...new Set(paths.filter((file) => !matched.has(file) && directories.some((directory) => file.startsWith(directory))))].sort();
}

async function fetchUntrackedPathMatches(path: string, paths: string[], signal: AbortSignal) {
  try {
    const response = await fetch("/api/repo/untracked-paths", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, paths }),
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    const data = await response.json() as { paths: string[] };
    const candidates = new Set(paths);
    if (!Array.isArray(data?.paths) || data.paths.some((file) => !candidates.has(file))) return null;
    const matches = new Set(data.paths);
    return new Map(paths.map((file) => [file, matches.has(file)]));
  } catch {
    return null;
  }
}

function OpenPullRequestWorktreeOverlap({ path, worktree, revisions }: {
  path: string;
  worktree: ProjectResponse["worktrees"][number];
  revisions: OpenPullRequestRevisions | null;
}) {
  const { repos, reposLoading } = useRepoStream();
  const repo = repos.get(worktree.path);
  const entries = !reposLoading && !worktree.git_dir_missing && repo !== undefined && !repo.pending && repo.error == null && Array.isArray(repo.entries)
    ? repo.entries : null;
  const observation = useMemo(() => Symbol(), [entries, repo?.checked_at]);
  const statusPaths = entries === null ? [] : entries.map(({ path, original_path }) => ({ path, old_path: original_path }));
  const untrackedDirectories = entries === null ? [] : entries
    .filter(({ xy, path }) => xy === "??" && path.endsWith("/")).map(({ path }) => path);
  const [result, setResult] = useState<{ state: "loading" } | { state: "error"; message: string }
    | { state: "ready"; files: Numstat[]; observation: symbol; untracked: Map<string, boolean> | null } | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const compare = async () => {
    if (entries === null || revisions === null || request.current !== null) return;
    const controller = new AbortController();
    request.current = controller;
    setResult({ state: "loading" });
    try {
      const { files } = await fetchOpenPullRequestComparison(path, revisions, controller.signal, "files");
      if (controller.signal.aborted) return;
      const commonPaths = commonPullRequestFilePaths(files, statusPaths);
      const candidates = untrackedDirectoryCandidates(files, untrackedDirectories, commonPaths);
      const untracked = candidates.length === 0 ? null : await fetchUntrackedPathMatches(worktree.path, candidates, controller.signal);
      if (!controller.signal.aborted) setResult({ state: "ready", files, observation, untracked });
    } catch (error) {
      if (!controller.signal.aborted) setResult({ state: "error", message: (error as Error).message });
    } finally {
      request.current = null;
    }
  };
  let commonPaths: string[] | null = null;
  let unverifiedPaths: string[] = [];
  if (entries !== null && result?.state === "ready") {
    commonPaths = commonPullRequestFilePaths(result.files, statusPaths);
    const candidates = untrackedDirectoryCandidates(result.files, untrackedDirectories, commonPaths);
    const untracked = result.observation === observation ? result.untracked : null;
    unverifiedPaths = candidates.filter((file) => untracked?.has(file) !== true);
    for (const file of candidates) {
      if (untracked?.get(file) === true) commonPaths.push(file);
    }
    commonPaths.sort();
  }

  return <div className="pr-explorer-worktree-overlap">
    <button className="subtle-button pr-explorer-compare-common" type="button"
      disabled={entries === null || revisions === null || result?.state === "loading"} onClick={compare}>未コミット変更と照合</button>
    {entries === null ? <p className="pr-explorer-inline-note" role="status">worktreeのGit状態を取得できないため、照合できません。</p>
      : revisions === null ? <p className="pr-explorer-inline-note" role="status">PRの比較に必要なSHAが未取得のため、照合できません。</p>
      : result?.state === "loading" ? <p className="pr-explorer-inline-note" role="status">PRの変更ファイルを取得して照合中…</p>
      : result?.state === "error" ? <p className="pr-explorer-inline-note pr-explorer-inline-error" role="alert">{result.message}</p>
      : commonPaths !== null && <>
        <p className="pr-explorer-inline-note" role="status">共通パス {commonPaths.length}件</p>
        {commonPaths.length > 0 && <ul>{commonPaths.map((file) => <li key={file}><code>{file}</code></li>)}</ul>}
        {unverifiedPaths.length > 0 && <>
          <p className="pr-explorer-inline-note" role="status">未追跡ディレクトリ配下のため個別ファイルを照合できないPRのパス {unverifiedPaths.length}件</p>
          <ul>{unverifiedPaths.map((file) => <li key={file}><code>{file}</code></li>)}</ul>
        </>}
      </>}
  </div>;
}

function OpenPullRequestWorktreeComparisonBody({ path, pr, worktrees }: {
  path: string; pr: OpenPullRequest; worktrees: ProjectResponse["worktrees"];
}) {
  const [selectedPath, setSelectedPath] = useState("");
  const selected = worktrees.find((worktree) => worktree.path === selectedPath);
  const revisions = selected === undefined ? null : pullRequestComparisonRevisions(pr.headRefOid, selected.head);
  const prRevisions = pullRequestComparisonRevisions(pr.baseRefOid, pr.headRefOid);
  return <>
    <div className="pr-explorer-inline-note">提出版 <code>{pr.headRefOid || "SHA未取得"}</code></div>
    {worktrees.length === 0 ? <p className="pr-explorer-inline-note">選択できるworktreeはありません。</p> : <>
      <label className="pr-explorer-select">
        <span>比較するworktree</span>
        <select value={selected === undefined ? "" : selectedPath} onChange={(event) => setSelectedPath(event.target.value)}>
          <option value="">worktreeを選択</option>
          {worktrees.map((worktree) => <option key={worktree.path} value={worktree.path}>
            {worktree.branch === null ? worktree.path : `${worktree.branch} · ${worktree.path}`}
          </option>)}
        </select>
      </label>
      {selected !== undefined && <div className="pr-explorer-inline-note">worktreeのHEAD <code>{selected.head || "SHA未取得"}</code></div>}
      {revisions !== null && <DirectPullRequestComparisonLink path={path} revisions={revisions}
        className="pr-explorer-compare-worktree-head" label="提出版 → worktreeのHEADを比較" />}
      {selected !== undefined && <OpenPullRequestWorktreeOverlap key={JSON.stringify([selected.path, prRevisions])}
        path={path} worktree={selected} revisions={prRevisions === null ? null : { number: pr.number, ...prRevisions }} />}
    </>}
  </>;
}

function OpenPullRequestWorktreeComparison(props: Parameters<typeof OpenPullRequestWorktreeComparisonBody>[0]) {
  const [hasOpened, setHasOpened] = useState(false);
  return <details className="pr-explorer-worktree-compare" onToggle={(event) => {
    if (event.currentTarget.open) setHasOpened(true);
  }}>
    <summary>PRとworktreeを比較</summary>
    {hasOpened && <OpenPullRequestWorktreeComparisonBody {...props} />}
  </details>;
}

function OpenPullRequestAttention({ open, branchRows, lanes, path, worktrees }: {
  open: ProjectResponse["github"]["open"];
  branchRows: ProjectResponse["branch_rows"];
  lanes: ProjectResponse["lanes"];
  path: string;
  worktrees: ProjectResponse["worktrees"];
}) {
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState("");
  const [excludeDraft, setExcludeDraft] = useState(false);
  const [trackedOnly, setTrackedOnly] = useState(false);
  const [reviewFilter, setReviewFilter] = useState("");
  const [ciFilter, setCiFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [reviewer, setReviewer] = useState("");
  const [order, setOrder] = useState<"newest" | "oldest">("newest");
  const [withoutReviewRequests, setWithoutReviewRequests] = useState(false);
  const [reportedOnly, setReportedOnly] = useState(false);
  const hasFilters = query !== "" || target !== "" || excludeDraft || trackedOnly || reportedOnly || reviewFilter !== ""
    || ciFilter !== "" || sourceFilter !== "" || reviewer !== "" || withoutReviewRequests;
  const resetFilters = () => {
    setQuery("");
    setTarget("");
    setExcludeDraft(false);
    setTrackedOnly(false);
    setReportedOnly(false);
    setReviewFilter("");
    setCiFilter("");
    setSourceFilter("");
    setReviewer("");
    setWithoutReviewRequests(false);
  };
  const searchParams = useSearchParams();
  const pulls = open?.status === "available" ? Array.from(new Map(open.pulls.map((pr) => [pr.number, pr])).values()) : [];
  const targets = [...new Set(pulls.map((pr) => pr.baseRefName))].sort();
  // ライブ更新は branch_rows のコピーではなく project.lanes に届く。
  const agents = new Map(lanes.map((lane) => [lane.id, lane.agent]));
  const reports = new Map(pulls.map(({ number }) => [number,
    openPullRequestLocalLanes(branchRows, number).flatMap(({ id, branch }) => {
      const agent = agents.get(id);
      const status = agentTaskState(agent);
      return agent && status && branch ? [{ id, branch, agent, status }] : [];
    }),
  ]));
  const trackingPending = (trackedOnly || reportedOnly) && branchRows === null;
  let filtered = trackingPending ? null : filterOpenPullRequests(pulls, {
    query, target, excludeDraft, review: reviewFilter, ci: ciFilter, source: sourceFilter, reviewer, withoutReviewRequests,
  });
  if (filtered !== null && trackedOnly && branchRows !== null) {
    const trackedNumbers = new Set<number>();
    for (const row of branchRows) {
      if (row.remote_ref === null || row.locals.length === 0 || !row.open_pull_requests) continue;
      for (const pr of row.open_pull_requests) trackedNumbers.add(pr.number);
    }
    filtered = filtered.filter((pr) => trackedNumbers.has(pr.number));
  }
  if (filtered !== null && reportedOnly) filtered = filtered.filter((pr) => reports.get(pr.number)?.length);
  if (filtered !== null) filtered = sortOpenPullRequestsByUpdate(filtered, order);
  const incompleteReviewRequests = pulls.some((pr) => pr.reviewRequests?.complete !== true);
  const result = open?.status === "available" ? {
    pulls,
    matches: openPullRequestsNeedingAttention(pulls),
    checkedAt: open.checked_at === null ? null : new Date(open.checked_at * 1000).toISOString(),
  } : null;
  return (
    <section className="pr-explorer" aria-labelledby="open-pr-attention-title">
      <div className="pr-explorer-heading">
        <h4 id="open-pr-attention-title">対応が必要なオープンPR</h4>
      </div>
      {result === null ? (
        <div className={`pr-explorer-coverage pr-explorer-coverage-${open === undefined ? "unknown" : open.status}`} role="status">
          <strong>{open?.status === "pending" ? githubPendingTitle
            : open?.status === "not_applicable" ? "オープンPR情報は対象外です"
            : open?.status === "unavailable" ? "オープンPRを取得できませんでした"
            : "オープンPR情報は未取得です"}</strong>
          {open?.reason && <small>{open.reason}</small>}
        </div>
      ) : (
        <>
          <p className="pr-explorer-inline-note" role="status">
            オープンPR {result.pulls.length}件中、CI失敗・変更要求 {result.matches.length}件
            {" · 照会時刻 "}{result.checkedAt === null ? "未取得" : <time dateTime={result.checkedAt}>{exactDate(result.checkedAt)}</time>}
          </p>
          {result.matches.length > 0 && (
            <ul className="pr-explorer-open-list">
              {result.matches.map(({ number, url, title, reasons, checksUrl }) => {
                const href = validHttpUrl(url);
                const lanes = openPullRequestLocalLanes(branchRows, number);
                return (
                  <li key={number}>
                    {href ? <a href={href} target="_blank" rel="noreferrer">{recordNumber(number)} <span aria-hidden="true">↗</span></a> : <strong>{recordNumber(number)}</strong>}
                    <strong>{title}</strong>
                    <span>{reasons.join(" · ")}</span>
                    {checksUrl !== null && <a href={checksUrl} target="_blank" rel="noreferrer">Checksを開く <span aria-hidden="true">↗</span></a>}
                    {lanes.map((lane) => (
                      <Link key={lane.id} href={updateProjectUrl(`/project?${searchParams.toString()}`, {
                        tab: "lanes", lane: lane.id, event: null, branchRow: null, relationRef: null,
                      })}><code>{lane.branch ?? lane.name}</code></Link>
                    ))}
                  </li>
                );
              })}
            </ul>
          )}
          <details>
            <summary>すべてのオープンPR（{result.pulls.length}件）</summary>
            {result.pulls.length === 0 ? (
              <p className="pr-explorer-inline-note">オープンPRはありません</p>
            ) : (
              <>
                {pulls.length >= 2 && <OpenPullRequestCommonFiles key={path} path={path} pulls={pulls} />}
                <div className="pr-explorer-toolbar" role="search" aria-label="オープンPRを絞り込む">
                  <label className="pr-explorer-search">
                    <span>オープンPRを検索</span>
                    <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="番号・題名・作成元・URL・先端SHA" />
                  </label>
                  {query !== "" && <button type="button" className="pr-explorer-clear-toolbar" onClick={() => setQuery("")}>検索を解除</button>}
                  <label className="pr-explorer-select">
                    <span>取り込み先</span>
                    <select value={target} onChange={(event) => setTarget(event.target.value)}>
                      <option value="">すべての取り込み先</option>
                      {target !== "" && !targets.includes(target) && <option value={target}>{target}</option>}
                      {targets.map((name) => <option key={name} value={name}>{name}</option>)}
                    </select>
                  </label>
                  <label className="pr-explorer-select">
                    <span>レビュー状態</span>
                    <select value={reviewFilter} onChange={(event) => setReviewFilter(event.target.value)}>
                      <option value="">すべてのレビュー状態</option>
                      {Object.entries(openPullRequestReviewOptions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                  <label className="pr-explorer-select">
                    <span>CI状態</span>
                    <select value={ciFilter} onChange={(event) => setCiFilter(event.target.value)}>
                      <option value="">すべてのCI状態</option>
                      {Object.entries(openPullRequestCiOptions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                  <label className="pr-explorer-select">
                    <span>作成元リポジトリ</span>
                    <select value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value)}>
                      <option value="">すべての作成元</option>
                      {Object.entries(openPullRequestSourceOptions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </label>
                  <label className="pr-explorer-search">
                    <span>レビュー依頼先のユーザー名</span>
                    <input type="search" value={reviewer} onChange={(event) => setReviewer(event.target.value)} placeholder="ユーザー名" />
                  </label>
                  <label className="pr-explorer-select">
                    <span>PR更新日時順</span>
                    <select value={order} onChange={(event) => setOrder(event.target.value as typeof order)}>
                      <option value="newest">新しい順</option>
                      <option value="oldest">古い順</option>
                    </select>
                  </label>
                  <label><input type="checkbox" checked={excludeDraft} onChange={(event) => setExcludeDraft(event.target.checked)} /> Draftを除く</label>
                  <label><input type="checkbox" checked={trackedOnly} disabled={branchRows === null && !trackedOnly} onChange={(event) => setTrackedOnly(event.target.checked)} /> ローカル追跡ブランチあり</label>
                  <label><input type="checkbox" checked={reportedOnly} disabled={branchRows === null && !reportedOnly} onChange={(event) => setReportedOnly(event.target.checked)} /> ローカルブランチのagent報告あり</label>
                  <label><input type="checkbox" checked={withoutReviewRequests} onChange={(event) => setWithoutReviewRequests(event.target.checked)} /> レビュー依頼先なし</label>
                  {hasFilters && <button type="button" className="pr-explorer-clear-toolbar" onClick={resetFilters}>絞り込みをすべて解除</button>}
                  <div className="pr-explorer-copy-urls">
                    {filtered !== null && filtered.length > 0
                      ? <CopyButton value={openPullRequestsToMarkdown(filtered)} label={openPullRequestCopyLabel} />
                      : <button className="copy-button" type="button" disabled>{openPullRequestCopyLabel}</button>}
                  </div>
                </div>
                {branchRows === null && !trackingPending && <p className="pr-explorer-inline-note" role="status">ブランチ行が未取得のため、ローカル追跡ブランチとagent報告の有無を判定できません。</p>}
                {reviewer.trim() !== "" && incompleteReviewRequests && <p className="pr-explorer-inline-note" role="status">検索対象は取得済みのユーザー名です。チームへの依頼は「一部未取得」と表示します。</p>}
                {withoutReviewRequests && incompleteReviewRequests && <p className="pr-explorer-inline-note" role="status">レビュー依頼先が未取得・一部未取得のPRは除外しています。</p>}
                <p className="pr-explorer-inline-note" role="status">{filtered === null ? "追跡情報を確認中" : `${filtered.length} / ${result.pulls.length} 件表示`}</p>
                {filtered === null ? null : filtered.length === 0 ? <p className="pr-explorer-inline-note">検索条件に一致するオープンPRはありません</p> : <ul className="pr-explorer-open-list pr-explorer-open-all">
                  {filtered.map((pr) => {
                    const href = validHttpUrl(pr.url);
                    const source = openPullRequestSource(pr);
                    const sourceKey = openPullRequestSourceKey(pr.isCrossRepository);
                    const { review, ci } = openPullRequestStatusLabels(pr);
                    const reviewRequests = pr.reviewRequests;
                    const matchingWorktrees = openPullRequestMatchingWorktrees(pr.headRefOid, worktrees);
                    const basePulls = openPullRequestBasePulls(pr, pulls);
                    const revisions = pullRequestComparisonRevisions(pr.baseRefOid, pr.headRefOid);
                    const compareHref = revisions === null ? null
                      : buildInvestigationShareUrl(`/project?${new URLSearchParams({ path, tab: "info" })}#commit-compare`, "compare", {
                        ...revisions, mode: "merge-base",
                      });
                    return (
                      <li key={pr.number}>
                        <div>
                          {href ? <a href={href} target="_blank" rel="noreferrer">{recordNumber(pr.number)} <span aria-hidden="true">↗</span></a> : <strong>{recordNumber(pr.number)}</strong>}
                          {" "}<strong>{pr.title}</strong>{pr.isDraft && <> <span>Draft</span></>}
                          <div>{openPullRequestSourceOptions[sourceKey]} · <code>{source === null ? pr.headRefName : source}</code> → <code>{pr.baseRefName}</code></div>
                          {basePulls.map((base) => {
                            const baseHref = validHttpUrl(base.url);
                            return <div key={base.number}>取り込み先ブランチのオープンPR{" "}
                              {baseHref === null ? recordNumber(base.number)
                                : <a href={baseHref} target="_blank" rel="noreferrer">{recordNumber(base.number)} <span aria-hidden="true">↗</span></a>}
                              {" · "}<code>{pr.baseRefName}</code>
                            </div>;
                          })}
                          <div>PR更新日時 {pr.updatedAt != null && Number.isFinite(Date.parse(pr.updatedAt))
                            ? <time dateTime={pr.updatedAt} title={pr.updatedAt}>{new Date(pr.updatedAt).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "medium" })}</time>
                            : "未取得"}</div>
                          <div>レビュー依頼先 {reviewRequests == null ? "未取得"
                            : reviewRequests.reviewers.length === 0 && reviewRequests.complete ? "依頼なし"
                            : <>{reviewRequests.reviewers.join("、")}{!reviewRequests.complete && <> {reviewRequests.reviewers.length > 0 && "· "}一部未取得</>}</>}</div>
                          {reports.get(pr.number)?.map(({ id, branch, agent, status }) => (
                            <div key={id}>agent報告 <Link href={updateProjectUrl(`/project?${searchParams.toString()}`, {
                              tab: "lanes", lane: id, event: null, branchRow: null, relationRef: null,
                            })}><code>{branch}</code></Link>
                              {" · "}{agentStateLabel(status)} · {agent.summary || "報告内容なし"} · {" "}
                              {agent.occurred_at !== null && Number.isFinite(Date.parse(agent.occurred_at))
                                ? <time dateTime={agent.occurred_at}>{new Date(agent.occurred_at).toLocaleString("ja-JP")}</time>
                                : "報告日時未取得"}
                            </div>
                          ))}
                          <div>{compareHref === null ? "PR比較用のSHA未取得"
                            : <a href={compareHref} target="_blank" rel="noreferrer">ローカルGitでPR差分を比較 <span aria-label="新しいタブで開く">↗</span></a>}</div>
                          {matchingWorktrees.map((worktree) => (
                            <div key={worktree.path}>先端SHAが一致するworktree{" "}
                              <Link href={updateProjectUrl(`/project?${searchParams.toString()}`, {
                                gitPath: worktree.path, gitTab: "status",
                              })}><code>{worktree.path}</code> のGit詳細を開く</Link>
                            </div>
                          ))}
                          <OpenPullRequestWorktreeComparison key={path} path={path} pr={pr} worktrees={worktrees} />
                        </div>
                        <dl className="pr-explorer-open-status">
                          <div><dt>レビュー</dt><dd>{review}</dd></div>
                          <div><dt>CI</dt><dd>{ci}</dd></div>
                        </dl>
                      </li>
                    );
                  })}
                </ul>}
              </>
            )}
          </details>
        </>
      )}
    </section>
  );
}

type OpenCommit = (hash: string) => void;

function PullRequestCommit({ hash, kind, onOpenCommit }: { hash: string | null; kind: "merge" | "head"; onOpenCommit: OpenCommit }) {
  const isMerge = kind === "merge";
  const label = isMerge ? "取り込みコミット" : "提出側の先端";
  if (!hash) return <span className="pr-explorer-missing-hash">{isMerge ? "取り込み先コミット未取得" : "提出側の先端未取得"}</span>;
  return <>
    <code className="pr-explorer-merge-hash" title={isMerge ? `${hash} · PR取り込み後のコミット。Squash/Rebaseでは複数親のmerge commitとは限りません。` : hash}>{hash}</code>
    <CopyButton value={hash} label={isMerge ? "取り込み先コミットをコピー" : "提出側の先端をコピー"} />
    <button className="subtle-button" type="button" onClick={() => onOpenCommit(hash)}>{`${label}を開く`}</button>
  </>;
}

type ComparisonSide = "base" | "target";
type ComparisonSelection = Record<ComparisonSide, string | null>;
type PullRequestComparison = {
  path: string;
  selection: ComparisonSelection;
  select: (side: ComparisonSide, url: string) => void;
};

function PullRequestComparisonButtons({ record, comparison }: { record: PullRequestRecord; comparison: PullRequestComparison }) {
  if (!record.commit_hash) return <span className="pr-explorer-missing-hash">取り込み先コミット未取得のため比較できません</span>;
  const revisions = pullRequestComparisonRevisions(record.head_hash, record.commit_hash);
  const compareHref = revisions === null ? null
    : buildInvestigationShareUrl(`/project?${new URLSearchParams({ path: comparison.path, tab: "info" })}#commit-compare`, "compare", {
      ...revisions, mode: "direct",
    });
  return <div className="pr-explorer-compare-controls">
    <button className="subtle-button" type="button" aria-label={`PR #${record.number}を比較元にする`} aria-pressed={comparison.selection.base === record.url} onClick={() => comparison.select("base", record.url)}>比較元にする</button>
    <button className="subtle-button" type="button" aria-label={`PR #${record.number}を比較先にする`} aria-pressed={comparison.selection.target === record.url} onClick={() => comparison.select("target", record.url)}>比較先にする</button>
    {compareHref !== null && <a className="subtle-button pr-explorer-compare-merged" href={compareHref} target="_blank" rel="noreferrer" title="取り込み先側の変更も含む直接比較です">提出側の先端 → 取り込みコミットを比較 <span aria-label="新しいタブで開く">↗</span></a>}
  </div>;
}

function PullRequestCard({ record, onOpenCommit, comparison }: { record: PullRequestRecord; onOpenCommit: OpenCommit; comparison: PullRequestComparison }) {
  const href = validHttpUrl(record.url);
  const date = record.merged_at && localCalendarDate(record.merged_at) !== null && !Number.isNaN(new Date(record.merged_at).getTime())
    ? new Date(record.merged_at).toISOString()
    : undefined;
  return (
    <li className="pr-explorer-card" data-merged-pr-url={record.url} tabIndex={-1}>
      <div className="pr-explorer-card-rail" aria-hidden="true"><span>#{record.number}</span></div>
      <article className="pr-explorer-card-body">
        <header className="pr-explorer-card-head">
          <div className="pr-explorer-card-title">
            {href ? <a href={href} target="_blank" rel="noreferrer">{recordNumber(record.number)} <span aria-hidden="true">↗</span></a> : <strong>{recordNumber(record.number)}</strong>}
            <span className="pr-explorer-merged-label">マージ済み</span>
          </div>
          <time dateTime={date}>{exactDate(record.merged_at)}</time>
        </header>
        {record.title !== null && <div className="pr-explorer-merged-title">{record.title}</div>}
        <div className="pr-explorer-route">
        <div className="pr-explorer-endpoint">
            <span className="pr-explorer-endpoint-label">マージ元</span>
            <code title={record.source}>{record.source}</code>
          </div>
          <span className="pr-explorer-route-arrow" aria-label="から">→</span>
          <div className="pr-explorer-endpoint">
            <span className="pr-explorer-endpoint-label">マージ先</span>
            <code title={record.target}>{record.target}</code>
          </div>
        </div>
        <footer className="pr-explorer-card-foot">
          <div className="pr-explorer-commit-row"><PullRequestCommit hash={record.commit_hash} kind="merge" onOpenCommit={onOpenCommit} /></div>
          <div className="pr-explorer-commit-row"><PullRequestCommit hash={record.head_hash} kind="head" onOpenCommit={onOpenCommit} /></div>
          <PullRequestComparisonButtons record={record} comparison={comparison} />
          {!href && <span className="pr-explorer-missing-url">リンク未取得</span>}
        </footer>
      </article>
    </li>
  );
}

function PullRequestTimeline({ records, filteredRecords, sort, onOpenCommit, comparison }: {
  records: PullRequestRecord[];
  filteredRecords: PullRequestRecord[];
  sort: PrSort;
  onOpenCommit: OpenCommit;
  comparison: PullRequestComparison;
}) {
  const groups = new Map<string | null, { records: PullRequestRecord[]; total: number }>();
  for (const record of records) {
    const date = sort === "number" ? null : localCalendarDate(record.merged_at);
    const group = groups.get(date);
    if (group === undefined) groups.set(date, { records: [record], total: 1 });
    else {
      group.records.push(record);
      group.total += 1;
    }
  }
  if (sort !== "number") {
    for (const record of filteredRecords.slice(records.length)) {
      const group = groups.get(localCalendarDate(record.merged_at));
      if (group !== undefined) group.total += 1;
    }
  }

  return <div>
    {[...groups].map(([date, { records: dayRecords, total }]) => (
      <div key={date === null ? "undated" : date}>
        {sort !== "number" && (
          <h5 className="pr-explorer-day-heading">
            {date === null ? "マージ日未取得" : <time dateTime={date}>{date}</time>}
            <span>{dayRecords.length < total ? `${total}件中${dayRecords.length}件を表示` : `${total}件`}</span>
          </h5>
        )}
        <ol className="pr-explorer-timeline">
          {dayRecords.map((record) => <PullRequestCard key={record.url} record={record} onOpenCommit={onOpenCommit} comparison={comparison} />)}
        </ol>
      </div>
    ))}
  </div>;
}

function PullRequestTable({ records, onOpenCommit, comparison }: { records: PullRequestRecord[]; onOpenCommit: OpenCommit; comparison: PullRequestComparison }) {
  return (
    <ScrollShadow className="pr-explorer-table-scroll" label="横スクロールできる表">
      <table className="pr-explorer-table">
        <caption className="pr-explorer-visually-hidden">表示中のマージ済みPR</caption>
        <thead>
          <tr><th scope="col">PR</th><th scope="col">マージ日</th><th scope="col">マージ元</th><th scope="col">マージ先</th><th scope="col" title="PR取り込み後のコミット。Squash/Rebaseでは複数親のmerge commitとは限りません。">取り込み先コミット</th><th scope="col">提出側の先端</th><th scope="col">取り込み後の比較</th></tr>
        </thead>
        <tbody>
          {records.map((record, index) => {
            const href = validHttpUrl(record.url);
            const date = record.merged_at && localCalendarDate(record.merged_at) !== null && !Number.isNaN(new Date(record.merged_at).getTime())
              ? new Date(record.merged_at).toISOString()
              : undefined;
            return (
              <tr key={`${record.url}:${record.number}:${index}`} data-merged-pr-url={record.url} tabIndex={-1}>
                <th scope="row">
                  {href ? <a href={href} target="_blank" rel="noreferrer">{recordNumber(record.number)} <span aria-hidden="true">↗</span></a> : <strong>{recordNumber(record.number)}</strong>}
                  <span className="pr-explorer-merged-label">マージ済み</span>
                  {!href && <span className="pr-explorer-table-missing">リンク未取得</span>}
                  {record.title !== null && <div className="pr-explorer-merged-title">{record.title}</div>}
                </th>
                <td><time dateTime={date}>{exactDate(record.merged_at)}</time></td>
                <td><code title={record.source}>{record.source}</code></td>
                <td><code title={record.target}>{record.target}</code></td>
                <td className="pr-explorer-table-hash">
                  <PullRequestCommit hash={record.commit_hash} kind="merge" onOpenCommit={onOpenCommit} />
                </td>
                <td className="pr-explorer-table-hash"><PullRequestCommit hash={record.head_hash} kind="head" onOpenCommit={onOpenCommit} /></td>
                <td><PullRequestComparisonButtons record={record} comparison={comparison} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </ScrollShadow>
  );
}

function MergedPullRequestExplorer({ project }: { project: ProjectResponse }) {
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState("all");
  const [source, setSource] = useState("all");
  const [range, setRange] = useState<PrRange>("all");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [sort, setSort] = useState<PrSort>("newest");
  const [view, setView] = useState<PrView>("cards");
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [comparisonSelection, setComparisonSelection] = useState<ComparisonSelection>({ base: null, target: null });
  const [visibleLimit, setVisibleLimit] = useState(mergedPullRequestPageSize);
  const historySection = useRef<HTMLElement>(null);
  const commitDialog = useRef<HTMLDialogElement>(null);
  const model = useMemo(() => buildPullRequestExplorerData(project, {
    query,
    target,
    source,
    range,
    startDate: startDate === "" ? null : startDate,
    endDate: endDate === "" ? null : endDate,
    sort,
  }), [project, query, target, source, range, startDate, endDate, sort]);
  const invalidDateWindow = model.dateWindow.state === "invalid";
  const visibleRecords = model.filtered.slice(0, visibleLimit);
  const branchRowsAvailable = project.branch_rows !== null;
  const githubStatus = project.github.status;
  const coverageUnavailable = !branchRowsAvailable || githubStatus !== "available";
  const countStatus = githubStatus === "not_applicable" ? "対象外"
    : coverageUnavailable && model.all.length === 0
    ? githubStatus === "pending" ? "照会中" : "未取得"
    : null;
  const unavailableMessage = githubStatusMessage(githubStatus);
  const limitedCoverage = limitedMergedPullRequestCoverage(project.github);
  const hasActiveFilters = query.trim() !== "" || target !== "all" || source !== "all" || range !== "all" || startDate !== "" || endDate !== "" || sort !== "newest";
  const comparison: PullRequestComparison = {
    path: project.main_path,
    selection: comparisonSelection,
    select: (side, url) => setComparisonSelection((current) => {
      const other = side === "base" ? "target" : "base";
      return {
        ...current,
        [side]: current[side] === url ? null : url,
        [other]: current[other] === url ? null : current[other],
      };
    }),
  };
  const base = model.all.find((record: PullRequestRecord) => record.url === comparisonSelection.base);
  const comparisonTarget = model.all.find((record: PullRequestRecord) => record.url === comparisonSelection.target);
  const compareHref = base?.commit_hash && comparisonTarget?.commit_hash
    ? buildInvestigationShareUrl(`/project?${new URLSearchParams({ path: project.main_path, tab: "info" })}#commit-compare`, "compare", {
      base: base.commit_hash, target: comparisonTarget.commit_hash, mode: "direct",
    })
    : null;

  const openCommit: OpenCommit = (hash) => {
    setSelectedHash(hash);
    commitDialog.current?.showModal();
  };

  const showNextPage = () => {
    const firstNewRecord = model.filtered[visibleRecords.length];
    flushSync(() => setVisibleLimit((limit) => limit + mergedPullRequestPageSize));
    historySection.current?.querySelector<HTMLElement>(`[data-merged-pr-url="${CSS.escape(firstNewRecord.url)}"]`)?.focus();
  };

  const chooseRange = (nextRange: PrRange) => {
    setVisibleLimit(mergedPullRequestPageSize);
    setRange(nextRange);
    if (nextRange !== "custom") {
      setStartDate("");
      setEndDate("");
    }
  };

  const resetFilters = () => {
    setVisibleLimit(mergedPullRequestPageSize);
    setQuery("");
    setTarget("all");
    setSource("all");
    setRange("all");
    setStartDate("");
    setEndDate("");
    setSort("newest");
  };

  const downloadCsv = () => {
    if (!model.filtered.length) return;
    const blob = new Blob([pullRequestsToCsv(model.filtered)], { type: "text/csv;charset=utf-8" });
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = exportFilename(project.name);
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 0);
  };

  return (
    <section ref={historySection} className="pr-explorer" aria-labelledby="pr-explorer-title">
      <div className="pr-explorer-heading">
        <div>
          <span className="pr-explorer-eyebrow">MERGED PR HISTORY</span>
          <h4 id="pr-explorer-title">マージ済み PR</h4>
          <p>ブランチの履歴から、重複をまとめて確認できます。</p>
        </div>
        {!invalidDateWindow && <div className="pr-explorer-total" aria-label="マージ済みPR件数">
          {countStatus !== null ? <span>{countStatus}</span> : <><strong>{model.all.length}</strong><span>{coverageUnavailable ? "件取得済み" : "件の記録"}</span></>}
        </div>}
      </div>

      <div className="pr-explorer-provenance" role="note">
        <span className="pr-explorer-provenance-mark" aria-hidden="true">◈</span>
        <p><strong>表示範囲</strong> 取得済みのブランチに関連するマージ済みPRを表示しています。GitHub上のすべてのPRや、オープンPRを含む一覧ではありません。</p>
      </div>

      {(!branchRowsAvailable || githubStatus === "pending" || unavailableMessage) && (
        <div className={`pr-explorer-coverage pr-explorer-coverage-${!branchRowsAvailable ? "unknown" : githubStatus}`} role="status">
          <strong>{githubStatus === "pending" ? githubPendingTitle
            : !branchRowsAvailable ? "ブランチ行のPR履歴を確認できません"
            : githubStatus === "not_applicable" ? "PR情報は対象外です"
            : "GitHubのPR履歴を確認できません"}</strong>
          {!branchRowsAvailable
            ? <span>ブランチ行の取得に失敗したため、PRがないとは判断できません。再走査してから再試行してください。</span>
            : unavailableMessage && <span>{unavailableMessage}</span>}
          {project.github.reason && <small>{project.github.reason}</small>}
        </div>
      )}
      {limitedCoverage !== null && (
        <div className="pr-explorer-coverage" role="status">
          <strong>GitHubのPR履歴は一部取得</strong>
          <span>{limitedCoverage}</span>
        </div>
      )}

      <div className="pr-explorer-toolbar" role="search" aria-label="マージ済みPRを絞り込む">
        <label className="pr-explorer-search">
          <span>検索（提出側・取り込み側SHA対応）</span>
          <input type="search" className="pr-explorer-merged-search" value={query} onChange={(event) => { setQuery(event.target.value); setVisibleLimit(mergedPullRequestPageSize); }} placeholder="番号・題名・マージ元・マージ先・SHA" aria-label="マージ済みPRを検索（提出側・取り込み側SHAに対応）" />
        </label>
        <label className="pr-explorer-select">
          <span>マージ先</span>
          <select value={target} onChange={(event) => { setTarget(event.target.value); setVisibleLimit(mergedPullRequestPageSize); }} aria-label="targetブランチで絞り込む">
            <option value="all">すべてのマージ先</option>
            {model.targetOptions.map((value: string) => <option value={value} key={value}>{targetBranchName(value) || value} · {value}</option>)}
          </select>
        </label>
        <label className="pr-explorer-select">
          <span>マージ元</span>
          <select value={source} onChange={(event) => { setSource(event.target.value); setVisibleLimit(mergedPullRequestPageSize); }} aria-label="sourceブランチで絞り込む">
            <option value="all">すべてのマージ元</option>
            {model.sourceOptions.map((value: string) => <option value={value} title={value} key={value}>{value}</option>)}
          </select>
        </label>
        <label className="pr-explorer-select">
          <span>並び順</span>
          <select value={sort} onChange={(event) => { setSort(event.target.value as PrSort); setVisibleLimit(mergedPullRequestPageSize); }} aria-label="マージ済みPRの並び順">
            {sortOptions.map((option) => <option value={option.id} key={option.id}>{option.label}</option>)}
          </select>
        </label>
        <button className="pr-explorer-export" type="button" onClick={downloadCsv} disabled={!model.filtered.length} title={model.filtered.length ? "条件に一致するすべてのPRをCSVで保存" : "保存するPRがありません"}>CSVを保存</button>
        {!invalidDateWindow && <div className="pr-explorer-copy-urls">
          {model.urlDetails.validCount > 0 ? <CopyButton value={model.urlDetails.value} label={`条件に一致する${model.urlDetails.validCount}件のPR URLをコピー`} /> : <button className="copy-button" type="button" disabled aria-label="有効なPR URLはありません">PR URLをコピー</button>}
          <span className="pr-explorer-url-summary" role="status">{model.urlDetails.validCount}件をコピー対象{model.urlDetails.invalidCount > 0 && ` · ${model.urlDetails.invalidCount}件は有効なhttp(s) URLではないため除外`}</span>
        </div>}
        {hasActiveFilters && <button className="pr-explorer-clear-toolbar" type="button" onClick={resetFilters}>条件をすべて解除</button>}
      </div>

      <div className="pr-explorer-range-row" role="toolbar" aria-label="マージ日付の範囲">
        <span>マージ日</span>
        <div className="pr-explorer-range-buttons">
          {rangeOptions.map((option) => <button key={option.id} type="button" aria-pressed={range === option.id} onClick={() => chooseRange(option.id)}>{option.label}</button>)}
        </div>
        <label className="pr-explorer-date-input"><span>開始日</span><input type="date" value={startDate} onChange={(event) => { setStartDate(event.target.value); chooseRange("custom"); }} aria-label="マージ日の開始日" /></label>
        <label className="pr-explorer-date-input"><span>終了日</span><input type="date" value={endDate} onChange={(event) => { setEndDate(event.target.value); chooseRange("custom"); }} aria-label="マージ日の終了日" /></label>
        {!invalidDateWindow && <span className="pr-explorer-result-count" role="status">
          {countStatus !== null ? countStatus : `${coverageUnavailable ? "取得済みの記録で" : ""}該当${model.filtered.length}件中${visibleRecords.length}件を表示`}
        </span>}
      </div>

      {model.dateWindow.state === "invalid" && <p className="pr-explorer-inline-note pr-explorer-inline-error" role="alert">期間を適用できません。{model.dateWindow.error}</p>}
      {range !== "all" && model.dateWindow.state === "unknown" && <p className="pr-explorer-inline-note" role="status">プロジェクトの観測時刻が未取得のため、期間を判定できません。全期間の記録を表示しています。</p>}
      {model.finiteRangeUnknownDatesExcluded && model.unknownDates > 0 && <p className="pr-explorer-inline-note" role="status">マージ日が未取得の {model.unknownDates} 件は期間を判定できないため除外しています。全期間で確認できます。</p>}

      {!invalidDateWindow && <div className="pr-explorer-view-row" role="toolbar" aria-label="PRの表示形式">
        <span>表示形式</span>
        <div className="pr-explorer-view-buttons">
          <button type="button" aria-pressed={view === "cards"} onClick={() => setView("cards")}>カード</button>
          <button type="button" aria-pressed={view === "table"} onClick={() => setView("table")}>コンパクト表</button>
        </div>
      </div>}

      {!invalidDateWindow && model.all.length > 0 && <div className="pr-explorer-compare-controls pr-explorer-inline-note">
        <span role="status">取り込み後の比較　比較元 {base ? `#${base.number}` : "未選択"} → 比較先 {comparisonTarget ? `#${comparisonTarget.number}` : "未選択"}</span>
        {compareHref !== null && <a href={compareHref} target="_blank" rel="noreferrer">差分を開く <span aria-label="新しいタブで開く">↗</span></a>}
      </div>}

      {!branchRowsAvailable || invalidDateWindow ? null : visibleRecords.length ? (
        <>
          {view === "table"
            ? <PullRequestTable records={visibleRecords} onOpenCommit={openCommit} comparison={comparison} />
            : <PullRequestTimeline records={visibleRecords} filteredRecords={model.filtered} sort={sort} onOpenCommit={openCommit} comparison={comparison} />}
          {visibleRecords.length < model.filtered.length && (
            <button className="pr-explorer-export" type="button" onClick={showNextPage}>次の50件を表示</button>
          )}
        </>
      ) : githubStatus !== "available" ? (
        <div className="pr-explorer-empty" role="status">
          <strong>確認できるPR記録はありません</strong>
          <span>GitHubまたはブランチ情報が未取得のため、PRがないとは判断できません。</span>
        </div>
      ) : (
        <div className="pr-explorer-empty" role="status">
          {model.all.length === 0 ? <><strong>{limitedCoverage === null ? "マージ済みPRはありません" : "照会範囲内にマージ済みPRの記録はありません"}</strong><span>取得済みのブランチ行に紐づく記録はありません。</span></> : <><strong>条件に一致するPRはありません</strong><span>検索・マージ先・期間の条件を解除すると、別の記録を確認できます。</span></>}
        </div>
      )}
      <dialog
        ref={commitDialog}
        aria-label="コミット詳細"
        onClose={() => setSelectedHash(null)}
        style={{
          width: "min(960px, calc(100% - 2rem))",
          boxSizing: "border-box",
          background: "var(--pr-panel)",
          color: "var(--pr-ink)",
          border: "1px solid var(--pr-border)",
        }}
      >
        <button className="subtle-button" type="button" onClick={() => commitDialog.current?.close()}>閉じる</button>
        {selectedHash !== null && <CommitPane key={selectedHash} repoPath={project.main_path} hash={selectedHash} fromArrow={false} onCopy={null} />}
      </dialog>
    </section>
  );
}

export default function PullRequestExplorer({ project }: { project: ProjectResponse }) {
  return (
    <>
      <OpenPullRequestAttention open={project.github.open} branchRows={project.branch_rows} lanes={project.lanes} path={project.main_path} worktrees={project.worktrees} />
      <MergedPullRequestExplorer key={project.main_path} project={project} />
    </>
  );
}

export { PullRequestCard, PullRequestTable };
