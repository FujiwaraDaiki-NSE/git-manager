"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import CommitFiles from "./commit-files";
import CopyButton from "./copy-button";
import PatchView from "./patch-view";
import { updateProjectUrl } from "./project-flow.mjs";
import { useRepoStream } from "./repo-stream";
import { treeSizePage } from "./tree-sizes-tools.mjs";
import type { CommitDetail } from "./types";
import {
  bindContainmentCommand,
  buildContainmentCompareUrl,
  buildContainmentCsv,
  buildContainmentJson,
  buildContainmentRefMapping,
  buildContainmentRefMarkdown,
  compareContainmentRefs,
  containmentRefNavigation,
  containmentRefDisplayName,
  containmentRemoteNamespaces,
  containmentRequestQuery,
  containmentSnapshotKey,
  containmentTypeLabel,
  CONTAINMENT_TYPES,
  defaultCommitContainment,
  filterContainmentRefs,
  filterContainmentRemoteRefs,
  groupContainmentRefs,
  isContainmentHash,
  isValidContainmentRevision,
  matchContainmentCheckouts,
  sortContainmentRefs,
} from "./commit-containment-tools.mjs";
import "./commit-containment.css";

type ContainmentType = "local" | "remote" | "tag";
type ContainmentRef = {
  ref: string;
  object_hash: string;
  peeled_commit: string;
  type: ContainmentType;
};
type ContainmentInventory = {
  revision: string;
  pinned_hash: string;
  refs: ContainmentRef[];
  observed_at: number;
  truncated: boolean;
  record_limit: number;
  byte_limit: number;
  ref_type: FilterType;
  command?: string;
};
type LoadState = "idle" | "loading" | "ready" | "error";

type FilterType = "all" | ContainmentType;
type RefOrder = "git" | "name" | "type";
const PAGE_SIZE = 50;
const SCOPE_LABELS: Record<FilterType, string> = {
  all: "すべての参照を取得",
  local: "ローカルブランチを対象に取得",
  remote: "リモート追跡ブランチを対象に取得",
  tag: "タグを対象に取得",
};

function isValidRef(value: unknown): value is ContainmentRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Partial<ContainmentRef>;
  return typeof item.ref === "string"
    && isContainmentHash(item.object_hash)
    && isContainmentHash(item.peeled_commit)
    && (item.type === "local" || item.type === "remote" || item.type === "tag");
}

function normalizeInventory(value: unknown): ContainmentInventory | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item = value as Partial<ContainmentInventory>;
  if (typeof item.revision !== "string" || typeof item.pinned_hash !== "string" || !isContainmentHash(item.pinned_hash)) return null;
  if (!Array.isArray(item.refs) || !item.refs.every(isValidRef)) return null;
  if (typeof item.observed_at !== "number" || !Number.isFinite(item.observed_at)) return null;
  if (typeof item.truncated !== "boolean") return null;
  if (typeof item.record_limit !== "number" || !Number.isInteger(item.record_limit) || item.record_limit < 1) return null;
  if (typeof item.byte_limit !== "number" || !Number.isInteger(item.byte_limit) || item.byte_limit < 1) return null;
  if (typeof item.ref_type !== "string" || !CONTAINMENT_TYPES.includes(item.ref_type)) return null;
  if (item.command !== undefined && (typeof item.command !== "string" || !item.command.startsWith("git for-each-ref "))) return null;
  return item as ContainmentInventory;
}

async function responseError(response: Response) {
  try {
    const body = await response.json() as { detail?: unknown };
    if (typeof body.detail === "string" && body.detail.length > 0) return body.detail;
  } catch {
    // Keep a stable message when a proxy returns non-JSON text.
  }
  if (response.status === 422) return "HEAD、完全なコミットハッシュ、またはGit refを明示してください。";
  if (response.status >= 500) return "Gitの状態を確認できませんでした。リポジトリを確認して再試行してください。";
  return `HTTP ${response.status}`;
}

async function fetchContainment(path: string, revision: string, refType: FilterType, signal: AbortSignal) {
  const response = await fetch(`/api/repo/containment?${containmentRequestQuery(path, revision, refType)}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok) throw new Error(await responseError(response));
  const inventory = normalizeInventory(await response.json());
  if (inventory === null) throw new Error("参照一覧の形式が不正です。");
  if (inventory.revision !== revision) throw new Error("取得結果のrevisionが入力値と異なります。");
  if (inventory.ref_type !== refType) throw new Error("取得結果の参照の種類が入力値と異なります。");
  return inventory;
}

function exactDate(value: number) {
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? "観測日時未取得" : date.toLocaleString("ja-JP");
}

function dateTimeValue(value: number) {
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function shortHash(value: string) {
  return value.slice(0, 12);
}

function downloadFile(content: string, name: string, mime: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function CheckoutLinks({ paths }: { paths: string[] }) {
  return paths.map((path) => (
    <Link
      key={path}
      className="table-action commit-containment-checkout-link"
      href={updateProjectUrl(window.location.href, { gitPath: path, gitTab: "status" })}
      prefetch={false}
      scroll={false}
    >
      Git 詳細を開く <code>{path}</code>
    </Link>
  ));
}

function ContainmentPager({ label, currentPage, totalPages, rowCount, setPage }: {
  label: string;
  currentPage: number;
  totalPages: number;
  rowCount: number;
  setPage: (page: number) => void;
}) {
  if (totalPages <= 1) return null;
  return (
    <div className="commit-containment-navigation" role="group" aria-label={`${label}のページ操作`}>
      <button className="subtle-button" type="button" aria-label={`${label}の前のページ`} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>前のページ</button>
      <span role="status">{currentPage + 1} / {totalPages}ページ · {rowCount}件</span>
      <button className="subtle-button" type="button" aria-label={`${label}の次のページ`} disabled={currentPage === totalPages - 1} onClick={() => setPage(currentPage + 1)}>次のページ</button>
    </div>
  );
}

function ComparisonGroup({ label, rows, checkouts }: {
  label: string;
  rows: ContainmentRef[][];
  checkouts: Map<ContainmentRef, string[]>;
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const { currentPage, totalPages, rows: pageRows } = treeSizePage(rows, page, PAGE_SIZE);
  if (rows.length === 0) return <p className="commit-containment-empty">{label}（0件）</p>;
  return (
    <details className="commit-containment-comparison-group" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{label}（{rows.length}件）</summary>
      {open && <>
        <ContainmentPager label={label} currentPage={currentPage} totalPages={totalPages} rowCount={rows.length} setPage={setPage} />
        <ul className="commit-containment-comparison-refs">
          {pageRows.map((items) => (
            <li key={items[0].ref}>
              <code>{items[0].ref}</code>
              <CheckoutLinks paths={[...new Set(items.flatMap((item) => checkouts.get(item) ?? []))]} />
            </li>
          ))}
        </ul>
      </>}
    </details>
  );
}

function ContainmentComparison({ path, first, second, checkouts }: {
  path: string;
  first: ContainmentInventory;
  second: ContainmentInventory;
  checkouts: Map<ContainmentRef, string[]>;
}) {
  const groups = useMemo(() => compareContainmentRefs(first, second), [first, second]);
  return (
    <section className="commit-containment-comparison" aria-label="2つのコミットの含有参照">
      <h4>2つのコミットの含有参照</h4>
      {(first.truncated || second.truncated) && <p className="commit-containment-note">件数は取得できた参照の範囲です。</p>}
      <div className="commit-containment-coverage">
        {([["A", first], ["B", second]] as const).map(([label, snapshot]) => (
          <span key={label}>
            {label} <code>{snapshot.pinned_hash}</code>
            {" · "}<time dateTime={dateTimeValue(snapshot.observed_at)}>観測 {exactDate(snapshot.observed_at)}</time>
            {snapshot.truncated && <span className="commit-containment-truncated"> · 取得上限に到達</span>}
            {snapshot.command && <CopyButton
              value={bindContainmentCommand(path, snapshot.command)}
              label={`${label}の含有参照の確認コマンドをコピー`}
            />}
          </span>
        ))}
      </div>
      {typeof window !== "undefined" && <div>
        <a className="table-action" href={buildContainmentCompareUrl(window.location.href, first.pinned_hash, second.pinned_hash)}>AからBのファイル差分</a>
      </div>}
      <ComparisonGroup label="両方を含む" rows={groups.both} checkouts={checkouts} />
      <ComparisonGroup label="A だけを含む" rows={groups.firstOnly} checkouts={checkouts} />
      <ComparisonGroup label="B だけを含む" rows={groups.secondOnly} checkouts={checkouts} />
      {groups.secondUnknown.length > 0 && <ComparisonGroup label="A を含む・B は取得範囲外の可能性あり" rows={groups.secondUnknown} checkouts={checkouts} />}
      {groups.firstUnknown.length > 0 && <ComparisonGroup label="B を含む・A は取得範囲外の可能性あり" rows={groups.firstUnknown} checkouts={checkouts} />}
    </section>
  );
}

function CommitDetailPane({ path, snapshotKey, item }: { path: string; snapshotKey: string; item: ContainmentRef }) {
  const [state, setState] = useState<LoadState>("loading");
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const requestKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const requestKey = `${snapshotKey}\u0000${item.ref}\u0000${item.peeled_commit}\u0000${retry}`;
    requestKeyRef.current = requestKey;
    setState("loading");
    setDetail(null);
    setError(null);
    void fetch(`/api/repo/commit?${new URLSearchParams({ path, hash: item.peeled_commit }).toString()}`, {
      cache: "no-store",
      signal: controller.signal,
    }).then(async (response) => {
      if (!response.ok) throw new Error(await responseError(response));
      return await response.json() as CommitDetail;
    }).then((value) => {
      if (controller.signal.aborted || requestKeyRef.current !== requestKey) return;
      if (!value || !isContainmentHash(value.hash) || value.hash.toLowerCase() !== item.peeled_commit.toLowerCase()) {
        throw new Error("選択した参照の固定コミットと異なる詳細が返されました。");
      }
      setDetail(value);
      setState("ready");
    }).catch((caught: unknown) => {
      if (controller.signal.aborted || requestKeyRef.current !== requestKey) return;
      setError(caught instanceof Error ? caught.message : "コミット詳細を取得できませんでした。");
      setState("error");
    });
    return () => {
      controller.abort();
      if (requestKeyRef.current === requestKey) requestKeyRef.current = null;
    };
  }, [item.peeled_commit, item.ref, path, retry, snapshotKey]);

  const detailTitleId = useId();
  return (
    <section className="commit-containment-detail" aria-labelledby={detailTitleId}>
      <div className="commit-containment-detail-heading">
        <div>
          <h4 id={detailTitleId}>選択した参照の固定先コミット</h4>
          <p><code>{item.ref}</code> · <code>{item.peeled_commit}</code></p>
        </div>
        <CopyButton value={item.peeled_commit} label="固定先コミットIDをコピー" />
      </div>
      {state === "loading" && <p className="commit-containment-state" role="status">コミット詳細を取得中…</p>}
      {state === "error" && (
        <p className="commit-containment-error" role="alert">
          コミット詳細を取得できませんでした。{error && <span>（{error}）</span>}
          <button className="subtle-button" type="button" onClick={() => setRetry((value) => value + 1)}>再取得</button>
        </p>
      )}
      {state === "ready" && detail && (
        <>
          <div className="commit-containment-detail-meta">
            <strong>{detail.subject || "件名未取得"}</strong>
            <span>{detail.author || "author 未取得"}</span>
            <time dateTime={detail.date || undefined}>{detail.date || "日時未取得"}</time>
          </div>
          <CommitFiles key={detail.hash} files={detail.files} downloadName={`${detail.hash}-files.tsv`} />
          <PatchView key={detail.hash} patch={detail.patch} patchComplete={!detail.patch_truncated} />
          {detail.patch_truncated && <p className="commit-containment-note" role="status">差分が大きいため一部を省略しています。</p>}
        </>
      )}
    </section>
  );
}

export type CommitContainmentProps = { path: string; initialRevision: string | null };

export default function CommitContainment({ path, initialRevision }: CommitContainmentProps) {
  const { repos, reposLoading, connected } = useRepoStream();
  const defaults = useMemo(() => defaultCommitContainment({ path, initialRevision }), [path, initialRevision]);
  const [revision, setRevision] = useState(defaults.revision);
  const [comparisonRevision, setComparisonRevision] = useState("");
  const [refType, setRefType] = useState<FilterType>("all");
  const [query, setQuery] = useState(defaults.query);
  const [type, setType] = useState<FilterType>(defaults.type as FilterType);
  const [remote, setRemote] = useState<string | null>(null);
  const [tipOnly, setTipOnly] = useState(false);
  const [checkoutOnly, setCheckoutOnly] = useState(false);
  const checkoutUnavailableId = useId();
  const [order, setOrder] = useState<RefOrder>("git");
  const [grouped, setGrouped] = useState(false);
  const [firstInventory, setFirstInventory] = useState<ContainmentInventory | null>(null);
  const [comparisonInventory, setComparisonInventory] = useState<ContainmentInventory | null>(null);
  const [side, setSide] = useState<"A" | "B">("A");
  const [page, setPage] = useState(0);
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [state, setState] = useState<LoadState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState("");
  const controllerRef = useRef<AbortController | null>(null);
  const requestKeyRef = useRef<string | null>(null);
  const requestSequenceRef = useRef(0);

  useEffect(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    requestKeyRef.current = null;
    requestSequenceRef.current += 1;
    setRevision(defaults.revision);
    setComparisonRevision("");
    setRefType("all");
    setQuery(defaults.query);
    setType(defaults.type as FilterType);
    setRemote(null);
    setTipOnly(false);
    setCheckoutOnly(false);
    setOrder("git");
    setGrouped(false);
    setFirstInventory(null);
    setComparisonInventory(null);
    setSide("A");
    setPage(0);
    setSelectedRef(null);
    setState("idle");
    setError(null);
    setExportStatus("");
  }, [defaults]);

  const inventory = side === "A" ? firstInventory : comparisonInventory;
  const allRefs = useMemo(() => {
    if (firstInventory === null) return [];
    return comparisonInventory === null ? firstInventory.refs : [...firstInventory.refs, ...comparisonInventory.refs];
  }, [comparisonInventory, firstInventory]);
  const checkoutDataAvailable = connected && !reposLoading;
  const checkoutFilterActive = checkoutOnly && checkoutDataAvailable;
  const checkouts = useMemo(() => {
    if (allRefs.length === 0 || !checkoutDataAvailable) return new Map<ContainmentRef, string[]>();
    return matchContainmentCheckouts(repos, path, allRefs);
  }, [allRefs, checkoutDataAvailable, path, repos]);
  const filtered = useMemo(() => {
    if (inventory === null) return [];
    const refs = filterContainmentRefs(inventory.refs, query, type, tipOnly ? inventory.pinned_hash : null) as ContainmentRef[];
    return sortContainmentRefs(filterContainmentRemoteRefs(refs, remote), order);
  }, [inventory, order, query, remote, tipOnly, type]);
  const matchingRefs = useMemo(
    () => checkoutFilterActive ? filtered.filter((item) => checkouts.has(item)) : filtered,
    [checkoutFilterActive, checkouts, filtered],
  );
  const groups = useMemo(() => grouped ? groupContainmentRefs(matchingRefs) : [], [grouped, matchingRefs]);
  const displayed = useMemo(() => grouped ? groups.flatMap((group) => group.refs) : matchingRefs, [grouped, groups, matchingRefs]);
  const { currentPage, totalPages, rows: pageRows } = treeSizePage(displayed, page, PAGE_SIZE);
  const pageGroups = grouped ? groupContainmentRefs(pageRows) : [{ peeled_commit: null, refs: pageRows }];
  const groupCounts = useMemo(() => new Map(groups.map((group) => [group.peeled_commit, group.refs.length])), [groups]);
  const remoteNamespaces = useMemo(() => containmentRemoteNamespaces(allRefs), [allRefs]);
  const selected = useMemo(
    () => selectedRef === null ? null : inventory?.refs.find((item) => item.ref === selectedRef) ?? null,
    [inventory?.refs, selectedRef],
  );
  const snapshotKey = useMemo(
    () => inventory === null ? null : containmentSnapshotKey(path, inventory),
    [inventory, path],
  );
  const navigation = useMemo(() => containmentRefNavigation(displayed, selectedRef), [displayed, selectedRef]);
  const navigateRef = (ref: string) => {
    setSelectedRef(ref);
    setPage(Math.floor(displayed.findIndex((item) => item.ref === ref) / PAGE_SIZE));
  };
  const mappingJson = useMemo(() => buildContainmentRefMapping(displayed), [displayed]);
  const selectedMarkdown = useMemo(
    () => selected === null || inventory === null ? null : buildContainmentRefMarkdown(path, selected, inventory),
    [inventory, path, selected],
  );

  const invalidate = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    requestKeyRef.current = null;
    requestSequenceRef.current += 1;
  }, []);

  const clearResults = useCallback(() => {
    invalidate();
    setFirstInventory(null);
    setComparisonInventory(null);
    setSide("A");
    setPage(0);
    setSelectedRef(null);
    setState("idle");
    setError(null);
    setExportStatus("");
  }, [invalidate]);

  const run = useCallback(async () => {
    invalidate();
    const normalized = revision.trim();
    const comparison = comparisonRevision.trim();
    const sequence = requestSequenceRef.current;
    if (!isValidContainmentRevision(normalized) || (comparison !== "" && !isValidContainmentRevision(comparison))) {
      setFirstInventory(null);
      setComparisonInventory(null);
      setSelectedRef(null);
      setError("HEAD、完全なコミットハッシュ、またはGit refを明示的に指定してください。式やオプションは指定できません。");
      setState("error");
      return;
    }
    const requestKey = JSON.stringify([path, normalized, comparison, refType, sequence]);
    requestKeyRef.current = requestKey;
    const controller = new AbortController();
    controllerRef.current = controller;
    setState("loading");
    setError(null);
    setFirstInventory(null);
    setComparisonInventory(null);
    setPage(0);
    setSelectedRef(null);
    setExportStatus("");
    try {
      const [first, second] = await Promise.all([
        fetchContainment(path, normalized, refType, controller.signal),
        comparison === "" ? null : fetchContainment(path, comparison, refType, controller.signal),
      ]);
      if (controller.signal.aborted || requestKeyRef.current !== requestKey) return;
      const namespaces = containmentRemoteNamespaces(second === null ? first.refs : [...first.refs, ...second.refs]);
      setRemote((current) => current !== null && !namespaces.includes(current) ? null : current);
      setFirstInventory(first);
      setComparisonInventory(second);
      setState("ready");
    } catch (caught: unknown) {
      if (controller.signal.aborted || requestKeyRef.current !== requestKey) return;
      setError(caught instanceof Error ? caught.message : "参照一覧を取得できませんでした。");
      setState("error");
      controller.abort();
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }, [comparisonRevision, invalidate, path, refType, revision]);

  useEffect(() => () => {
    controllerRef.current?.abort();
  }, []);

  const exportCsv = useCallback(() => {
    if (inventory === null || displayed.length === 0) return;
    try {
      downloadFile(buildContainmentCsv(displayed, inventory), "gitdash-commit-containment.csv", "text/csv;charset=utf-8");
      setExportStatus(`${displayed.length}件の一致する参照のCSV保存を開始しました。`);
    } catch {
      setExportStatus("CSVを保存できませんでした。");
    }
  }, [displayed, inventory]);

  const exportJson = useCallback(() => {
    if (inventory === null || displayed.length === 0) return;
    try {
      const content = buildContainmentJson(displayed, inventory, { path, query, type, remote, tipOnly, checkoutOnly: checkoutFilterActive, order, grouped });
      downloadFile(content, "gitdash-commit-containment.json", "application/json;charset=utf-8");
      setExportStatus(`${displayed.length}件の一致する参照と調査条件のJSON保存を開始しました。`);
    } catch {
      setExportStatus("JSONを保存できませんでした。");
    }
  }, [checkoutFilterActive, displayed, grouped, inventory, order, path, query, remote, tipOnly, type]);

  const retry = useCallback(() => {
    if (state === "loading") return;
    void run();
  }, [run, state]);

  const comparing = comparisonRevision.trim() !== "";
  const invalidComparison = comparing && !isValidContainmentRevision(comparisonRevision.trim());
  const canRun = isValidContainmentRevision(revision.trim()) && !invalidComparison && state !== "loading";
  const compareHref = (item: ContainmentRef) => {
    if (typeof window === "undefined" || inventory === null) return null;
    try {
      return buildContainmentCompareUrl(window.location.href, inventory.pinned_hash, item.peeled_commit);
    } catch {
      return null;
    }
  };

  return (
    <details className="commit-containment">
      <summary>コミットを含む参照を調べる</summary>
      <div className="commit-containment-body">
        <div className="commit-containment-heading">
          <div>
            <h3>指定したコミットを含む参照を読み取り専用で確認</h3>
            <p>HEAD、完全なコミットハッシュ、またはGit refを明示して調査します。自動fetchや参照の更新は行いません。</p>
          </div>
          {inventory?.truncated && <span className="commit-containment-truncated" role="status">参照が上限に達したため、一覧の一部だけを表示しています。</span>}
        </div>

        <div className="commit-containment-run" role="group" aria-label="コミット含有参照の取得対象">
          <label>
            <span>調べるコミット A（必須）</span>
            <input
              type="text"
              value={revision}
              onChange={(event) => { setRevision(event.target.value); clearResults(); }}
              placeholder="HEAD または完全なコミットハッシュ"
              aria-label="コミット含有参照を調べるrevision"
              aria-invalid={revision !== "" && !isValidContainmentRevision(revision.trim())}
              autoComplete="off"
            />
          </label>
          <label>
            <span>比較するコミット B（任意）</span>
            <input
              className="commit-containment-comparison-input"
              type="text"
              value={comparisonRevision}
              onChange={(event) => { setComparisonRevision(event.target.value); clearResults(); }}
              placeholder="HEAD または完全なコミットハッシュ"
              aria-invalid={invalidComparison}
              autoComplete="off"
            />
          </label>
          <label className="commit-containment-scope">
            <span>取得対象の種類</span>
            <select value={refType} onChange={(event) => { setRefType(event.target.value as FilterType); clearResults(); }}>
              {CONTAINMENT_TYPES.map((item) => <option key={item} value={item}>{SCOPE_LABELS[item as FilterType]}</option>)}
            </select>
          </label>
          <button type="button" className="commit-containment-run-button" onClick={() => void run()} disabled={!canRun}>
            {state === "loading" ? "取得中…" : comparing ? "2つのコミットを比較" : "このコミットを調査"}
          </button>
        </div>

        {state === "idle" && inventory === null && <p className="commit-containment-empty" role="status">「{comparing ? "2つのコミットを比較" : "このコミットを調査"}」を押すと、指定したコミットを履歴に含むブランチやタグを取得します。</p>}
        {state === "loading" && <p className="commit-containment-state" role="status">含有する参照を読み込んでいます…</p>}
        {error && <p className="commit-containment-error" role="alert">{error}<button className="subtle-button" type="button" onClick={retry} disabled={!canRun}>再試行</button></p>}

        {inventory && (
          <>
            {firstInventory && comparisonInventory && <>
              <ContainmentComparison path={path} first={firstInventory} second={comparisonInventory} checkouts={checkouts} />
              <div className="commit-containment-navigation" role="group" aria-label="詳しく調べるコミットの参照一覧">
                {(["A", "B"] as const).map((item) => (
                  <button className="subtle-button" key={item} type="button" aria-pressed={side === item} onClick={() => {
                    if (item === side) return;
                    setSide(item);
                    setSelectedRef(null);
                    setPage(0);
                    setExportStatus("");
                  }}>コミット {item} の参照一覧</button>
                ))}
              </div>
            </>}
            <div className="commit-containment-tools">
              <label className="commit-containment-search"><span>取得済み参照を検索</span><input type="search" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} placeholder="ref名・表示名" aria-label="取得済み参照を検索" /></label>
              <label><span>参照の種類</span><select aria-label="参照の種類で絞り込み" value={type} onChange={(event) => { setType(event.target.value as FilterType); setPage(0); }}>{CONTAINMENT_TYPES.map((item) => <option key={item} value={item}>{containmentTypeLabel(item)}</option>)}</select></label>
              <label><span>remote名前空間</span><select aria-label="remote名前空間で絞り込み" value={remote === null ? "" : remote} onChange={(event) => { setRemote(event.target.value === "" ? null : event.target.value); setPage(0); }}><option value="">絞り込まない</option>{remoteNamespaces.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
              <label><span>参照の並び順</span><select aria-label="参照の並び順" value={order} onChange={(event) => { setOrder(event.target.value as RefOrder); setPage(0); }}><option value="git">Gitの順序</option><option value="name">参照名順</option><option value="type">種類・参照名順</option></select></label>
              <label className="commit-containment-group-toggle"><input type="checkbox" checked={grouped} onChange={(event) => { setGrouped(event.target.checked); setPage(0); }} />同じ固定先コミットでまとめる</label>
              <label className="commit-containment-group-toggle"><input type="checkbox" checked={tipOnly} onChange={(event) => { setTipOnly(event.target.checked); setPage(0); setExportStatus(""); }} />先端一致のみ</label>
              <label className="commit-containment-group-toggle"><input type="checkbox" checked={checkoutOnly} disabled={!checkoutDataAvailable} aria-describedby={checkoutDataAvailable ? undefined : checkoutUnavailableId} onChange={(event) => { setCheckoutOnly(event.target.checked); setPage(0); setExportStatus(""); }} />今開けるworktreeがある参照のみ</label>
              {!checkoutDataAvailable && <span id={checkoutUnavailableId} role="status">worktree情報を取得できていないため、この条件では絞り込めません。</span>}
              <button className="subtle-button" type="button" onClick={() => { setQuery(""); setType("all"); setRemote(null); setTipOnly(false); setCheckoutOnly(false); setPage(0); setExportStatus(""); }} disabled={!query && type === "all" && remote === null && !tipOnly && !checkoutOnly}>条件をリセット</button>
              <button className="subtle-button" type="button" onClick={exportCsv} disabled={matchingRefs.length === 0}>一致する参照をCSV保存</button>
              <button className="subtle-button" type="button" onClick={exportJson} disabled={matchingRefs.length === 0}>一致する参照と調査条件をJSON保存</button>
              <button className="subtle-button" type="button" onClick={() => void run()} disabled={!canRun}>一覧を更新</button>
              {inventory.command && <CopyButton value={bindContainmentCommand(path, inventory.command)} label="含有参照の確認コマンドをコピー" />}
            </div>
            <div className="commit-containment-coverage" role="status">
              <span>{matchingRefs.length} / {inventory.refs.length} 件</span>
              <span>取得対象 {containmentTypeLabel(inventory.ref_type)}</span>
              {grouped && <span>固定先コミット {groups.length} 件</span>}
              <span>固定コミット <code>{inventory.pinned_hash}</code></span>
              <time dateTime={dateTimeValue(inventory.observed_at)}>観測 {exactDate(inventory.observed_at)}</time>
              {exportStatus && <span>{exportStatus}</span>}
            </div>
            {matchingRefs.length > 0 && <details className="commit-containment-export-preview">
              <summary>表示中のrefと完全コミットIDの対応（JSON）</summary>
              <CopyButton value={mappingJson} label="表示中のrefとコミット対応をJSONコピー" />
              <pre tabIndex={0}>{mappingJson}</pre>
            </details>}
            {(matchingRefs.length > 0 || selected !== null) && <div className="commit-containment-navigation" role="group" aria-label="表示中の参照を移動">
              <button className="subtle-button" type="button" disabled={navigation.previous === null} onClick={() => { if (navigation.previous !== null) navigateRef(navigation.previous); }}>前の参照</button>
              <span role="status">{navigation.position !== null ? `${navigation.position} / ${navigation.total} 件目` : selected !== null ? "選択中の参照は現在の絞り込みに含まれていません。" : "参照を選択してコミットを表示できます。"}</span>
              <button className="subtle-button" type="button" disabled={navigation.next === null} onClick={() => { if (navigation.next !== null) navigateRef(navigation.next); }}>次の参照</button>
              {navigation.position === null && navigation.first !== null && <button className="subtle-button" type="button" onClick={() => { if (navigation.first !== null) navigateRef(navigation.first); }}>一覧の先頭の参照を表示</button>}
            </div>}
            {inventory.refs.length === 0 ? (
              <p className="commit-containment-empty" role="status">{inventory.truncated ? "取得範囲内でこのコミットを含む参照は見つかりませんでした。" : "取得対象に、このコミットを含む参照はありません。"}</p>
            ) : matchingRefs.length === 0 ? (
              <p className="commit-containment-empty" role="status">取得済みの参照に一致するものはありません。</p>
            ) : <>
              <ContainmentPager label={comparisonInventory === null ? "含有参照一覧" : `コミット ${side} の参照一覧`} currentPage={currentPage} totalPages={totalPages} rowCount={displayed.length} setPage={setPage} />
              <div className="commit-containment-table-wrap" role="region" aria-label="コミットを含む参照一覧" tabIndex={0}>
                <table className="commit-containment-table">
                  <thead><tr><th scope="col">種類</th><th scope="col">参照</th><th scope="col">ref object</th><th scope="col">固定先コミット</th><th scope="col"><span className="sr-only">操作</span></th></tr></thead>
                  {pageGroups.map((group) => <tbody key={group.peeled_commit === null ? "refs" : group.peeled_commit}>
                  {group.peeled_commit !== null && <tr className="commit-containment-group-heading"><th scope="rowgroup" colSpan={5}><span>固定先コミット <code>{group.peeled_commit}</code></span><span>{groupCounts.get(group.peeled_commit)} 参照</span></th></tr>}
                  {group.refs.map((item) => {
                    const selectedRow = item.ref === selectedRef;
                    const href = compareHref(item);
                    return <tr key={`${snapshotKey}:${item.ref}:${item.object_hash}`} data-testid="commit-containment-row" data-ref={item.ref} className={selectedRow ? "is-selected" : undefined}>
                      <td><span className={`commit-containment-type commit-containment-type-${item.type}`}>{containmentTypeLabel(item.type)}</span></td>
                      <td className="commit-containment-ref"><strong>{containmentRefDisplayName(item.ref)}</strong><code>{item.ref}</code></td>
                      <td className="commit-containment-hash"><code title={item.object_hash}>{shortHash(item.object_hash)}</code><CopyButton value={item.object_hash} label="ref object hashをコピー" /></td>
                      <td className="commit-containment-hash"><code title={item.peeled_commit}>{shortHash(item.peeled_commit)}</code><CopyButton value={item.peeled_commit} label="固定先コミットIDをコピー" /></td>
                      <td className="commit-containment-actions"><button className="table-action" type="button" onClick={() => setSelectedRef(selectedRow ? null : item.ref)}>{selectedRow ? "表示中" : "コミットを表示"}</button>{href && <a className="table-action" href={href}>比較条件を入力</a>}<CheckoutLinks paths={checkouts.get(item) ?? []} /></td>
                    </tr>;
                  })}</tbody>)}
                </table>
              </div>
            </>}
            {selected && selectedMarkdown !== null && <details className="commit-containment-export-preview">
              <summary>選択した参照のMarkdownレポート</summary>
              <CopyButton value={selectedMarkdown} label="選択した参照のMarkdownをコピー" />
              <pre tabIndex={0}>{selectedMarkdown}</pre>
            </details>}
            {selected && snapshotKey && <CommitDetailPane key={`${snapshotKey}:${selected.ref}:${selected.peeled_commit}`} path={path} snapshotKey={snapshotKey} item={selected} />}
          </>
        )}
      </div>
    </details>
  );
}
