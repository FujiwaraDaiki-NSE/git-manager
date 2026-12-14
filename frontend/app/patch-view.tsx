"use client";

import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { pairedLineChanges, sideBySideRows } from "./side-by-side.mjs";
import CopyButton from "./copy-button";
import { combinedParentCount, parsePatch } from "./parse-patch.mjs";
import { buildHunkCopy, findPatchMatches, patchHeaderChanges, selectPatchRows, splitPatchByFile, summarizePatchSection } from "./patch-tools.mjs";
import {
  buildVisiblePatch,
  filterPatchReviewEntries,
  PATCH_REVIEW_FILE_KINDS,
  patchReviewProgress,
  sortPatchReviewEntries,
} from "./patch-review-tools.mjs";
import "./patch-tools.css";

const PATCH_PAGE_LINES = 300;

type PatchSection = ReturnType<typeof parsePatch>[number];
type PatchMatch = {
  sectionIndex: number;
  lineIndex: number;
  offset: number;
  length: number;
  id: string;
};
type PatchFileKind = typeof PATCH_REVIEW_FILE_KINDS[number];
type PatchFileSort = "original" | "path" | "changes";
type PatchSearchLineKind = "all" | "addition" | "deletion";
type PatchReviewEntry = { section: PatchSection; index: number };
type PatchChangeRange = { start: number; end: number };
type PatchLineSide = "oldLine" | "newLine";

const EMPTY_REVIEWED = new Set<number>();
const PATCH_FILE_KIND_LABELS: Record<PatchFileKind, string> = {
  all: "すべて",
  text: "テキスト変更",
  binary: "バイナリ",
  metadata: "本文差分なし",
};

function hunkLabel(text: string) {
  const match = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
  if (match === null) return text;
  const context = match[3].trim();
  return `旧 ${match[1]}行 / 新 ${match[2]}行${context ? ` · ${context}` : ""}`;
}

function scrollToPatchRow(container: HTMLDivElement | null, lineIndex: number, focus: boolean, block: "nearest" | "center", side?: PatchLineSide) {
  const row = container?.querySelector<HTMLElement>(`[data-patch-row="${lineIndex}"]${side === undefined ? "" : `[data-patch-side="${side}"]`}`);
  if (!container || !row) return;
  row.scrollIntoView({ block, inline: "nearest" });
  if (block === "nearest") container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top;
  if (focus) row.focus({ preventScroll: true });
}

function PatchText({ line, matches, activeMatchId, showWhitespace, changeRange }: { line: PatchSection["lines"][number]; matches: PatchMatch[]; activeMatchId: string | null; showWhitespace: boolean; changeRange: PatchChangeRange | null }) {
  const { text, prefixLength } = line;
  const decorate = showWhitespace && prefixLength > 0;
  if (!decorate && matches.length === 0 && changeRange === null) return <>{text}</>;

  const bodyEnd = text.endsWith("\r") ? text.length - 1 : text.length;
  let trailingStart = bodyEnd;
  if (decorate) {
    while (trailingStart > prefixLength && (text[trailingStart - 1] === " " || text[trailingStart - 1] === "\t")) trailingStart--;
  }
  // Search offsets include the prefix. Decorate only the body inside each raw slice.
  const renderText = (start: number, end: number) => {
    if (!decorate) return text.slice(start, end);
    const pieces: React.ReactNode[] = [];
    let cursor = start;
    for (let index = Math.max(start, prefixLength); index < Math.min(end, bodyEnd); index++) {
      const character = text[index];
      if (character !== "\t" && (character !== " " || index < trailingStart)) continue;
      if (cursor < index) pieces.push(text.slice(cursor, index));
      pieces.push(<span className="patch-whitespace" data-symbol={character === "\t" ? "→" : "·"} key={index}>{character}</span>);
      cursor = index + 1;
    }
    if (cursor < end) pieces.push(text.slice(cursor, end));
    return pieces;
  };

  const renderRange = (start: number, end: number) => {
    if (changeRange === null || changeRange.start >= end || changeRange.end <= start) return renderText(start, end);
    const changeStart = Math.max(start, changeRange.start);
    const changeEnd = Math.min(end, changeRange.end);
    return <Fragment key={start}>
      {renderText(start, changeStart)}
      <span className="patch-inline-change">{renderText(changeStart, changeEnd)}</span>
      {renderText(changeEnd, end)}
    </Fragment>;
  };

  const pieces: React.ReactNode[] = [];
  let cursor = 0;
  matches.forEach((match, index) => {
    if (match.offset > cursor) pieces.push(renderRange(cursor, match.offset));
    pieces.push(<mark className={`patch-match${activeMatchId === match.id ? " patch-match-active" : ""}`} aria-current={activeMatchId === match.id ? "true" : undefined} key={`${match.id}-${index}`}>{renderRange(match.offset, match.offset + match.length)}</mark>);
    cursor = match.offset + match.length;
  });
  if (cursor < text.length) pieces.push(renderRange(cursor, text.length));
  if (decorate && bodyEnd === prefixLength) {
    pieces.push(<span className="patch-whitespace" data-symbol="∅" aria-hidden="true" key="empty" />);
  }
  return <>{pieces}</>;
}

function PatchLines({ section, rawSection, partial, wrap, changedOnly, revealContext, matches, activeSelection, sideBySide, showWhitespace, targetLineIndex }: { section: PatchSection; rawSection: string; partial: boolean; wrap: boolean; changedOnly: boolean; revealContext: () => void; matches: PatchMatch[]; activeSelection: { id: string } | null; sideBySide: boolean; showWhitespace: boolean; targetLineIndex: number }) {
  const [limit, setLimit] = useState(PATCH_PAGE_LINES);
  const [hunkSelection, setHunkSelection] = useState<{ section: PatchSection; lineIndex: number } | null>(null);
  const [lineStatus, setLineStatus] = useState("");
  const hunkIndexId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const focusRow = useRef<{ lineIndex: number; side?: PatchLineSide } | null>(null);
  const pendingTarget = useRef(targetLineIndex >= 0);
  const selectedLines = useMemo(() => selectPatchRows(section.lines, changedOnly), [section.lines, changedOnly]);
  const hunks = useMemo(() => selectedLines.flatMap(({ line, lineIndex }, position) =>
    line.kind === "hunk" ? [{ label: hunkLabel(line.text), lineIndex, position }] : [],
  ), [selectedLines]);
  const combinedHunk = hunks.find(({ label }) => label.startsWith("@@@"));
  const parentCount = combinedHunk === undefined ? 0 : combinedParentCount(combinedHunk.label);
  const parents = Array.from({ length: parentCount }, (_, index) => `親${index + 1}`).join("、");
  const combinedDescription = `行頭の ${parentCount} 列は、左から ${parents} との比較です。`;
  const useSideBySide = sideBySide && parentCount === 0;
  const selectedHunkIndex = hunkSelection?.section === section
    ? hunks.findIndex(({ lineIndex }) => lineIndex === hunkSelection.lineIndex)
    : -1;
  const hunkCopy = useMemo(() => selectedHunkIndex === -1 ? null :
    buildHunkCopy(rawSection, section, hunks[selectedHunkIndex].lineIndex),
  [rawSection, section, hunks, selectedHunkIndex]);
  const lineMatches = useMemo(() => {
    const grouped = new Map<number, PatchMatch[]>();
    for (const match of matches) {
      const current = grouped.get(match.lineIndex);
      if (current) current.push(match); else grouped.set(match.lineIndex, [match]);
    }
    return grouped;
  }, [matches]);
  const activeMatchId = activeSelection === null ? null : activeSelection.id;
  const activeMatch = matches.find((match) => match.id === activeMatchId) ?? null;
  const activePosition = activeMatch === null ? -1 : selectedLines.findIndex(({ lineIndex }) => lineIndex === activeMatch.lineIndex);
  const count = Math.min(limit, selectedLines.length);

  useLayoutEffect(() => {
    const targetPosition = pendingTarget.current ? selectedLines.findIndex(({ lineIndex }) => lineIndex === targetLineIndex) : -1;
    const scrollPosition = Math.max(activePosition, targetPosition);
    if (scrollPosition >= count) {
      const next = Math.min(Math.ceil((scrollPosition + 1) / PATCH_PAGE_LINES) * PATCH_PAGE_LINES, selectedLines.length);
      if (next > limit) {
        setLimit(next);
        return;
      }
    }
    const row = focusRow.current;
    focusRow.current = null;
    const activeRowIndex = activePosition >= 0 && activePosition < count ? activeMatch?.lineIndex ?? null : null;
    if (row !== null) scrollToPatchRow(containerRef.current, row.lineIndex, true, "nearest", row.side);
    else if (activeRowIndex !== null) scrollToPatchRow(containerRef.current, activeRowIndex, false, "nearest");
    else if (targetPosition >= 0) scrollToPatchRow(containerRef.current, targetLineIndex, false, "center");
    pendingTarget.current = false;
  }, [activeSelection, activeMatch, activePosition, count, limit, selectedLines, targetLineIndex]);

  const revealRow = (lineIndex: number, position: number, side?: PatchLineSide) => {
    if (position < count) {
      scrollToPatchRow(containerRef.current, lineIndex, true, "nearest", side);
    } else {
      focusRow.current = { lineIndex, side };
      setLimit(Math.ceil((position + 1) / PATCH_PAGE_LINES) * PATCH_PAGE_LINES);
    }
  };

  const goToLine = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = event.currentTarget.elements;
    const side = (fields.namedItem("side") as HTMLSelectElement).value as PatchLineSide;
    const number = (fields.namedItem("line") as HTMLInputElement).valueAsNumber;
    const label = side === "oldLine" ? "旧版" : "新版";
    const lineIndex = section.lines.findIndex((line) => line[side] === number);
    if (lineIndex === -1) {
      setLineStatus(partial
        ? `${label}の ${number} 行目は取得済みの差分に含まれていません。`
        : `${label}の ${number} 行目はこのファイルの差分に含まれていません。`);
      return;
    }
    setLineStatus(`${label}の ${number} 行目を表示しました。`);
    const column = useSideBySide ? side : undefined;
    const position = selectedLines.findIndex((row) => row.lineIndex === lineIndex);
    if (position >= 0) {
      revealRow(lineIndex, position, column);
    } else {
      focusRow.current = { lineIndex, side: column };
      setLimit(Math.max(limit, Math.ceil((lineIndex + 1) / PATCH_PAGE_LINES) * PATCH_PAGE_LINES));
      revealContext();
    }
  };

  const show = (next: number) => {
    const focusPosition = next > limit ? count : 0;
    const focusLine = selectedLines[focusPosition];
    focusRow.current = focusLine === undefined ? null : { lineIndex: focusLine.lineIndex };
    setLimit(next);
  };

  return <>
    {hunks.length > 0 && <div className="patch-hunk-index">
      <label htmlFor={hunkIndexId}>ハンク目次</label>
      <div>
        <select id={hunkIndexId} value="" onChange={(event) => {
          const hunk = hunks.find(({ lineIndex }) => String(lineIndex) === event.target.value);
          if (!hunk) return;
          setHunkSelection({ section, lineIndex: hunk.lineIndex });
          revealRow(hunk.lineIndex, hunk.position);
        }}>
          <option value="" disabled>移動先を選択</option>
          {hunks.map(({ label, lineIndex }, index) => <option key={lineIndex} value={lineIndex}>
            {label.startsWith("@@@") ? label : `${index + 1}. ${label}`}
          </option>)}
        </select>
        {hunkCopy !== null && <CopyButton value={hunkCopy} label={`ハンク ${selectedHunkIndex + 1} をコピー`} />}
      </div>
    </div>}
    {parentCount === 0 && hunks.length > 0 && <form className="patch-line-jump" onSubmit={goToLine}>
      <label>対象の版<select name="side"><option value="oldLine">旧版</option><option value="newLine">新版</option></select></label>
      <label>行番号<input name="line" type="number" min="1" required /></label>
      <button type="submit">行へ移動</button>
      <span role="status">{lineStatus}</span>
    </form>}
    {parentCount > 0 && <p className="patch-merge-legend">{combinedDescription} 「+」その親からの追加、「-」その親からの削除、「空白」その親との差分なし</p>}
    <div ref={containerRef} className={`patch-lines${useSideBySide ? " patch-lines-side-by-side" : ""}${wrap ? " patch-wrap" : ""}${changedOnly ? " patch-lines-changed-only" : ""}`} tabIndex={0} role="region" aria-label={`${section.title} の差分（${parentCount > 0 ? combinedDescription : "左: 変更前、右: 変更後の行番号"}）`}>
      {useSideBySide ? <div className="patch-side-by-side">
        <div className="patch-side-heading"><span>変更前</span><span>変更後</span></div>
        {sideBySideRows(selectedLines.slice(0, count)).map((pair, index) => {
          const changeRanges = pairedLineChanges(pair.left?.line ?? null, pair.right?.line ?? null);
          return <div className="patch-side-row" key={index}>
            {pair.shared ? <pre className={`patch-side-shared patch-${pair.shared.line.kind}`} data-patch-row={pair.shared.lineIndex} tabIndex={-1}><PatchText line={pair.shared.line} matches={lineMatches.get(pair.shared.lineIndex) ?? []} activeMatchId={activeMatchId} showWhitespace={showWhitespace} changeRange={null} /></pre>
              : [pair.left, pair.right].map((row, side) => {
                const isTarget = side === 1 && row?.lineIndex === targetLineIndex;
                return <div key={side} className={`patch-side-cell${row ? ` patch-${row.line.kind}` : " patch-side-empty"}${isTarget || (row && row.lineIndex === activeMatch?.lineIndex) ? " patch-line-active" : ""}`} data-patch-row={row?.lineIndex} data-patch-side={side === 0 ? "oldLine" : "newLine"} aria-current={isTarget ? "true" : undefined} tabIndex={-1}>
                  <span className="patch-number" aria-hidden="true">{row ? side === 0 ? row.line.oldLine : row.line.newLine : null}</span>
                  <pre className="patch-side-text">{row && <PatchText line={row.line} matches={lineMatches.get(row.lineIndex) ?? []} activeMatchId={activeMatchId} showWhitespace={showWhitespace} changeRange={changeRanges[side]} />}</pre>
                </div>;
              })}
          </div>;
        })}
      </div> : <>      <pre>{selectedLines.slice(0, count).map(({ line, lineIndex }) => {
        const matchesForLine = lineMatches.get(lineIndex) ?? [];
        return <span className={`patch-line patch-${line.kind}${lineIndex === targetLineIndex || activeMatch?.lineIndex === lineIndex ? " patch-line-active" : ""}`} data-patch-row={lineIndex} tabIndex={-1} key={lineIndex} aria-current={lineIndex === targetLineIndex ? "true" : undefined} data-patch-active={activeMatch?.lineIndex === lineIndex ? "true" : undefined}>
          <span className="patch-number" aria-hidden="true">{line.oldLine}</span>
          <span className="patch-number" aria-hidden="true">{line.newLine}</span>
          <span className="patch-text"><PatchText line={line} matches={matchesForLine} activeMatchId={activeMatchId} showWhitespace={showWhitespace} changeRange={null} />{lineIndex < section.lines.length - 1 ? "\n" : ""}</span>
        </span>;
      })}</pre></>}

    </div>
    {selectedLines.length > PATCH_PAGE_LINES && <div className="patch-more">
      <span role="status">{changedOnly ? "変更行" : "差分"} {count.toLocaleString()} / {selectedLines.length.toLocaleString()} 行を表示{changedOnly ? "（コンテキスト行は非表示）" : ""}</span>
      {count < selectedLines.length ? <>
        <button type="button" onClick={() => show(Math.min(limit + PATCH_PAGE_LINES, selectedLines.length))}>次の{Math.min(PATCH_PAGE_LINES, selectedLines.length - count)}行を表示</button>
        {selectedLines.length - count > PATCH_PAGE_LINES && <button type="button" onClick={() => show(selectedLines.length)}>すべての行を表示</button>}
      </> : <button type="button" onClick={() => show(PATCH_PAGE_LINES)}>先頭{PATCH_PAGE_LINES}行のみ表示</button>}
    </div>}
  </>;
}

function FileSummary({ section, partial }: { section: PatchSection; partial: boolean }) {
  const summary = summarizePatchSection(section);
  if (summary.binary) return <span className="patch-file-summary patch-file-summary-empty" aria-label="バイナリ差分（テキスト行なし）"><span className="patch-file-stat patch-file-stat-binary">バイナリ</span><span>テキスト行なし</span></span>;
  if (summary.hasCombinedHunk) return <span className="patch-file-summary"><span className="patch-file-stat">複数親の差分</span></span>;
  if (!summary.hasTextLines || (summary.additions === 0 && summary.deletions === 0)) {
    const label = partial ? "取得分にテキスト差分なし" : "テキスト差分なし";
    return <span className="patch-file-summary patch-file-summary-empty" aria-label={label}><span className="patch-file-stat">{label}</span></span>;
  }
  return <span className="patch-file-summary" aria-label={`${partial ? "取得分 " : ""}追加 ${summary.additions} 行、削除 ${summary.deletions} 行`}>
    {partial && <span>取得分</span>}
    <span className="patch-file-stat patch-file-stat-addition"><strong aria-hidden="true">＋</strong>{summary.additions.toLocaleString()}</span>
    <span className="patch-file-stat patch-file-stat-deletion"><strong aria-hidden="true">−</strong>{summary.deletions.toLocaleString()}</span>
  </span>;
}

export default function PatchView({ patch, patchComplete, targetNewLine }: { patch: string; patchComplete: boolean; targetNewLine?: number }) {
  const sections = useMemo(() => parsePatch(patch), [patch]);
  // The blame introduction passes a patch scoped to one file.
  const targetLineIndex = useMemo(() => targetNewLine === undefined || sections.length === 0
    ? -1 : sections[0].lines.findIndex((line) => line.newLine === targetNewLine), [sections, targetNewLine]);
  const sectionPatches = useMemo(() => splitPatchByFile(patch), [patch]);
  const indexedSections = useMemo<PatchReviewEntry[]>(() => sections.map((section, index) => ({ section, index })), [sections]);
  const [wrap, setWrap] = useState(false);
  const [showWhitespace, setShowWhitespace] = useState(false);
  const [layout, setLayout] = useState("unified");
  const [wide, setWide] = useState(false);
  useEffect(() => { const media = window.matchMedia("(min-width: 900px)"); const update = () => setWide(media.matches); update(); media.addEventListener("change", update); return () => media.removeEventListener("change", update); }, []);
  const [changedOnly, setChangedOnly] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [fileKind, setFileKind] = useState<PatchFileKind>("all");
  const [fileSort, setFileSort] = useState<PatchFileSort>("original");
  const [hideReviewed, setHideReviewed] = useState(false);
  const [reviewState, setReviewState] = useState<{ patch: string; indexes: Set<number> }>({ patch, indexes: new Set() });
  const [contentQuery, setContentQuery] = useState("");
  const [searchLineKind, setSearchLineKind] = useState<PatchSearchLineKind>("all");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState("");
  const fileSearchRef = useRef<HTMLInputElement>(null);
  const contentSearchRef = useRef<HTMLInputElement>(null);
  const hideReviewedRef = useRef<HTMLInputElement>(null);
  const reviewProgressRef = useRef<HTMLSpanElement>(null);
  const patchResultsId = `patch-results-${useId().replaceAll(":", "")}`;
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set([0]));
  const [activeSelection, setActiveSelection] = useState<{ id: string } | null>(null);

  const reviewedIndexes = reviewState.patch === patch ? reviewState.indexes : EMPTY_REVIEWED;
  const normalizedFileQuery = fileQuery.trim().toLocaleLowerCase();
  const visible = useMemo(() => {
    const filteredByKind = filterPatchReviewEntries(indexedSections, fileKind, patchComplete);
    const filteredByName = filteredByKind.filter(({ section }) => section.title.toLocaleLowerCase().includes(normalizedFileQuery));
    const filteredByReview = hideReviewed ? filteredByName.filter(({ index }) => !reviewedIndexes.has(index)) : filteredByName;
    return sortPatchReviewEntries(filteredByReview, fileSort);
  }, [fileKind, fileSort, hideReviewed, indexedSections, normalizedFileQuery, patchComplete, reviewedIndexes]);
  const visibleIndexes = useMemo(() => visible.map(({ index }) => index), [visible]);
  const visiblePatchPartial = !patchComplete && visibleIndexes.includes(sections.length - 1);
  const matches = useMemo(() => findPatchMatches(sections, contentQuery, { changedOnly, lineKind: searchLineKind, sectionIndexes: visibleIndexes, caseSensitive, wholeWord }), [changedOnly, searchLineKind, contentQuery, sections, visibleIndexes, caseSensitive, wholeWord]);
  const matchesBySection = useMemo(() => {
    const grouped = new Map<number, PatchMatch[]>();
    for (const match of matches) {
      const current = grouped.get(match.sectionIndex);
      if (current) current.push(match); else grouped.set(match.sectionIndex, [match]);
    }
    return grouped;
  }, [matches]);
  const activeMatchIndex = matches.findIndex((match) => match.id === activeSelection?.id);
  const filesFiltered = normalizedFileQuery !== "" || fileKind !== "all" || hideReviewed;
  const noMatchesLabel = patchComplete ? "一致する行がありません" : "取得済みの差分内に一致なし";

  useEffect(() => {
    if (matches.length === 0) {
      setActiveSelection(null);
      return;
    }
    setActiveSelection((current) => matches.some((match) => match.id === current?.id) ? current : { id: matches[0].id });
    setExpanded((current) => {
      const next = new Set(current);
      for (const match of matches) next.add(match.sectionIndex);
      return next;
    });
  }, [matches]);

  useEffect(() => {
    if (sections.length === 0) return;
    setExpanded((current) => current.size > 0 && [...current].every((index) => index < sections.length) ? current : new Set([0]));
  }, [sections]);

  useEffect(() => {
    setReviewState({ patch, indexes: new Set() });
    setDownloadStatus("");
  }, [patch]);

  const reviewProgress = useMemo(() => patchReviewProgress(sections.length, reviewedIndexes), [reviewedIndexes, sections.length]);

  const focusNextReview = (button: HTMLButtonElement) => {
    const nextButton = button.closest(".patch-file")?.nextElementSibling?.querySelector<HTMLButtonElement>(".patch-review-toggle");
    const hideReviewedInput = hideReviewedRef.current;
    if (nextButton) nextButton.focus();
    else if (hideReviewedInput?.closest("details")?.open) hideReviewedInput.focus();
    else reviewProgressRef.current?.focus();
  };

  const toggleReviewed = (index: number) => {
    setReviewState((current) => {
      const indexes = current.patch === patch ? new Set(current.indexes) : new Set<number>();
      if (indexes.has(index)) indexes.delete(index); else indexes.add(index);
      return { patch, indexes };
    });
  };

  const downloadVisiblePatch = () => {
    const value = buildVisiblePatch(sectionPatches, visible);
    if (value === "") {
      setDownloadStatus("表示中のファイルがありません。");
      return;
    }
    const url = URL.createObjectURL(new Blob([value], { type: "text/x-patch;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = visiblePatchPartial ? "gitdash-visible-partial.patch" : "gitdash-visible.patch";
    anchor.click();
    URL.revokeObjectURL(url);
    setDownloadStatus(`${visible.length.toLocaleString()} ファイルの${visiblePatchPartial ? "取得済みの部分パッチ" : "パッチ"}保存を開始しました。表示順に関係なく元のパッチ順を保持しています。`);
  };

  const activateMatch = (match: PatchMatch) => {
    setActiveSelection({ id: match.id });
    setExpanded((value) => new Set(value).add(match.sectionIndex));
  };

  const goToMatch = (direction: 1 | -1) => {
    if (matches.length === 0) return;
    const nextIndex = activeMatchIndex < 0 ? (direction === 1 ? 0 : matches.length - 1) : (activeMatchIndex + direction + matches.length) % matches.length;
    activateMatch(matches[nextIndex]);
    contentSearchRef.current?.focus();
  };

  if (!sections.length) return <p className="patch-empty">表示できるテキスト差分はありません。マージやバイナリの変更では、テキスト差分がない場合があります。</p>;
  return <section className="patch-view" aria-label="コミットの差分">
    {targetNewLine !== undefined && targetLineIndex === -1 && <p className="patch-empty" role="status">
      {patchComplete ? `変更後の ${targetNewLine}行目は、このファイルの差分に含まれていません。`
        : `差分の一部が省略されたため、変更後の ${targetNewLine}行目は取得範囲に見つかりません。`}
    </p>}
    <div className="patch-search">
      {sections.length > 1 && <div className="patch-search-group patch-file-search">
        <label>差分ファイルを検索<input ref={fileSearchRef} type="search" value={fileQuery} onChange={(event) => setFileQuery(event.target.value)} placeholder="ファイル名・パス" /></label>
        <button type="button" disabled={!fileQuery} onClick={() => { setFileQuery(""); fileSearchRef.current?.focus(); }}>クリア</button>
        <span role="status">{visible.length} / {sections.length} ファイル</span>
      </div>}
      <div className="patch-search-group patch-content-search">
        <label>差分の内容を検索<input ref={contentSearchRef} type="search" value={contentQuery} onChange={(event) => setContentQuery(event.target.value)} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key !== "Enter") return;
          event.preventDefault();
          goToMatch(event.shiftKey ? -1 : 1);
        }} placeholder="追加行・削除行・ヘッダーの内容" aria-controls={patchResultsId} /></label>
        <label className="patch-search-line-kind">検索対象<select value={searchLineKind} onChange={(event) => setSearchLineKind(event.target.value as PatchSearchLineKind)}>
          <option value="all">すべて</option>
          <option value="addition">追加行</option>
          <option value="deletion">削除行</option>
        </select></label>
        <button type="button" disabled={!contentQuery} onClick={() => { setContentQuery(""); contentSearchRef.current?.focus(); }}>クリア</button>
        <button type="button" aria-label="前の差分検索結果へ" disabled={!matches.length} onClick={() => goToMatch(-1)}>前へ</button>
        <button type="button" aria-label="次の差分検索結果へ" disabled={!matches.length} onClick={() => goToMatch(1)}>次へ</button>
        <button type="button" aria-pressed={caseSensitive} onClick={() => setCaseSensitive((value) => !value)}>大文字・小文字を区別</button>
        <button type="button" aria-pressed={wholeWord} title="前後に文字・数字・結合文字・アンダースコア・$がない一致を検索します" onClick={() => setWholeWord((value) => !value)}>単語単位で検索</button>
        <span role="status" aria-live="polite">{contentQuery === "" ? "差分内容を検索" : <>
          {matches.length === 0 ? noMatchesLabel : activeMatchIndex < 0 ? `${matches.length} 件の一致候補` : `${activeMatchIndex + 1} / ${matches.length} 件`}
          {filesFiltered && "（表示中のファイルのみ）"}
        </>}</span>
        {matchesBySection.size > 0 && <label className="patch-search-files">一致ファイル
          <select value="" onChange={(event) => {
            const fileMatches = matchesBySection.get(Number(event.target.value));
            if (fileMatches) activateMatch(fileMatches[0]);
          }}>
            <option value="" disabled>移動先を選択</option>
            {visible.filter(({ index }) => matchesBySection.has(index)).map(({ section, index }) =>
              <option key={index} value={index}>{section.title}</option>)}
          </select>
        </label>}
      </div>
    </div>
    <div className="patch-toolbar">
      <label>差分表示 <select value={wide ? layout : "unified"} disabled={!wide} onChange={e => setLayout(e.target.value)}><option value="unified">unified</option><option value="side-by-side">左右比較</option></select></label>{!wide && <span>狭い画面ではunified表示</span>}
      <span className="patch-legend"><span>＋ 追加</span><span>− 削除</span></span>
      <button type="button" aria-pressed={changedOnly} onClick={() => setChangedOnly((value) => !value)}>{changedOnly ? "すべての行を表示" : "変更行のみ"}</button>
      <button type="button" aria-pressed={wrap} onClick={() => setWrap((value) => !value)}>行を折り返す</button>
      <button type="button" aria-pressed={showWhitespace} title="∅ 空行、→ タブ、· 行末の半角空白" onClick={() => setShowWhitespace((value) => !value)}>空白を可視化</button>
      <details className="patch-advanced"><summary>詳細</summary>      {sections.length > 1 && <div className="patch-review-controls" aria-label="差分ファイルの表示設定">
        <label>内容<select value={fileKind} onChange={(event) => setFileKind(event.target.value as PatchFileKind)}>
          {PATCH_REVIEW_FILE_KINDS.map((kind) => <option key={kind} value={kind}>{PATCH_FILE_KIND_LABELS[kind]}</option>)}
        </select></label>
        <label>並び順<select value={fileSort} onChange={(event) => setFileSort(event.target.value as PatchFileSort)}>
          <option value="original">元の順序</option>
          <option value="path">パス順</option>
          <option value="changes">変更行数の多い順</option>
        </select></label>
        <label className="patch-review-checkbox"><input ref={hideReviewedRef} type="checkbox" checked={hideReviewed} onChange={(event) => setHideReviewed(event.target.checked)} />レビュー済みを隠す</label>
      </div>}
      {sections.length > 1 && <button type="button" disabled={!visible.length} onClick={() => setExpanded((current) => {
        const collapse = visible.every(({ index }) => current.has(index));
        const next = new Set(current);
        for (const { index } of visible) { if (collapse) next.delete(index); else next.add(index); }
        return next;
      })}>{visible.length > 0 && visible.every(({ index }) => expanded.has(index)) ? "表示中を折りたたむ" : "表示中を展開"}</button>}
      <CopyButton value={patch} label={patchComplete ? "差分全体をコピー" : "取得済みの部分差分をコピー"} />
      <button className="patch-export-button" type="button" disabled={!visible.length} onClick={downloadVisiblePatch}>{visiblePatchPartial ? "表示中のファイルの取得済み部分をパッチ保存" : "表示中のファイルをパッチ保存"}</button>
</details>
      <span className="patch-active-conditions" role="status">内容: {PATCH_FILE_KIND_LABELS[fileKind]} · 並び順: {fileSort === "original" ? "元の順序" : fileSort === "path" ? "パス順" : "変更行数順"}{hideReviewed ? " · レビュー済みを非表示" : ""}{changedOnly ? " · 変更行のみ" : ""}</span>
      <span ref={reviewProgressRef} tabIndex={-1} className="patch-review-progress" role="status" aria-live="polite">レビュー済み {reviewProgress.reviewed.toLocaleString()} / {reviewProgress.total.toLocaleString()} ファイル</span>
      {downloadStatus && <span className="patch-download-status" role="status" aria-live="polite">{downloadStatus}</span>}
      <span className="patch-view-note" role="status">レビュー済みの印はこの画面だけの表示状態です。Gitの状態は変更しません。{changedOnly ? " コンテキスト行を非表示中。hunkヘッダーと変更行、行番号は表示しています。" : ""}</span>
    </div>
    {visible.length === 0 && <p className="patch-empty">表示条件に一致する差分ファイルがありません。検索・内容フィルター・レビュー済みを隠す設定を確認してください。</p>}
    <div id={patchResultsId}>
      {visible.map(({ section, index }) => {
        const sectionMatches = matchesBySection.get(index) ?? [];
        const rawSection = sectionPatches[index];
        const partial = !patchComplete && index === sections.length - 1;
        const { renamed, modeChange } = patchHeaderChanges(section, partial);
        return <details className="patch-file" key={index} open={expanded.has(index)} onToggle={(event) => {
          const open = event.currentTarget.open;
          setExpanded((current) => {
            if (current.has(index) === open) return current;
            const next = new Set(current);
            if (open) next.add(index); else next.delete(index);
            return next;
          });
        }}>
          <summary title={section.title}>
            <span className="patch-file-title">{section.title}</span>
            <FileSummary section={section} partial={partial} />
            {(renamed || modeChange !== null) && <span className="patch-file-summary patch-header-changes">
              {renamed && <span className="patch-file-stat">名前変更</span>}
              {modeChange !== null && <span className="patch-file-stat">モード {modeChange}</span>}
            </span>}
            <button className={`patch-review-toggle${reviewedIndexes.has(index) ? " is-reviewed" : ""}`} type="button" aria-pressed={reviewedIndexes.has(index)} aria-label={`${section.title}を${reviewedIndexes.has(index) ? "未レビューに戻す" : "レビュー済みにする"}`} onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (hideReviewed) focusNextReview(event.currentTarget);
              toggleReviewed(index);
            }}>
              {reviewedIndexes.has(index) ? "レビュー済み" : "未レビュー"}
            </button>
            <span className="patch-file-copy" onClick={(event) => { event.preventDefault(); event.stopPropagation(); }} onKeyDown={(event) => event.stopPropagation()}><CopyButton value={rawSection} label={`${section.title} の差分をコピー`} /></span>
          </summary>
          {expanded.has(index) && <PatchLines sideBySide={wide && layout === "side-by-side"} section={section} rawSection={rawSection} partial={partial} wrap={wrap} changedOnly={changedOnly} revealContext={() => setChangedOnly(false)} matches={sectionMatches} activeSelection={activeMatchIndex >= 0 && matches[activeMatchIndex].sectionIndex === index ? activeSelection : null} showWhitespace={showWhitespace} targetLineIndex={index === 0 ? targetLineIndex : -1} />}
        </details>;
      })}
    </div>
  </section>;
}
