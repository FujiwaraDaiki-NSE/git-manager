"use client";

import { useEffect, useRef, useState } from "react";
import CopyButton from "./copy-button";
import PatchView from "./patch-view";
import { buildComparisonQuery } from "./commit-compare-tools.mjs";
import { fileHistoryQuery } from "./file-history-tools.mjs";
import { repositoryFileQuery } from "./repository-files-tools.mjs";
import {
  commonFileHistory,
  compareFileHistoryPaths,
  fileHistoryDiffCommand,
  fileHistoryTextHunk,
  type FileHistoryPage,
  type FileHistoryRecord,
} from "./file-history-investigation-tools.mjs";
import type { Numstat, ProjectWorktree } from "./types";

async function readJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { detail?: unknown } | null;
    throw new Error(typeof body?.detail === "string" ? body.detail : `HTTP ${response.status}`);
  }
  return await response.json() as T;
}

function useInvestigation<T>() {
  const pending = useRef<AbortController | null>(null);
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => () => pending.current?.abort(), []);

  function reset() {
    pending.current?.abort();
    pending.current = null;
    setResult(null);
    setError(null);
    setBusy(false);
  }

  async function run(load: (signal: AbortSignal) => Promise<T>) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError(null);
    try {
      const data = await load(controller.signal);
      if (!controller.signal.aborted) setResult(data);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "取得できませんでした。");
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return { result, error, busy, reset, run };
}

function InvestigationStatus({ busy, error }: { busy: boolean; error: string | null }) {
  return <>
    {busy && <p className="file-history-note" role="status">取得中…</p>}
    {error !== null && <p className="file-history-error" role="alert">取得できませんでした。未取得（{error}）</p>}
  </>;
}

function Hash({ hash }: { hash: string }) {
  return <><code title={hash}>{hash.slice(0, 8)}</code> <CopyButton value={hash} label={`${hash.slice(0, 8)} をコピー`} /></>;
}

type Comparison = { files: Numstat[]; patch: string; patch_truncated: boolean };

async function readComparisonText(path: string, revision: string, file: string, signal: AbortSignal) {
  const query = repositoryFileQuery(path, revision, file);
  const source = await readJson<{
    path: string; pinned_hash: string; binary: boolean; truncated: boolean; text: string | null;
  }>(`/api/repo/file-text?${query}`, signal);
  if (source.path !== file || source.pinned_hash !== revision || source.binary !== false || source.truncated !== false) return null;
  return typeof source.text === "string" ? source.text : null;
}

export function FileHistoryVersionComparison({ path, records }: { path: string; records: FileHistoryRecord[] }) {
  const [baseHash, setBaseHash] = useState("");
  const [targetHash, setTargetHash] = useState("");
  const { result, error, busy, reset, run } = useInvestigation<{
    comparison: Comparison;
    changes: ReturnType<typeof compareFileHistoryPaths>;
    sourceHunk: string | null;
  }>();
  const base = records.find((record) => record.hash === baseHash);
  const target = records.find((record) => record.hash === targetHash);
  const canRun = Boolean(base?.path && target?.path && baseHash !== targetHash);

  return <details className="file-history-investigation file-history-version-compare">
    <summary>履歴の2版を比較する</summary>
    <form className="file-history-inputs" onSubmit={(event) => {
      event.preventDefault();
      if (!base?.path || !target?.path || baseHash === targetHash) return;
      const before = base.path;
      const after = target.path;
      const query = buildComparisonQuery(path, baseHash, targetHash, "direct");
      void run(async (signal) => {
        const comparison = await readJson<Comparison>(`/api/repo/compare?${query}`, signal);
        const changes = compareFileHistoryPaths(comparison, before, after);
        const out = { comparison, changes, sourceHunk: null };
        const change = changes.length === 1 ? changes[0] : null;
        if (change?.file.binary !== false || !comparison.patch_truncated ||
          (change.patch !== null && !comparison.patch.endsWith(change.patch))) return out;
        try {
          const [oldText, newText] = await Promise.all([
            readComparisonText(path, baseHash, before, signal),
            readComparisonText(path, targetHash, after, signal),
          ]);
          return { ...out, sourceHunk: oldText === null || newText === null ? null : fileHistoryTextHunk(oldText, newText) };
        } catch {
          return out;
        }
      });
    }}>
      <label><span>比較元</span><select aria-label="比較元" value={baseHash} onChange={(event) => { setBaseHash(event.target.value); reset(); }}>
        <option value="">履歴から選択</option>
        {records.map((record) => <option key={record.hash} value={record.hash}>{record.hash.slice(0, 8)} {record.subject || "件名未取得"}</option>)}
      </select></label>
      <label><span>比較先</span><select aria-label="比較先" value={targetHash} onChange={(event) => { setTargetHash(event.target.value); reset(); }}>
        <option value="">履歴から選択</option>
        {records.map((record) => <option key={record.hash} value={record.hash}>{record.hash.slice(0, 8)} {record.subject || "件名未取得"}</option>)}
      </select></label>
      <button className="primary-action" type="submit" disabled={!canRun || busy}>このファイルの差分を取得</button>
    </form>
    {(base || target) && <p className="file-history-note">比較元のパス <code>{base?.path || "未取得"}</code> → 比較先のパス <code>{target?.path || "未取得"}</code></p>}
    {baseHash && baseHash === targetHash && <p className="file-history-note">異なる2版を選択してください。</p>}
    <InvestigationStatus busy={busy} error={error} />
    {!busy && error === null && result && base?.path && target?.path && <div className="file-history-investigation-result">
      {result.changes.length === 0 && <p role="status">{!result.comparison.files.some((file) =>
        file.path === base.path || file.path === target.path || file.old_path === base.path || file.old_path === target.path)
        ? "このファイルに差分なし"
        : result.comparison.patch_truncated
          ? "対象の差分本文は未取得です。比較 API の差分本文は上限で省略されています。"
          : "選択したパスに対応する差分を特定できませんでした。"}</p>}
      {result.changes.map(({ file, patch }) => <section key={file.path}>
        <h4><code>{file.old_path === undefined ? file.path : `${file.old_path} → ${file.path}`}</code></h4>
        <p>{file.binary === true ? "バイナリ（行数の集計対象外）"
          : `${typeof file.additions === "number" ? `+${file.additions}` : "追加行数未取得"}／${typeof file.deletions === "number" ? `−${file.deletions}` : "削除行数未取得"}`}</p>
        {result.sourceHunk !== null ? <>
          <p className="file-history-note">Git のパッチが省略されたため、取得した2版の原文から計算した行差分を表示しています。</p>
          <pre className="file-history-reconstructed-patch" tabIndex={0} role="region" aria-label="2版の原文から計算した行差分"><code>{result.sourceHunk}</code></pre>
        </> : patch === null ? <p className="file-history-note" role="status">差分本文は未取得です。</p>
          : <PatchView patch={patch} patchComplete={!result.comparison.patch_truncated || !result.comparison.patch.endsWith(patch)} />}
      </section>)}
      {result.comparison.patch_truncated && result.sourceHunk === null && result.changes.length > 0 && <p className="file-history-note" role="status">比較 API の差分本文は上限で省略されています。</p>}
      <CopyButton value={fileHistoryDiffCommand(path, baseHash, targetHash, base.path, target.path)} label="ファイル差分コマンドをコピー" />
    </div>}
  </details>;
}

function readHistory(path: string, revision: string, file: string, offset: number, signal: AbortSignal) {
  const query = fileHistoryQuery(path, revision, file, false, offset);
  return readJson<FileHistoryPage>(`/api/repo/file-history?${query}`, signal).then((page) => {
    if (page.pinned_hash !== revision || !Array.isArray(page.commits)) {
      throw new Error("指定した固定リビジョンの履歴を確認できませんでした。");
    }
    return page;
  });
}

export function CommonFileHistory({ path, pinnedHash, file }: { path: string; pinnedHash: string | null; file: string }) {
  const [secondFile, setSecondFile] = useState("");
  const { result, error, busy, reset, run } = useInvestigation<[FileHistoryPage, FileHistoryPage]>();
  const common = result === null ? null : commonFileHistory(...result);
  const canRun = Boolean(pinnedHash && file && secondFile.trim() && file !== secondFile);

  function load(more: boolean) {
    if (!pinnedHash || !canRun) return;
    const revision = pinnedHash;
    async function loadPath(candidate: string, previous: FileHistoryPage | null, signal: AbortSignal) {
      if (previous === null) return readHistory(path, revision, candidate, 0, signal);
      if (previous.next_offset === null) return previous;
      const next = await readHistory(path, revision, candidate, previous.next_offset, signal);
      return { ...next, commits: [...previous.commits, ...next.commits] };
    }
    void run((signal) => Promise.all([
      loadPath(file, more && result ? result[0] : null, signal),
      loadPath(secondFile, more && result ? result[1] : null, signal),
    ]));
  }

  return <details className="file-history-investigation file-history-common-commits">
    <summary>2ファイルの共通コミットを探す</summary>
    <p className="file-history-note">固定リビジョン {pinnedHash ? <Hash hash={pinnedHash} /> : "未取得"}。両方とも入力パスの変更履歴を使います。</p>
    <form className="file-history-inputs" onSubmit={(event) => { event.preventDefault(); load(false); }}>
      <label><span>1つ目のファイル相対パス</span><input type="text" value={file} readOnly /></label>
      <label><span>2つ目のファイル相対パス</span><input type="text" value={secondFile} onChange={(event) => { setSecondFile(event.target.value); reset(); }} /></label>
      <button className="primary-action" type="submit" disabled={!canRun || busy}>共通コミットを取得</button>
    </form>
    {file === secondFile && <p className="file-history-note">異なるファイル相対パスを指定してください。</p>}
    <InvestigationStatus busy={busy} error={error} />
    {common && result && <div className="file-history-investigation-result">
      <p className="file-history-coverage" role="status">{common.partial ? "取得済み範囲の一致" : "共通コミット"} {common.commits.length}件</p>
      {common.commits.length > 0 && <ul>{common.commits.map((record) => <li key={record.hash}><Hash hash={record.hash} /> {record.subject || "件名未取得"}</li>)}</ul>}
      {result.some((page) => page.limit_reached) && <p className="file-history-note">履歴の取得上限に達しました。</p>}
      {result.some((page) => page.next_offset !== null) && <button className="file-history-more" type="button" disabled={busy} onClick={() => load(true)}>共通検索の追加履歴を取得</button>}
    </div>}
  </details>;
}

type WorktreeHistory = {
  worktree: ProjectWorktree & { head: string };
  latest: FileHistoryRecord | null;
  error: string | null;
};

type WorktreeHistoryProps = { path: string; projectWorktrees: ProjectWorktree[] };

function WorktreeHistoryComparison({ path, projectWorktrees }: WorktreeHistoryProps) {
  const [firstPath, setFirstPath] = useState("");
  const [secondPath, setSecondPath] = useState("");
  const [file, setFile] = useState("");
  const { result, error, busy, reset, run } = useInvestigation<[WorktreeHistory, WorktreeHistory]>();

  const first = projectWorktrees.find((worktree) => worktree.path === firstPath);
  const second = projectWorktrees.find((worktree) => worktree.path === secondPath);
  const latestA = result?.[0].latest;
  const latestB = result?.[1].latest;

  return <>
    <form className="file-history-inputs" onSubmit={(event) => {
      event.preventDefault();
      if (!file.trim() || !first?.head || !second?.head || firstPath === secondPath) return;
      const left = { ...first, head: first.head };
      const right = { ...second, head: second.head };
      const loadLatest = async (worktree: ProjectWorktree & { head: string }, signal: AbortSignal): Promise<WorktreeHistory> => {
        try {
          const history = await readHistory(path, worktree.head, file, 0, signal);
          return { worktree, latest: history.commits.length > 0 ? history.commits[0] : null, error: null };
        } catch (error) {
          return { worktree, latest: null, error: error instanceof Error ? error.message : "履歴は未取得です。" };
        }
      };
      void run((signal) => Promise.all([
        loadLatest(left, signal),
        loadLatest(right, signal),
      ]));
    }}>
      {([
        ["1つ目の worktree", first, firstPath, setFirstPath],
        ["2つ目の worktree", second, secondPath, setSecondPath],
      ] as const).map(([label, selected, value, setValue]) => <label key={label}>
        <span>{label}</span>
        <select aria-label={label} value={value} disabled={projectWorktrees.length === 0} onChange={(event) => { setValue(event.target.value); reset(); }}>
          <option value="">worktree を選択</option>
          {projectWorktrees.map((worktree) => <option key={worktree.path} value={worktree.path}>{worktree.branch || (worktree.detached ? "detached HEAD" : "ブランチ未取得")} — {worktree.path}</option>)}
        </select>
        {selected && <span>HEAD <code title={selected.head || undefined}>{selected.head ? selected.head.slice(0, 8) : "未取得"}</code></span>}
      </label>)}
      <label><span>照合するファイル相対パス</span><input type="text" value={file} onChange={(event) => { setFile(event.target.value); reset(); }} /></label>
      <button className="primary-action" type="submit" disabled={!file.trim() || !first?.head || !second?.head || firstPath === secondPath || busy}>最終変更を照合</button>
    </form>
    {firstPath && firstPath === secondPath && <p className="file-history-note">異なる worktree を選択してください。</p>}
    {projectWorktrees.length === 0 && <p className="file-history-note" role="status">選択できる worktree がありません。</p>}
    <InvestigationStatus busy={busy} error={error} />
    {!busy && result && <div className="file-history-investigation-result">
      <ul>{result.map(({ worktree, latest, error }) => <li key={worktree.path}>
        <code>{worktree.path}</code>（HEAD <Hash hash={worktree.head} />）
        <div>{error ? <span role="alert">最終変更は未取得（{error}）</span> : latest
          ? <>最終変更 <Hash hash={latest.hash} /> {latest.subject || "件名未取得"}</>
          : "この HEAD で指定パスの変更履歴はありません。"}</div>
      </li>)}</ul>
      {latestA && latestB && <p role="status">{latestA.hash === latestB.hash ? "最終変更は一致します。" : "最終変更は異なります。"}</p>}
    </div>}
  </>;
}

export function WorktreeFileHistory({ path, projectWorktrees }: WorktreeHistoryProps) {
  const [opened, setOpened] = useState(false);
  return <details className="file-history-investigation file-history-worktree-compare" onToggle={(event) => {
    if (event.currentTarget.open) setOpened(true);
  }}>
    <summary>2つの worktree のファイル最終変更を照合する</summary>
    {opened && <WorktreeHistoryComparison key={path} path={path} projectWorktrees={projectWorktrees} />}
  </details>;
}
