"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CommitFiles from "./commit-files";
import CopyButton from "./copy-button";
import { buildComparisonQuery } from "./commit-compare-tools.mjs";
import { fileHistoryDiffCommand } from "./file-history-investigation-tools.mjs";
import PatchView from "./patch-view";
import RepositoryFileSource from "./repository-file-source";
import { repositoryFileLineContext, repositoryFileQuery } from "./repository-files-tools.mjs";
import type { CommitDetail } from "./types";
import {
  MAX_BLAME_LINES,
  UNKNOWN_BLAME_AUTHOR_FILTER,
  blameAuthors,
  blameCommits,
  blameCsv,
  blameHashList,
  blameQuery,
  blameRequestKey,
  blameTime,
  encodeBlameAuthor,
  hasUnknownBlameAuthor,
  retainBlameAuthorFilter,
  retainBlameCommitFilter,
} from "./blame-explorer-tools.mjs";
import {
  BLAME_LINE_ORDER_CURRENT,
  blameCommitSummary,
  blameIntroductionPatch,
  blameJson,
  blameLineHistoryCommand,
  blameRawLineContent,
  blameRawLineContentIsNonContiguous,
  blameReproductionCommand,
  blameSourcePaths,
  filterBlameInvestigationLines,
  groupBlameLines,
  orderBlameLines,
  visibleBlameCommitHashes,
} from "./blame-investigation-tools.mjs";
import "./blame-explorer.css";

type BlameLine = {
  original_line: number;
  final_line: number;
  commit: string;
  author: string | null;
  email: string | null;
  time: number;
  content: string;
  summary: string;
  path: string;
  previous: { commit: string; path: string } | null;
};

type BlameResponse = {
  revision: string;
  pinned_hash: string;
  source_file: string;
  start: number;
  end: number;
  lines: BlameLine[];
};

type LoadState = "idle" | "loading" | "ready" | "error";
const EMPTY_BLAME_LINES: BlameLine[] = [];

export type BlameTarget = { revision: string; file: string; start: number; end: number };

function shortHash(value: string) {
  return value.slice(0, 10);
}

async function responseError(response: Response) {
  try {
    const body = await response.json() as { detail?: unknown };
    if (typeof body.detail === "string" && body.detail) return body.detail;
  } catch {
    // A proxy may return a non-JSON error; the status below still helps.
  }
  return `HTTP ${response.status}`;
}

function parseLineNumber(value: string, label: string) {
  if (!/^[1-9][0-9]*$/u.test(value)) throw new Error(`${label}は1以上の整数で指定してください。`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${label}が大きすぎます。`);
  return number;
}

function downloadCsv(lines: BlameLine[], setStatus: (message: string) => void) {
  try {
    const url = URL.createObjectURL(new Blob([blameCsv(lines)], { type: "text/csv;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "gitdash-blame.csv";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(`${lines.length}行のCSV保存を開始しました。`);
  } catch {
    setStatus("CSVを保存できませんでした。");
  }
}

function downloadJson(lines: BlameLine[], metadata: Record<string, unknown>, setStatus: (message: string) => void) {
  try {
    const url = URL.createObjectURL(new Blob([blameJson(lines, metadata)], { type: "application/json;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "gitdash-blame.json";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(`${lines.length}行のJSON保存を開始しました。`);
  } catch {
    setStatus("JSONを保存できませんでした。調査条件を確認してください。");
  }
}

function CommitDetailPane({
  path,
  hash,
  visibleCommitHashes,
  onSelectHash,
}: {
  path: string;
  hash: string;
  visibleCommitHashes: string[];
  onSelectHash: (nextHash: string) => void;
}) {
  const [state, setState] = useState<LoadState>("loading");
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const visibleIndex = visibleCommitHashes.indexOf(hash);
  const selectedCommitIsVisible = visibleIndex >= 0;
  const previousHash = selectedCommitIsVisible && visibleIndex > 0 ? visibleCommitHashes[visibleIndex - 1] : null;
  const nextHash = selectedCommitIsVisible && visibleIndex < visibleCommitHashes.length - 1 ? visibleCommitHashes[visibleIndex + 1] : null;

  useEffect(() => {
    const controller = new AbortController();
    setState("loading");
    setDetail(null);
    setError(null);
    void fetch(`/api/repo/commit?path=${encodeURIComponent(path)}&hash=${encodeURIComponent(hash)}`, {
      cache: "no-store",
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      return await response.json() as CommitDetail;
    }).then((value) => {
      if (controller.signal.aborted) return;
      setDetail(value);
      setState("ready");
    }).catch((caught: unknown) => {
      if (controller.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : "unknown error");
      setState("error");
    });
    return () => controller.abort();
  }, [hash, path, retry]);

  return <section className="blame-commit" aria-labelledby="blame-commit-title">
    <div className="blame-commit-heading">
      <div>
        <h4 id="blame-commit-title">変更元コミット</h4>
        <code>{hash}</code>
      </div>
      <CopyButton value={hash} label="変更元コミットIDをコピー" />
    </div>
    <div className="blame-commit-navigation" role="group" aria-label="表示中コミットの移動">
      <button type="button" className="subtle-button" disabled={previousHash === null} onClick={() => { if (previousHash !== null) onSelectHash(previousHash); }} aria-label="前の表示コミット">前の表示コミット</button>
      <span role="status">{selectedCommitIsVisible ? `${visibleIndex + 1} / ${visibleCommitHashes.length} 件` : "現在の絞り込み結果にありません"}</span>
      <button type="button" className="subtle-button" disabled={nextHash === null} onClick={() => { if (nextHash !== null) onSelectHash(nextHash); }} aria-label="次の表示コミット">次の表示コミット</button>
    </div>
    {!selectedCommitIsVisible && <p className="blame-note" role="status">選択中のコミットは現在の絞り込み結果から非表示です。前後の表示コミットへ移動できません。</p>}
    {state === "loading" && <p role="status">コミット詳細を取得中…</p>}
    {state === "error" && <p className="blame-error" role="alert">コミット詳細を取得できませんでした。{error && <span>（{error}）</span>}<button type="button" className="subtle-button" onClick={() => setRetry((value) => value + 1)}>再取得</button></p>}
    {state === "ready" && detail && <>
      <div className="blame-commit-meta"><strong>{detail.subject || "件名未取得"}</strong><span>{detail.author || "author 未取得"}</span><time dateTime={detail.date || undefined}>{detail.date ? new Date(detail.date).toLocaleString("ja-JP") : "日時未取得"}</time></div>
      <CommitFiles key={detail.hash} files={detail.files} downloadName={`${detail.hash}-files.tsv`} />
      <PatchView key={detail.hash} patch={detail.patch} patchComplete={!detail.patch_truncated} />
      {detail.patch_truncated && <p className="blame-note" role="status">差分が大きいため一部を省略しています。全体は <code>git show {hash}</code> で確認できます。</p>}
    </>}
  </section>;
}

type OriginalSource =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; lines: ReturnType<typeof repositoryFileLineContext>; truncated: boolean };

type SourceTarget = { commit: string; path: string; lineNumber: number | null };

function BlameOriginalSource({ path, target, onClose }: { path: string; target: SourceTarget; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [source, setSource] = useState<OriginalSource>({ state: "loading" });
  const { commit, path: file, lineNumber } = target;
  const title = lineNumber === null ? "変更直前の原文" : "当時の原文";

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    if (lineNumber === null) return;
    const controller = new AbortController();
    const params = repositoryFileQuery(path, commit, file);
    void fetch(`/api/repo/file-text?${params}`, { cache: "no-store", signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      const blob = await response.json() as { pinned_hash: string; path: string; text: string | null; truncated: boolean };
      if (blob.pinned_hash !== commit || blob.path !== file) throw new Error("原文のコミットまたはパスが一致しません。");
      if (controller.signal.aborted) return;
      const lines = typeof blob.text === "string" ? repositoryFileLineContext(blob.text, blob.truncated, lineNumber) : null;
      setSource({ state: "ready", lines, truncated: blob.truncated });
    }).catch((caught: unknown) => {
      if (!controller.signal.aborted) {
        setSource({ state: "error", message: caught instanceof Error ? caught.message : "不明なエラー" });
      }
    });
    return () => controller.abort();
  }, [commit, file, lineNumber, path]);

  return <dialog ref={dialog} className="blame-original-source" aria-labelledby="blame-original-source-title" onClose={onClose}>
    <div className="blame-original-source-heading">
      <h4 id="blame-original-source-title">{title}</h4>
      <button type="button" className="subtle-button" onClick={() => dialog.current?.close()} autoFocus>閉じる</button>
    </div>
    {lineNumber === null
      ? <RepositoryFileSource label="直前版" path={path} revision={commit} file={file} />
      : <>
        <p><code title={commit}>{shortHash(commit)}</code> · <code>{file}</code> · 原文 {lineNumber}行目</p>
        {source.state === "loading" && <p role="status">原文を取得中…</p>}
        {source.state === "error" && <p className="blame-error" role="alert">原文を取得できませんでした。（{source.message}）</p>}
        {source.state === "ready" && (source.lines === null
          ? <p role="status">{source.truncated ? "取得上限内に原文の対象行が収まらないため、表示できません。" : "原文の対象行を表示できません。"}</p>
          : <div className="blame-original-source-lines" role="region" aria-label="行番号付きの原文" tabIndex={0}>
            {source.lines.map(({ number, content }) => <div className="blame-original-source-line" key={number} aria-current={number === lineNumber ? "true" : undefined}>
              <span aria-label={`${number}行目`}>{number}</span><code>{content}</code>
            </div>)}
          </div>)}
      </>}
  </dialog>;
}

type IntroductionTarget = { previous: NonNullable<BlameLine["previous"]>; line: BlameLine };
type IntroductionPatch =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; patch: string | null; complete: boolean };

function BlameIntroduction({ path, target, onClose }: { path: string; target: IntroductionTarget; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [diff, setDiff] = useState<IntroductionPatch>({ state: "loading" });
  const { previous, line } = target;

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const params = buildComparisonQuery(path, previous.commit, line.commit, "direct");
    void fetch(`/api/repo/compare?${params}`, { cache: "no-store", signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      const result = await response.json() as {
        mode: string; comparison_base: string; target: string; patch: string; patch_truncated: boolean;
      };
      if (result.mode !== "direct" || result.comparison_base !== previous.commit || result.target !== line.commit) {
        throw new Error("比較結果のコミットが一致しません。");
      }
      if (controller.signal.aborted) return;
      setDiff({ state: "ready", ...blameIntroductionPatch(result.patch, result.patch_truncated, previous.path, line.path) });
    }).catch((caught: unknown) => {
      if (!controller.signal.aborted) setDiff({ state: "error", message: caught instanceof Error ? caught.message : "不明なエラー" });
    });
    return () => controller.abort();
  }, [line, path, previous]);

  return <dialog ref={dialog} className="blame-introduction" aria-labelledby="blame-introduction-title" onClose={onClose}>
    <div className="blame-original-source-heading">
      <h4 id="blame-introduction-title">行の導入差分</h4>
      <button type="button" className="subtle-button" onClick={() => dialog.current?.close()} autoFocus>閉じる</button>
    </div>
    <p>表示 {line.final_line}行目 · <code>git diff</code> で変更直前と変更元を比較</p>
    <p><code title={previous.commit}>{shortHash(previous.commit)} {previous.path}</code> → <code title={line.commit}>{shortHash(line.commit)} {line.path}</code></p>
    {diff.state === "loading" && <p role="status">差分を取得中…</p>}
    {diff.state === "error" && <p className="blame-error" role="alert">差分を取得できませんでした。（{diff.message}）</p>}
    {diff.state === "ready" && <>
      {!diff.complete && <div className="blame-reproduction">
        <p className="blame-note" role="status">{diff.patch === null
          ? "差分の一部が省略されたため、取得範囲に対象パスの差分が見つかりません。"
          : "対象ファイルの差分は途中まで取得されています。"}</p>
        <CopyButton value={fileHistoryDiffCommand(path, previous.commit, line.commit, previous.path, line.path)} label="対象ファイルの差分コマンドをコピー" />
      </div>}
      {diff.patch !== null
        ? <PatchView patch={diff.patch} patchComplete={diff.complete} targetNewLine={line.original_line} />
        : diff.complete && <p role="status">比較結果に対象パスの差分がありません。</p>}
    </>}
  </dialog>;
}

function BlameRows({ lines, onCommit, onSource, onIntroduction }: {
  lines: BlameLine[];
  onCommit: (commit: string) => void;
  onSource: (target: SourceTarget, trigger: HTMLButtonElement) => void;
  onIntroduction: (target: IntroductionTarget, trigger: HTMLButtonElement) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const first = lines[0];
  const last = lines[lines.length - 1];
  const grouped = lines.length > 1;
  return <>
    {grouped && <tr>
      <td className="blame-line"><strong>{first.final_line}–{last.final_line}</strong></td>
      <td className="blame-commit-cell"><code title={first.commit}>{shortHash(first.commit)}</code><span title={first.summary}>{first.summary || "件名未取得"}</span></td>
      <td colSpan={5}><button type="button" className="table-action" aria-expanded={expanded} aria-label={`行 ${first.final_line}〜${last.final_line} を${expanded ? "折りたたむ" : "展開"}`} onClick={() => setExpanded((value) => !value)}>{expanded ? "折りたたむ" : `${lines.length}行を展開`}</button></td>
    </tr>}
    {(!grouped || expanded) && lines.map((line) => {
      const previous = line.previous;
      return <tr key={line.final_line}>
        <td className="blame-line"><strong>{line.final_line}</strong><small>原文 {line.original_line}</small></td>
        <td className="blame-commit-cell"><code title={line.commit}>{shortHash(line.commit)}</code><span title={line.summary}>{line.summary || "件名未取得"}</span><CopyButton value={line.commit} label={`${shortHash(line.commit)} をコピー`} /></td>
        <td><span>{line.author || "作成者未取得"}</span><small>{line.email || "メール未取得"}</small></td>
        <td><time>{blameTime(line.time)}</time></td>
        <td className="blame-content"><code>{line.content}</code></td>
        <td className="blame-path" title={line.path}>{line.path}</td>
        <td><div className="blame-row-actions">
          <button type="button" className="table-action" onClick={() => onCommit(line.commit)} aria-label={`${shortHash(line.commit)} のコミット詳細を表示`}>コミットを表示</button>
          <button type="button" className="table-action" aria-haspopup="dialog" onClick={(event) => onSource({ commit: line.commit, path: line.path, lineNumber: line.original_line }, event.currentTarget)}>当時の原文</button>
          {previous?.commit && previous.path && <>
            <button type="button" className="table-action" aria-haspopup="dialog" onClick={(event) => onSource({ ...previous, lineNumber: null }, event.currentTarget)}>変更直前の原文</button>
            <button type="button" className="table-action blame-introduction-button" aria-haspopup="dialog" onClick={(event) => onIntroduction({ previous, line }, event.currentTarget)}>行の導入差分を表示</button>
          </>}
        </div></td>
      </tr>;
    })}
  </>;
}

export default function BlameExplorer({ path, sourceTarget }: { path: string; sourceTarget: BlameTarget | null }) {
  const [revision, setRevision] = useState("");
  const [file, setFile] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [query, setQuery] = useState("");
  const [authorFilter, setAuthorFilter] = useState("");
  const [commitFilter, setCommitFilter] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [subsetStart, setSubsetStart] = useState("");
  const [subsetEnd, setSubsetEnd] = useState("");
  const [lineOrder, setLineOrder] = useState(BLAME_LINE_ORDER_CURRENT);
  const [result, setResult] = useState<(BlameResponse & { reproductionCommand: string; lineHistoryCommand: string }) | null>(null);
  const lines = result === null ? EMPTY_BLAME_LINES : result.lines;
  const [sourcePathFilter, setSourcePathFilter] = useState<string | null>(null);
  const [sourcePathsOpen, setSourcePathsOpen] = useState(false);
  const [state, setState] = useState<LoadState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState("");
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [originalSource, setOriginalSource] = useState<{ path: string; target: SourceTarget; trigger: HTMLButtonElement } | null>(null);
  const [introduction, setIntroduction] = useState<{ target: IntroductionTarget; trigger: HTMLButtonElement } | null>(null);
  const requestControllerRef = useRef<AbortController | null>(null);
  const requestKeyRef = useRef<string | null>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);

  const clearResult = useCallback(() => {
    requestControllerRef.current?.abort();
    requestControllerRef.current = null;
    requestKeyRef.current = null;
    setResult(null);
    setSourcePathFilter(null);
    setSourcePathsOpen(false);
    setState("idle");
    setError(null);
    setExportStatus("");
    setSelectedHash(null);
    setOriginalSource(null);
    setIntroduction(null);
  }, []);

  useEffect(() => () => {
    requestControllerRef.current?.abort();
  }, []);

  const authors = useMemo(() => blameAuthors(lines) as string[], [lines]);
  const commits = useMemo(() => blameCommits(lines) as string[], [lines]);
  const includesUnknownAuthor = useMemo(() => hasUnknownBlameAuthor(lines) as boolean, [lines]);
  const sourcePaths = useMemo(() => result === null ? null : blameSourcePaths(result.lines, result.source_file), [result]);
  const filteredState = useMemo(() => {
    try {
      const localFiltered = filterBlameInvestigationLines(lines, {
        query,
        authorFilter,
        commitFilter,
        dateFrom,
        dateTo,
        subsetStart,
        subsetEnd,
        sourcePathFilter,
      });
      return { lines: orderBlameLines(localFiltered, lineOrder) as BlameLine[], error: null };
    } catch (caught: unknown) {
      return { lines: [] as BlameLine[], error: caught instanceof Error ? caught.message : "絞り込み条件を確認してください。" };
    }
  }, [authorFilter, commitFilter, dateFrom, dateTo, lineOrder, lines, query, sourcePathFilter, subsetEnd, subsetStart]);
  const filtered = filteredState.lines;
  const rowGroups = useMemo(() => lineOrder === BLAME_LINE_ORDER_CURRENT
    ? groupBlameLines(filtered)
    : filtered.map((line) => [line]), [filtered, lineOrder]);
  const filterError = filteredState.error;
  const visibleCommitHashes = useMemo(() => visibleBlameCommitHashes(filtered) as string[], [filtered]);
  const contributionSummary = useMemo(() => blameCommitSummary(filtered) as Array<{ commit: string; lineCount: number; percent: number }>, [filtered]);
  const rawContent = useMemo(() => blameRawLineContent(filtered), [filtered]);
  const rawContentIsNonContiguous = useMemo(() => blameRawLineContentIsNonContiguous(filtered), [filtered]);
  const hasFilters = query.trim() !== "" || authorFilter !== "" || commitFilter !== "" || dateFrom !== "" || dateTo !== "" || subsetStart !== "" || subsetEnd !== "" || lineOrder !== BLAME_LINE_ORDER_CURRENT || sourcePathFilter !== null;

  const run = useCallback(({ revision, file, start, end }: BlameTarget) => {
    if (!revision || !file) {
      setError("リビジョンとファイル相対パスを入力してください。");
      setState("error");
      return;
    }
    const requestKey = blameRequestKey(path, revision, file, start, end);
    if (requestKey === null) {
      setError("調査条件を確認してください。");
      setState("error");
      return;
    }
    clearResult();
    const controller = new AbortController();
    requestControllerRef.current = controller;
    requestKeyRef.current = requestKey;
    setState("loading");
    const params = blameQuery(path, revision, file, start, end);
    void fetch(`/api/repo/blame?${params}`, { cache: "no-store", signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      return await response.json() as BlameResponse;
    }).then((result) => {
      if (controller.signal.aborted || requestKeyRef.current !== requestKey) return;
      setResult({
        ...result,
        reproductionCommand: blameReproductionCommand(path, result),
        lineHistoryCommand: blameLineHistoryCommand(path, result),
      });
      setAuthorFilter((selection) => retainBlameAuthorFilter(result.lines, selection));
      setCommitFilter((selection) => retainBlameCommitFilter(result.lines, selection));
      setState("ready");
    }).catch((caught: unknown) => {
      if (controller.signal.aborted || requestKeyRef.current !== requestKey) return;
      setError(caught instanceof Error ? caught.message : "unknown error");
      setState("error");
    }).finally(() => {
      if (requestControllerRef.current === controller && requestKeyRef.current === requestKey) requestControllerRef.current = null;
    });
  }, [clearResult, path]);

  const runFromForm = () => {
    try {
      const selectedStart = parseLineNumber(start, "開始行");
      const selectedEnd = parseLineNumber(end, "終了行");
      if (selectedEnd < selectedStart) throw new Error("終了行は開始行以上で指定してください。");
      if (selectedEnd - selectedStart + 1 > MAX_BLAME_LINES) throw new Error(`1回に取得できる行数は${MAX_BLAME_LINES}行以下です。`);
      run({ revision, file, start: selectedStart, end: selectedEnd });
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "行範囲を確認してください。");
      setState("error");
    }
  };

  const clearFilters = useCallback(() => {
    setQuery("");
    setAuthorFilter("");
    setCommitFilter("");
    setDateFrom("");
    setDateTo("");
    setSubsetStart("");
    setSubsetEnd("");
    setLineOrder(BLAME_LINE_ORDER_CURRENT);
    setSourcePathFilter(null);
    setExportStatus("");
  }, []);

  useEffect(() => {
    if (sourceTarget === null) return;
    setRevision(sourceTarget.revision);
    setFile(sourceTarget.file);
    setStart(String(sourceTarget.start));
    setEnd(String(sourceTarget.end));
    clearFilters();
    setOpen(true);
    run(sourceTarget);
    summaryRef.current?.focus();
  }, [clearFilters, run, sourceTarget]);

  return <details className="blame-explorer" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary id="blame-explorer-title" ref={summaryRef}>行ごとの変更元を調べる <span>明示した版・範囲・CSV/JSON</span></summary>
    <div className="blame-explorer-body">
      <div className="blame-heading">
        <div>
          <h3>ファイルの各行をどのコミットが変更したか確認</h3>
          <p>リビジョン、リポジトリ相対パス、1始まりの行範囲をすべて指定して実行します。指定した版のGitオブジェクトだけを読み取ります。</p>
        </div>
        <code className="blame-repo" title={path}>{path}</code>
      </div>

      <div className="blame-inputs" role="group" aria-label="行帰属の対象">
        <label><span>リビジョン（必須）</span><input type="text" value={revision} onChange={(event) => { setRevision(event.target.value); clearResult(); }} placeholder="HEAD、ブランチ名、完全ハッシュ" aria-label="行帰属のリビジョン" /></label>
        <label><span>ファイル相対パス（必須）</span><input type="text" value={file} onChange={(event) => { setFile(event.target.value); clearResult(); }} placeholder="src/example.ts" aria-label="行帰属のファイル相対パス" /></label>
        <label className="blame-line-number"><span>開始行（必須）</span><input type="text" inputMode="numeric" value={start} onChange={(event) => { setStart(event.target.value); clearResult(); }} placeholder="1" aria-label="行帰属の開始行" /></label>
        <label className="blame-line-number"><span>終了行（必須）</span><input type="text" inputMode="numeric" value={end} onChange={(event) => { setEnd(event.target.value); clearResult(); }} placeholder="20" aria-label="行帰属の終了行" /></label>
        <button type="button" className="primary-action" disabled={state === "loading"} onClick={runFromForm}>{state === "loading" ? "行帰属を取得中…" : "行帰属を取得"}</button>
      </div>
      <p className="blame-input-note">1回に取得できる範囲は最大{MAX_BLAME_LINES}行です。バイナリ、シンボリックリンク、Gitリンクは対象外です。</p>

      {state === "error" && <p className="blame-error" role="alert">行帰属を取得できませんでした。{error && <span>（{error}）</span>}</p>}
      {(state === "ready" || (state === "loading" && lines.length > 0) || (state === "error" && lines.length > 0)) && <>
        <div className="blame-tools" role="group" aria-label="取得済み行の絞り込み">
          <label className="blame-search"><span>取得済み行を検索</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="内容・件名・パス・ハッシュ" aria-label="取得済み行を検索" /></label>
          <label><span>作成者（完全一致）</span><select value={authorFilter} onChange={(event) => setAuthorFilter(event.target.value)} aria-label="取得済み行を作成者で絞り込み"><option value="">すべて</option>{authors.map((author) => <option key={author} value={encodeBlameAuthor(author)}>{author}</option>)}{includesUnknownAuthor && <option value={UNKNOWN_BLAME_AUTHOR_FILTER}>作成者未取得</option>}</select></label>
          <label><span>コミット（完全一致）</span><select value={commitFilter} onChange={(event) => setCommitFilter(event.target.value)} aria-label="取得済み行をコミットで絞り込み"><option value="">すべて</option>{commits.map((commit) => <option key={commit} value={commit}>{shortHash(commit)}</option>)}</select></label>
          <label><span>作成日時（開始日）</span><input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} aria-label="作成日時の開始日" /></label>
          <label><span>作成日時（終了日）</span><input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} aria-label="作成日時の終了日" /></label>
          <label className="blame-line-number"><span>表示開始行（任意）</span><input type="text" inputMode="numeric" value={subsetStart} onChange={(event) => setSubsetStart(event.target.value)} placeholder="空欄 = 制限なし" aria-label="取得済み行の表示開始行" /></label>
          <label className="blame-line-number"><span>表示終了行（任意）</span><input type="text" inputMode="numeric" value={subsetEnd} onChange={(event) => setSubsetEnd(event.target.value)} placeholder="空欄 = 制限なし" aria-label="取得済み行の表示終了行" /></label>
          <label><span>行の並び順</span><select value={lineOrder} onChange={(event) => setLineOrder(event.target.value)} aria-label="取得済み行の並び順"><option value="current-ascending">現在行の昇順</option><option value="original-ascending">原文行の昇順</option><option value="newest">作成日時の新しい順</option><option value="oldest">作成日時の古い順</option></select></label>
          <button type="button" className="subtle-button" disabled={!hasFilters} onClick={clearFilters}>条件をリセット</button>
          <button type="button" className="subtle-button" disabled={filtered.length === 0} onClick={() => downloadCsv(filtered, setExportStatus)}>一致する行をCSV保存</button>
          <button type="button" className="subtle-button" disabled={filtered.length === 0 || result === null} onClick={() => { if (result !== null) downloadJson(filtered, { repo: path, revision: result.revision, pinned_hash: result.pinned_hash, file: result.source_file, requested_range: { start: result.start, end: result.end }, filters: { query, author: authorFilter, commit: commitFilter, commit_date_from: dateFrom, commit_date_to: dateTo, line_start: subsetStart, line_end: subsetEnd, order: lineOrder, source_path: sourcePathFilter } }, setExportStatus); }}>一致する行をJSON保存</button>
          {filtered.length > 0 && <CopyButton value={blameHashList(filtered)} label="一致する変更元コミットをコピー" />}
          {filtered.length > 0 && <CopyButton value={rawContent} label="表示中の行内容をコピー" />}
        </div>
        {filterError && <p className="blame-error" role="alert">絞り込み条件を確認してください。<span>（{filterError}）</span></p>}
        <div className="blame-coverage" role="status"><span>{filtered.length} / {lines.length} 行を表示</span>{result !== null && <><span>取得範囲 行 {result.start}–{result.end}</span><span className="blame-pinned"><code title={result.pinned_hash}>{shortHash(result.pinned_hash)}</code><CopyButton value={result.pinned_hash} label="固定したコミットIDをコピー" /></span></>}{exportStatus && <span>{exportStatus}</span>}</div>
        {result !== null && <div className="blame-reproduction">
          <code>{result.reproductionCommand}</code>
          <CopyButton value={result.reproductionCommand} label="取得範囲の git blame コマンドをコピー" />
        </div>}
        {result !== null && <div className="blame-reproduction">
          <span>履歴の対象行 {result.start}–{result.end}</span>
          <CopyButton value={result.lineHistoryCommand} label="取得範囲の git log -L コマンドをコピー" />
        </div>}
        {sourcePaths !== null && sourcePaths.previousPaths.size > 0 && <details className="blame-source-paths" onToggle={(event) => setSourcePathsOpen(event.currentTarget.open)}>
          <summary>旧パス由来の行（{sourcePaths.previousPaths.size}パス）{sourcePathFilter !== null && <> · <code>{sourcePathFilter}</code> で絞り込み中</>}</summary>
          {sourcePathsOpen && <>
            <p className="blame-note">取得範囲の内訳 · 現在のパス由来 {sourcePaths.currentCount}行</p>
            <ul className="blame-summary-list">
              {Array.from(sourcePaths.previousPaths, ([sourcePath, count]) => <li key={sourcePath} className="blame-summary-item">
                <button type="button" className="table-action" aria-pressed={sourcePathFilter === sourcePath} onClick={() => setSourcePathFilter(sourcePathFilter === sourcePath ? null : sourcePath)}>
                  <code>{sourcePath}</code>（{count}行）
                </button>
              </li>)}
            </ul>
          </>}
        </details>}
        {rawContentIsNonContiguous && filtered.length > 0 && <p className="blame-note blame-inline-note" role="status">表示中の行は連続していないため、行内容のコピーには表示順の行間だけ改行を入れます。途中の非表示行は含まれません。</p>}
        {filtered.length > 0 && <section className="blame-summary" aria-labelledby="blame-summary-title"><div className="blame-summary-heading"><h4 id="blame-summary-title">表示中のコミット別寄与</h4><span>{filtered.length}行を集計</span></div><ul className="blame-summary-list">{contributionSummary.map((summary) => <li key={summary.commit} className="blame-summary-item"><code title={summary.commit}>{shortHash(summary.commit)}</code><span>{summary.lineCount}行（{summary.percent.toFixed(1)}%）</span><button type="button" className="table-action" disabled={commitFilter === summary.commit} onClick={() => setCommitFilter(summary.commit)} aria-label={`${shortHash(summary.commit)} の行だけに絞り込む`}>{commitFilter === summary.commit ? "選択中" : "このコミットだけ表示"}</button></li>)}</ul></section>}
        {filterError ? <p className="blame-empty" role="status">絞り込み条件が正しくなると、取得済み行を表示します。</p> : filtered.length === 0 ? <p className="blame-empty" role="status">{lines.length === 0 ? "一致する行はありません。" : "条件に一致する取得済み行はありません。"}</p> : <div className="blame-table-wrap" role="region" aria-label="行ごとの変更元" tabIndex={0}>
          <table className="blame-table">
            <thead><tr><th>行</th><th>変更元</th><th>作成者</th><th>作成日時</th><th>内容</th><th>パス</th><th><span className="sr-only">操作</span></th></tr></thead>
            <tbody>{rowGroups.map((group) => <BlameRows
              key={`${group[0].final_line}:${group[group.length - 1].final_line}:${group[0].commit}`}
              lines={group}
              onCommit={setSelectedHash}
              onSource={(target, trigger) => setOriginalSource({ path, target, trigger })}
              onIntroduction={(target, trigger) => setIntroduction({ target, trigger })}
            />)}</tbody>
          </table>
        </div>}
        {originalSource?.path === path && <BlameOriginalSource path={path} target={originalSource.target} onClose={() => {
          setOriginalSource(null);
          originalSource.trigger.focus({ preventScroll: true });
        }} />}
        {introduction !== null && <BlameIntroduction path={path} target={introduction.target} onClose={() => {
          setIntroduction(null);
          introduction.trigger.focus({ preventScroll: true });
        }} />}
        {selectedHash && <CommitDetailPane key={selectedHash} path={path} hash={selectedHash} visibleCommitHashes={visibleCommitHashes} onSelectHash={setSelectedHash} />}
      </>}
      {state === "idle" && <p className="blame-empty" role="status">対象を入力して行帰属を取得してください。</p>}
    </div>
  </details>;
}
