"use client";
import { useMemo, useState } from "react";
import CopyButton from "./copy-button";
import { TreeSizePager, useTreeSizePage } from "./tree-size-pager";
import { treeSizesCsv, formatTreeSizeBytes, responseError } from "./tree-sizes-tools.mjs";
import {
  optionalWholeNumber,
  workbookBaselineError,
  workbookEntries,
  workbookExtensions,
  workbookDuplicates,
  workbookCoverage,
  workbookDelta,
  workbookDirectoryDeltas,
  workbookThresholdCrossings,
  workbookSameSizeContentChanges,
  workbookMovedFiles,
  workbookMarkdown,
} from "./tree-size-workbook-tools.mjs";
import "./tree-size-workbook.css";

declare module "./tree-size-workbook-tools.mjs" {
  export function workbookMovedFiles(
    changes: ReturnType<typeof workbookDelta>,
  ): { before: Entry; after: Entry }[];
}

type Entry = {
  path: string;
  mode: string;
  type: string;
  hash: string;
  size: number | null;
};
type Inventory = {
  revision: string;
  pinned_hash: string;
  entries: Entry[];
  truncated: boolean;
  limit: number;
  byte_limit: number;
};

function formatDelta(bytes: number | null) {
  if (bytes === null) return "未取得";
  return `${bytes > 0 ? "+" : ""}${bytes.toLocaleString("ja-JP")} B`;
}

function MatchedSizeTable({
  label,
  rows,
  showHashes,
}: {
  label: string;
  rows: { before: Entry; after: Entry }[];
  showHashes: boolean;
}) {
  return (
    <div className="tree-sizes-table-wrap" tabIndex={0} role="region" aria-label={label}>
      <table className="tree-sizes-table">
        <thead>
          <tr>
            <th scope="col">パス</th>
            <th scope="col">比較元の容量{showHashes && " / blob SHA"}</th>
            <th scope="col">今回の容量{showHashes && " / blob SHA"}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ before, after }) => (
            <tr key={after.path}>
              <th scope="row"><code>{after.path}</code></th>
              <td>
                {formatTreeSizeBytes(before.size)}
                {showHashes && <code className="size-workbook-blob-hash">{before.hash}</code>}
              </td>
              <td>
                {formatTreeSizeBytes(after.size)}
                {showHashes && <code className="size-workbook-blob-hash">{after.hash}</code>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SizeComparisonDetails({
  changes,
  comparisonComplete,
}: {
  changes: ReturnType<typeof workbookDelta>;
  comparisonComplete: boolean;
}) {
  const [threshold, setThreshold] = useState("");
  const parsed = optionalWholeNumber(threshold);
  const thresholdBytes = parsed.value === null ? null : parsed.value * 1024;
  const thresholdError = parsed.error ||
    (thresholdBytes !== null && !Number.isSafeInteger(thresholdBytes)
      ? "基準をバイトに換算すると安全な整数の範囲を超えます。"
      : null);
  const crossings = thresholdBytes === null || thresholdError
    ? null
    : workbookThresholdCrossings(changes, thresholdBytes);
  const directories = useMemo(
    () => workbookDirectoryDeltas(changes),
    [changes],
  );
  const sameSize = useMemo(() => workbookSameSizeContentChanges(changes), [changes]);
  const moves = useMemo(
    () => comparisonComplete ? workbookMovedFiles(changes) : [],
    [changes, comparisonComplete],
  );

  return (
    <div className="size-workbook-comparison-details">
      <details className="size-workbook-directory-deltas">
        <summary>ディレクトリ別の容量増減</summary>
        {directories.length === 0 && <p>容量差のあるパスや、差を算出できない変更パスはありません。</p>}
        {directories.map(({ directory, bytes, unknown, rows }) => (
          <details className="size-workbook-directory-delta" key={directory}>
            <summary>
              <code>{directory === "" ? "ルート直下" : directory}</code>
              {" · "}
              {unknown > 0 && unknown < rows.length && "判明分 "}
              {formatDelta(unknown === rows.length ? null : bytes)}
              {unknown > 0 && ` · 差が未取得 ${unknown}件`}
            </summary>
            <div
              className="tree-sizes-table-wrap"
              tabIndex={0}
              role="region"
              aria-label={`${directory === "" ? "ルート直下" : directory}のパス別容量増減`}
            >
              <table className="tree-sizes-table">
                <thead>
                  <tr><th scope="col">パス</th><th scope="col">容量差</th></tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.path}>
                      <th scope="row"><code>{row.path}</code></th>
                      <td>{formatDelta(row.delta)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        ))}
      </details>
      <details className="size-workbook-threshold-crossings">
        <summary>指定サイズに今回初めて達したファイル</summary>
        <div className="size-workbook-actions">
          <label>
            基準サイズ（KiB）
            <input
              className="size-workbook-threshold"
              inputMode="numeric"
              placeholder="未指定"
              value={threshold}
              aria-invalid={Boolean(thresholdError)}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </label>
          <p>比較元で基準未満、今回の版で基準以上。両版でサイズを取得済みのパスが対象です。</p>
        </div>
        {thresholdError && <p role="alert">{thresholdError}</p>}
        {crossings !== null && (crossings.length > 0
          ? <MatchedSizeTable label="指定サイズに今回初めて達したファイル" rows={crossings} showHashes={false} />
          : <p role="status">取得済みのパスに該当するファイルはありません。</p>)}
      </details>
      <details className="size-workbook-same-size-changes">
        <summary>サイズが同じで内容が変わったファイル（{sameSize.length}件）</summary>
        {sameSize.length > 0
          ? <MatchedSizeTable label="サイズが同じで内容が変わったファイル" rows={sameSize} showHashes />
          : <p>取得済みのパスに該当するファイルはありません。</p>}
      </details>
      <details className="size-workbook-moved-files">
        <summary>同じ内容のファイルの移動候補（{comparisonComplete ? `${moves.length}組` : "判定保留"}）</summary>
        {!comparisonComplete
          ? <p role="status">両版の一覧を完全に取得できた場合だけ、削除と追加の一対一対応を判定します。</p>
          : moves.length === 0
            ? <p>同じblob SHAの削除と追加を一対一で確認できる組はありません。</p>
            : <div className="tree-sizes-table-wrap" tabIndex={0} role="region" aria-label="同じ内容のファイルの移動候補">
                <table className="tree-sizes-table">
                  <thead><tr><th scope="col">旧パス → 新パス</th><th scope="col">容量</th></tr></thead>
                  <tbody>{moves.map(({ before, after }) => (
                    <tr key={`${before.path}→${after.path}`}>
                      <th scope="row"><code>{before.path}</code> → <code>{after.path}</code></th>
                      <td>{formatTreeSizeBytes(before.size)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>}
      </details>
    </div>
  );
}

function download(value: string, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([value], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export default function TreeSizeWorkbook({
  path,
  inventory,
  entries,
  conditions,
}: {
  path: string;
  inventory: Inventory;
  entries: Entry[];
  conditions: object;
}) {
  const [exclude, setExclude] = useState("");
  const [mode, setMode] = useState<string | null>(null);
  const [hash, setHash] = useState("");
  const [depth, setDepth] = useState("");
  const [extension, setExtension] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [reviewed, setReviewed] = useState<Set<string>>(new Set());
  const [hideReviewed, setHideReviewed] = useState(false);
  const [budget, setBudget] = useState("");
  const [top, setTop] = useState("10");
  const [baseline, setBaseline] = useState<Inventory | null>(null);
  const [baselineRevision, setBaselineRevision] = useState("");
  const [baselineState, setBaselineState] = useState("");
  const [busy, setBusy] = useState(false);
  const depthValue = optionalWholeNumber(depth);
  const budgetValue = optionalWholeNumber(budget);
  const topValue = optionalWholeNumber(top);
  const invalidHash =
    hash !== "" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(hash);
  const filters = {
    exclude,
    mode,
    hash,
    depth: depthValue.value,
    extension,
    hideReviewed,
  };
  const visible = useMemo(
    () =>
      depthValue.error || invalidHash
        ? []
        : workbookEntries(
            entries,
            {
              exclude,
              mode,
              hash,
              depth: depthValue.value,
              extension,
              hideReviewed,
            },
            reviewed,
          ),
    [
      entries,
      exclude,
      mode,
      hash,
      depthValue.value,
      depthValue.error,
      extension,
      hideReviewed,
      reviewed,
      invalidHash,
    ],
  );
  const { rows: paged, controls: pager } = useTreeSizePage(visible);
  const { setPage } = pager;
  const selectedEntries = inventory.entries.filter((e) => selected.has(e.path));
  const extensions = useMemo(() => workbookExtensions(entries), [entries]);
  const duplicates = useMemo(() => workbookDuplicates(visible), [visible]);
  const coverage = useMemo(
    () =>
      topValue.error || topValue.value === null
        ? null
        : workbookCoverage(visible, topValue.value),
    [visible, topValue.value, topValue.error],
  );
  const delta = useMemo(
    () =>
      baseline === null
        ? []
        : workbookDelta(baseline, inventory),
    [baseline, inventory],
  );
  const confirmedChanges = delta.filter(({ kind }) => kind !== "判定不能").length;
  const bytes = visible.reduce((n, e) => n + (e.size === null ? 0 : e.size), 0);
  const unknown = visible.filter((e) => e.size === null).length;
  const viewConditions = { parent: conditions, workbook: filters };
  const toggle = (setter: typeof setSelected, value: string) =>
    setter((old) => {
      const next = new Set(old);
      if (next.has(value)) next.delete(value);
      else next.add(value);
      return next;
    });
  async function loadBaseline() {
    setBusy(true);
    setBaselineState("比較元の容量を取得中…");
    try {
      const response = await fetch(
        `/api/repo/tree-sizes?${new URLSearchParams({ path, revision: baselineRevision })}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw new Error(await responseError(response));
      const value = await response.json();
      if (
        value.revision !== baselineRevision ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value.pinned_hash) ||
        !Array.isArray(value.entries) ||
        typeof value.truncated !== "boolean" ||
        !value.entries.every(
          (e: Entry) =>
            typeof e.path === "string" &&
            typeof e.hash === "string" &&
            typeof e.mode === "string" &&
            typeof e.type === "string" &&
            (e.size === null || (Number.isSafeInteger(e.size) && e.size >= 0)),
        )
      )
        throw new Error("比較元の応答形式が不正です。");
      setBaseline(value);
      setBaselineState("比較元を取得しました。");
    } catch (error) {
      setBaselineState(workbookBaselineError(error, baseline !== null));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="size-workbook">
      <summary>容量調査ワークシート</summary>
      <div className="size-workbook-body">
        <p>
          上の絞り込み結果をさらに調査します。ここでの条件は下のワークシートに適用されます。選択・確認記録はこの取得結果を開いている間だけ保持します。
        </p>
        <div className="size-workbook-tools">
          <label>
            除外するパス文字列
            <input
              aria-label="容量の除外パス"
              value={exclude}
              onChange={(e) => {
                setExclude(e.target.value);
                setPage(0);
              }}
            />
          </label>
          <label>
            Git mode
            <select
              aria-label="容量のGit mode"
              value={mode === null ? "" : mode}
              onChange={(e) => {
                setMode(e.target.value === "" ? null : e.target.value);
                setPage(0);
              }}
            >
              <option value="">すべて</option>
              {[...new Set(inventory.entries.map((e) => e.mode))]
                .sort()
                .map((m) => (
                  <option key={m}>{m}</option>
                ))}
            </select>
          </label>
          <label>
            完全objectハッシュ
            <input
              aria-label="容量のobjectハッシュ"
              value={hash}
              aria-invalid={invalidHash}
              onChange={(e) => {
                setHash(e.target.value);
                setPage(0);
              }}
            />
          </label>
          <label>
            最大ディレクトリ階層（ルートは0）
            <input
              aria-label="容量の最大階層"
              value={depth}
              aria-invalid={!!depthValue.error}
              onChange={(e) => {
                setDepth(e.target.value);
                setPage(0);
              }}
            />
          </label>
          <label>
            拡張子集計からの対象
            <select
              aria-label="容量集計の拡張子"
              value={extension === null ? "all" : JSON.stringify(extension)}
              onChange={(e) => {
                setExtension(
                  e.target.value === "all" ? null : JSON.parse(e.target.value),
                );
                setPage(0);
              }}
            >
              <option value="all">すべて</option>
              {extensions.map((g) => (
                <option key={g.extension} value={JSON.stringify(g.extension)}>
                  {g.extension === "" ? "拡張子なし" : g.extension} · {g.count}
                  件 · {g.bytes} B · 不明{g.unknown}件
                </option>
              ))}
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={hideReviewed}
              onChange={(e) => {
                setHideReviewed(e.target.checked);
                setPage(0);
              }}
            />
            確認済みを隠す
          </label>
        </div>
        {(depthValue.error || invalidHash) && (
          <p role="alert">
            {depthValue.error}
            {invalidHash &&
              "objectハッシュは40桁または64桁の16進数を指定してください。"}
          </p>
        )}
        <div className="size-workbook-actions">
          <button
            type="button"
            onClick={() =>
              download(
                JSON.stringify(inventory, null, 2) + "\n",
                "gitdash-size-response.json",
                "application/json",
              )
            }
          >
            取得応答をJSON保存
          </button>
          {visible.length > 0 && (
            <CopyButton
              label="容量調査をMarkdownコピー"
              value={workbookMarkdown(path, inventory, visible, viewConditions)}
            />
          )}
          <button
            type="button"
            disabled={selectedEntries.length === 0}
            onClick={() =>
              download(
                treeSizesCsv(selectedEntries),
                "gitdash-size-selection.csv",
                "text/csv;charset=utf-8",
              )
            }
          >
            選択{selectedEntries.length}件をCSV保存
          </button>
          <button
            type="button"
            disabled={selected.size === 0}
            onClick={() => setSelected(new Set())}
          >
            選択を解除
          </button>
          <button
            type="button"
            disabled={reviewed.size === 0}
            onClick={() => setReviewed(new Set())}
          >
            確認記録{reviewed.size}件を解除
          </button>
        </div>
        <div className="size-workbook-tools">
          <label>
            表示対象の容量予算（バイト）
            <input
              aria-label="容量予算"
              value={budget}
              aria-invalid={!!budgetValue.error}
              onChange={(e) => setBudget(e.target.value)}
            />
          </label>
          <label>
            大きい順の上位パス数
            <input
              aria-label="容量の上位件数"
              value={top}
              aria-invalid={!!topValue.error}
              onChange={(e) => setTop(e.target.value)}
            />
          </label>
        </div>
        {budgetValue.error && <p role="alert">予算: {budgetValue.error}</p>}
        {budgetValue.value !== null && !depthValue.error && !invalidHash && (
          <p role="status">
            既知合計 {bytes} B / 予算 {budgetValue.value} B ·{" "}
            {bytes > budgetValue.value
              ? `${bytes - budgetValue.value} B超過`
              : `既知分の残り ${budgetValue.value - bytes} B`}
            {unknown > 0 ? " · サイズ不明があるため予算内かは未確定" : ""}
            {inventory.truncated ? " · 取得結果は部分集計" : ""}
          </p>
        )}
        {topValue.error && <p role="alert">上位件数: {topValue.error}</p>}
        {coverage && (
          <details>
            <summary>
              上位{coverage.largest.length}件で既知容量の
              {coverage.percent === null
                ? "算出不可"
                : coverage.percent.toFixed(1) + "%"}
              （{coverage.bytes} / {coverage.total} B）
            </summary>
            <p>
              表示対象の既知サイズだけの割合です。不明{coverage.unknown}件。
            </p>
            <ol>
              {coverage.largest.map((e) => (
                <li key={e.path}>
                  <code>{e.path}</code> · {formatTreeSizeBytes(e.size)}
                </li>
              ))}
            </ol>
          </details>
        )}
        <div
          className="size-workbook-actions"
          aria-label="容量ワークシートのページ"
        >
          <TreeSizePager label="容量ワークシート" {...pager} />
          <button
            type="button"
            disabled={paged.length === 0}
            onClick={() =>
              setSelected(
                (old) => new Set([...old, ...paged.map((e) => e.path)]),
              )
            }
          >
            このページを選択
          </button>
        </div>
        <div
          className="tree-sizes-table-wrap"
          tabIndex={0}
          role="region"
          aria-label="容量ワークシート一覧"
        >
          <table className="tree-sizes-table">
            <thead>
              <tr>
                <th>選択</th>
                <th>パス</th>
                <th>mode</th>
                <th>容量</th>
                <th>確認</th>
              </tr>
            </thead>
            <tbody>
              {paged.map((e) => (
                <tr key={e.path}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`容量選択 ${e.path}`}
                      checked={selected.has(e.path)}
                      onChange={() => toggle(setSelected, e.path)}
                    />
                  </td>
                  <th>
                    <code>{e.path}</code>
                  </th>
                  <td>{e.mode}</td>
                  <td>{formatTreeSizeBytes(e.size)}</td>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`容量確認 ${e.path}`}
                      checked={reviewed.has(e.path)}
                      onChange={() => toggle(setReviewed, e.path)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {visible.length === 0 && (
          <p role="status">ワークシートの条件に一致するパスはありません。</p>
        )}
        <details>
          <summary>重複objectのパス対応（{duplicates.length}組）</summary>
          <p>同じtypeとhashの参照です。削減可能な容量を示しません。</p>
          {duplicates.length > 0 && (
            <CopyButton
              label="重複パス対応をJSONコピー"
              value={JSON.stringify(duplicates, null, 2) + "\n"}
            />
          )}
          {duplicates.map((g) => (
            <div key={`${g[0].type}:${g[0].hash}`}>
              <code>
                {g[0].type} {g[0].hash}
              </code>
              <ul>
                {g.map((e) => (
                  <li key={e.path}>
                    <code>{e.path}</code>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
        <section>
          <h5>別の版からのパス別容量変化</h5>
          <p>
            比較元と今回の取得済み全パスを比較します。上の表示条件は適用しません。改名は削除と追加、不明サイズの差は不明として扱います。
          </p>
          <div className="size-workbook-actions">
            <label>
              比較元revision
              <input
                aria-label="容量の比較元revision"
                value={baselineRevision}
                disabled={busy}
                onChange={(e) => setBaselineRevision(e.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={busy || baselineRevision === ""}
              onClick={() => void loadBaseline()}
            >
              比較元の容量を取得
            </button>
          </div>
          <p role="status">{baselineState}</p>
          {baseline && (
            <>
              <p>
                <code>{baseline.pinned_hash}</code> →{" "}
                <code>{inventory.pinned_hash}</code> · {confirmedChanges}パスに変化
              </p>
              {(baseline.truncated || inventory.truncated) && (
                <p role="status">
                  取得上限による部分比較です。取得が途中で切れた版にパスが見つからない場合は「判定不能」と表示します。基準到達と内容変更は両版で取得済みのパスを判定します。
                </p>
              )}
              <CopyButton
                label="容量の版間比較をJSONコピー"
                value={
                  JSON.stringify(
                    {
                      path,
                      before: baseline,
                      after: inventory,
                      changes: delta,
                    },
                    null,
                    2,
                  ) + "\n"
                }
              />
              <SizeComparisonDetails
                changes={delta}
                comparisonComplete={!baseline.truncated && !inventory.truncated}
              />
              <div
                className="tree-sizes-table-wrap"
                tabIndex={0}
                role="region"
                aria-label="容量の版間比較"
              >
                <table className="tree-sizes-table">
                  <thead>
                    <tr>
                      <th>パス</th>
                      <th>変化</th>
                      <th>前</th>
                      <th>後</th>
                      <th>差（B）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {delta.map((d) => (
                      <tr key={d.path}>
                        <th>
                          <code>{d.path}</code>
                        </th>
                        <td>{d.kind}</td>
                        <td>
                          {d.before === null
                            ? baseline.truncated ? "未取得" : "存在なし"
                            : formatTreeSizeBytes(d.before.size)}
                        </td>
                        <td>
                          {d.after === null
                            ? inventory.truncated ? "未取得" : "存在なし"
                            : formatTreeSizeBytes(d.after.size)}
                        </td>
                        <td>{d.delta === null ? "不明" : d.delta}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      </div>
    </details>
  );
}
