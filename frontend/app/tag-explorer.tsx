"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import CommitCompare from "./commit-compare";
import CommitContainment from "./commit-containment";
import { comparisonReproductionCommand } from "./commit-compare-tools.mjs";
import CopyButton from "./copy-button";
import type { CommitDetail, ProjectLane, ProjectWorktree } from "./types";
import { buildWorktreeInventory, hasComparableWorktreeHead, worktreeState, worktreeStateLabel } from "./worktree-tools.mjs";
import {
  adjacentTags,
  encodeTagCreatorFilter,
  filterTagInvestigation,
  groupTagTargets,
  hasUnknownTagCreator,
  TAG_CREATOR_DATE_ALL,
  TAG_CREATOR_DATE_FILTERS,
  TAG_CREATOR_DATE_UNKNOWN,
  TAG_OBJECT_TYPES,
  tagCreatorDateRangeError,
  tagCreatorIdentities,
  tagInvestigationMarkdown,
  tagSelectionVisibility,
  tagsJson,
  UNKNOWN_TAG_CREATOR_FILTER,
  UNKNOWN_TAG_OBJECT_TYPE_FILTER,
} from "./tag-investigation-tools.mjs";
import { TAG_SORTS, TAG_TYPES, tagCreatorIdentity, tagsCsv } from "./tag-explorer-tools.mjs";
import "./tag-explorer.css";

type TagType = "lightweight" | "annotated";
type TagMatchMode = "exact" | "prefix" | "contains" | "target-sha" | "tag-ref-sha";

type TagSummary = {
  name: string;
  type: TagType;
  hash: string;
  peeled_hash: string | null;
  peeled_type: string | null;
  creator: string | null;
  creator_date: string | null;
};

type TagInventory = {
  tags: TagSummary[];
  command: string;
};

type TagAnnotation = {
  object_hash: string;
  object_type: string;
  tag: string;
  tagger: string | null;
  tagger_date: string | null;
  message: string;
  message_truncated: boolean;
  command: string;
};

type TagDetail = TagSummary & {
  annotation: TagAnnotation | null;
  target_commit: Pick<CommitDetail, "hash" | "subject" | "author" | "author_date" | "date"> | null;
};

type LoadState = "idle" | "loading" | "ready" | "error";
type TagCreatorDatePresence = "all" | "known" | "unknown";

function isCommitTag(tag: TagSummary | null): tag is TagSummary & { peeled_hash: string } {
  return tag?.peeled_type === "commit" && Boolean(tag.peeled_hash);
}

function retainTag(tags: TagSummary[], previous: TagSummary | null) {
  if (previous === null) return null;
  return tags.find((tag) => tag.name === previous.name && tag.hash === previous.hash
    && tag.peeled_hash === previous.peeled_hash) ?? null;
}

function exactDate(value: string | null | undefined) {
  if (!value) return "日付未取得";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "日付未取得" : date.toLocaleString("ja-JP");
}

function shortHash(value: string | null) {
  return value ? value.slice(0, 10) : "—";
}

function typeLabel(type: TagType) {
  return type === "annotated" ? "注釈付き" : "軽量";
}

function tagRefHashLabel(tag: TagSummary) {
  if (tag.type === "annotated") return "タグオブジェクトのSHA";
  return tag.peeled_type === null ? "参照先のSHA（型未取得）" : `参照先のSHA（${tag.peeled_type}）`;
}

function TagCreator({ tag }: { tag: TagSummary }) {
  const label = tag.type === "annotated" ? "タグ作成者・日時"
    : tag.peeled_type === "commit" ? "参照先のコミッター・日時"
    : "作成者・日時";
  return (
    <span className="tag-explorer-creator">
      <span>{label}</span>
      <span>{tagCreatorIdentity(tag.creator) ?? "人物未取得"}</span>
      <time dateTime={tag.creator_date || undefined}>{exactDate(tag.creator_date)}</time>
    </span>
  );
}

async function responseError(response: Response) {
  try {
    const body = await response.json() as { detail?: unknown };
    if (typeof body.detail === "string" && body.detail) return body.detail;
  } catch {
    // The status below remains useful when a proxy returns non-JSON text.
  }
  return `HTTP ${response.status}`;
}

function TagTarget({ detail }: { detail: TagDetail }) {
  if (detail.peeled_type !== "commit") {
    return <p className="tag-explorer-note" role="status">このタグの対象は {detail.peeled_type || "不明なオブジェクト"} です。コミット詳細はこの画面では表示できません。</p>;
  }
  const commit = detail.target_commit;
  if (commit === null) return <p className="tag-explorer-error" role="alert">対象コミットを取得できませんでした。</p>;
  return (
    <div className="tag-explorer-commit">
      <div className="tag-explorer-commit-heading"><strong>{commit.subject || "件名未取得"}</strong><CopyButton value={commit.hash} label="対象コミットのhashをコピー" /></div>
      <div className="tag-explorer-commit-meta">
        <code>{commit.hash}</code>
        <span>{commit.author || "作成者未取得"}</span>
        <span>作成日時 <time dateTime={commit.author_date}>{exactDate(commit.author_date)}</time></span>
        <span>コミット日時 <time dateTime={commit.date}>{exactDate(commit.date)}</time></span>
      </div>
    </div>
  );
}

function TagCommitContainment({ detail, path }: { detail: TagDetail; path: string }) {
  const [open, setOpen] = useState(false);
  if (!isCommitTag(detail)) return null;
  return <div className="tag-explorer-target">
    <button type="button" className="tag-explorer-export" aria-expanded={open} onClick={() => setOpen(!open)}>
      この版を含むブランチを調べる
    </button>
    {open && <CommitContainment path={path} initialRevision={detail.peeled_hash} />}
  </div>;
}

function TagWorktreeMatches({ detail, worktrees, lanes }: {
  detail: TagDetail;
  worktrees: ProjectWorktree[];
  lanes: ProjectLane[];
}) {
  if (!isCommitTag(detail)) return null;
  const matches: { worktree: ProjectWorktree; lane: ProjectLane | null }[] = buildWorktreeInventory({
    worktrees: worktrees.filter((worktree) => worktree.head === detail.peeled_hash),
    lanes,
  });

  return (
    <div className="tag-explorer-target">
      <h4>この版をチェックアウトしているworktree</h4>
      {worktrees.length === 0 ? (
        <p className="tag-explorer-note">worktree一覧を取得できていないため照合できません</p>
      ) : matches.length === 0 ? (
        <p className="tag-explorer-note">登録上のHEADが一致するworktreeはありません。</p>
      ) : (
        <>
          <p className="tag-explorer-note">登録上のHEADが一致するworktree {matches.length}件</p>
          <ul className="tag-explorer-worktrees" role="list">
            {matches.map(({ worktree, lane }) => (
              <li key={worktree.path} className="tag-explorer-commit">
                <strong>{worktree.branch === null ? (worktree.detached ? "detached HEAD" : "ブランチ未取得") : worktree.branch}</strong>
                <code>{worktree.path}</code>
                <div className="tag-explorer-commit-meta">
                  {worktreeState(worktree) !== "ok" && <span>{worktreeStateLabel(worktree)}</span>}
                  {lane?.error && lane.error !== "未取得" ? (
                    <span className="tag-explorer-worktree-error">Git状態の取得に失敗</span>
                  ) : (
                    <span>{lane?.error === null && typeof lane.dirty === "boolean" ? "Git状態を取得済み" : "Git状態は未取得"}</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function tagWorktreeLabel(worktree: ProjectWorktree) {
  return worktree.branch !== null ? worktree.branch : worktree.detached ? "detached HEAD" : "ブランチ未取得";
}

function TagWorktreeComparison({ detail, worktrees, path }: {
  detail: TagDetail;
  worktrees: ProjectWorktree[];
  path: string;
}) {
  const [comparisonPath, setComparisonPath] = useState("");
  if (!isCommitTag(detail) || !hasComparableWorktreeHead(detail.peeled_hash)) return null;
  const comparisonWorktree = worktrees.find((worktree) => worktree.path === comparisonPath);
  const target = comparisonWorktree !== undefined && comparisonWorktree.head !== null
    && hasComparableWorktreeHead(comparisonWorktree.head) ? comparisonWorktree.head : null;
  return <div className="tag-explorer-target">
    <h4>タグ対象コミットとworktree HEADを比較</h4>
    {worktrees.length === 0 ? <p className="tag-explorer-note">選択できるworktreeがありません。</p> : <>
      <div className="tag-explorer-tools">
        <label>
          <span>比較するworktree</span>
          <select aria-label="タグ対象コミットと比較するworktree" value={comparisonPath} onChange={(event) => setComparisonPath(event.target.value)}>
            <option value="">worktreeを選択</option>
            {worktrees.map((worktree) => <option key={worktree.path} value={worktree.path}>
              {tagWorktreeLabel(worktree)} — {worktree.path}
            </option>)}
          </select>
        </label>
      </div>
      {comparisonWorktree !== undefined && <p className="tag-explorer-note">比較対象はコミット済みの内容です。{tagWorktreeLabel(comparisonWorktree)} のHEAD <code>{target ?? (comparisonWorktree.head === null ? "SHA未取得" : "比較できないSHA")}</code>{target === null && <span>（完全なコミットSHAを取得できないため比較できません）</span>}</p>}
      {comparisonWorktree !== undefined && target !== null && <CommitCompare
        key={JSON.stringify([path, detail.peeled_hash, comparisonPath, target])}
        path={path}
        laneComparison={{
          base: detail.peeled_hash,
          target,
          baseLabel: `${detail.name} → ${tagWorktreeLabel(comparisonWorktree)}のHEAD`,
          directLabel: "タグ対象コミット → worktree HEADを比較",
          supportsMergeBase: false,
        }}
      />}
    </>}
  </div>;
}

export default function TagExplorer({ path, projectWorktrees, projectLanes }: {
  path: string;
  projectWorktrees: ProjectWorktree[];
  projectLanes: ProjectLane[];
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matchMode, setMatchMode] = useState<TagMatchMode>("exact");
  const [type, setType] = useState<"all" | TagType>("all");
  const [creatorFilter, setCreatorFilter] = useState("");
  const [objectType, setObjectType] = useState("");
  const [startDate, setStartDate] = useState<string | null>(null);
  const [endDate, setEndDate] = useState<string | null>(null);
  const [datePresence, setDatePresence] = useState<TagCreatorDatePresence>(TAG_CREATOR_DATE_ALL);
  const [sort, setSort] = useState("name");
  const [collapseTargets, setCollapseTargets] = useState(false);
  const [inventory, setInventory] = useState<TagInventory | null>(null);
  const [selectedTag, setSelectedTag] = useState<TagSummary | null>(null);
  const [comparisonBase, setComparisonBase] = useState<TagSummary | null>(null);
  const selectedName = selectedTag?.name ?? null;
  const [inventoryState, setInventoryState] = useState<LoadState>("idle");
  const [inventoryError, setInventoryError] = useState<string | null>(null);
  const [detail, setDetail] = useState<TagDetail | null>(null);
  const [detailState, setDetailState] = useState<LoadState>("idle");
  const [detailError, setDetailError] = useState<string | null>(null);
  // Bumped by the retry button: a kept selection does not restart the request.
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [downloadStatus, setDownloadStatus] = useState<"idle" | "csv-success" | "json-success" | "error">("idle");
  const inventoryControllerRef = useRef<AbortController | null>(null);
  const detailControllerRef = useRef<AbortController | null>(null);
  const inventoryAttemptRef = useRef<string | null>(null);

  const loadInventory = useCallback(async (force = false) => {
    if (!force && inventoryAttemptRef.current === path) return;
    inventoryAttemptRef.current = path;
    inventoryControllerRef.current?.abort();
    const controller = new AbortController();
    inventoryControllerRef.current = controller;
    setInventoryState("loading");
    setInventoryError(null);
    try {
      const params = new URLSearchParams({ path });
      const response = await fetch(`/api/repo/tags?${params.toString()}`, { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error(await responseError(response));
      const result = await response.json() as TagInventory;
      if (controller.signal.aborted) return;
      if (!Array.isArray(result.tags)) throw new Error("タグ一覧の形式が不正です。");
      setInventory(result);
      setSelectedTag((tag) => retainTag(result.tags, tag));
      setComparisonBase((tag) => retainTag(result.tags, tag));
      setInventoryState("ready");
    } catch (caught) {
      if (controller.signal.aborted) return;
      setInventoryError(caught instanceof Error ? caught.message : "タグ一覧を取得できませんでした。");
      setInventoryState("error");
    } finally {
      if (inventoryControllerRef.current === controller) inventoryControllerRef.current = null;
    }
  }, [path]);

  useEffect(() => {
    inventoryControllerRef.current?.abort();
    detailControllerRef.current?.abort();
    inventoryAttemptRef.current = null;
    setInventory(null);
    setSelectedTag(null);
    setComparisonBase(null);
    setInventoryState("idle");
    setInventoryError(null);
    setDetail(null);
    setDetailState("idle");
    setDetailError(null);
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
    if (!selectedName) {
      setDetailState("idle");
      return undefined;
    }

    const controller = new AbortController();
    detailControllerRef.current = controller;
    setDetailState("loading");
    void (async () => {
      try {
        const params = new URLSearchParams({ path, name: selectedName });
        const response = await fetch(`/api/repo/tag?${params.toString()}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error(await responseError(response));
        const result = await response.json() as TagDetail;
        if (controller.signal.aborted) return;
        setDetail(result);
        setDetailState("ready");
      } catch (caught) {
        if (controller.signal.aborted) return;
        setDetailError(caught instanceof Error ? caught.message : "タグの詳細を取得できませんでした。");
        setDetailState("error");
      } finally {
        if (detailControllerRef.current === controller) detailControllerRef.current = null;
      }
    })();
    return () => controller.abort();
  // The detail state is intentionally not a dependency: this effect owns the
  // request and should not restart when its response arrives.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, selectedName, detailAttempt]);

  const filterOptions = useMemo(() => ({
    query,
    matchMode,
    type,
    creatorFilter,
    objectType,
    startDate,
    endDate,
    datePresence,
    sort,
    collapseTargets,
  }), [collapseTargets, creatorFilter, datePresence, endDate, matchMode, objectType, query, sort, startDate, type]);
  const filtered: TagSummary[] = useMemo(
    () => filterTagInvestigation(inventory?.tags ?? [], filterOptions) as TagSummary[],
    [filterOptions, inventory?.tags],
  );
  const groups: TagSummary[][] = useMemo(
    () => groupTagTargets(filtered, collapseTargets) as TagSummary[][],
    [collapseTargets, filtered],
  );
  const visible = useMemo(() => groups.map(([tag]) => tag), [groups]);
  const creatorIdentities = useMemo(() => tagCreatorIdentities(inventory?.tags ?? []), [inventory?.tags]);
  const includesUnknownCreator = useMemo(() => hasUnknownTagCreator(inventory?.tags ?? []), [inventory?.tags]);
  const dateRangeError = useMemo(() => tagCreatorDateRangeError(startDate, endDate), [endDate, startDate]);
  const navigation = useMemo(() => {
    const group = groups.find((tags) => tags.some((tag) => tag.name === selectedName));
    return adjacentTags(visible, group ? group[0].name : null);
  }, [groups, selectedName, visible]);
  const selectionVisibility = useMemo(() => tagSelectionVisibility(filtered, visible, selectedName), [filtered, selectedName, visible]);
  const tagReport = useMemo(() => detail ? tagInvestigationMarkdown(detail, path, detail.target_commit) : null, [detail, path]);
  const mainWorktree = projectWorktrees.find((worktree) => worktree.is_main);
  const headTags = inventory?.tags.filter((tag) => isCommitTag(tag) && tag.peeled_hash === mainWorktree?.head);
  const canSetBase = isCommitTag(selectedTag) && selectedTag.name !== comparisonBase?.name;
  const canCompare = canSetBase && isCommitTag(comparisonBase);
  const sameCommit = canCompare && comparisonBase.peeled_hash === selectedTag.peeled_hash;
  const rangeLogCommand = canCompare
    ? comparisonReproductionCommand(path, `git log --oneline ${comparisonBase.peeled_hash}..${selectedTag.peeled_hash}`)
    : null;

  useEffect(() => {
    setDownloadStatus("idle");
  }, [collapseTargets, creatorFilter, datePresence, endDate, matchMode, objectType, query, sort, startDate, type]);

  const onToggle = (event: SyntheticEvent<HTMLDetailsElement>) => setOpen(event.currentTarget.open);
  const exportCsv = () => {
    try {
      const url = URL.createObjectURL(new Blob([tagsCsv(visible)], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "gitdash-tags.csv";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownloadStatus("csv-success");
    } catch {
      setDownloadStatus("error");
    }
  };
  const exportJson = () => {
    try {
      const url = URL.createObjectURL(new Blob([tagsJson(visible, { repositoryPath: path, filters: filterOptions })], { type: "application/json;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "gitdash-tags.json";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownloadStatus("json-success");
    } catch {
      setDownloadStatus("error");
    }
  };
  const clearFilters = () => {
    setQuery("");
    setMatchMode("exact");
    setType("all");
    setCreatorFilter("");
    setObjectType("");
    setStartDate(null);
    setEndDate(null);
    setDatePresence(TAG_CREATOR_DATE_ALL);
    setSort("name");
    setCollapseTargets(false);
  };
  const hasFilters = query.trim() !== ""
    || matchMode !== "exact"
    || type !== "all"
    || creatorFilter !== ""
    || objectType !== ""
    || startDate !== null
    || endDate !== null
    || datePresence !== TAG_CREATOR_DATE_ALL
    || sort !== "name"
    || collapseTargets;
  const clearSelection = () => setSelectedTag(null);

  return (
    <details className="tag-explorer" onToggle={onToggle}>
      <summary>タグを調べる <span>一覧・検索・注釈</span></summary>
      <div className="tag-explorer-body">
        <div className="tag-explorer-heading">
          <div><h3>タグを読み取り専用で確認</h3><p>タグの参照先や日時を確認し、注釈付きタグのメッセージを表示します。</p></div>
          <button className="tag-explorer-refresh" type="button" onClick={() => void loadInventory(true)} disabled={inventoryState === "loading"}>{inventoryState === "loading" ? "読み込み中…" : "一覧を更新"}</button>
        </div>

        {inventoryState === "loading" && !inventory && <p className="tag-explorer-state" role="status">タグ一覧を読み込んでいます…</p>}
        {inventoryError && <div className="tag-explorer-error" role="alert"><span>{inventoryError}</span><button type="button" onClick={() => void loadInventory(true)}>再試行</button></div>}

        {inventory && <>
          {headTags && headTags.length > 0 && <section className="tag-explorer-head" aria-label="メインworktreeのHEADに付いたタグ">
            <h4>メインworktreeのHEADに付いたタグ</h4>
            <div className="tag-explorer-head-tags">
              {headTags.map((tag) => (
                <button key={tag.name} className="tag-explorer-detail-button" type="button" onClick={() => setSelectedTag(tag)} aria-pressed={tag.name === selectedName}>{tag.name}</button>
              ))}
            </div>
          </section>}
          <div className="tag-explorer-tools" role="group" aria-label="タグ一覧の絞り込みと操作">
            <label><span>検索語</span><input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={matchMode === "target-sha" || matchMode === "tag-ref-sha" ? "SHAの先頭から入力" : "例: v2.0"} /></label>
            <label>
              <span>一致方法</span>
              <select value={matchMode} onChange={(event) => setMatchMode(event.target.value as TagMatchMode)}>
                <option value="exact">タグ名の完全一致</option>
                <option value="prefix">タグ名の前方一致</option>
                <option value="contains">タグ名の部分一致</option>
                <option value="target-sha">対象SHAの前方一致</option>
                <option value="tag-ref-sha">タグ参照のSHAの前方一致</option>
              </select>
            </label>
            <label><span>種類</span><select value={type} onChange={(event) => setType(event.target.value as "all" | TagType)} aria-label="タグの種類で絞り込み">{TAG_TYPES.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}</select></label>
            <label><span>人物（完全一致）</span><select value={creatorFilter} onChange={(event) => setCreatorFilter(event.target.value)} aria-label="タグ作成者・コミッターで完全一致絞り込み"><option value="">すべて</option>{creatorIdentities.map((identity) => <option key={identity} value={encodeTagCreatorFilter(identity)}>{identity}</option>)}{includesUnknownCreator && <option value={UNKNOWN_TAG_CREATOR_FILTER}>人物未取得</option>}</select></label>
            <label><span>対象object type</span><select value={objectType} onChange={(event) => setObjectType(event.target.value)} aria-label="タグの対象object typeで絞り込み"><option value="">すべて</option>{TAG_OBJECT_TYPES.map((value) => <option key={value} value={value}>{value}</option>)}<option value={UNKNOWN_TAG_OBJECT_TYPE_FILTER}>対象不明</option></select></label>
            <label><span>日時の取得状態</span><select value={datePresence} onChange={(event) => { const next = event.target.value as TagCreatorDatePresence; setDatePresence(next); if (next === TAG_CREATOR_DATE_UNKNOWN) { setStartDate(null); setEndDate(null); } }} aria-label="日時の取得状態で絞り込み">{TAG_CREATOR_DATE_FILTERS.map((value) => <option key={value} value={value}>{value === TAG_CREATOR_DATE_ALL ? "すべて" : value === "known" ? "日時あり" : "日時未取得"}</option>)}</select></label>
            <label><span>開始日（ローカル）</span><input type="date" value={startDate ?? ""} disabled={datePresence === TAG_CREATOR_DATE_UNKNOWN} onChange={(event) => setStartDate(event.target.value || null)} aria-label="タグ一覧の日時の開始日（ローカル）" aria-invalid={Boolean(dateRangeError)} aria-describedby={dateRangeError ? "tag-explorer-date-error" : undefined} /></label>
            <label><span>終了日（ローカル）</span><input type="date" value={endDate ?? ""} disabled={datePresence === TAG_CREATOR_DATE_UNKNOWN} onChange={(event) => setEndDate(event.target.value || null)} aria-label="タグ一覧の日時の終了日（ローカル）" aria-invalid={Boolean(dateRangeError)} aria-describedby={dateRangeError ? "tag-explorer-date-error" : undefined} /></label>
            <label><span>並び順</span><select value={sort} onChange={(event) => setSort(event.target.value)} aria-label="タグの並び順">{TAG_SORTS.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}</select></label>
            <label className="tag-explorer-collapse"><input type="checkbox" checked={collapseTargets} onChange={(event) => setCollapseTargets(event.target.checked)} aria-label="同じ対象objectを代表タグ1件にまとめる" /><span>同一対象をまとめる</span></label>
            <div className="tag-explorer-filter-actions">
              <button className="tag-explorer-export" type="button" onClick={clearFilters} disabled={!hasFilters} aria-label="タグの絞り込みと並び順をリセット">条件をリセット</button>
              <button className="tag-explorer-export" type="button" onClick={exportCsv} disabled={visible.length === 0 || Boolean(dateRangeError)} aria-label="表示中のタグ一覧をCSVで保存">表示中をCSV保存</button>
              <button className="tag-explorer-export" type="button" onClick={exportJson} disabled={visible.length === 0 || Boolean(dateRangeError)} aria-label="表示中のタグ一覧をJSONで保存">表示中をJSON保存</button>
            </div>
            <div className="tag-explorer-count" role="status"><span>{visible.length} / 条件一致 {filtered.length} / 全体 {inventory.tags.length} 件</span>{navigation.index >= 0 && <span>選択 {navigation.index + 1} / {navigation.count}</span>}{selectedName && selectionVisibility === "filtered" && <span>選択中タグは現在の条件外</span>}{selectedName && selectionVisibility === "collapsed" && <span>選択中タグは代表表示に集約</span>}{downloadStatus === "csv-success" ? <span aria-live="polite">CSVの保存を開始しました。</span> : downloadStatus === "json-success" ? <span aria-live="polite">JSONの保存を開始しました。</span> : downloadStatus === "error" ? <span className="is-error" role="alert">一覧を保存できませんでした。</span> : null}</div>
          </div>

          {dateRangeError && <p className="tag-explorer-date-error" id="tag-explorer-date-error" role="alert">{dateRangeError}</p>}

          {selectedName && selectionVisibility === "filtered" && <div className="tag-explorer-selection-notice" role="status"><span>選択中のタグ「{selectedName}」は現在の絞り込み条件で非表示です。</span><button type="button" onClick={clearSelection} aria-label="現在の条件外になったタグの選択を解除">選択を解除</button></div>}
          {selectedName && selectionVisibility === "collapsed" && <div className="tag-explorer-selection-notice" role="status"><span>選択中のタグ「{selectedName}」は代表タグの別名として表示できます。</span><button type="button" onClick={clearSelection} aria-label="集約されたタグの選択を解除">選択を解除</button></div>}

          {inventory.tags.length === 0 ? <p className="tag-explorer-empty">タグはありません。</p> : visible.length === 0 ? <p className="tag-explorer-empty">{dateRangeError ? "日付範囲が無効なため、タグを表示できません。" : "条件に一致するタグはありません。"}</p> : (
            <div className="tag-explorer-table-wrap">
              <table className="tag-explorer-table">
                <caption className="sr-only">表示中のタグ一覧</caption>
                <thead><tr><th scope="col">タグ名</th><th scope="col">種類</th><th scope="col">タグ参照のSHA</th><th scope="col">参照先</th><th scope="col">人物・日時</th><th scope="col"><span className="sr-only">操作</span></th></tr></thead>
                <tbody>
                  {groups.map(([tag, ...aliases]) => (
                    <tr key={tag.name} className={tag.name === selectedName ? "is-selected" : undefined}>
                      <td>
                        <button className="tag-explorer-select" type="button" onClick={() => setSelectedTag(tag)} aria-pressed={tag.name === selectedName}><strong>{tag.name}</strong></button>
                        {aliases.length > 0 && <details className="tag-explorer-aliases">
                          <summary className="tag-explorer-collapse-label">同一対象 {aliases.length + 1}件</summary>
                          <ul>
                            {aliases.map((alias) => (
                              <li key={alias.name}>
                                <button className="tag-explorer-select" type="button" onClick={() => setSelectedTag(alias)} aria-pressed={alias.name === selectedName} aria-label={`${alias.name}の詳細を表示`}>{alias.name}</button>
                              </li>
                            ))}
                          </ul>
                        </details>}
                      </td>
                      <td><span className={`tag-explorer-type tag-explorer-type-${tag.type}`}>{typeLabel(tag.type)}</span></td>
                      <td><code title={tag.hash}>{shortHash(tag.hash)}</code><CopyButton value={tag.hash} label={`${tag.name} の${tagRefHashLabel(tag)}をコピー`} /></td>
                      <td><code title={tag.peeled_hash || undefined}>{shortHash(tag.peeled_hash)}</code><span className="tag-explorer-target-type">{tag.peeled_type || "対象不明"}</span></td>
                      <td><TagCreator tag={tag} /></td>
                      <td><button className="tag-explorer-detail-button" type="button" onClick={() => setSelectedTag(tag)} aria-label={`${tag.name}の詳細を表示`}>詳細</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="tag-explorer-navigation" role="group" aria-label="表示中タグの移動">
            <button type="button" className="tag-explorer-export" onClick={() => navigation.previous && setSelectedTag(navigation.previous)} disabled={navigation.previous === null} aria-label="前の表示中タグを選択">← 前のタグ</button>
            <span role="status">{navigation.index >= 0 ? `選択 ${navigation.index + 1} / ${navigation.count}` : selectedName ? selectionVisibility === "collapsed" ? "選択中タグは同一対象に集約されています" : "選択中タグは現在の条件外です" : "タグを選択してください"}</span>
            <button type="button" className="tag-explorer-export" onClick={() => navigation.next && setSelectedTag(navigation.next)} disabled={navigation.next === null} aria-label="次の表示中タグを選択">次のタグ →</button>
          </div>
          {(canSetBase || comparisonBase) && <section className="tag-explorer-comparison" aria-label="タグ間の比較">
            <div className="tag-explorer-comparison-controls">
              {comparisonBase && <>
                <span role="status">比較元 <code>{comparisonBase.name}</code></span>
                <button type="button" className="tag-explorer-export" onClick={() => setComparisonBase(null)}>比較元を解除</button>
              </>}
              {canSetBase && <button type="button" className="tag-explorer-export" onClick={() => setComparisonBase(selectedTag)} aria-label={`${selectedTag.name} を比較元にする`}>比較元にする</button>}
            </div>
            {rangeLogCommand !== null && <div className="commit-compare-command">
              <div><span>{sameCommit ? "両タグは同じコミットを指しています。コミット差分は0件です" : "タグ間のコミット一覧"}</span><code>{rangeLogCommand}</code></div>
              <CopyButton value={rangeLogCommand} label="タグ間のコミット一覧コマンドをコピー" />
            </div>}
            {canCompare && <CommitCompare
              key={JSON.stringify([path, comparisonBase.name, comparisonBase.peeled_hash, selectedTag.name, selectedTag.peeled_hash])}
              path={path}
              laneComparison={{
                base: comparisonBase.peeled_hash,
                target: selectedTag.peeled_hash,
                baseLabel: `${comparisonBase.name} → ${selectedTag.name}`,
                directLabel: "このタグまで比較",
                supportsMergeBase: false,
              }}
            />}
          </section>}
        </>}

        {selectedTag && detailState === "loading" && <p className="tag-explorer-state" role="status">選択したタグを読み込んでいます…</p>}
        {selectedTag && detailError && <p className="tag-explorer-error" role="alert">{detailError}</p>}
        {selectedTag && (detailState === "error" || (detail?.name === selectedName && detail.peeled_type === "commit" && detail.target_commit === null)) && <button type="button" className="tag-explorer-export" onClick={() => setDetailAttempt((attempt) => attempt + 1)}>タグの詳細を再取得</button>}
        {detail && detail.name === selectedName && <section className="tag-explorer-detail" aria-labelledby="tag-explorer-detail-title"><div className="tag-explorer-detail-heading"><div><h3 id="tag-explorer-detail-title">{detail.name}</h3><p><span className={`tag-explorer-type tag-explorer-type-${detail.type}`}>{typeLabel(detail.type)}</span><TagCreator tag={detail} /></p></div><div className="tag-explorer-detail-actions"><div className="tag-explorer-detail-hash"><span>{tagRefHashLabel(detail)}<br /><code>{detail.hash}</code></span><CopyButton value={detail.hash} label={`${detail.name} の${tagRefHashLabel(detail)}をコピー`} /></div>{tagReport && <CopyButton value={tagReport} label="選択したタグのMarkdownレポートをコピー" />}</div></div>{detail.annotation ? <div className="tag-explorer-annotation"><h4>注釈</h4><dl><div><dt>tag</dt><dd>{detail.annotation.tag}</dd></div><div><dt>tagger</dt><dd>{detail.annotation.tagger || "作成者未取得"}</dd></div><div><dt>object</dt><dd><code>{detail.annotation.object_hash}</code>（{detail.annotation.object_type}）</dd></div></dl><pre>{detail.annotation.message || "メッセージはありません。"}</pre>{detail.annotation.message_truncated && <p className="tag-explorer-note" role="status">メッセージが大きいため、一部を省略しています。</p>}</div> : <p className="tag-explorer-note" role="status">軽量タグには注釈メッセージがありません。</p>}<div className="tag-explorer-target"><h4>{detail.peeled_type === "commit" ? "対象コミット" : "対象オブジェクト"}</h4><TagTarget detail={detail} /></div>
          <TagWorktreeMatches detail={detail} worktrees={projectWorktrees} lanes={projectLanes} />
          <TagWorktreeComparison detail={detail} worktrees={projectWorktrees} path={path} />
          <TagCommitContainment key={JSON.stringify([path, detail.name, detail.peeled_hash])} path={path} detail={detail} />
        </section>}
      </div>
    </details>
  );
}
