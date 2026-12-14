"use client";

import { useEffect, useId, useMemo, useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import {
  COMMON_ANCESTOR_MARKER,
  MAX_BRANCH_NAMES_PER_GROUP,
  buildBranchRelationGeometry,
  graphWidth,
  laneX,
} from "./branch-relation.mjs";
import { graphAncestry, type AncestrySegments } from "./graph-ancestry.mjs";
import { buildInvestigationShareUrl } from "./investigation-presets-tools.mjs";
import type {
  BranchRelationSummary,
  GraphRef,
  GraphRow,
} from "./types";
import "./graph-view.css";

export type GraphVirtualNode = {
  lane: number;
  label: string;
  summary?: string;
};

export type GraphItem = GraphRow | GraphVirtualNode;
export type GraphSelection = { hash: string; fromArrow: boolean };

export type GraphViewProps = {
  rows: GraphRow[];
  maxLane: number;
  repoPath: string | null;
  virtualNode?: GraphVirtualNode | null;
  selectedHash?: string | null;
  onSelect?: (selection: GraphSelection) => void;
  onVirtualSelect?: () => void;
  ariaLabel?: string;
  className?: string;
};

const ROW_HEIGHT = 30;
const NODE_RADIUS = 4;
const ROW_CONTENT_MIN_WIDTH = 160;

function firstParentHistory(rows: GraphRow[]) {
  const hashes = new Set<string>();
  const byHash = new Map(rows.map((row) => [row.hash, row]));
  let row = rows.find((candidate) => candidate.is_head);
  while (row) {
    hashes.add(row.hash);
    const parent = row.parents[0];
    if (parent === undefined) return { hashes, endsOutside: false };
    row = byHash.get(parent);
    if (!row) return { hashes, endsOutside: true };
  }
  return { hashes, endsOutside: false };
}

function isGraphRow(item: GraphItem): item is GraphRow {
  return "hash" in item;
}

function rowKey(item: GraphItem) {
  return isGraphRow(item) ? item.hash : "virtual-node";
}

function rowId(item: GraphItem) {
  return isGraphRow(item) ? `graph-row-${item.hash}` : "graph-row-virtual";
}

function rowLabel(item: GraphItem) {
  if (!isGraphRow(item)) return item.label;
  const refs = item.refs.map((ref) => ref.name).join(", ");
  return refs
    ? `${item.short}: ${item.subject} (${refs})`
    : `${item.short}: ${item.subject}`;
}

function middleEllipsis(value: string, max: number) {
  if (value.length <= max) return value;
  const parts = value.split("/");
  if (parts.length >= 3) {
    const prefix = `${parts[0]}/…/`;
    const suffix = parts[parts.length - 1];
    return `${prefix}${suffix.slice(-(max - prefix.length))}`;
  }
  const side = Math.floor((max - 1) / 2);
  return `${value.slice(0, side)}…${value.slice(-side)}`;
}

function connectorPath(
  fromLane: number,
  toLane: number,
  fromY: number,
  toY: number,
) {
  const fromX = laneX(fromLane);
  const toX = laneX(toLane);
  return `M ${fromX} ${fromY} L ${toX} ${toY}`;
}

const svgStyle: CSSProperties = {
  display: "block",
  flex: "0 0 auto",
  height: `${ROW_HEIGHT}px`,
};

const rowStyle: CSSProperties = {
  alignItems: "center",
  display: "flex",
  gap: "8px",
  minHeight: `${ROW_HEIGHT}px`,
  textAlign: "left",
  width: "100%",
};

type GraphSvgProps = {
  item: GraphItem;
  width: number;
  ancestry?: AncestrySegments;
  connectFromVirtualLane?: number;
  throughVirtualLane?: number;
};

function GraphSvg({
  item,
  width,
  ancestry,
  connectFromVirtualLane,
  throughVirtualLane,
}: GraphSvgProps) {
  const lane = item.lane;
  const nodeX = laneX(lane);
  const lines = isGraphRow(item)
    ? [
        ...(connectFromVirtualLane === undefined
          ? []
          : [
              {
                className: "graph-line graph-line-virtual",
                d: connectorPath(
                  connectFromVirtualLane,
                  lane,
                  0,
                  ROW_HEIGHT / 2,
                ),
                key: "virtual-in",
              },
            ]),
        ...(throughVirtualLane === undefined
          ? []
          : [
              {
                className: "graph-line graph-line-through",
                d: connectorPath(
                  throughVirtualLane,
                  throughVirtualLane,
                  0,
                  ROW_HEIGHT,
                ),
                key: "virtual-through",
              },
            ]),
        ...item.through.map((lineLane) => ({
          className: `graph-line graph-line-through${ancestry?.through.includes(lineLane) ? " graph-line-ancestry" : ""}`,
          d: connectorPath(lineLane, lineLane, 0, ROW_HEIGHT),
          key: `through-${lineLane}`,
        })),
        ...item.in_lanes.map((lineLane) => ({
          className: `graph-line graph-line-in${ancestry?.incoming.includes(lineLane) ? " graph-line-ancestry" : ""}`,
          d: connectorPath(lineLane, lane, 0, ROW_HEIGHT / 2),
          key: `in-${lineLane}`,
        })),
        ...item.out_lanes.map((lineLane, index) => ({
          className: `graph-line graph-line-out${ancestry?.outgoingIndices.includes(index) ? " graph-line-ancestry" : ""}`,
          d: connectorPath(lane, lineLane, ROW_HEIGHT / 2, ROW_HEIGHT),
          key: `out-${lineLane}-${index}`,
        })),
      ]
    : [
        {
          className: "graph-line graph-line-virtual",
          d: connectorPath(lane, lane, ROW_HEIGHT / 2, ROW_HEIGHT),
          key: "virtual-out",
        },
      ];

  return (
    <svg
      aria-hidden="true"
      className="graph-svg"
      height={ROW_HEIGHT}
      style={svgStyle}
      viewBox={`0 0 ${width} ${ROW_HEIGHT}`}
      width={width}
    >
      {lines.map((line) => (
        <path
          className={line.className}
          d={line.d}
          fill="none"
          key={line.key}
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="1.5"
        />
      ))}
      <circle
        className={
          isGraphRow(item)
            ? `graph-node graph-node-commit${ancestry?.node ? " graph-node-ancestry" : ""}`
            : "graph-node graph-node-virtual"
        }
        cx={nodeX}
        cy={ROW_HEIGHT / 2}
        fill={isGraphRow(item) ? "currentColor" : "transparent"}
        r={NODE_RADIUS}
        stroke="currentColor"
        strokeDasharray={isGraphRow(item) ? undefined : "3 2"}
        strokeWidth="1.5"
      />
    </svg>
  );
}

function RefBadges({ refs }: { refs: GraphRef[] }) {
  return (
    <span className="graph-refs" aria-label="refs">
      {refs.map((ref) => (
        <span
          className={`graph-ref graph-ref-${ref.kind} ${ref.kind}`}
          key={`${ref.kind}-${ref.name}`}
          title={ref.name}
        >
          {middleEllipsis(ref.name, 34)}
        </span>
      ))}
    </span>
  );
}

type GraphRowViewProps = {
  item: GraphItem;
  selected: boolean;
  active: boolean;
  firstParent: boolean;
  ancestry?: AncestrySegments;
  ancestryStart: boolean;
  width: number;
  onClick?: (item: GraphItem) => void;
  onMove?: (item: GraphItem, direction: -1 | 1) => void;
  connectFromVirtualLane?: number;
  throughVirtualLane?: number;
};

function GraphRowView({
  item,
  selected,
  active,
  firstParent,
  ancestry,
  ancestryStart,
  width,
  onClick,
  onMove,
  connectFromVirtualLane,
  throughVirtualLane,
}: GraphRowViewProps) {
  const interactive = onClick !== undefined;
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!interactive || !onClick) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      onMove?.(item, event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onClick(item);
    }
  };

  const commit = isGraphRow(item) ? item : null;
  const title = isGraphRow(item) ? item.subject : item.label;
  const meta = isGraphRow(item)
    ? `${item.short} · ${item.author} · ${item.date}`
    : item.summary;
  const classes = [
    "graph-row",
    selected ? "graph-row-selected" : "",
    commit?.is_head ? "graph-row-head" : "",
    commit?.is_merge ? "graph-row-merge" : "",
    firstParent ? "graph-row-first-parent" : "",
    ancestryStart ? "graph-row-ancestry-start" : "",
    !commit ? "graph-row-virtual" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      aria-label={[
        rowLabel(item),
        firstParent && "HEADの第1親履歴",
        ancestryStart && "祖先経路の起点",
        ancestry?.node && "選んだ2コミット間の祖先経路",
      ].filter(Boolean).join("、")}
      aria-current={selected ? "true" : undefined}
      aria-pressed={interactive ? selected : undefined}
      className={classes}
      id={rowId(item)}
      onClick={onClick ? () => onClick(item) : undefined}
      onKeyDown={handleKeyDown}
      role={interactive ? "button" : "group"}
      style={{ ...rowStyle, minWidth: width + ROW_CONTENT_MIN_WIDTH }}
      tabIndex={interactive ? (active ? 0 : -1) : undefined}
    >
      <GraphSvg
        item={item}
        width={width}
        ancestry={ancestry}
        connectFromVirtualLane={connectFromVirtualLane}
        throughVirtualLane={throughVirtualLane}
      />
      <div className="graph-row-content">
        <div className="graph-row-title">
          <span className="graph-row-subject">{title}</span>
          {commit && <RefBadges refs={commit.refs} />}
        </div>
        <div className="graph-row-meta">{meta}</div>
      </div>
    </div>
  );
}

type BranchRelationSummaryProps = {
  summary: BranchRelationSummary;
};

function relationPathLabel(path: GraphRow[] | null) {
  if (!path || path.length === 0) return "表示範囲外のため算出できません";
  const ancestor = path[0];
  const head = path[path.length - 1];
  const endpoint =
    ancestor.hash === head.hash
      ? ancestor.short
      : `${ancestor.short} → ${head.short}`;
  return `${endpoint}（${path.length - 1} コミット）`;
}

function BranchRelationDiagram({ summary }: BranchRelationSummaryProps) {
  const geometry = buildBranchRelationGeometry(summary);
  return (
    <svg
      aria-hidden="true"
      className="branch-relation-svg"
      height={geometry.height}
      style={{
        width: `max(100%, ${geometry.width}px)`,
        minWidth: 0,
        maxWidth: "none",
      }}
      viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      width={geometry.width}
    >
      {geometry.relations.map(({
        relation,
        branchPoints,
        defaultPoints,
        headPoint,
        branchHead,
        samePath,
        sharedHead,
        hasPath,
        branchLine,
        defaultLine,
        showCommonAncestor,
      }) => {
        const isDefault = relation.names.includes(summary.defaultBranch ?? "");
        return (
          <g key={relation.headHash}>
            {defaultLine && (
              <polyline
                className="branch-relation-line branch-relation-line-default"
                fill="none"
                points={defaultPoints
                  .map((point) => `${point.x},${point.y}`)
                  .join(" ")}
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.5"
              />
            )}
            {branchLine && (
              <polyline
                className={`branch-relation-line ${
                  isDefault
                    ? "branch-relation-line-default"
                    : "branch-relation-line-branch"
                }`}
                fill="none"
                points={branchPoints
                  .map((point) => `${point.x},${point.y}`)
                  .join(" ")}
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.5"
              />
            )}
            {showCommonAncestor && (
              <circle
                className="branch-relation-common"
                cx={branchPoints[0].x}
                cy={branchPoints[0].y}
                fill={COMMON_ANCESTOR_MARKER.fill}
                r={COMMON_ANCESTOR_MARKER.radius}
                stroke={COMMON_ANCESTOR_MARKER.stroke}
                strokeWidth={COMMON_ANCESTOR_MARKER.strokeWidth}
              />
            )}
            {hasPath &&
              defaultPoints.slice(1, -1).map((point) => (
                <circle
                  className="branch-relation-node branch-relation-node-default"
                  cx={point.x}
                  cy={point.y}
                  key={`default-${point.hash}`}
                  r="2.5"
                />
              ))}
            {hasPath &&
              !samePath &&
              branchPoints.slice(1, -1).map((point) => (
                <circle
                  className={`branch-relation-node ${
                    isDefault
                      ? "branch-relation-node-default"
                      : "branch-relation-node-branch"
                  }`}
                  cx={point.x}
                  cy={point.y}
                  key={`branch-${point.hash}`}
                  r="2.5"
                />
              ))}
            {branchHead && (
              <circle
                className={
                  isDefault || sharedHead
                    ? "branch-relation-head branch-relation-head-default"
                    : "branch-relation-head"
                }
                cx={branchHead.x}
                cy={branchHead.y}
                fill="currentColor"
                r="4"
              />
            )}
            {hasPath && !samePath && defaultPoints.length > 0 && (
              <circle
                className="branch-relation-head branch-relation-head-default"
                cx={defaultPoints[defaultPoints.length - 1].x}
                cy={defaultPoints[defaultPoints.length - 1].y}
                fill="currentColor"
                r="3"
              />
            )}
            {!hasPath && headPoint && (
              <circle
                className="branch-relation-head branch-relation-head-unavailable"
                cx={headPoint.x}
                cy={headPoint.y}
                fill="none"
                r="4"
                stroke="currentColor"
                strokeDasharray="3 2"
              />
            )}
          </g>
        );
      })}
    </svg>
  );
}

export function BranchRelationSummary({
  summary,
}: BranchRelationSummaryProps) {
  return (
    <section
      aria-labelledby="branch-relation-summary-title"
      className="branch-relation-summary"
    >
      <div className="section-head">
        <div>
          <h3 id="branch-relation-summary-title">ブランチ関係</h3>
          <div className="branch-relation-baseline">
            ベースライン: {summary.defaultBranch ? (
              <code>{summary.defaultBranch}</code>
            ) : (
              <span>特定できません</span>
            )}
          </div>
        </div>
        <span className="branch-relation-count">
          {summary.branches.reduce((count, relation) => count + relation.names.length, 0)} ブランチ / {summary.branches.length} 組
        </span>
      </div>
      {summary.unavailableReason && (
        <div className="branch-relation-note" role="status">
          {summary.unavailableReason}
        </div>
      )}
      {summary.omittedGroups > 0 && (
        <div className="branch-relation-note" role="status">
          {summary.omittedGroups} 組（{summary.omittedBranches} ブランチ）を省略しています。
        </div>
      )}
      <div className="branch-relation-diagram">
        <div
          aria-label="ブランチ関係図"
          role="group"
          style={{ flex: "0 1 300px", minWidth: 0, overflowX: "auto" }}
        >
          <BranchRelationDiagram summary={summary} />
        </div>
        <div className="branch-relation-diagram-key" aria-hidden="true">
          <span>● ベースライン</span>
          <span>● 各 HEAD</span>
          <span>○ 共通祖先</span>
        </div>
      </div>
      <ol className="branch-relation-list">
        {summary.branches.map((relation) => {
          const names = relation.names.slice(0, MAX_BRANCH_NAMES_PER_GROUP);
          const omittedNames = relation.names.length - names.length;
          const isDefault = relation.names.includes(summary.defaultBranch ?? "");
          const branchLabel = names.join(", ");
          const branchTitle = omittedNames
            ? `${branchLabel}、他 ${omittedNames} ブランチ`
            : branchLabel;
          return (
            <li className="branch-relation-item" key={relation.headHash}>
              <div className="branch-relation-item-head">
                <strong title={branchTitle}>{branchLabel}</strong>
                {isDefault && (
                  <span className="branch-relation-default">既定</span>
                )}
                {omittedNames > 0 && (
                  <details
                    className="branch-relation-group-count"
                    style={{ minWidth: 0 }}
                  >
                    <summary style={{ cursor: "pointer" }}>
                      他 {omittedNames} ブランチ
                    </summary>
                    <ul
                      style={{
                        margin: "4px 0 0",
                        overflowWrap: "anywhere",
                        paddingInlineStart: "1.5em",
                      }}
                    >
                      {relation.names.slice(MAX_BRANCH_NAMES_PER_GROUP).map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  </details>
                )}
                <code>{relation.headRow.short} HEAD</code>
              </div>
              {relation.commonAncestorRow ? (
                <div className="branch-relation-detail">
                  <span>
                    共通祖先 <code>{relation.commonAncestorRow.short}</code>
                  </span>
                  <span>
                    基準経路 <code>{relationPathLabel(relation.defaultPath)}</code>
                  </span>
                  <span>
                    {branchLabel} の経路{" "}
                    <code>{relationPathLabel(relation.branchPath)}</code>
                  </span>
                </div>
              ) : (
                <div className="branch-relation-detail">
                  <span>共通祖先と経路は表示範囲内から算出できません。</span>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function GraphView({
  rows,
  maxLane,
  repoPath,
  virtualNode = null,
  selectedHash = null,
  onSelect,
  onVirtualSelect,
  ariaLabel = "コミットグラフ",
  className,
}: GraphViewProps) {
  const width = graphWidth(maxLane);
  const items: GraphItem[] = virtualNode ? [virtualNode, ...rows] : rows;
  const virtualKey = "virtual-node";
  const isInteractive = (item: GraphItem) =>
    isGraphRow(item) ? onSelect !== undefined : onVirtualSelect !== undefined;
  const firstHash = rows[0]?.hash ?? null;
  const firstKey = virtualNode && onVirtualSelect ? virtualKey : firstHash;
  const [activeKey, setActiveKey] = useState<string | null>(
    selectedHash ?? firstKey,
  );
  const [showFirstParent, setShowFirstParent] = useState(false);
  const [shaQuery, setShaQuery] = useState("");
  const [textQuery, setTextQuery] = useState("");
  const [searchResults, setSearchResults] = useState<"sha" | "text" | null>(null);
  const [previousHash, setPreviousHash] = useState<string | null>(null);
  const [ancestryStart, setAncestryStart] = useState<Pick<GraphRow, "hash" | "short"> | null>(null);
  const headUnavailableId = useId();
  const shaPrefix = shaQuery.trim().toLowerCase();
  const shaMatches = shaPrefix ? rows.filter((row) => row.hash.startsWith(shaPrefix)) : [];
  const textTerm = textQuery.trim().toLowerCase();
  const matches = searchResults === "text"
    ? rows.flatMap((row) => {
        const matchedRefs = row.refs.filter((ref) => ref.name.toLowerCase().includes(textTerm));
        return row.subject.toLowerCase().includes(textTerm) || row.author.toLowerCase().includes(textTerm) || matchedRefs.length > 0
          ? [{ row, matchedRefs }]
          : [];
      })
    : shaMatches.map((row) => ({ row, matchedRefs: [] }));
  const searchLabel = searchResults === "text" ? "件名・参照名・作成者" : "SHA";
  const selectedRow = rows.find((row) => row.hash === selectedHash);
  const previousRow = rows.find((row) => row.hash === previousHash);
  const history = useMemo(() => showFirstParent ? firstParentHistory(rows) : null, [rows, showFirstParent]);
  const ancestry = useMemo(() => {
    if (ancestryStart === null || selectedHash === null || ancestryStart.hash === selectedHash) return null;
    return graphAncestry(rows, ancestryStart.hash, selectedHash);
  }, [ancestryStart, rows, selectedHash]);
  const firstParent = selectedRow?.parents[0];
  const secondParent = selectedRow?.parents[1];
  const buildCompareHref = (target: string) => repoPath && firstParent
    ? buildInvestigationShareUrl(`/project?${new URLSearchParams({ path: repoPath, tab: "info" })}#commit-compare`, "compare", {
        base: firstParent,
        target,
        mode: "direct",
      })
    : null;
  const compareHref = secondParent ? buildCompareHref(secondParent) : null;
  const mergeResultCompareHref = selectedRow?.is_merge ? buildCompareHref(selectedRow.hash) : null;
  useEffect(() => {
    setActiveKey((current) => {
      if (selectedHash && rows.some((row) => row.hash === selectedHash))
        return selectedHash;
      if (
        current &&
        ((current === virtualKey && firstKey === virtualKey) ||
          (onSelect !== undefined && rows.some((row) => row.hash === current)))
      ) {
        return current;
      }
      return firstKey;
    });
  }, [firstKey, onSelect, rows, selectedHash]);

  const select = (hash: string, fromArrow: boolean) => {
    setActiveKey(hash);
    onSelect?.({ hash, fromArrow });
  };
  const selectAndFocus = (row: GraphRow) => {
    select(row.hash, false);
    document.getElementById(rowId(row))?.focus();
  };
  const jumpToRow = (row: GraphRow) => {
    if (row.hash !== selectedHash) setPreviousHash(selectedRow ? selectedRow.hash : null);
    selectAndFocus(row);
  };
  const jumpToSearchResult = (row: GraphRow) => {
    setSearchResults(null);
    jumpToRow(row);
  };
  const selectVirtual = () => {
    setActiveKey(virtualKey);
    onVirtualSelect?.();
  };
  const move = (item: GraphItem, direction: -1 | 1) => {
    const index = items.findIndex(
      (candidate) => rowKey(candidate) === rowKey(item),
    );
    let nextIndex = index + direction;
    while (
      nextIndex >= 0 &&
      nextIndex < items.length &&
      !isInteractive(items[nextIndex])
    ) {
      nextIndex += direction;
    }
    const next = items[nextIndex];
    if (!next) return;
    if (isGraphRow(next)) {
      select(next.hash, true);
    } else {
      setActiveKey(virtualKey);
    }
    document.getElementById(rowId(next))?.focus();
  };
  const classes = ["graph-view", className].filter(Boolean).join(" ");
  const headIndex = rows.findIndex((row) => row.is_head);
  const headRow = headIndex === -1 ? undefined : rows[headIndex];
  const children = selectedRow ? rows.filter((row) => row.parents.includes(selectedRow.hash)) : [];

  const graphRows = (
    <div aria-label={ariaLabel} className={classes} role="group">
      {items.map((item, index) => {
        const commit = isGraphRow(item);
        const isVirtualHeadRow =
          Boolean(virtualNode) && commit && index === headIndex + 1;
        const isVirtualHeadIntermediate =
          Boolean(virtualNode) && commit && index > 0 && index < headIndex + 1;
        const interactive = isInteractive(item);
        return (
          <GraphRowView
            active={interactive && rowKey(item) === activeKey}
            ancestry={commit ? ancestry?.segments.get(item.hash) : undefined}
            ancestryStart={commit && ancestryStart?.hash === item.hash}
            connectFromVirtualLane={
              isVirtualHeadRow ? virtualNode?.lane : undefined
            }
            firstParent={commit && history?.hashes.has(item.hash) === true}
            item={item}
            key={rowKey(item)}
            onClick={
              commit
                ? onSelect
                  ? () => select(item.hash, false)
                  : undefined
                : onVirtualSelect
                  ? selectVirtual
                  : undefined
            }
            onMove={interactive ? move : undefined}
            selected={commit && selectedHash === item.hash}
            throughVirtualLane={
              isVirtualHeadIntermediate ? virtualNode?.lane : undefined
            }
            width={width}
          />
        );
      })}
    </div>
  );

  return (
    <>
      <div className="graph-first-parent-controls">
        <label>
          <input type="checkbox" checked={showFirstParent} onChange={(event) => setShowFirstParent(event.target.checked)} />
          HEADの第1親履歴
        </label>
        {onSelect && (
          <button
            className="copy"
            type="button"
            disabled={!headRow}
            aria-describedby={headRow ? undefined : headUnavailableId}
            onClick={() => {
              if (headRow) jumpToRow(headRow);
            }}
          >
            HEADへ移動
          </button>
        )}
        {history && headRow && <span role="status">{`${history.hashes.size}件${history.endsOutside ? "（取得範囲の端）" : ""}`}</span>}
        {!headRow && (onSelect || history) && (
          <span id={headUnavailableId} role="status">取得範囲にHEADがありません</span>
        )}
      </div>
      {onSelect && (
        <>
          <form className="graph-commit-search" onSubmit={(event) => {
            event.preventDefault();
            if (!shaPrefix) return;
            if (shaMatches.length === 1) jumpToSearchResult(shaMatches[0]);
            else setSearchResults("sha");
          }}>
            <label>
              コミットSHA
              <input
                type="search"
                value={shaQuery}
                onChange={(event) => {
                  setShaQuery(event.target.value);
                  if (searchResults === "sha") setSearchResults(null);
                }}
                placeholder="完全SHAまたは先頭部分"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button className="copy" type="submit" disabled={!shaPrefix}>移動</button>
          </form>
          <form className="graph-commit-search" onSubmit={(event) => {
            event.preventDefault();
            if (textTerm) setSearchResults("text");
          }}>
            <label>
              件名・参照名・作成者
              <input
                type="search"
                value={textQuery}
                onChange={(event) => {
                  setTextQuery(event.target.value);
                  if (searchResults === "text") setSearchResults(null);
                }}
                placeholder="件名の一部・PR番号・参照名・作成者名"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button className="copy" type="submit" disabled={!textTerm}>検索</button>
            <span className="graph-search-count">取得済みの {rows.length} 件が対象</span>
          </form>
          {searchResults !== null && (
            <>
              <p role="status">{matches.length === 0
                ? `一致する${searchLabel}は現在の取得範囲（${rows.length}件）にありません。`
                : `${matches.length}件が一致しました。移動先を選んでください。`}</p>
              {matches.length > 0 && (
                <ul className="graph-search-matches" aria-label={`${searchLabel}の移動先候補`}>
                  {matches.map(({ row, matchedRefs }) => (
                    <li key={row.hash}>
                      <button className="copy" type="button" onClick={() => jumpToSearchResult(row)}>
                        <code>{searchResults === "sha" ? row.hash : row.short}</code> {row.subject}
                        {searchResults === "text" && <> ／ {row.author}</>}
                        {matchedRefs.length > 0 && <> ／ <code>{matchedRefs.map((ref) => ref.name).join("、")}</code></>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </>
      )}
      {onSelect && (
        <div className="commit-meta graph-ancestry-controls">
          <button
            className="copy"
            type="button"
            disabled={ancestryStart === null && !selectedRow}
            onClick={() => setAncestryStart(ancestryStart === null && selectedRow
              ? { hash: selectedRow.hash, short: selectedRow.short }
              : null)}
          >
            {ancestryStart === null ? "選択中のコミットを祖先経路の起点にする" : "祖先経路の起点を解除"}
          </button>
          <span role="status">
            {ancestryStart !== null && (
              <>
                起点 <code>{ancestryStart.short}</code>
                {selectedHash !== ancestryStart.hash && selectedHash !== null && (
                  <> ／ 選択 <code>{selectedRow ? selectedRow.short : "未取得"}</code></>
                )}
                {ancestry === null ? " ／ もう一方のコミットを選んでください"
                  : ancestry.segments.size > 0
                    ? ancestry.incomplete
                      ? " ／ この経路を確認。ほかの経路は取得範囲外の可能性あり"
                      : " ／ 取得済みの祖先経路を強調"
                    : ancestry.incomplete
                      ? " ／ 取得範囲では確認できず"
                      : " ／ 祖先経路はありません"}
              </>
            )}
          </span>
        </div>
      )}
      {selectedRow?.is_merge && (
        <div className="commit-meta graph-parent-comparison">
          <span>第1親 <code>{firstParent ? firstParent.slice(0, 7) : "未取得"}</code> → 第2親 <code>{secondParent ? secondParent.slice(0, 7) : "未取得"}</code></span>
          {compareHref !== null && <a className="table-action graph-parent-compare-link" href={compareHref}>親同士を比較</a>}
          {mergeResultCompareHref !== null && <a className="table-action graph-parent-compare-link" href={mergeResultCompareHref}>第1親 → マージ結果</a>}
          {!repoPath && <span>リポジトリのパス未取得</span>}
        </div>
      )}
      {graphRows}
      {onSelect && (
        <div className="commit-meta">
          <button
            className="copy"
            type="button"
            disabled={!previousRow || previousRow.hash === selectedHash}
            onClick={() => {
              if (!previousRow) return;
              setPreviousHash(null);
              selectAndFocus(previousRow);
            }}
          >
            直前のジャンプ元へ戻る
          </button>
        </div>
      )}
      {onSelect && selectedRow && selectedRow.parents.length > 0 && (
        <div className="commit-meta graph-parent-navigation" role="group" aria-label="親コミットへ移動">
          {selectedRow.parents.map((hash, index) => {
            const parent = rows.find((row) => row.hash === hash);
            const label = `第${index + 1}親（${hash.slice(0, 7)}）`;
            const key = `${index}:${hash}`;
            return parent ? (
              <button
                key={key}
                className="copy"
                type="button"
                onClick={() => jumpToRow(parent)}
              >
                {label}{parent.subject} へ移動
              </button>
            ) : (
              <span key={key}>{label}は表示範囲外です</span>
            );
          })}
        </div>
      )}
      {onSelect && selectedRow && (
        <div className="commit-meta graph-child-navigation" role="group" aria-label="子コミットへ移動">
          {children.length === 0 ? <span>取得範囲内に子コミットはありません</span> : children.map((child) => (
            <button
              key={child.hash}
              className="copy"
              type="button"
              onClick={() => jumpToRow(child)}
            >
              子（{child.short}）{child.subject} へ移動
            </button>
          ))}
        </div>
      )}
    </>
  );
}

export default GraphView;
