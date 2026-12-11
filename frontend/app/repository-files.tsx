"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  REPOSITORY_FILES_MAX_BLOB_BYTES,
  REPOSITORY_FILES_MAX_PREVIEW_BYTES,
  buildRepositoryFileHistoryHref,
  buildRepositoryFileHref,
  filterRepositoryFileEntries,
  findRepositorySymlinkTarget,
  readRepositoryFileLink,
  repositoryBase64ToBytes,
  repositoryFileName,
  repositoryFileQuery,
  repositoryFilesQuery,
  repositoryInventoryEmptyMessage,
  repositoryImagePreviewSrc,
} from "./repository-files-tools.mjs";
import BlameExplorer, { type BlameTarget } from "./blame-explorer";
import CopyButton from "./copy-button";
import RepositoryTextView from "./repository-text-view";
import { organizeInventory, inventoryPathList, inventoryCsv, adjacentInventoryFiles } from "./repository-inventory-tools.mjs";
import "./repository-files.css";

type RepositoryFileEntry = {
  path: string;
  mode: string;
  type: string;
  hash: string | null;
};

type RepositoryFilesInventory = {
  revision: string;
  pinned_hash: string;
  entries: RepositoryFileEntry[];
  truncated: boolean;
  limit: number;
};

type RepositoryFilePayload = {
  revision: string;
  pinned_hash: string;
  path: string;
  hash: string;
  mode: string;
  type: string;
  kind: "blob" | "symlink" | "gitlink";
  size: number | null;
  binary: boolean;
  text: string | null;
  content_base64: string;
  truncated: boolean;
  downloadable: boolean;
  download_limit: number;
};

type LoadState = "idle" | "loading" | "ready" | "error";
type LineRange = { start: number; end: number };

const FILES_PAGE_SIZE = 50;

const fileKindLabels = {
  all: "すべて",
  directory: "ディレクトリ",
  file: "通常ファイル",
  executable: "実行可能",
  symlink: "symlink",
  gitlink: "gitlink",
};

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isInventory(value: unknown): value is RepositoryFilesInventory {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<RepositoryFilesInventory>;
  return isString(item.revision)
    && isString(item.pinned_hash)
    && Array.isArray(item.entries)
    && typeof item.truncated === "boolean"
    && Number.isInteger(item.limit)
    && item.entries.every((entry) => entry && typeof entry === "object" && isString(entry.path) && isString(entry.mode) && isString(entry.type) && (entry.hash === null || isString(entry.hash)));
}

function isFilePayload(value: unknown): value is RepositoryFilePayload {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<RepositoryFilePayload>;
  return isString(item.revision)
    && isString(item.pinned_hash)
    && isString(item.path)
    && isString(item.hash)
    && isString(item.mode)
    && isString(item.type)
    && (item.kind === "blob" || item.kind === "symlink" || item.kind === "gitlink")
    && (item.kind === "gitlink" ? item.size === null : Number.isInteger(item.size))
    && typeof item.binary === "boolean"
    && (item.text === null || isString(item.text))
    && isString(item.content_base64)
    && typeof item.truncated === "boolean"
    && typeof item.downloadable === "boolean"
    && Number.isInteger(item.download_limit);
}

async function responseError(response: Response) {
  try {
    const body = await response.json() as { detail?: unknown };
    if (typeof body.detail === "string" && body.detail) return body.detail;
  } catch {
    // The status remains useful when a proxy responds with non-JSON text.
  }
  return `HTTP ${response.status}`;
}

function shortHash(value: string) {
  return value.slice(0, 12);
}

function formatBytes(value: number) {
  if (!Number.isFinite(value) || value < 0) return "サイズ未取得";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
}

function entryKind(entry: RepositoryFileEntry) {
  if (entry.type === "tree") return "ディレクトリ";
  if (entry.type === "commit" || entry.mode === "160000") return "gitlink";
  if (entry.mode === "120000") return "symlink";
  if (entry.type === "blob" && entry.mode === "100755") return "blob · 実行可能";
  return entry.type;
}

function directoryLabel(directory: string) {
  return directory || "ルート";
}

function breadcrumbParts(directory: string) {
  if (!directory) return [];
  return directory.split("/").map((name, index, parts) => ({ name, path: parts.slice(0, index + 1).join("/") }));
}

function fullHash(value: string) {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value);
}

export default function RepositoryFiles({ path, remote }: { path: string; remote: string | null }) {
  const [revision, setRevision] = useState("");
  const [directory, setDirectory] = useState("");
  const [directoryRevision, setDirectoryRevision] = useState("");
  const [query, setQuery] = useState("");
  const [withinDirectory, setWithinDirectory] = useState(false);
  const [kind, setKind] = useState<keyof typeof fileKindLabels>("all");
  const [order, setOrder] = useState("path");
  const [page, setPage] = useState(0);
  const [exportStatus, setExportStatus] = useState<{ entries: RepositoryFileEntry[]; message: string } | null>(null);
  const [inventory, setInventory] = useState<RepositoryFilesInventory | null>(null);
  const [inventoryState, setInventoryState] = useState<LoadState>("idle");
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [file, setFile] = useState<RepositoryFilePayload | null>(null);
  const [fileLinkRange, setFileLinkRange] = useState<LineRange | null>(null);
  const [imageAtActualSize, setImageAtActualSize] = useState(false);
  const [failedImageHashes, setFailedImageHashes] = useState<Set<string>>(() => new Set());
  const [fileState, setFileState] = useState<LoadState>("idle");
  const [fileError, setFileError] = useState<string | null>(null);
  const [downloadStatus, setDownloadStatus] = useState("");
  const [open, setOpen] = useState(false);
  const [blameTarget, setBlameTarget] = useState<BlameTarget | null>(null);
  const inventoryControllerRef = useRef<AbortController | null>(null);
  const fileControllerRef = useRef<AbortController | null>(null);
  const scrollToFileLinkRef = useRef(false);
  const fileLink = readRepositoryFileLink(useSearchParams());
  const linkedRevision = fileLink && "revision" in fileLink ? fileLink.revision : null;
  const linkedFile = fileLink && "file" in fileLink ? fileLink.file : null;
  const linkedRangeStart = fileLink && "range" in fileLink && fileLink.range !== null ? fileLink.range.start : null;
  const linkedRangeEnd = fileLink && "range" in fileLink && fileLink.range !== null ? fileLink.range.end : null;
  const linkError = fileLink && "error" in fileLink ? fileLink.error
    : fileLink && fileLink.path !== path ? "URLのプロジェクトが表示中のプロジェクトと一致しません。" : null;

  const clearInventory = useCallback((directoryPath: string) => {
    inventoryControllerRef.current?.abort();
    fileControllerRef.current?.abort();
    inventoryControllerRef.current = null;
    fileControllerRef.current = null;
    scrollToFileLinkRef.current = false;
    setInventory(null);
    setInventoryState("idle");
    setInventoryError(null);
    setDirectory(directoryPath);
    setDirectoryRevision("");
    setQuery("");
    setPage(0);
    setExportStatus(null);
    setSelectedFile(null);
    setFile(null);
    setFileState("idle");
    setFileError(null);
    setDownloadStatus("");
  }, []);

  const matchingEntries = useMemo<RepositoryFileEntry[]>(() => {
    if (!inventory) return [];
    const searchKind = kind === "all" || kind === "directory" ? kind : "file";
    return filterRepositoryFileEntries(inventory.entries, directory, query, searchKind, withinDirectory);
  }, [directory, inventory, query, kind, withinDirectory]);
  const visibleEntries = useMemo<RepositoryFileEntry[]>(() => organizeInventory(matchingEntries, kind, order), [matchingEntries, kind, order]);
  const adjacent = useMemo(() => adjacentInventoryFiles(visibleEntries, selectedFile), [visibleEntries, selectedFile]);
  const pathList = useMemo(() => inventoryPathList(visibleEntries), [visibleEntries]);
  const pageStart = page * FILES_PAGE_SIZE;
  const pageEnd = Math.min(pageStart + FILES_PAGE_SIZE, visibleEntries.length);

  const breadcrumbs = useMemo(() => breadcrumbParts(directory), [directory]);
  const searching = query.trim() !== "";
  const directoryScopeLabel = `${directoryLabel(directory)} 配下`;
  const emptyKindLabel = kind === "all" || matchingEntries.length === 0 ? null : fileKindLabels[kind];

  const loadInventory = useCallback((targetRevision: string, directoryPath: string) => {
    clearInventory(directoryPath);
    setRevision(targetRevision);
    const controller = new AbortController();
    inventoryControllerRef.current = controller;
    setInventoryState("loading");
    setOpen(true);
    const params = repositoryFilesQuery(path, targetRevision, "", "");
    void fetch(`/api/repo/files?${params}`, { cache: "no-store", signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      const value: unknown = await response.json();
      if (!isInventory(value)) throw new Error("ファイル一覧の応答形式が不正です。");
      return value;
    }).then((value) => {
      if (controller.signal.aborted) return;
      setInventory(value);
      setInventoryState("ready");
    }).catch((caught: unknown) => {
      if (controller.signal.aborted) return;
      setInventoryError(caught instanceof Error ? caught.message : "ファイル一覧を取得できませんでした。");
      setInventoryState("error");
    }).finally(() => {
      if (inventoryControllerRef.current === controller) inventoryControllerRef.current = null;
    });
  }, [clearInventory, path]);

  const showDirectory = (directoryPath: string) => {
    setDirectory(directoryPath);
    setQuery("");
    setPage(0);
  };

  const openDirectory = (directoryPath: string) => {
    fileControllerRef.current?.abort();
    fileControllerRef.current = null;
    scrollToFileLinkRef.current = false;
    showDirectory(directoryPath);
    setSelectedFile(null);
    setFile(null);
    setFileState("idle");
    setFileError(null);
  };

  const loadFileAtRevision = useCallback((pinnedRevision: string, filePath: string, range: LineRange | null) => {
    fileControllerRef.current?.abort();
    scrollToFileLinkRef.current = false;
    const controller = new AbortController();
    fileControllerRef.current = controller;
    setSelectedFile(filePath);
    setFileState("loading");
    setFileError(null);
    setFile(null);
    setFileLinkRange(range);
    setImageAtActualSize(false);
    setDownloadStatus("");
    const params = repositoryFileQuery(path, pinnedRevision, filePath);
    void fetch(`/api/repo/file?${params}`, { cache: "no-store", signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      const value: unknown = await response.json();
      if (!isFilePayload(value)) throw new Error("ファイル内容の応答形式が不正です。");
      return value;
    }).then((value) => {
      if (controller.signal.aborted) return;
      setFile(value);
      setFileState("ready");
    }).catch((caught: unknown) => {
      if (controller.signal.aborted) return;
      setFileError(caught instanceof Error ? caught.message : "ファイルを取得できませんでした。");
      setFileState("error");
    }).finally(() => {
      if (fileControllerRef.current === controller) fileControllerRef.current = null;
    });
  }, [path]);

  useEffect(() => {
    if (linkError === null && linkedRevision !== null && linkedFile !== null) {
      loadInventory(linkedRevision, linkedFile.substring(0, linkedFile.lastIndexOf("/")));
      const range = linkedRangeStart !== null && linkedRangeEnd !== null
        ? { start: linkedRangeStart, end: linkedRangeEnd } : null;
      loadFileAtRevision(linkedRevision, linkedFile, range);
      scrollToFileLinkRef.current = true;
    } else {
      clearInventory("");
      setRevision("");
      if (linkError !== null) setOpen(true);
    }
    return () => {
      inventoryControllerRef.current?.abort();
      fileControllerRef.current?.abort();
    };
  }, [clearInventory, linkError, linkedFile, linkedRangeEnd, linkedRangeStart, linkedRevision, loadFileAtRevision, loadInventory]);

  useEffect(() => {
    if (scrollToFileLinkRef.current && inventoryState !== "loading" && (fileState === "ready" || fileState === "error")) {
      scrollToFileLinkRef.current = false;
      document.getElementById(fileState === "ready" ? "repository-files-viewer" : "repository-files-file-error")?.scrollIntoView();
    }
  }, [fileState, inventoryState]);

  const loadFile = (entry: RepositoryFileEntry) => {
    if (entry.type === "tree") {
      openDirectory(entry.path);
    } else if (inventory) {
      loadFileAtRevision(inventory.pinned_hash, entry.path, null);
    }
  };

  const exportInventory = () => {
    if (!inventory || !visibleEntries.length) return;
    try {
      const url = URL.createObjectURL(new Blob(["\uFEFF", inventoryCsv(visibleEntries, inventory.pinned_hash)], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "gitdash-revision-files.csv";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportStatus({ entries: visibleEntries, message: `${visibleEntries.length}件のCSV保存を開始しました。` });
    } catch {
      setExportStatus({ entries: visibleEntries, message: "CSVの保存を開始できませんでした。" });
    }
  };

  const download = () => {
    if (!file || file.downloadable !== true || file.truncated || file.size === null || file.size > REPOSITORY_FILES_MAX_BLOB_BYTES) return;
    try {
      const bytes = repositoryBase64ToBytes(file.content_base64);
      // A partial or malformed response must never be offered as a complete
      // download, even if a server accidentally marks it downloadable.
      if (bytes.byteLength !== file.size) {
        setDownloadStatus("完全なblobを取得できないため保存できません。");
        return;
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = repositoryFileName(file.path);
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownloadStatus("完全なblobを保存しました。");
    } catch {
      setDownloadStatus("blobを保存できませんでした。");
    }
  };

  let historyHref: string | null = null;
  if (typeof window !== "undefined" && file && fullHash(file.pinned_hash) && file.kind !== "gitlink") {
    try {
      historyHref = buildRepositoryFileHistoryHref(window.location.href, path, file.pinned_hash, file.path, true);
    } catch {
      historyHref = null;
    }
  }
  const fileHref = typeof window !== "undefined" && file && fullHash(file.pinned_hash)
    ? buildRepositoryFileHref(window.location.origin, path, file.pinned_hash, file.path)
    : null;
  const directoryMissing = inventory && directory !== "" && !inventory.entries.some(
    (entry) => (entry.path === directory && entry.type === "tree") || entry.path.startsWith(`${directory}/`),
  );
  const binaryPreview = file?.binary && file.content_base64 ? file.content_base64.slice(0, Math.floor(REPOSITORY_FILES_MAX_PREVIEW_BYTES / 3) * 4) : "";
  const canDownload = file?.downloadable === true && file.truncated === false && file.size !== null && file.size <= REPOSITORY_FILES_MAX_BLOB_BYTES;
  const imageSrc = useMemo(() => file?.binary ? repositoryImagePreviewSrc(file) : null, [file]);
  const symlinkTarget: RepositoryFileEntry | null = file?.kind === "symlink" && file.text !== null && !file.truncated && inventory?.pinned_hash === file.pinned_hash
    ? findRepositorySymlinkTarget(inventory.entries, file.path, file.text)
    : null;

  return (<>
    <details className="repository-files" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary id="repository-files-title">版を指定してファイルを調べる <span>固定revision・ディレクトリ・バイナリ保存</span></summary>
      <div className="repository-files-body">
        <div className="repository-files-heading">
          <div>
            <h3>Gitの版に含まれるファイルを確認</h3>
            <p>ブランチ名やHEADを入力すると、その時点のGitオブジェクトだけを読み取ります。作業中のファイルは参照しません。</p>
          </div>
          <code className="repository-files-repo" title={path}>{path}</code>
        </div>

        <div className="repository-files-inputs" role="group" aria-label="revision file browserの対象">
          <label><span>revision（必須）</span><input type="text" value={revision} onChange={(event) => { setRevision(event.target.value); clearInventory(""); }} placeholder="HEAD、ブランチ名、完全ハッシュ" aria-label="revision" /></label>
          <button type="button" className="primary-action" disabled={!revision || inventoryState === "loading"} onClick={() => loadInventory(revision, "")}>{inventoryState === "loading" ? "ファイル一覧を取得中…" : "版のファイルを取得"}</button>
        </div>

        {linkError !== null && <p className="repository-files-error" role="alert">ファイルを開くURLの指定が不正です。{linkError}</p>}
        {inventoryState === "error" && <p className="repository-files-error" role="alert">ファイル一覧を取得できませんでした。{inventoryError && <span>（{inventoryError}）</span>}</p>}
        {inventoryState === "idle" && linkError === null && <p className="repository-files-empty" role="status">revisionを指定してファイル一覧を取得してください。</p>}

        {inventoryState !== "idle" && (
          <form className="repository-files-inputs" aria-label="ディレクトリの版を変更" onSubmit={(event) => {
            event.preventDefault();
            if (directoryRevision.trim() && inventoryState !== "loading") loadInventory(directoryRevision, directory);
          }}>
            <label><span>{directoryLabel(directory)} を開く別の版</span><input type="text" value={directoryRevision} onChange={(event) => setDirectoryRevision(event.target.value)} placeholder="ブランチ名、コミットSHA" disabled={inventoryState === "loading"} /></label>
            <button type="submit" className="subtle-button" disabled={!directoryRevision.trim() || inventoryState === "loading"}>このディレクトリを別の版で開く</button>
          </form>
        )}

        {inventory && (
          <section className="repository-files-inventory" aria-labelledby="repository-files-inventory-title">
            <div className="repository-files-inventory-heading">
              <div><h4 id="repository-files-inventory-title">取得済みのファイル一覧</h4><p><code>{shortHash(inventory.pinned_hash)}</code> に固定 · {inventory.entries.length.toLocaleString()}件</p></div>
              <span className="repository-files-count" role="status">{searching ? (withinDirectory ? `${directoryScopeLabel}を検索` : "取得済み全パスを検索") : `${directoryLabel(directory)}を表示`}</span>
            </div>
            <div className="repository-files-tools" role="group" aria-label="取得済みファイルの検索と移動">
              <label><span>ファイルパス検索</span><input type="search" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} placeholder="取得済みのパスを検索" aria-label="取得済みrevisionのファイルパスを検索" /></label>
              <label><span>検索範囲</span><select value={withinDirectory ? "directory" : "all"} onChange={(event) => { setWithinDirectory(event.target.value === "directory"); setPage(0); }}><option value="all">取得済み全体</option><option value="directory">{directoryScopeLabel}</option></select></label>
              <label><span>ファイル種別</span><select aria-label="版のファイル種別" value={kind} onChange={(event) => { setKind(event.target.value as keyof typeof fileKindLabels); setPage(0); }}>{Object.entries(fileKindLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
              <label><span>並び順</span><select aria-label="版のファイルの並び順" value={order} onChange={(event) => { setOrder(event.target.value); setPage(0); }}><option value="path">パス昇順</option><option value="path-desc">パス降順</option><option value="kind">種別順</option></select></label>
              <div className="repository-files-breadcrumbs" aria-label="ディレクトリ階層"><button type="button" className={directory === "" ? "is-current" : ""} onClick={() => showDirectory("")}>ルート</button>{breadcrumbs.map((crumb) => <span key={crumb.path}><span aria-hidden="true">/</span><button type="button" className={directory === crumb.path ? "is-current" : ""} onClick={() => showDirectory(crumb.path)}>{crumb.name}</button></span>)}</div>
            </div>
            <div className="repository-files-export" role="group" aria-label="表示中の版のファイルを書き出す">
              {visibleEntries.length > 0 && <CopyButton value={pathList} label={`表示パスをコピー（${visibleEntries.length.toLocaleString()}件・JSON文字列・1行1件）`} />}
              <button type="button" className="subtle-button" disabled={!visibleEntries.length} onClick={exportInventory}>表示一覧をCSV保存（{visibleEntries.length.toLocaleString()}件）</button>
              {exportStatus?.entries === visibleEntries && <span role="status">{exportStatus.message}</span>}
            </div>
            {inventory.truncated && <p className="repository-files-truncated" role="status">ファイル一覧は{inventory.limit.toLocaleString()}件で切り詰められています。検索対象も取得済みのパスに限られます。</p>}
            {directoryMissing && (
              <p className="repository-files-error" role="status"><code>{directory}</code> {inventory.truncated
                ? "は取得済みの一覧にありません。"
                : "はこの版にディレクトリとして存在しません。"}</p>
            )}
            {visibleEntries.length === 0 && !directoryMissing && (
              <p className="repository-files-empty" role="status">{repositoryInventoryEmptyMessage(searching, emptyKindLabel, inventory.truncated)}</p>
            )}
            {visibleEntries.length > 0 && (<>
              <div className="repository-files-navigation" role="group" aria-label="ファイル一覧のページ移動">
                <button type="button" className="subtle-button" disabled={page === 0} onClick={() => setPage(page - 1)}>前のページ</button>
                <span role="status">{(pageStart + 1).toLocaleString()}〜{pageEnd.toLocaleString()} / {visibleEntries.length.toLocaleString()}件</span>
                <button type="button" className="subtle-button" disabled={pageEnd === visibleEntries.length} onClick={() => setPage(page + 1)}>次のページ</button>
              </div>
              <div key={page} className="repository-files-table-wrap" role="region" aria-label="revisionのファイル一覧" tabIndex={0}>
                <table className="repository-files-table">
                  <thead><tr><th>種別</th><th>パス</th><th>object</th><th><span className="sr-only">操作</span></th></tr></thead>
                  <tbody>{visibleEntries.slice(pageStart, pageEnd).map((entry) => (
                    <tr key={`${entry.type}:${entry.path}`}>
                      <td><span className={`repository-files-kind repository-files-kind-${entry.type === "tree" ? "tree" : "file"}`}>{entryKind(entry)}</span></td>
                      <td className="repository-files-path"><code title={entry.path}>{entry.path}</code></td>
                      <td>{entry.hash ? <code title={entry.hash}>{shortHash(entry.hash)}</code> : "—"}</td>
                      <td>
                        <div className="repository-files-row-actions">
                          <button type="button" className="table-action" onClick={() => loadFile(entry)}>{entry.type === "tree" ? "開く" : "表示"}</button>
                          {searching && entry.type !== "tree" && (
                            <button type="button" className="table-action" onClick={() => openDirectory(entry.path.substring(0, entry.path.lastIndexOf("/")))}>親ディレクトリを開く</button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </>)}
          </section>
        )}

        {selectedFile !== null && (
          <section id="repository-files-viewer" className="repository-files-viewer" aria-label="ファイルの詳細">
            <div className="repository-files-navigation" role="group" aria-label="前後のファイルへの移動">
              <button type="button" className="subtle-button" aria-disabled={adjacent.previous === null} onClick={() => { if (adjacent.previous) loadFile(adjacent.previous); }}>前のファイル</button>
              <span role="status">{adjacent.index < 0 ? "選択ファイルは現在の一覧外" : `${adjacent.index + 1} / ${adjacent.count} ファイル`}</span>
              <button type="button" className="subtle-button" aria-disabled={adjacent.next === null} onClick={() => { if (adjacent.next) loadFile(adjacent.next); }}>次のファイル</button>
            </div>
            {fileState === "loading" && <p className="repository-files-status" role="status">{selectedFile} を取得中…</p>}
            {fileState === "error" && <p id="repository-files-file-error" className="repository-files-error" role="alert">ファイルを取得できませんでした。{fileError && <span>（{fileError}）</span>}</p>}
            {file && fileState === "ready" && (<>
              <div className="repository-files-viewer-heading">
                <div><h4 id="repository-files-viewer-title">{file.path}</h4><p><span>{entryKind(file)}</span> · Git mode <code>{file.mode}</code> · {file.size === null ? "サイズ対象外" : formatBytes(file.size)} · <code>{file.kind === "gitlink" ? file.hash : shortHash(file.hash)}</code></p></div>
                <div className="repository-files-actions">
                  {fileHref !== null && <CopyButton value={fileHref} label="固定版のファイルURLをコピー" />}
                  {historyHref && <a className="subtle-button" href={historyHref}>ファイル履歴を調べる</a>}
                  <button type="button" className="subtle-button" disabled={!canDownload} onClick={download}>完全なblobを保存</button>
                </div>
              </div>
              {fileLinkRange !== null && (file.binary || file.kind === "gitlink" || file.text === null) && (
                <p className="repository-files-note" role="alert">表示できる本文がないため、URLの行範囲を選択できません。</p>
              )}
              {file.kind === "symlink" && <p className="repository-files-note" role="note">Gitに保存されたリンク文字列{symlinkTarget && <>{" "}<button type="button" className="subtle-button" onClick={() => loadFile(symlinkTarget)}>この版の参照先を開く</button></>}</p>}
              {file.kind === "gitlink" ? (
                <p className="repository-files-note" role="note">gitlinkはサブモジュールの参照です。別リポジトリの内容は読み取りません。</p>
              ) : imageSrc && !failedImageHashes.has(file.hash) ? (
                <>
                  <div className="repository-files-image-controls" role="group" aria-label="画像の表示サイズ">
                    <button type="button" className="subtle-button" aria-pressed={!imageAtActualSize} onClick={() => setImageAtActualSize(false)}>幅に合わせる</button>
                    <button type="button" className="subtle-button" aria-pressed={imageAtActualSize} onClick={() => setImageAtActualSize(true)}>原寸</button>
                  </div>
                  <div
                    className={`repository-files-image-frame${imageAtActualSize ? " is-actual-size" : ""}`}
                    role={imageAtActualSize ? "region" : undefined}
                    aria-label={imageAtActualSize ? "原寸画像のスクロール領域" : undefined}
                    tabIndex={imageAtActualSize ? 0 : undefined}
                  >
                    <img key={file.hash} className="repository-files-image" src={imageSrc} alt={`${file.path} の画像プレビュー`} onError={() => setFailedImageHashes((hashes) => new Set(hashes).add(file.hash))} />
                  </div>
                </>
              ) : file.binary ? (
                <div className="repository-files-binary" role="status"><strong>バイナリblob</strong><p>UTF-8テキストとして表示できないため、保存可能な完全blobかどうかだけを明示します。</p>{binaryPreview && <pre aria-label="バイナリblobのbase64プレビュー">{binaryPreview}</pre>}</div>
              ) : file.text !== null ? (
                <RepositoryTextView
                  key={`${file.pinned_hash}:${file.path}`}
                  text={file.text}
                  truncated={file.truncated}
                  remote={remote}
                  revision={file.pinned_hash}
                  path={file.path}
                  blobSize={file.size}
                  fileHref={fileHref}
                  sharedRange={inventoryState === "loading" ? null : fileLinkRange}
                  onBlameRange={file.kind === "blob" && fullHash(file.pinned_hash)
                    ? ({ start, end }) => setBlameTarget({ revision: file.pinned_hash, file: file.path, start, end })
                    : null}
                />
              ) : (
                <p className="repository-files-empty" role="status">表示できる本文はありません。</p>
              )}
              {file.truncated && <p className="repository-files-truncated" role="status">blobが{formatBytes(file.download_limit)}を超えるため、先頭のプレビューだけを表示しています。完全な保存はできません。</p>}
              {!file.truncated && !canDownload && file.kind !== "gitlink" && <p className="repository-files-note" role="status">このblobはダウンロード対象外です。</p>}
              {downloadStatus && <p className="repository-files-status" role="status" aria-live="polite">{downloadStatus}</p>}
            </>)}
          </section>
        )}
      </div>
    </details>
    <BlameExplorer key={path} path={path} sourceTarget={blameTarget} />
  </>);
}
