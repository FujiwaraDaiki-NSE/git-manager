"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import CommitFiles from "./commit-files";
import CommitContainment from "./commit-containment";
import CopyButton from "./copy-button";
import PatchView from "./patch-view";
import {
  isReflogCommitHash,
  isValidReflogRef,
  reflogCommand,
  reflogCsv,
  reflogDateRangeError,
  reflogHashList,
  reflogRequestQuery,
} from "./reflog-explorer-tools.mjs";
import {
  UNKNOWN_ACTOR_FILTER,
  UNKNOWN_OPERATION_KIND_FILTER,
  adjacentReflogRecords,
  encodeReflogActor,
  filterReflogCheckout,
  filterReflogInvestigation,
  hasUnknownReflogActor,
  hasUnknownReflogOperation,
  latestReflogOperations,
  reflogActors,
  reflogDirectCompareUrl,
  reflogFilteredJson,
  reflogInvestigationMarkdown,
  reflogOperationKind,
  reflogOperationKinds,
  reflogPositionChanges,
  reflogRecordAtTime,
  reflogRecordIdentity,
  reflogRecordRange,
  reflogWorktreeOptions,
  sortReflog,
} from "./reflog-investigation-tools.mjs";
import type { CommitDetail, ProjectWorktree } from "./types";
import "./reflog-explorer.css";

type ReflogRecord = {
  recordId: string;
  hash: string;
  selector: string | null;
  message: string | null;
  action?: string | null;
  actor: string | null;
  date: string | null;
};

type ReflogInventory = {
  ref: string;
  records: ReflogRecord[];
  truncated: boolean;
  available: boolean;
  unavailable_reason: "ref_missing" | "reflog_missing" | null;
  command?: string;
};

const reflogUnavailableMessages = {
  ref_missing: "この参照は存在しません。",
  reflog_missing: "参照はありますが移動履歴は保存されていません。",
};

type LoadState = "idle" | "loading" | "ready" | "error";
type ReflogOrder = "git" | "newest" | "oldest";
type ReflogView = "table" | "cards";

function exactDate(value: string | null) {
  if (!value) return "日時未取得";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "日時未取得" : date.toLocaleString("ja-JP");
}

function shortHash(value: string) {
  return value.slice(0, 10);
}

async function responseError(response: Response) {
  try {
    const body = await response.json() as { detail?: unknown };
    if (typeof body.detail === "string" && body.detail) return body.detail;
  } catch {
    // A proxy may return non-JSON text.  The status remains useful below.
  }
  if (response.status === 404) return "選択した参照またはリポジトリが見つかりません。参照を確認してください。";
  if (response.status === 422) return "HEAD または完全な refs/heads/*・refs/remotes/*・refs/stash を指定してください。";
  return `HTTP ${response.status}`;
}

function messageValue(record: ReflogRecord) {
  return record.message ?? record.action ?? "操作メッセージ未取得";
}

function CommitDetailPane({ path, hash }: { path: string; hash: string }) {
  const [state, setState] = useState<LoadState>("loading");
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState("loading");
    setDetail(null);
    setError(null);
    void fetch(`/api/repo/commit?${new URLSearchParams({ path, hash }).toString()}`, {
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
      setError(caught instanceof Error ? caught.message : "コミット詳細を取得できませんでした。");
      setState("error");
    });
    return () => controller.abort();
  }, [hash, path, retry]);

  return (
    <section className="reflog-explorer-commit" aria-labelledby="reflog-explorer-commit-title">
      <div className="reflog-explorer-commit-heading">
        <div>
          <h4 id="reflog-explorer-commit-title">移動後のコミット詳細</h4>
          <code>{hash}</code>
        </div>
        <CopyButton value={hash} label="コミットIDをコピー" />
      </div>
      {state === "loading" && <p className="reflog-explorer-state" role="status">コミット詳細を取得中…</p>}
      {state === "error" && (
        <p className="reflog-explorer-error" role="alert">
          コミット詳細を取得できませんでした。{error && <span>（{error}）</span>}
          <button className="subtle-button" type="button" onClick={() => setRetry((value) => value + 1)}>再取得</button>
        </p>
      )}
      {state === "ready" && detail && (
        <>
          <div className="reflog-explorer-commit-meta">
            <strong>{detail.subject || "件名未取得"}</strong>
            <span>{detail.author || "author 未取得"}</span>
            <time dateTime={detail.date || undefined}>{exactDate(detail.date)}</time>
          </div>
          <CommitFiles key={detail.hash} files={detail.files} downloadName={`${detail.hash}-files.tsv`} />
          <PatchView key={detail.hash} patch={detail.patch} patchComplete={!detail.patch_truncated} />
          {detail.patch_truncated && <p className="reflog-explorer-note" role="status">差分が大きいため一部を省略しています。</p>}
        </>
      )}
    </section>
  );
}

export type ReflogExplorerProps = { path: string; projectWorktrees?: ProjectWorktree[] };

export default function ReflogExplorer({ path: mainPath, projectWorktrees }: ReflogExplorerProps) {
  // Records are first loaded from inside the open panel, then hidden on collapse.
  const [showRecords, setShowRecords] = useState(true);
  const [rangeOpen, setRangeOpen] = useState(true);
  const [path, setPath] = useState(mainPath);
  const worktrees = projectWorktrees === undefined ? null : reflogWorktreeOptions(projectWorktrees, mainPath);
  const pathAvailable = path === mainPath || worktrees?.some((worktree) => worktree.path === path) === true;
  const [ref, setRef] = useState("");
  const [query, setQuery] = useState("");
  const [actorFilter, setActorFilter] = useState<string | null>(null);
  const [operationFilter, setOperationFilter] = useState<string | null>(null);
  const [startDate, setStartDate] = useState<string | null>(null);
  const [endDate, setEndDate] = useState<string | null>(null);
  const [order, setOrder] = useState<ReflogOrder>("git");
  const [latestOnly, setLatestOnly] = useState(false);
  const [positionChangesOnly, setPositionChangesOnly] = useState(false);
  const [checkoutFrom, setCheckoutFrom] = useState<string | null>(null);
  const [checkoutTo, setCheckoutTo] = useState<string | null>(null);
  const [lookupTime, setLookupTime] = useState("");
  const [view, setView] = useState<ReflogView>("table");
  const [inventory, setInventory] = useState<ReflogInventory | null>(null);
  const [selectedRecordId, setSelectedRecordId] = useState<string | null>(null);
  const [baseRecordId, setBaseRecordId] = useState<string | null>(null);
  const [targetRecordId, setTargetRecordId] = useState<string | null>(null);
  const [state, setState] = useState<LoadState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [exportStatus, setExportStatus] = useState("");
  const controllerRef = useRef<AbortController | null>(null);
  const requestKeyRef = useRef<string | null>(null);
  const requestSequenceRef = useRef(0);
  const refErrorId = useId();
  const validRef = isValidReflogRef(ref);
  const invalidRef = ref !== "" && !validRef;
  const canRun = pathAvailable && validRef && state !== "loading";

  const clearInvestigation = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    requestKeyRef.current = null;
    setRef("");
    setQuery("");
    setActorFilter(null);
    setOperationFilter(null);
    setStartDate(null);
    setEndDate(null);
    setOrder("git");
    setLatestOnly(false);
    setPositionChangesOnly(false);
    setCheckoutFrom(null);
    setCheckoutTo(null);
    setLookupTime("");
    setView("table");
    setInventory(null);
    setSelectedRecordId(null);
    setBaseRecordId(null);
    setTargetRecordId(null);
    setState("idle");
    setError(null);
    setExportStatus("");
  }, []);

  useEffect(() => {
    if (!pathAvailable) clearInvestigation();
  }, [clearInvestigation, pathAvailable]);

  const dateRangeError = useMemo(() => reflogDateRangeError(startDate, endDate), [endDate, startDate]);
  const filtered = useMemo(() => {
    if (inventory === null) return [];
    const records = positionChangesOnly ? reflogPositionChanges(inventory.records) : inventory.records;
    return filterReflogInvestigation(filterReflogCheckout(records, checkoutFrom, checkoutTo), {
      query,
      actorFilter,
      operationFilter,
      startDate,
      endDate,
    }) as ReflogRecord[];
  }, [actorFilter, checkoutFrom, checkoutTo, endDate, inventory, operationFilter, positionChangesOnly, query, startDate]);
  const lookupTimestamp = Date.parse(lookupTime);
  const recordAtTime = useMemo(() =>
    inventory !== null && Number.isFinite(lookupTimestamp)
      ? reflogRecordAtTime(inventory.records, lookupTimestamp)
      : null,
  [inventory, lookupTimestamp]);
  const oldestRecord = inventory?.records.at(-1);
  // Deduplication intentionally runs while the filtered rows still retain
  // Git's newest-first inventory order.  The selected semantic order is a
  // presentation concern applied only afterward.
  const reduced = useMemo(
    () => latestOnly ? latestReflogOperations(filtered) as ReflogRecord[] : [...filtered],
    [filtered, latestOnly],
  );
  const visible = useMemo(() => sortReflog(reduced, order) as ReflogRecord[], [order, reduced]);
  const { selectedRecord, olderRecord } = useMemo(() => {
    if (inventory === null || selectedRecordId === null) return { selectedRecord: null, olderRecord: null };
    // Git returns one ref's records newest first, so the next row records the preceding position.
    const { index, next } = adjacentReflogRecords(inventory.records, selectedRecordId);
    return { selectedRecord: index < 0 ? null : inventory.records[index], olderRecord: next };
  }, [inventory, selectedRecordId]);
  const navigation = useMemo(() => adjacentReflogRecords(visible, selectedRecordId), [selectedRecordId, visible]);
  const actors = useMemo(() => reflogActors(inventory?.records ?? []), [inventory?.records]);
  const operationKinds = useMemo(() => reflogOperationKinds(inventory?.records ?? []), [inventory?.records]);

  const handleRefChange = useCallback((value: string) => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    requestKeyRef.current = null;
    requestSequenceRef.current += 1;
    setRef(value);
    setActorFilter(null);
    setOperationFilter(null);
    setOrder("git");
    setLatestOnly(false);
    setPositionChangesOnly(false);
    setCheckoutFrom(null);
    setCheckoutTo(null);
    setLookupTime("");
    setInventory(null);
    setSelectedRecordId(null);
    setBaseRecordId(null);
    setTargetRecordId(null);
    setExportStatus("");
    setState("idle");
    setError(null);
  }, []);

  const run = useCallback(async () => {
    if (!canRun) return;
    controllerRef.current?.abort();
    controllerRef.current = null;
    requestKeyRef.current = null;
    requestSequenceRef.current += 1;
    setBaseRecordId(null);
    setTargetRecordId(null);
    const requestKey = JSON.stringify([path, ref, requestSequenceRef.current]);
    requestKeyRef.current = requestKey;
    const controller = new AbortController();
    controllerRef.current = controller;
    setState("loading");
    setError(null);
    setInventory(null);
    setSelectedRecordId(null);
    setExportStatus("");
    try {
      const response = await fetch(`/api/repo/reflog?${reflogRequestQuery(path, ref)}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(await responseError(response));
      const value = await response.json() as ReflogInventory;
      const validResponse = value.ref === ref
        && (value.available === true
          ? value.unavailable_reason === null
          : value.available === false && (value.unavailable_reason === "ref_missing" || value.unavailable_reason === "reflog_missing"))
        && typeof value.truncated === "boolean"
        && Array.isArray(value.records);
      if (controller.signal.aborted) return;
      if (requestKeyRef.current !== requestKey || !validResponse) {
        if (requestKeyRef.current === requestKey && !validResponse) throw new Error("reflog一覧の形式が不正です。");
        return;
      }
      setInventory({ ...value, records: value.records.map((record, index) => ({ ...record, recordId: reflogRecordIdentity(record, index) })) });
      setState("ready");
    } catch (caught: unknown) {
      if (controller.signal.aborted || requestKeyRef.current !== requestKey) return;
      setError(caught instanceof Error ? caught.message : "reflog一覧を取得できませんでした。");
      setState("error");
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    }
  }, [canRun, path, ref]);

  useEffect(() => () => controllerRef.current?.abort(), []);

  const exportCsv = useCallback(() => {
    if (visible.length === 0) return;
    try {
      const url = URL.createObjectURL(new Blob([reflogCsv(visible)], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "gitdash-reflog.csv";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportStatus(`${visible.length}件のCSV保存を開始しました。`);
    } catch {
      setExportStatus("CSVを保存できませんでした。");
    }
  }, [visible]);

  const exportJson = useCallback(() => {
    if (!inventory || visible.length === 0) return;
    try {
      const json = reflogFilteredJson({
        path,
        ref: inventory.ref,
        records: visible,
        available: inventory.available,
        truncated: inventory.truncated,
      });
      const url = URL.createObjectURL(new Blob([json], { type: "application/json;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "gitdash-reflog.json";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportStatus(`${visible.length}件のJSON保存を開始しました。`);
    } catch {
      setExportStatus("JSONを保存できませんでした。");
    }
  }, [inventory, path, visible]);

  const command = inventory ? reflogCommand(path, inventory.ref) : null;
  const baseRecord = inventory?.records.find((record) => record.recordId === baseRecordId);
  const targetRecord = inventory?.records.find((record) => record.recordId === targetRecordId);
  const operationRange = inventory ? reflogRecordRange(inventory.records, baseRecordId, targetRecordId) : [];
  const compareHref = typeof window !== "undefined" && baseRecord && targetRecord
    ? reflogDirectCompareUrl(window.location.href, baseRecord.hash, targetRecord.hash)
    : null;
  const olderCompareHref = typeof window !== "undefined" && olderRecord && selectedRecord
    ? reflogDirectCompareUrl(window.location.href, olderRecord.hash, selectedRecord.hash)
    : null;

  function comparisonActions(record: ReflogRecord) {
    if (!isReflogCommitHash(record.hash)) return null;
    const isBase = record.recordId === baseRecordId;
    const isTarget = record.recordId === targetRecordId;
    return (
      <>
        <button className="table-action" type="button" aria-pressed={isBase} disabled={isTarget} onClick={() => setBaseRecordId(isBase ? null : record.recordId)}>比較元</button>
        <button className="table-action" type="button" aria-pressed={isTarget} disabled={isBase} onClick={() => setTargetRecordId(isTarget ? null : record.recordId)}>比較先</button>
      </>
    );
  }

  return (
    <details className="reflog-explorer" onToggle={(event) => {
      if (event.target === event.currentTarget) setShowRecords(event.currentTarget.open);
    }}>
      <summary>参照の移動履歴を調べる <span>reflog・絞り込み・並び替え・調査レポート</span></summary>
      <div className="reflog-explorer-body">
        <div className="reflog-explorer-heading">
          <div>
            <h3>選択した参照の移動を読み取り専用で確認</h3>
            <p>HEAD または完全な ref 名を選んでから調査します。取得済みの最大1,000件だけが検索対象です。</p>
          </div>
          {pathAvailable && inventory?.truncated && <span className="reflog-explorer-truncated" role="status">古い履歴は1,000件の上限により省略されています。</span>}
        </div>

        <div className="reflog-explorer-run" role="group" aria-label="reflogの取得対象">
          <label className="reflog-explorer-worktree">
            <span>調べる作業ツリー</span>
            <select value={path} onChange={(event) => {
              clearInvestigation();
              setPath(event.target.value);
            }}>
              <option value={mainPath}>メインの作業ツリー — {mainPath}</option>
              {!pathAvailable && <option value={path} disabled>利用できません — {path}</option>}
              {worktrees?.map((worktree) => (
                <option key={worktree.path} value={worktree.path}>
                  {worktree.branch ?? (worktree.detached ? "detached HEAD" : "ブランチ未取得")} — {worktree.path}
                </option>
              ))}
            </select>
            {worktrees === null && <span>作業ツリーの一覧は未取得です。</span>}
          </label>
          <label>
            <span>調べる ref（必須）</span>
            <input
              type="text"
              list="reflog-ref-suggestions"
              value={ref}
              onChange={(event) => handleRefChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || !canRun) return;
                event.preventDefault();
                void run();
              }}
              placeholder="HEAD または refs/heads/main"
              aria-label="reflogを調べるref"
              disabled={!pathAvailable}
              aria-invalid={invalidRef}
              aria-describedby={invalidRef ? refErrorId : undefined}
            />
            {invalidRef && <span className="reflog-explorer-ref-error" id={refErrorId}>ローカルブランチは refs/heads/main の形式で入力してください。HEAD、refs/remotes/*、refs/stash も指定できます。</span>}
            <datalist id="reflog-ref-suggestions"><option value="HEAD" /><option value="refs/stash" /></datalist>
          </label>
          <button type="button" className="reflog-explorer-run-button" onClick={() => void run()} disabled={!canRun}>
            {state === "loading" ? "取得中…" : "このrefを調査"}
          </button>
        </div>

        <p className="reflog-explorer-path"><code>{path}</code></p>
        {!pathAvailable && <p className="reflog-explorer-note" role="status">選択した作業ツリーを利用できません。調べる作業ツリーを選び直してください。</p>}
        {pathAvailable && state === "idle" && !inventory && <p className="reflog-explorer-empty" role="status">refを入力し、Enterキーまたは「このrefを調査」で取得します。</p>}
        {pathAvailable && state === "loading" && <p className="reflog-explorer-state" role="status">reflogを読み込んでいます…</p>}
        {pathAvailable && error && <p className="reflog-explorer-error" role="alert">{error}<button className="subtle-button" type="button" onClick={() => void run()} disabled={!canRun}>再試行</button></p>}

        {pathAvailable && inventory && (
          <>
            <div className="reflog-explorer-tools" role="group" aria-label="reflogの絞り込みと表示操作">
              <label className="reflog-explorer-search"><span>操作・メッセージ・hash・actor・セレクタを検索</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="HEAD@{3} など、空白でAND検索" aria-label="reflogを検索" /></label>
              <label><span>actor（完全一致）</span><select aria-label="reflogのactorで絞り込み" value={actorFilter ?? ""} onChange={(event) => setActorFilter(event.target.value || null)}><option value="">すべて</option>{actors.map((actor) => <option key={actor} value={encodeReflogActor(actor)}>{actor}</option>)}{hasUnknownReflogActor(inventory.records) && <option value={UNKNOWN_ACTOR_FILTER}>actor未取得</option>}</select></label>
              <label><span>操作種別（prefix）</span><select aria-label="reflogの操作種別で絞り込み" value={operationFilter ?? ""} onChange={(event) => setOperationFilter(event.target.value || null)}><option value="">すべて</option>{operationKinds.map((kind) => <option key={kind} value={kind}>{kind}</option>)}{hasUnknownReflogOperation(inventory.records) && <option value={UNKNOWN_OPERATION_KIND_FILTER}>操作種別未取得</option>}</select></label>
              <label className="reflog-explorer-checkout-from"><span>checkout の移動元（完全一致）</span><input type="text" value={checkoutFrom ?? ""} onChange={(event) => setCheckoutFrom(event.target.value === "" ? null : event.target.value)} /></label>
              <label className="reflog-explorer-checkout-to"><span>checkout の移動先（完全一致）</span><input type="text" value={checkoutTo ?? ""} onChange={(event) => setCheckoutTo(event.target.value === "" ? null : event.target.value)} /></label>
              <label><span>開始日（ローカル）</span><input type="date" value={startDate ?? ""} onChange={(event) => setStartDate(event.target.value === "" ? null : event.target.value)} aria-invalid={Boolean(dateRangeError)} /></label>
              <label><span>終了日（ローカル）</span><input type="date" value={endDate ?? ""} onChange={(event) => setEndDate(event.target.value === "" ? null : event.target.value)} aria-invalid={Boolean(dateRangeError)} /></label>
              <label><span>並び順</span><select aria-label="reflogの並び順" value={order} onChange={(event) => setOrder(event.target.value as ReflogOrder)}><option value="git">Gitの履歴順</option><option value="newest">日時が新しい順</option><option value="oldest">日時が古い順</option></select></label>
              <div className="reflog-explorer-view-toggle" role="group" aria-label="reflogの表示形式"><span>表示形式</span><button type="button" className="subtle-button" aria-pressed={view === "table"} onClick={() => setView("table")}>表</button><button type="button" className="subtle-button" aria-pressed={view === "cards"} onClick={() => setView("cards")}>カード</button></div>
              <label className="reflog-explorer-latest-toggle"><input type="checkbox" checked={latestOnly} onChange={(event) => setLatestOnly(event.target.checked)} /> <span>コミットごとに最新の操作1件</span></label>
              <label className="reflog-explorer-position-toggle"><input type="checkbox" checked={positionChangesOnly} onChange={(event) => setPositionChangesOnly(event.target.checked)} /> <span>コミット位置が変わった操作のみ</span></label>
              <button
                className="subtle-button"
                type="button"
                onClick={() => {
                  setQuery("");
                  setActorFilter(null);
                  setOperationFilter(null);
                  setStartDate(null);
                  setEndDate(null);
                  setOrder("git");
                  setLatestOnly(false);
                  setPositionChangesOnly(false);
                  setCheckoutFrom(null);
                  setCheckoutTo(null);
                  setExportStatus("");
                }}
                disabled={!query && actorFilter === null && operationFilter === null && startDate === null && endDate === null && order === "git" && !latestOnly && !positionChangesOnly && checkoutFrom === null && checkoutTo === null}
              >条件をリセット</button>
              <button className="subtle-button" type="button" onClick={exportCsv} disabled={visible.length === 0}>表示中をCSV保存</button>
              <button className="subtle-button" type="button" onClick={exportJson} disabled={visible.length === 0}>表示中をJSON保存</button>
              {visible.length > 0 && <CopyButton value={reflogHashList(visible)} label="表示中コミットのハッシュをコピー" />}
              {command && <CopyButton value={command} label="reflog確認コマンドをコピー" />}
            </div>
            {dateRangeError && <p className="reflog-explorer-date-error" role="alert">{dateRangeError}</p>}
            {inventory.records.length > 0 && (
              <div className="reflog-explorer-tools reflog-explorer-time-lookup" role="group" aria-label="指定時刻のコミットを調べる">
                <label>
                  <span>指定時刻（ローカル）</span>
                  <input type="datetime-local" step={1} value={lookupTime} onChange={(event) => setLookupTime(event.target.value)} />
                </label>
                {lookupTime !== "" && (
                  <p className="reflog-explorer-time-result" role="status">
                    {recordAtTime ? (
                      <>指定時刻の <code>{inventory.ref}</code> <code title={recordAtTime.hash}>{shortHash(recordAtTime.hash)}</code>（記録日時 <time dateTime={recordAtTime.date ?? undefined}>{exactDate(recordAtTime.date)}</time>）</>
                    ) : Number.isFinite(lookupTimestamp)
                      ? "範囲外（指定時刻以前の日時を持つ取得済みの記録がありません）"
                      : "有効な日時を指定してください。"}
                  </p>
                )}
                {recordAtTime && (
                  <button className="subtle-button" type="button" onClick={() => setSelectedRecordId(recordAtTime.recordId)}>この操作を表示</button>
                )}
              </div>
            )}
            <div className="reflog-explorer-coverage" role="status">
              <span>表示 {visible.length} / 一致 {filtered.length} / 取得済み {inventory.records.length}件</span>
              <span>{inventory.ref}</span>
              {latestOnly && <span>コミットごとに最新の操作のみ</span>}
              {positionChangesOnly && oldestRecord && <span>直前の記録が取得範囲外のため、最古の1件は除外</span>}
              {navigation.index >= 0 && <span>選択 {navigation.index + 1} / {navigation.count}</span>}
              {selectedRecordId !== null && navigation.index < 0 && <span>選択中の操作は現在の条件外</span>}
              {exportStatus && <span>{exportStatus}</span>}
            </div>
            {inventory.records.length > 0 && (
              <div className="reflog-explorer-coverage" role="group" aria-label="reflogの2件を比較">
                <span>比較元 <code title={baseRecord?.hash}>{baseRecord ? shortHash(baseRecord.hash) : "未選択"}</code></span>
                <span>→ 比較先 <code title={targetRecord?.hash}>{targetRecord ? shortHash(targetRecord.hash) : "未選択"}</code></span>
                {compareHref !== null && <a className="table-action" href={compareHref}>直接比較を開く</a>}
                {(baseRecord || targetRecord) && <button className="subtle-button" type="button" onClick={() => { setBaseRecordId(null); setTargetRecordId(null); }}>比較選択を解除</button>}
              </div>
            )}
            {showRecords && operationRange.length > 0 && (
              <details className="reflog-explorer-range" open={rangeOpen} onToggle={(event) => setRangeOpen(event.currentTarget.open)}>
                <summary>選択区間の操作 {operationRange.length}件（Gitの履歴順）</summary>
                {rangeOpen && <ol>
                  {operationRange.map((record) => (
                    <li key={record.recordId}>
                      {record.recordId === targetRecordId && <strong>比較先 </strong>}
                      {record.recordId === baseRecordId && <strong>比較元 </strong>}
                      <time dateTime={record.date ?? undefined}>{exactDate(record.date)}</time>{" "}
                      <code title={record.hash}>{shortHash(record.hash)}</code>{" "}
                      {messageValue(record)}
                    </li>
                  ))}
                </ol>}
              </details>
            )}
            {showRecords && (inventory.records.length === 0 ? (
              <p className="reflog-explorer-empty" role="status">{inventory.unavailable_reason === null ? "保存された移動記録は0件です。" : reflogUnavailableMessages[inventory.unavailable_reason]}</p>
            ) : visible.length === 0 ? (
              <p className="reflog-explorer-empty" role="status">取得済みの reflog に一致する履歴はありません。</p>
            ) : view === "table" ? (
              <div className="reflog-explorer-table-wrap" role="region" aria-label={`${inventory.ref} のreflog`} tabIndex={0}>
                <table className="reflog-explorer-table">
                  <thead><tr><th scope="col">日時</th><th scope="col">操作・メッセージ</th><th scope="col">actor</th><th scope="col">移動後のコミット</th><th scope="col"><span className="sr-only">操作</span></th></tr></thead>
                  <tbody>{visible.map((record) => {
                    const selected = record.recordId === selectedRecordId;
                    const kind = reflogOperationKind(record);
                    return <tr key={record.recordId} className={selected ? "is-selected" : undefined}>
                      <td><time dateTime={record.date ?? undefined}>{exactDate(record.date)}</time></td>
                      <td className="reflog-explorer-message"><strong>{kind ?? "操作種別未取得"}</strong><span>{messageValue(record)}</span>{record === oldestRecord && <span className="reflog-explorer-previous-unknown">直前の記録なし・位置変化は不明</span>}</td>
                      <td>{record.actor || "actor未取得"}</td>
                      <td className="reflog-explorer-hash"><code title={record.hash}>{shortHash(record.hash)}</code><CopyButton value={record.hash} label="コミットIDをコピー" /></td>
                      <td><div className="reflog-explorer-row-actions"><button className="table-action" type="button" onClick={() => setSelectedRecordId(record.recordId)}>{selected ? "表示中" : "操作を表示"}</button>{comparisonActions(record)}</div></td>
                    </tr>;
                  })}</tbody>
                </table>
              </div>
            ) : (
              <div className="reflog-explorer-cards" role="list" aria-label={`${inventory.ref} のreflogカード`}>
                {visible.map((record) => {
                  const selected = record.recordId === selectedRecordId;
                  const kind = reflogOperationKind(record);
                  return <article className={`reflog-explorer-card${selected ? " is-selected" : ""}`} key={record.recordId} role="listitem">
                    <div className="reflog-explorer-card-heading"><strong>{kind ?? "操作種別未取得"}</strong><time dateTime={record.date ?? undefined}>{exactDate(record.date)}</time></div>
                    <p className="reflog-explorer-card-message">{messageValue(record)}</p>
                    {record === oldestRecord && <span className="reflog-explorer-previous-unknown">直前の記録なし・位置変化は不明</span>}
                    <dl><div><dt>actor</dt><dd>{record.actor || "actor未取得"}</dd></div><div><dt>hash</dt><dd><code title={record.hash}>{shortHash(record.hash)}</code></dd></div><div><dt>selector</dt><dd><code>{record.selector || "selector未取得"}</code></dd></div></dl>
                    <div className="reflog-explorer-card-actions"><CopyButton value={record.hash} label="コミットIDをコピー" /><button className="table-action" type="button" onClick={() => setSelectedRecordId(record.recordId)}>{selected ? "表示中" : "操作を表示"}</button>{comparisonActions(record)}</div>
                  </article>;
                })}
              </div>
            ))}
            <div className="reflog-explorer-navigation" role="group" aria-label="表示中reflogの移動">
              <button type="button" className="subtle-button" onClick={() => navigation.previous && setSelectedRecordId(navigation.previous.recordId)} disabled={navigation.previous === null}>← 前の操作</button>
              <button type="button" className="subtle-button" onClick={() => navigation.next && setSelectedRecordId(navigation.next.recordId)} disabled={navigation.next === null}>次の操作 →</button>
            </div>
            {selectedRecord && (
              <section className="reflog-explorer-operation" aria-labelledby="reflog-explorer-operation-title">
                <div className="reflog-explorer-operation-heading">
                  <div><h4 id="reflog-explorer-operation-title">選択した操作</h4><p><code>{selectedRecord.selector || "selector未取得"}</code></p></div>
                  <div className="reflog-explorer-operation-actions"><CopyButton value={reflogInvestigationMarkdown(selectedRecord, path, inventory.ref)} label="選択した操作のMarkdownレポートをコピー" />{isReflogCommitHash(selectedRecord.hash) && <CopyButton value={selectedRecord.hash} label="コミットIDをコピー" />}</div>
                </div>
                <dl className="reflog-explorer-movement">
                  <div>
                    <dt>直前の記録</dt>
                    <dd>{olderRecord === null ? "コミットID未取得" : <code>{olderRecord.hash}</code>}</dd>
                  </div>
                  <div>
                    <dt>この操作後</dt>
                    <dd><code>{selectedRecord.hash}</code></dd>
                  </div>
                </dl>
                {olderRecord !== null && olderRecord.hash === selectedRecord.hash && (
                  <p className="reflog-explorer-same-position">コミット位置は同じ</p>
                )}
                {olderCompareHref !== null ? (
                  <a className="table-action" href={olderCompareHref}>ひとつ前の記録との差分を開く</a>
                ) : (
                  <p className="reflog-explorer-note">{olderRecord === null
                    ? inventory.truncated ? "ひとつ前の記録は取得範囲外です。" : "取得済みの履歴にひとつ前の記録はありません。"
                    : "比較に必要なコミットIDを取得できませんでした。"}</p>
                )}
                {olderRecord !== null && isReflogCommitHash(olderRecord.hash) && (
                  <section className="reflog-explorer-before-containment">
                    <h4>操作前のコミットを含む参照</h4>
                    <CommitContainment key={`${path}:${olderRecord.hash}`} path={path} initialRevision={olderRecord.hash} />
                  </section>
                )}
                <dl className="reflog-explorer-operation-meta"><div><dt>操作種別</dt><dd>{reflogOperationKind(selectedRecord) ?? "操作種別未取得"}</dd></div><div><dt>日時</dt><dd>{exactDate(selectedRecord.date)}</dd></div><div><dt>actor</dt><dd>{selectedRecord.actor || "actor未取得"}</dd></div><div><dt>message</dt><dd>{messageValue(selectedRecord)}</dd></div></dl>
              </section>
            )}
            {selectedRecord && isReflogCommitHash(selectedRecord.hash) && <CommitDetailPane key={`${path}:${selectedRecord.hash}`} path={path} hash={selectedRecord.hash} />}
          </>
        )}
      </div>
    </details>
  );
}

