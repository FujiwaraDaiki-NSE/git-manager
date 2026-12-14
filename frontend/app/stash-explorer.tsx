"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import CopyButton from "./copy-button";
import CommitFiles from "./commit-files";
import CommitCompare from "./commit-compare";
import CommitContainment from "./commit-containment";
import PatchView from "./patch-view";
import RepositoryFileSource from "./repository-file-source";
import { fileStatusDescription } from "./file-status.mjs";
import { useRepoStream } from "./repo-stream";
import type { Numstat, ProjectWorktree, Repo } from "./types";
import * as stashTools from "./stash-explorer-tools.mjs";
import type { StashSummary } from "./stash-explorer-tools.mjs";
import "./stash-explorer.css";

const {
  STASH_EXPLORER_ID,
  adjacentStashes,
  filterStashes,
  matchesStashHeadParent,
  stashCommand,
  stashComparison,
  stashCommittedOverlap,
  stashDateRangeError,
  stashHashList,
  stashHeadWorktrees,
  stashInventoryCsv,
  stashInvestigationMarkdown,
  stashPartLabel,
  stashPathComparison,
  stashSavedFileDiffCommand,
  stashShareUrl,
  stashStagePaths,
  stashUntrackedComparison,
  stashWorktreeOverlap,
  sortStashes,
} = stashTools as typeof stashTools & {
  stashSavedFileDiffCommand(path: string, base: StashDetail, target: StashDetail, file: string): string | null;
  stashWorktreeOverlap(stash: StashDetail, worktree: Repo, reposLoading: boolean): {
    matches: { path: string; statuses: string[] }[];
    hasUnexpandedPaths: boolean;
  } | null;
};

type StashInventory = {
  stashes: StashSummary[];
  command: string;
};

type StashPart = {
  available: boolean;
  files: Numstat[];
  patch: string;
  patch_truncated: boolean;
  command: string | null;
};

type StashDetail = StashSummary & {
  head_parent: string;
  index_parent: string;
  tracked: StashPart;
  untracked: StashPart;
  command: string;
  untracked_command: string | null;
};

type StashOrder = "git" | "newest" | "oldest" | "subject";
type StashKind = "tracked" | "untracked";
type SavedPathKind = StashKind | "deleted";

function exactDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "日付未取得" : date.toLocaleString("ja-JP");
}

function shortHash(value: string) {
  return value.slice(0, 10);
}

function responseError(status: number, scope: "inventory" | "detail") {
  if (status === 404 && scope === "detail") return "選択したstashはすでに削除されています。一覧を更新してください。";
  if (status === 404) return "このリポジトリは見つかりません。";
  if (status === 422) return "stashの指定が不正です。";
  return scope === "inventory"
    ? "stash一覧を取得できませんでした。Gitの状態を確認して再試行してください。"
    : "stashの内容を取得できませんでした。Gitの状態を確認して再試行してください。";
}

class StashResponseError extends Error {
  constructor(readonly status: number) {
    super(responseError(status, "detail"));
  }
}

async function fetchStash(path: string, hash: string, signal: AbortSignal): Promise<StashDetail> {
  const params = new URLSearchParams({ path, hash });
  const response = await fetch(`/api/repo/stash?${params.toString()}`, { cache: "no-store", signal });
  if (!response.ok) throw new StashResponseError(response.status);
  return await response.json() as StashDetail;
}

async function fetchComparedFiles(path: string, base: string, target: string, signal: AbortSignal): Promise<Numstat[]> {
  const params = new URLSearchParams({ path, base, target, mode: "direct" });
  const response = await fetch(`/api/repo/compare-files?${params.toString()}`, { cache: "no-store", signal });
  if (!response.ok) throw new Error("差分のパスは未取得です。");
  const result = await response.json() as { files: Numstat[] };
  if (!Array.isArray(result.files)) throw new Error("差分のパスは未取得です。");
  return result.files;
}

function StashPathList({ label, paths, commandForPath }: {
  label: string;
  paths: string[];
  commandForPath?: (file: string) => string | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details className="stash-explorer-paths" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label} · {paths.length}件</summary>
      {open && (paths.length > 0 ? (
        <ul>{paths.map((file) => {
          const command = commandForPath?.(file);
          return <li key={file}>
            <code>{file}</code>
            {command && <CopyButton value={command} label="保存内容の比較コマンドをコピー" />}
          </li>;
        })}</ul>
      ) : <p className="stash-explorer-state">該当するパスはありません。</p>)}
    </details>
  );
}

function StashStagePathResult({ path, head, index, hash }: { path: string; head: string; index: string; hash: string }) {
  const [result, setResult] = useState<ReturnType<typeof stashStagePaths> | "error" | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      fetchComparedFiles(path, head, index, signal),
      fetchComparedFiles(path, index, hash, signal),
    ]).then(([staged, unstaged]) => {
      if (!signal.aborted) setResult(stashStagePaths(staged, unstaged));
    }).catch(() => {
      if (!signal.aborted) setResult("error");
    });
    return () => controller.abort();
  }, [path, head, index, hash]);

  if (result === "error") return <p className="stash-explorer-error" role="alert">差分のパスは未取得です。閉じて開き直すと再試行できます。</p>;
  if (result === null) return <p className="stash-explorer-state" role="status">差分のパスを読み込んでいます…</p>;
  return (
    <>
      <p className="stash-explorer-state" role="status">ステージ済み {result.stagedCount}パス · 未ステージ {result.unstagedCount}パス</p>
      <StashPathList label="両方にあるパス" paths={result.common} />
      <StashPathList label="ステージ済みのみにあるパス" paths={result.stagedOnly} />
      <StashPathList label="未ステージのみにあるパス" paths={result.unstagedOnly} />
    </>
  );
}

function StashStagePathComparison({ path, detail }: { path: string; detail: StashDetail }) {
  const [open, setOpen] = useState(false);
  const { head_parent: head, index_parent: index, hash } = detail;
  return (
    <details className="stash-explorer-part stash-explorer-stage-paths" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>ステージ済み・未ステージのパスを突合</summary>
      {open && (head && index && hash ? (
        <StashStagePathResult path={path} head={head} index={index} hash={hash} />
      ) : <p className="stash-explorer-state" role="status">比較に必要なコミットは未取得です。</p>)}
    </details>
  );
}

function StashCommittedPathResult({ path, base, head, tracked, untracked }: {
  path: string;
  base: string;
  head: string;
  tracked: Numstat[];
  untracked: Numstat[];
}) {
  const [files, setFiles] = useState<Numstat[] | "error" | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void fetchComparedFiles(path, base, head, signal).then((result) => {
      if (!signal.aborted) setFiles(result);
    }).catch(() => {
      if (!signal.aborted) setFiles("error");
    });
    return () => controller.abort();
  }, [path, base, head]);

  if (files === "error") return <p className="stash-explorer-error" role="alert">適用先のコミット済み差分のパスは未取得です。</p>;
  if (files === null) return <p className="stash-explorer-state" role="status">適用先のコミット済み差分を読み込んでいます…</p>;
  return (
    <>
      <StashPathList label="両側で変更（追跡ファイル）" paths={stashCommittedOverlap(tracked, files)} />
      <StashPathList label="両側で変更（退避時は未追跡）" paths={stashCommittedOverlap(untracked, files)} />
    </>
  );
}

function StashSavedPathSearch({ path, stashes, visibleStashes, onSelect, resultsRef }: {
  path: string;
  stashes: StashSummary[];
  visibleStashes: StashSummary[];
  onSelect: (hash: string, opener: HTMLButtonElement) => void;
  resultsRef: (element: HTMLDivElement | null) => void;
}) {
  const [file, setFile] = useState("");
  const [selected, setSelected] = useState(new Set<string>());
  const [result, setResult] = useState<{
    matches: (StashSummary & { kind: SavedPathKind })[];
    missing: number;
    unavailable: StashSummary[];
  } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const candidates = stashes.filter(({ hash }) => selected.has(hash));
  const inventoryKey = JSON.stringify(stashes.map(({ hash }) => hash));

  useEffect(() => {
    setResult(null);
    setFileError(null);
    setLoading(false);
    return () => request.current?.abort();
  }, [inventoryKey]);

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (file === "" || candidates.length === 0 || loading) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setResult(null);
    setFileError(null);
    try {
      const response = await fetch("/api/repo/stash-saved-path", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, file, hashes: candidates.map(({ hash }) => hash) }),
        signal: controller.signal,
      });
      if (response.status === 422) {
        const body = await response.json().catch(() => null) as { detail?: unknown } | null;
        if (!controller.signal.aborted) {
          setFileError(typeof body?.detail === "string" ? body.detail : "保存パスの指定が不正です。");
        }
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const checks: {
        tracked_matches: string[];
        deleted_matches: string[];
        untracked_matches: string[];
        missing: string[];
        unavailable: string[];
      } = await response.json();
      if (controller.signal.aborted) return;
      const kinds = new Map<string, SavedPathKind>([
        ...checks.tracked_matches.map((hash) => [hash, "tracked"] as const),
        ...checks.untracked_matches.map((hash) => [hash, "untracked"] as const),
        ...checks.deleted_matches.map((hash) => [hash, "deleted"] as const),
      ]);
      setResult({
        matches: candidates.flatMap((stash) => {
          const kind = kinds.get(stash.hash);
          return kind === undefined ? [] : [{ ...stash, kind }];
        }),
        missing: checks.missing.length,
        unavailable: candidates.filter(({ hash }) => checks.unavailable.includes(hash)),
      });
    } catch {
      if (!controller.signal.aborted) setResult({ matches: [], missing: 0, unavailable: candidates });
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return (
    <details className="stash-explorer-part stash-explorer-path-search">
      <summary>保存パスでstashを検索</summary>
      <p className="stash-explorer-state">選んだstashの追跡済みの変更と未追跡ファイルを完全一致で検索します。</p>
      <form onSubmit={search}>
        <fieldset className="stash-explorer-search-candidates" disabled={loading}>
          <legend>検索対象のstash（{candidates.length}件選択）</legend>
          <button className="subtle-button" type="button" disabled={visibleStashes.length === 0} onClick={() => {
            setSelected(new Set(visibleStashes.map(({ hash }) => hash)));
            setResult(null);
          }}>表示中のstashを検索対象にする（{visibleStashes.length}件）</button>
          <div>
            {stashes.map(({ hash, selector, subject }) => (
              <label key={hash}>
                <input type="checkbox" checked={selected.has(hash)} onChange={(event) => {
                  const next = new Set(selected);
                  if (event.target.checked) next.add(hash);
                  else next.delete(hash);
                  setSelected(next);
                  setResult(null);
                }} />
                <span><code title={hash}>{shortHash(hash)}</code> · {selector} · {subject}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="stash-explorer-tools">
          <label>
            <span>リポジトリからの相対パス（完全一致）</span>
            <input type="text" value={file} disabled={loading} aria-invalid={fileError !== null}
              aria-describedby={fileError === null ? undefined : "stash-saved-path-error"} onChange={(event) => {
              setFile(event.target.value);
              setResult(null);
              setFileError(null);
            }} />
          </label>
          <button className="stash-explorer-refresh" type="submit" disabled={loading || candidates.length === 0 || file === ""}>検索</button>
        </div>
        {fileError !== null && <p className="stash-explorer-error" id="stash-saved-path-error" role="alert">{fileError}</p>}
      </form>
      {loading && <p className="stash-explorer-state" role="status">選んだstashを検索しています…</p>}
      {result && (
        <div ref={resultsRef} className="stash-explorer-path-search-results stash-explorer-paths">
          <p className="stash-explorer-state" role="status">一致 {result.matches.length}件 · 不一致 {result.missing}件</p>
          {result.matches.length > 0 && (
            <ul>{result.matches.map(({ hash, selector, subject, kind }) => (
              <li key={hash}>
                <button className="stash-explorer-select" type="button" disabled={!stashes.some((stash) => stash.hash === hash)} onClick={(event) => onSelect(hash, event.currentTarget)}>
                  <strong><code>{shortHash(hash)}</code> · {subject}</strong>
                  <span>{selector}の詳細を開く</span>
                  <span>{kind === "tracked" ? "追跡ファイルの変更" : kind === "deleted" ? "追跡ファイルの削除" : "退避した未追跡ファイル"}</span>
                </button>
              </li>
            ))}</ul>
          )}
          {result.unavailable.length > 0 && (
            <p className="stash-explorer-error" role="alert">保存パスを取得できなかったstash · {result.unavailable.map(({ hash }) => shortHash(hash)).join("、")}</p>
          )}
        </div>
      )}
    </details>
  );
}

function StashComparisonResult({ path, baseHash, targetHash }: { path: string; baseHash: string; targetHash: string }) {
  const [details, setDetails] = useState<[StashDetail, StashDetail] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([fetchStash(path, baseHash, signal), fetchStash(path, targetHash, signal)])
      .then((pair) => {
        if (!signal.aborted) setDetails(pair);
      })
      .catch((caught: unknown) => {
        if (!signal.aborted) setError(caught instanceof Error ? caught.message : "比較するstashを取得できませんでした。");
      });
    return () => controller.abort();
  }, [attempt, baseHash, path, targetHash]);

  if (error !== null) return (
    <div className="stash-explorer-error" role="alert">
      <span>{error}</span>
      <button type="button" onClick={() => {
        setError(null);
        setAttempt((current) => current + 1);
      }}>この2件を再取得</button>
    </div>
  );
  if (details === null) return <p className="stash-explorer-state" role="status">比較するstashを読み込んでいます…</p>;

  const [base, target] = details;
  const comparison = stashComparison(base, target);
  const untrackedComparison = stashUntrackedComparison(base, target);
  let trackedResult;
  if (comparison !== null) {
    trackedResult = (
      <>
        <CommitCompare path={path} laneComparison={comparison} />
        <div className="stash-explorer-untracked-comparison">
          {details.map((stash, index) => (
            <div key={stash.hash} className="stash-explorer-paths">
              <h5>{index === 0 ? "比較元" : "比較先"}の未追跡ファイル · {stash.untracked.files.length}パス</h5>
              {stash.untracked.files.length > 0 && (
                <ul>{stash.untracked.files.map(({ path: file }) => <li key={file}><code>{file}</code></li>)}</ul>
              )}
            </div>
          ))}
        </div>
      </>
    );
  } else if (!base.head_parent || !target.head_parent) {
    trackedResult = <p className="stash-explorer-state" role="status">退避元のコミットは未取得です。</p>;
  } else {
    const { common, baseOnly, targetOnly } = stashPathComparison(base, target);
    trackedResult = (
      <div className="stash-explorer-path-comparison">
        <p className="stash-explorer-state">
          退避元が異なります（比較元 <code title={base.head_parent}>{shortHash(base.head_parent)}</code> · 比較先 <code title={target.head_parent}>{shortHash(target.head_parent)}</code>）。
          作業ツリー側の追跡済み変更と未追跡ファイルを対象に、保存パスの完全一致を表示します。インデックスだけに保存された変更は含みません。
        </p>
        <StashPathList label="共通のパス" paths={common} commandForPath={(file) => stashSavedFileDiffCommand(path, base, target, file)} />
        <StashPathList label="比較元のみにあるパス" paths={baseOnly} />
        <StashPathList label="比較先のみにあるパス" paths={targetOnly} />
      </div>
    );
  }
  return (
    <>
      {untrackedComparison !== null && <CommitCompare path={path} laneComparison={untrackedComparison} />}
      {trackedResult}
    </>
  );
}

function StashHeadWorktrees({ headParent, worktrees, onSelect }: {
  headParent: string;
  worktrees: ProjectWorktree[];
  onSelect: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const matches = stashHeadWorktrees(headParent, worktrees);
  return (
    <div className="stash-explorer-part stash-explorer-head-worktrees stash-explorer-paths">
      {matches === null ? <p className="stash-explorer-state">退避元のコミットは未取得です。</p> : (
        <>
          <p className="stash-explorer-state">退避元（stashの第1親） <code>{headParent}</code></p>
          {matches.length === 0 ? (
            <p className="stash-explorer-state">退避元と同じHEADのworktreeはありません。</p>
          ) : (
            <details onToggle={(event) => setOpen(event.currentTarget.open)}>
              <summary>退避元と同じHEADのworktree · {matches.length}件</summary>
              {open && (
                <ul>{matches.map((worktree) => (
                  <li key={worktree.path}>
                    <code>{worktree.path}</code>
                    {worktree.detached ? " · detached HEAD" : worktree.branch !== null && <> · <code>{worktree.branch}</code></>}
                    {" "}<button className="subtle-button" type="button" onClick={() => onSelect(worktree.path)}>適用先に指定</button>
                  </li>
                ))}</ul>
              )}
            </details>
          )}
        </>
      )}
    </div>
  );
}

function StashPairComparison({ path, stashes }: { path: string; stashes: StashSummary[] }) {
  const [baseHash, setBaseHash] = useState<string | null>(null);
  const [targetHash, setTargetHash] = useState<string | null>(null);
  const base = stashes.find((stash) => stash.hash === baseHash);
  const target = stashes.find((stash) => stash.hash === targetHash);
  const options = stashes.map((stash) => (
    <option key={stash.hash} value={stash.hash}>{shortHash(stash.hash)} · {stash.selector} · {stash.subject}</option>
  ));

  return (
    <details className="stash-explorer-part">
      <summary>2つのstashを比較</summary>
      <div className="stash-explorer-tools">
        <label>
          <span>比較元のstash</span>
          <select value={base ? base.hash : ""} onChange={(event) => setBaseHash(event.target.value === "" ? null : event.target.value)}>
            <option value="">比較元を選択</option>
            {options}
          </select>
        </label>
        <label>
          <span>比較先のstash</span>
          <select value={target ? target.hash : ""} onChange={(event) => setTargetHash(event.target.value === "" ? null : event.target.value)}>
            <option value="">比較先を選択</option>
            {options}
          </select>
        </label>
      </div>
      {base && target && (base.hash === target.hash ? (
        <p className="stash-explorer-state" role="status">異なる2つのstashを選んでください。</p>
      ) : (
        <StashComparisonResult key={`${base.hash}:${target.hash}`} path={path} baseHash={base.hash} targetHash={target.hash} />
      ))}
    </details>
  );
}

function StashPartView({
  hash,
  path,
  part,
  kind,
  sourceRevision,
  trackedParents,
}: {
  hash: string;
  path: string;
  part: StashPart;
  kind: StashKind;
  sourceRevision: string | null;
  trackedParents: { head: string; index: string } | null;
}) {
  const command = stashCommand(path, part.command);
  const fileKind = kind === "tracked" ? "追跡ファイル" : "未追跡ファイル";
  const [sourcePath, setSourcePath] = useState<string | null>(null);
  const [sourceVersion, setSourceVersion] = useState<"head" | "index" | "saved">("saved");
  const sourceFile = part.files.find((file) => file.path === sourcePath);
  const trackedVersions = trackedParents === null ? null : {
    head: { label: "退避元", revision: trackedParents.head },
    index: { label: "ステージ時点", revision: trackedParents.index },
    saved: { label: "退避後", revision: sourceRevision },
  };
  const source = trackedVersions === null
    ? { label: `退避した${fileKind}`, revision: sourceRevision }
    : trackedVersions[sourceVersion];
  return (
    <section className="stash-explorer-part" aria-labelledby={`stash-${kind}-title`}>
      <div className="stash-explorer-part-heading">
        <div>
          <h4 id={`stash-${kind}-title`}>{stashPartLabel(kind)}</h4>
          <p>{part.available ? `${part.files.length}ファイルの変更` : "このstashには含まれていません"}</p>
        </div>
        {command && <CopyButton value={command} label={`${stashPartLabel(kind)}の確認コマンドをコピー`} />}
      </div>
      {part.available ? (
        <>
          <CommitFiles key={`${hash}-${kind}-files`} files={part.files} downloadName={`stash-${hash}-${kind}-files.tsv`} />
          {part.files.length > 0 && (
            sourceRevision ? (
              <div className="stash-explorer-source">
                <div className="stash-explorer-tools">
                  <label>
                    <span>原文を読む{fileKind}</span>
                    <select value={sourceFile ? sourceFile.path : ""} onChange={(event) => setSourcePath(event.target.value === "" ? null : event.target.value)}>
                      <option value="">ファイルを選択</option>
                      {part.files.map((file) => <option key={file.path} value={file.path}>{file.path}</option>)}
                    </select>
                  </label>
                  {sourceFile && trackedVersions !== null && (
                    <label>
                      <span>原文の版</span>
                      <select value={sourceVersion} onChange={(event) => setSourceVersion(event.target.value as typeof sourceVersion)}>
                        {Object.entries(trackedVersions).map(([version, { label }]) => <option key={version} value={version}>{label}</option>)}
                      </select>
                    </label>
                  )}
                </div>
                {sourceFile && source.revision !== null && <RepositoryFileSource
                  key={JSON.stringify([sourceFile.path, source.revision])}
                  label={source.label} path={path} revision={source.revision} file={sourceFile.path}
                />}
              </div>
            ) : <p className="stash-explorer-note">未追跡ファイルの保存元は未取得です。</p>
          )}
          <div className="stash-explorer-patch">
            <PatchView key={`${hash}-${kind}-patch`} patch={part.patch} patchComplete={!part.patch_truncated} />
            {part.patch_truncated && (
              <p className="stash-explorer-note" role="status">
                差分が大きいため、一部を省略しています。全体は上の確認コマンドをターミナルで実行してください。
              </p>
            )}
          </div>
        </>
      ) : (
        <p className="stash-explorer-empty">未追跡ファイルはありません。trackedの変更だけが保存されています。</p>
      )}
    </section>
  );
}

export default function StashExplorer({ path, projectWorktrees }: { path: string; projectWorktrees: ProjectWorktree[] }) {
  const { repos, reposLoading } = useRepoStream();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [startDate, setStartDate] = useState<string | null>(null);
  const [endDate, setEndDate] = useState<string | null>(null);
  const [order, setOrder] = useState<StashOrder>("git");
  const [headParent, setHeadParent] = useState<string | null>(null);
  const [hasUntrackedFilter, setHasUntrackedFilter] = useState(false);
  const [inventory, setInventory] = useState<StashInventory | null>(null);
  const [sharedHash, setSharedHash] = useState<string | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [inspectionOpener, setInspectionOpener] = useState<HTMLButtonElement | null>(null);
  const [worktreePath, setWorktreePath] = useState<string | null>(null);
  const [inventoryLoading, setInventoryLoading] = useState(false);
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [loadedDetail, setDetail] = useState<StashDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<{ message: string; retryable: boolean } | null>(null);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [exportStatus, setExportStatus] = useState("");
  const inventoryAttemptRef = useRef<string | null>(null);
  const inventoryControllerRef = useRef<AbortController | null>(null);
  const detailControllerRef = useRef<AbortController | null>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const explorerRef = useRef<HTMLDetailsElement | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hash = params.get("path") === path ? params.get("stash") : null;
    setSharedHash(hash);
    if (hash === null && window.location.hash !== `#${STASH_EXPLORER_ID}`) return;
    setOpen(true);
    explorerRef.current?.scrollIntoView();
  }, [path]);

  const sharedStash = sharedHash === null ? undefined : inventory?.stashes.find(({ hash }) => hash === sharedHash);
  useEffect(() => {
    if (!sharedStash) return;
    if (selectedHash !== sharedStash.hash) {
      setSelectedHash(sharedStash.hash);
      return;
    }
    detailHeadingRef.current?.focus();
    setSharedHash(null);
  }, [selectedHash, sharedStash]);

  const loadInventory = useCallback(async (force = false) => {
    if (!force && inventoryAttemptRef.current === path) return;
    inventoryAttemptRef.current = path;
    inventoryControllerRef.current?.abort();
    const controller = new AbortController();
    inventoryControllerRef.current = controller;
    setInventoryLoading(true);
    setInventoryError(null);
    try {
      const params = new URLSearchParams({ path });
      const response = await fetch(`/api/repo/stashes?${params.toString()}`, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error(responseError(response.status, "inventory"));
      const result = await response.json() as StashInventory;
      if (!Array.isArray(result.stashes)) throw new Error("stash一覧の形式が不正です。");
      setInventory(result);
      setSelectedHash((current) => result.stashes.some((stash) => stash.hash === current) ? current : null);
      setHeadParent((current) => current !== null && result.stashes.filter((stash) => stash.head_parent === current).length > 1 ? current : null);
    } catch (caught) {
      if (controller.signal.aborted) return;
      setInventoryError(caught instanceof Error ? caught.message : "stash一覧を取得できませんでした。");
    } finally {
      if (inventoryControllerRef.current === controller) {
        inventoryControllerRef.current = null;
        setInventoryLoading(false);
      }
    }
  }, [path]);

  useEffect(() => {
    inventoryControllerRef.current?.abort();
    detailControllerRef.current?.abort();
    inventoryAttemptRef.current = null;
    setInventory(null);
    setHeadParent(null);
    setSelectedHash(null);
    setInspectionOpener(null);
    setWorktreePath(null);
    setInventoryError(null);
    setDetail(null);
    setDetailError(null);
    setInventoryLoading(false);
    setDetailLoading(false);
  }, [path]);

  useEffect(() => {
    if (open) void loadInventory();
  }, [loadInventory, open]);

  useEffect(() => () => {
    inventoryControllerRef.current?.abort();
    detailControllerRef.current?.abort();
  }, []);

  useEffect(() => {
    detailControllerRef.current?.abort();
    setDetail(null);
    setDetailError(null);
    if (!selectedHash) {
      setDetailLoading(false);
      return undefined;
    }

    const controller = new AbortController();
    detailControllerRef.current = controller;
    setDetailLoading(true);
    void (async () => {
      try {
        const result = await fetchStash(path, selectedHash, controller.signal);
        if (!controller.signal.aborted) setDetail(result);
      } catch (caught) {
        if (controller.signal.aborted) return;
        setDetailError({
          message: caught instanceof Error ? caught.message : "stashの内容を取得できませんでした。",
          retryable: !(caught instanceof StashResponseError) || caught.status >= 500 || caught.status === 408 || caught.status === 429,
        });
      } finally {
        if (detailControllerRef.current === controller) {
          detailControllerRef.current = null;
          setDetailLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [detailAttempt, path, selectedHash]);

  const dateRangeError = useMemo(() => stashDateRangeError(startDate, endDate), [endDate, startDate]);
  const sharedHeadParents = useMemo(() => {
    const counts = new Map<string, number>();
    for (const stash of inventory?.stashes ?? []) {
      if (stash.head_parent) counts.set(stash.head_parent, (counts.get(stash.head_parent) ?? 0) + 1);
    }
    return [...counts].filter(([, count]) => count > 1);
  }, [inventory]);
  const filteredStashes = useMemo(
    () => filterStashes(inventory?.stashes ?? [], query, startDate, endDate)
      .filter((stash) => (headParent === null || stash.head_parent === headParent)
        && (!hasUntrackedFilter || typeof stash.untracked_parent === "string")),
    [endDate, hasUntrackedFilter, headParent, inventory?.stashes, query, startDate],
  );
  const visibleStashes = useMemo(() => sortStashes(filteredStashes, order), [filteredStashes, order]);
  const navigation = useMemo(() => adjacentStashes(visibleStashes, selectedHash), [selectedHash, visibleStashes]);
  const inventoryEmpty = inventory?.stashes.length === 0;
  const selectedStash = inventory?.stashes.find(({ hash }) => hash === selectedHash);
  const detail = loadedDetail?.hash === selectedHash ? loadedDetail : null;
  const detailCommand = detail ? stashCommand(path, detail.command) : null;
  const worktrees = useMemo(() => {
    const commonDir = repos.get(path)?.common_dir;
    if (!commonDir) return [];
    return [...repos.values()].filter((repo) => repo.common_dir === commonDir);
  }, [path, repos]);
  const worktree = worktrees.find((repo) => repo.path === worktreePath);
  const worktreeHead = worktree?.head;
  const projectWorktree = projectWorktrees.find((item) => item.path === worktreePath);
  const checkoutMissing = worktree?.worktree_state === "prunable"
    || projectWorktree?.state === "prunable" || projectWorktree?.git_dir_missing === true;
  const overlap = detail && worktree ? stashWorktreeOverlap(detail, worktree, reposLoading) : null;

  useEffect(() => {
    setExportStatus("");
  }, [endDate, hasUntrackedFilter, headParent, order, query, startDate]);

  const clearFilters = () => {
    setQuery("");
    setStartDate(null);
    setEndDate(null);
    setOrder("git");
    setHeadParent(null);
    setHasUntrackedFilter(false);
  };

  const hasFilters = query.trim() !== "" || startDate !== null || endDate !== null || order !== "git" || headParent !== null || hasUntrackedFilter;

  const exportCsv = () => {
    if (!visibleStashes.length) return;
    try {
      const url = URL.createObjectURL(new Blob([stashInventoryCsv(visibleStashes)], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "gitdash-stashes.csv";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportStatus(`${visibleStashes.length}件のCSV保存を開始しました。`);
    } catch {
      setExportStatus("CSVを保存できませんでした。");
    }
  };

  const inspectStash = (hash: string, opener: HTMLButtonElement) => {
    flushSync(() => {
      setSelectedHash(hash);
      setInspectionOpener(opener);
    });
    detailHeadingRef.current?.focus();
  };

  const returnToInspectionOpener = () => {
    inspectionOpener?.focus();
    setInspectionOpener(null);
  };

  const trackSearchResults = useCallback((element: HTMLDivElement | null) => {
    if (element !== null) return;
    // The ref detaches before React removes the results from the DOM.
    queueMicrotask(() => setInspectionOpener((opener) => opener?.isConnected ? opener : null));
  }, []);

  return (
    <details id={STASH_EXPLORER_ID} ref={explorerRef} className="stash-explorer" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>stashを調べる <span>一覧・検索・差分</span></summary>
      <div className="stash-explorer-body">
        <div className="stash-explorer-heading">
          {inventoryEmpty && inventoryError === null ? (
            <h3 role="status">一時退避した変更はありません</h3>
          ) : (
            <div>
              <h3>退避した変更を読み取り専用で確認</h3>
              <p>stashの適用・削除は行わず、保存された変更と未追跡ファイルを分けて表示します。</p>
            </div>
          )}
          <button className="stash-explorer-refresh" type="button" onClick={() => void loadInventory(true)} disabled={inventoryLoading}>
            {inventoryLoading ? "読み込み中…" : "一覧を更新"}
          </button>
        </div>

        {inventoryLoading && !inventory && <p className="stash-explorer-state" role="status">stash一覧を読み込んでいます…</p>}
        {inventoryError && (
          <div className="stash-explorer-error" role="alert">
            <span>{inventoryError}</span>
            <button type="button" onClick={() => void loadInventory(true)}>再試行</button>
          </div>
        )}
        {inventory && sharedHash !== null && !sharedStash && (
          <p className="stash-explorer-error" role="alert">共有URLで指定されたstashが一覧に見つかりません。 <code>{sharedHash}</code></p>
        )}

        {inventory && !inventoryEmpty && (
          <>
            <div className="stash-explorer-tools" role="group" aria-label="stash一覧の絞り込みと操作">
              <label>
                <span>件名・SHA・退避元SHA・stash番号</span>
                <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="例: stash@{1}" />
              </label>
              <label>
                <span>開始日（ローカル）</span>
                <input aria-describedby={dateRangeError ? "stash-explorer-date-error" : undefined} aria-invalid={Boolean(dateRangeError)} aria-label="stashの開始日（ローカル）" type="date" value={startDate ?? ""} onChange={(event) => setStartDate(event.target.value || null)} />
              </label>
              <label>
                <span>終了日（ローカル）</span>
                <input aria-describedby={dateRangeError ? "stash-explorer-date-error" : undefined} aria-invalid={Boolean(dateRangeError)} aria-label="stashの終了日（ローカル）" type="date" value={endDate ?? ""} onChange={(event) => setEndDate(event.target.value || null)} />
              </label>
              <label>
                <span>並び順</span>
                <select aria-label="stashの並び順" value={order} onChange={(event) => setOrder(event.target.value as StashOrder)}>
                  <option value="git">Gitの順序</option>
                  <option value="newest">新しい順</option>
                  <option value="oldest">古い順</option>
                  <option value="subject">subject順</option>
                </select>
              </label>
              <label>
                <span>同じ退避元のstash</span>
                <select value={headParent === null ? "" : headParent} onChange={(event) => setHeadParent(event.target.value === "" ? null : event.target.value)} disabled={sharedHeadParents.length === 0}>
                  <option value="">{sharedHeadParents.length > 0 ? "絞り込まない" : "同じ退避元の組なし"}</option>
                  {sharedHeadParents.map(([hash, count]) => <option key={hash} value={hash}>{hash} · {count}件</option>)}
                </select>
              </label>
              <label className="stash-explorer-checkbox">
                <input type="checkbox" checked={hasUntrackedFilter} onChange={(event) => setHasUntrackedFilter(event.target.checked)} />
                <span>未追跡ファイルあり</span>
              </label>
              <div className="stash-explorer-filter-actions">
                <button className="subtle-button" type="button" onClick={clearFilters} disabled={!hasFilters} aria-label="stashの絞り込みと並び順をリセット">条件をリセット</button>
                <button className="subtle-button" type="button" onClick={exportCsv} disabled={!visibleStashes.length || Boolean(dateRangeError)} aria-label="表示中のstash一覧をCSVで保存">表示中をCSV保存</button>
                {visibleStashes.length > 0 && <CopyButton value={stashHashList(visibleStashes)} label="表示中stashの完全なhashをコピー" />}
              </div>
              <div className="stash-explorer-count" role="status">
                <span>{visibleStashes.length} / {inventory.stashes.length} 件</span>
                {navigation.index >= 0 && <span>選択 {navigation.index + 1} / {navigation.count}</span>}
                {selectedHash && navigation.index < 0 && <span>選択中stashは現在の条件外</span>}
                {exportStatus && <span aria-live="polite">{exportStatus}</span>}
              </div>
            </div>

            {dateRangeError && <p className="stash-explorer-date-error" id="stash-explorer-date-error" role="alert">{dateRangeError}</p>}

            {visibleStashes.length === 0 ? (
              <p className="stash-explorer-empty">{dateRangeError ? "日付範囲が無効なため、stashを表示できません。" : "条件に一致するstashはありません。"}</p>
            ) : (
              <div className="stash-explorer-table-wrap">
                <table className="stash-explorer-table">
                  <caption className="sr-only">表示中のstash一覧</caption>
                  <thead><tr><th scope="col">stash</th><th scope="col">保存日時</th><th scope="col">hash</th><th scope="col"><span className="sr-only">操作</span></th></tr></thead>
                  <tbody>
                    {visibleStashes.map((stash) => (
                      <tr key={stash.hash} className={stash.hash === selectedHash ? "is-selected" : undefined}>
                        <td>
                          <button className="stash-explorer-select" type="button" onClick={() => setSelectedHash(stash.hash)} aria-pressed={stash.hash === selectedHash}>
                            <strong>{stash.subject || "subject未取得"}</strong>
                            <span>{stash.selector}</span>
                            {matchesStashHeadParent(stash, query) && <span>退避元SHAで一致</span>}
                          </button>
                        </td>
                        <td><time dateTime={stash.date}>{exactDate(stash.date)}</time></td>
                        <td><code title={stash.hash}>{shortHash(stash.hash)}</code><CopyButton value={stash.hash} label="stash hashをコピー" /></td>
                        <td><button className="stash-explorer-row-action" type="button" onClick={(event) => inspectStash(stash.hash, event.currentTarget)} aria-label={`${stash.subject || "subject未取得"}のstashを調べる`}>調べる</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="stash-explorer-navigation" role="group" aria-label="表示中stashの移動">
              <button type="button" className="subtle-button" onClick={() => navigation.previous && setSelectedHash(navigation.previous.hash)} disabled={navigation.previous === null} aria-label="前の表示中stashを選択">← 前のstash</button>
              <button type="button" className="subtle-button" onClick={() => navigation.next && setSelectedHash(navigation.next.hash)} disabled={navigation.next === null} aria-label="次の表示中stashを選択">次のstash →</button>
            </div>
            <StashSavedPathSearch key={`path-search:${path}`} path={path} stashes={inventory.stashes} visibleStashes={visibleStashes} onSelect={inspectStash} resultsRef={trackSearchResults} />
            {inventory.stashes.length > 1 && <StashPairComparison key={path} path={path} stashes={inventory.stashes} />}
          </>
        )}

        {selectedStash && (
          <section className="stash-explorer-detail" aria-labelledby="stash-explorer-detail-title">
            <div className="stash-explorer-detail-heading">
              <div>
                <h3 id="stash-explorer-detail-title" ref={detailHeadingRef} tabIndex={-1}>{selectedStash.subject || "subject未取得"}</h3>
                <p><span>{detail === null ? selectedStash.selector : detail.selector}</span><time dateTime={selectedStash.date}>{exactDate(selectedStash.date)}</time></p>
              </div>
              <div className="stash-explorer-detail-actions">
                <div className="stash-explorer-detail-hash"><code>{selectedStash.hash}</code><CopyButton value={selectedStash.hash} label="stash hashをコピー" /></div>
                <CopyButton value={stashShareUrl(window.location.origin, path, selectedStash.hash)} label="選択したstashの共有URLをコピー" />
                {inspectionOpener?.isConnected && (
                  <button className="stash-explorer-row-action" type="button" onClick={returnToInspectionOpener}>元の操作に戻る</button>
                )}
                {detail && <CopyButton value={stashInvestigationMarkdown(detail, path)} label="選択したstashの調査レポートをコピー" />}
              </div>
            </div>
            {detailLoading && <p className="stash-explorer-state" role="status">選択したstashを読み込んでいます…</p>}
            {detailError && (
              <div className="stash-explorer-error" role="alert">
                <span>{detailError.message}</span>
                {detailError.retryable && (
                  <button type="button" onClick={() => {
                    setDetailError(null);
                    setDetailAttempt((attempt) => attempt + 1);
                  }}>このstashを再取得</button>
                )}
              </div>
            )}
            {detail && (
              <>
                <StashHeadWorktrees key={`${detail.hash}:head-worktrees`} headParent={detail.head_parent} worktrees={projectWorktrees} onSelect={setWorktreePath} />
                <section className="stash-explorer-part" aria-labelledby="stash-containment-title">
                  <div className="stash-explorer-part-heading">
                    <h4 id="stash-containment-title">退避元を含むブランチ</h4>
                  </div>
                  <CommitContainment key={detail.hash} path={path} initialRevision={detail.head_parent} />
                </section>
                <section className="stash-explorer-part" aria-labelledby="stash-worktree-overlap-title">
                  <div className="stash-explorer-part-heading">
                    <h4 id="stash-worktree-overlap-title">同じパスの未コミット変更</h4>
                  </div>
                  <div className="stash-explorer-tools">
                    <label>
                      <span>適用先worktree</span>
                      <select value={worktreePath === null ? "" : worktreePath} onChange={(event) => setWorktreePath(event.target.value === "" ? null : event.target.value)} disabled={worktrees.length === 0 && worktreePath === null}>
                        <option value="">適用先を選択</option>
                        {worktreePath !== null && !worktree && <option value={worktreePath}>{worktreePath}（未取得）</option>}
                        {worktrees.map((repo) => (
                          <option key={repo.path} value={repo.path}>
                            {repo.branch && `${repo.branch} · `}{repo.path} · HEAD {repo.head ? shortHash(repo.head) : "未取得"}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="stash-explorer-paths" role="status">
                    {worktreePath === null ? (
                      worktrees.length === 0 && <p className="stash-explorer-state">同じリポジトリのworktree一覧は未取得です。</p>
                    ) : overlap === null ? (
                      <p className="stash-explorer-state">適用先worktreeの未コミット変更は未取得です。</p>
                    ) : (
                      <>
                        {(!overlap.hasUnexpandedPaths || overlap.matches.length > 0) && (
                          <p className="stash-explorer-state">{overlap.hasUnexpandedPaths ? "確認できた一致" : "一致"}{overlap.matches.length}件</p>
                        )}
                        {overlap.hasUnexpandedPaths && <p className="stash-explorer-state">未追跡ディレクトリ配下の該当ファイルは個別の状態が未取得です。</p>}
                        {overlap.matches.length > 0 && (
                          <ul>{overlap.matches.map(({ path: file, statuses }) => (
                            <li key={file}><code>{file}</code> · {statuses.map(fileStatusDescription).join(" / ")}</li>
                          ))}</ul>
                        )}
                      </>
                    )}
                  </div>
                </section>
                {checkoutMissing && <p className="stash-explorer-state" role="status">適用先のチェックアウトが存在しません。</p>}
                {!checkoutMissing && worktreePath !== null && detail.hash === selectedHash && (
                  <section className="stash-explorer-part stash-explorer-committed-paths" aria-labelledby="stash-committed-paths-title">
                    <div className="stash-explorer-part-heading">
                      <h4 id="stash-committed-paths-title">退避後に適用先でもコミットされたパス</h4>
                    </div>
                    {worktreeHead && detail.head_parent ? (
                      <>
                        <p className="stash-explorer-state">退避元 <code title={detail.head_parent}>{shortHash(detail.head_parent)}</code> → 適用先HEAD <code title={worktreeHead}>{shortHash(worktreeHead)}</code>。競合するかどうかは適用時に決まります。</p>
                        <StashCommittedPathResult
                          key={JSON.stringify([worktreePath, detail.head_parent, worktreeHead])}
                          path={worktreePath}
                          base={detail.head_parent}
                          head={worktreeHead}
                          tracked={detail.tracked.files}
                          untracked={detail.untracked.files}
                        />
                        <CommitCompare
                          key={JSON.stringify([detail.hash, worktreePath, worktreeHead])}
                          path={worktreePath}
                          laneComparison={{
                            base: detail.head_parent,
                            target: worktreeHead,
                            baseLabel: detail.head_parent,
                            directLabel: "退避時点から適用先HEADまでの差分",
                            supportsMergeBase: false,
                          }}
                        />
                      </>
                    ) : <p className="stash-explorer-state" role="status">{detail.head_parent ? "適用先のHEAD" : worktreeHead ? "退避元のコミット" : "退避元のコミットと適用先のHEAD"}は未取得です。</p>}
                  </section>
                )}
                {detailCommand && (
                  <div className="stash-explorer-command">
                    <span>trackedを再現</span>
                    <code>{detailCommand}</code>
                    <CopyButton value={detailCommand} label="stash確認コマンドをコピー" />
                  </div>
                )}
                <StashPartView key={`${detail.hash}:tracked`} hash={detail.hash} path={path} part={detail.tracked} kind="tracked" sourceRevision={detail.hash}
                  trackedParents={{ head: detail.head_parent, index: detail.index_parent }} />
                <StashStagePathComparison key={`${detail.hash}:stage-paths`} path={path} detail={detail} />
                {detail.head_parent && detail.index_parent && <CommitCompare key={`${detail.hash}:staged`} path={path} laneComparison={{
                  base: detail.head_parent,
                  target: detail.index_parent,
                  baseLabel: detail.head_parent,
                  directLabel: "HEAD → index（ステージ済み）",
                  supportsMergeBase: false,
                }} />}
                {detail.index_parent && detail.hash && <CommitCompare key={`${detail.hash}:unstaged`} path={path} laneComparison={{
                  base: detail.index_parent,
                  target: detail.hash,
                  baseLabel: detail.index_parent,
                  directLabel: "index → 作業ツリー（未ステージ）",
                  supportsMergeBase: false,
                }} />}
                <StashPartView key={`${detail.hash}:untracked`} hash={detail.hash} path={path} part={detail.untracked} kind="untracked" sourceRevision={detail.untracked_parent} trackedParents={null} />
              </>
            )}
          </section>
        )}
      </div>
    </details>
  );
}

