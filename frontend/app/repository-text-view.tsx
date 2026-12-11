"use client";

import { useEffect, useId, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import CopyButton from "./copy-button";
import { buildRepositoryFileRangeHref, buildRepositoryGitHubRangeHref } from "./repository-files-tools.mjs";
import {
  findRepositoryTextMatches,
  indexRepositoryTextMatches,
  parseRepositoryLineNumber,
  repositoryMarkdownHeadings,
  repositoryTextBlameRangeError,
  repositoryTextLineAtOffset,
  repositoryTextMatchRows,
  repositoryTextRange,
  repositoryTextRangeEndsInPartialLine,
  REPOSITORY_TEXT_PAGE_LINES,
  splitRepositoryText,
  visibleRepositoryWhitespace,
} from "./repository-text-tools.mjs";
import "./repository-text-view.css";

type RepositoryTextLine = ReturnType<typeof splitRepositoryText>[number];
type RepositoryTextLineMatch = { offset: number; length: number; id: string };

const firstPage = { start: 0, end: REPOSITORY_TEXT_PAGE_LINES };

function pageForLine(line: number) {
  const start = Math.floor((line - 1) / REPOSITORY_TEXT_PAGE_LINES) * REPOSITORY_TEXT_PAGE_LINES;
  return { start, end: start + REPOSITORY_TEXT_PAGE_LINES };
}

function displayText(value: string, showWhitespace: boolean, keyPrefix: string): ReactNode {
  if (!showWhitespace || (!value.includes(" ") && !value.includes("\t"))) return visibleRepositoryWhitespace(value, showWhitespace);
  const pieces: ReactNode[] = [];
  let plain = "";
  const flush = () => {
    if (plain !== "") {
      pieces.push(plain);
      plain = "";
    }
  };
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === " ") {
      flush();
      pieces.push(<span className="repository-text-space" aria-label="空白" key={`${keyPrefix}-space-${index}`}>·</span>);
    } else if (character === "\t") {
      flush();
      pieces.push(<span className="repository-text-tab" aria-label="タブ" key={`${keyPrefix}-tab-${index}`}>⇥</span>);
    } else {
      plain += character;
    }
  }
  flush();
  return pieces;
}

function renderLineContent(
  line: RepositoryTextLine,
  matches: RepositoryTextLineMatch[],
  activeMatchId: string | null,
  showWhitespace: boolean,
  activeMarkRef: MutableRefObject<HTMLElement | null> | null,
) {
  if (matches.length === 0) return displayText(line.text, showWhitespace, `line-${line.number}`);
  const pieces: ReactNode[] = [];
  let cursor = 0;
  matches.forEach((match, index) => {
    const active = match.id === activeMatchId;
    if (match.offset > cursor) {
      pieces.push(displayText(line.text.slice(cursor, match.offset), showWhitespace, `line-${line.number}-before-${index}`));
    }
    const value = line.text.slice(match.offset, match.offset + match.length);
    pieces.push(
      <mark
        className={`repository-text-match${active ? " is-active" : ""}`}
        aria-current={active ? "true" : undefined}
        data-match-id={match.id}
        key={`${match.id}-${line.number}-${index}`}
        ref={active && activeMarkRef ? (node) => { activeMarkRef.current = node; } : undefined}
      >
        {displayText(value, showWhitespace, `line-${line.number}-match-${index}`)}
      </mark>,
    );
    cursor = match.offset + match.length;
  });
  if (cursor < line.text.length) pieces.push(displayText(line.text.slice(cursor), showWhitespace, `line-${line.number}-after`));
  return pieces;
}

export default function RepositoryTextView({ text, truncated, remote, revision, path, blobSize, fileHref, sharedRange, onBlameRange }: {
  text: string;
  truncated: boolean;
  remote: string | null;
  revision: string;
  path: string;
  blobSize: number | null;
  fileHref: string | null;
  sharedRange: { start: number; end: number } | null;
  onBlameRange: ((range: { start: number; end: number }) => void) | null;
}) {
  const lines = useMemo(() => splitRepositoryText(text), [text]);
  const headings = useMemo(() => /\.md$/iu.test(path) ? repositoryMarkdownHeadings(lines) : [], [lines, path]);
  const searchedBytes = useMemo(() => truncated ? new TextEncoder().encode(text).byteLength : null, [text, truncated]);
  const [searchQuery, setSearchQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [showWhitespace, setShowWhitespace] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [lineQuery, setLineQuery] = useState("");
  const [rangeStart, setRangeStart] = useState("");
  const [rangeEnd, setRangeEnd] = useState("");
  const [lineWindow, setLineWindow] = useState(firstPage);
  const [pendingNavigation, setPendingNavigation] = useState<{ line: number; kind: "search" | "line" } | null>(null);
  const codeId = `repository-text-code-${useId().replaceAll(":", "")}`;
  const searchRef = useRef<HTMLInputElement>(null);
  const rangeAnchor = useRef<number | null>(null);
  const lineRefs = useRef(new Map<number, HTMLDivElement>());
  const activeMarkRef = useRef<HTMLElement | null>(null);

  const matches = useMemo(() => findRepositoryTextMatches(text, searchQuery, caseSensitive), [caseSensitive, text, searchQuery]);
  const { rows: matchRows, totalLineCount: matchingLineCount } = useMemo(() => repositoryTextMatchRows(lines, matches), [lines, matches]);
  const lineNumber = lines.length;
  const visibleStart = lineWindow.start;
  const visibleEnd = Math.min(lineWindow.end, lineNumber);
  const matchesByLine = useMemo(
    () => indexRepositoryTextMatches(lines, matches, visibleStart, visibleEnd, activeMatchIndex),
    [lines, matches, visibleStart, visibleEnd, activeMatchIndex],
  );
  const visibleLines = lines.slice(visibleStart, visibleEnd);
  const activeMatch = matches[activeMatchIndex];
  const activeMatchId = activeMatch === undefined ? null : `match-${activeMatchIndex}-${activeMatch.offset}`;
  const activeMatchLine = activeMatch === undefined ? null : repositoryTextLineAtOffset(lines, activeMatch.offset);
  const goToLineNumber = useMemo(() => parseRepositoryLineNumber(lineQuery, lineNumber), [lineNumber, lineQuery]);
  const range = useMemo(() => rangeStart !== "" && rangeEnd !== "" ? repositoryTextRange(text, rangeStart, rangeEnd) : null, [text, rangeEnd, rangeStart]);
  const partialRange = range !== null && repositoryTextRangeEndsInPartialLine(lines, truncated, range.end);
  const sharedRangeError = sharedRange !== null && sharedRange.end > lineNumber
    ? lineNumber === 0 ? "表示できる本文がないため、URLの行範囲を選択できません。"
      : `URLの行範囲が表示できる1〜${lineNumber}行を超えています。`
    : null;
  const rangeHref = fileHref !== null && range !== null ? buildRepositoryFileRangeHref(fileHref, range) : null;
  const blameRangeError = onBlameRange ? repositoryTextBlameRangeError(lines, range, blobSize) : null;
  const githubRangeHref = buildRepositoryGitHubRangeHref(remote, revision, path, range);
  const resultsId = `${codeId}-results`;

  useEffect(() => {
    if (sharedRange === null || sharedRangeError !== null) return;
    rangeAnchor.current = sharedRange.start;
    setRangeStart(String(sharedRange.start));
    setRangeEnd(String(sharedRange.end));
    setPendingNavigation({ line: sharedRange.start, kind: "line" });
  }, [sharedRange, sharedRangeError]);

  useEffect(() => {
    if (activeMatchLine === null) return;
    setPendingNavigation({ line: activeMatchLine, kind: "search" });
  }, [activeMatch, activeMatchLine]);

  useEffect(() => {
    if (pendingNavigation === null) return;
    const row = lineRefs.current.get(pendingNavigation.line);
    if (!row) {
      setLineWindow(pageForLine(pendingNavigation.line));
      return;
    }
    const target = pendingNavigation.kind === "search" ? activeMarkRef.current ?? row : row;
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (pendingNavigation.kind === "line") row.focus({ preventScroll: true });
    setPendingNavigation(null);
  }, [pendingNavigation, visibleStart, visibleEnd]);

  const goToMatch = (index: number) => {
    if (index === activeMatchIndex && activeMatchLine !== null) {
      setPendingNavigation({ line: activeMatchLine, kind: "search" });
    }
    setActiveMatchIndex(index);
  };

  const navigateMatch = (direction: 1 | -1) => {
    if (matches.length === 0) return;
    goToMatch((activeMatchIndex + direction + matches.length) % matches.length);
    searchRef.current?.focus();
  };

  const navigateLine = (line: number | null) => {
    if (line === null) return;
    setPendingNavigation({ line, kind: "line" });
  };

  const selectLine = (line: number, extend: boolean) => {
    if (!extend || rangeAnchor.current === null) rangeAnchor.current = line;
    setRangeStart(String(Math.min(rangeAnchor.current, line)));
    setRangeEnd(String(Math.max(rangeAnchor.current, line)));
  };

  if (lines.length === 0) {
    return <section className="repository-text-view" aria-label="バージョン付きファイルのテキスト">
      <p className="repository-text-empty">{!truncated && blobSize === 0 ? "空のファイルです。" : "表示できる本文はありません。"}</p>
      {sharedRangeError && <p className="repository-text-truncated" role="alert">{sharedRangeError}</p>}
    </section>;
  }

  return (
    <section className="repository-text-view" aria-label="バージョン付きファイルのテキスト">
      {sharedRangeError && <p className="repository-text-truncated" role="alert">{sharedRangeError}</p>}
      <div className="repository-text-search" role="search" aria-label="本文を検索">
        <label><span>本文検索</span><input ref={searchRef} type="search" value={searchQuery} onChange={(event) => {
          setSearchQuery(event.target.value);
          setActiveMatchIndex(0);
        }} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key !== "Enter") return;
          event.preventDefault();
          navigateMatch(event.shiftKey ? -1 : 1);
        }} placeholder="文字列をそのまま検索" aria-controls={resultsId} /></label>
        <button type="button" aria-label="前の本文検索結果へ" disabled={matches.length === 0} onClick={() => navigateMatch(-1)}>前へ</button>
        <button type="button" aria-label="次の本文検索結果へ" disabled={matches.length === 0} onClick={() => navigateMatch(1)}>次へ</button>
        <button type="button" aria-pressed={caseSensitive} onClick={() => {
          setCaseSensitive((value) => !value);
          setActiveMatchIndex(0);
        }}>大文字・小文字を区別</button>
        <span className="repository-text-search-status" role="status" aria-live="polite">{searchQuery === "" ? "本文を検索できます" : matches.length === 0 ? "一致する文字列はありません" : `${(activeMatchIndex + 1).toLocaleString()} / ${matches.length.toLocaleString()} 箇所 · ${matchingLineCount.toLocaleString()}行`}</span>
        <select className="repository-text-match-rows" aria-label="一致行へ移動" aria-controls={resultsId} disabled={matchRows.length === 0} value="" onChange={(event) => {
          if (event.target.value !== "") goToMatch(Number(event.target.value));
        }}>
          <option value="" disabled>一致行へ移動</option>
          {matchRows.map(({ lineNumber, matchIndex, excerpt }) => (
            <option key={lineNumber} value={matchIndex}>{lineNumber}行目 · {excerpt}</option>
          ))}
        </select>
        {matchingLineCount > matchRows.length && <span className="repository-text-search-status" role="status">一致した全{matchingLineCount.toLocaleString()}行のうち先頭{matchRows.length.toLocaleString()}行を表示</span>}
      </div>
      {searchedBytes !== null && <p className="repository-text-truncated" role="status">取得上限により、本文検索は先頭の取得済み {searchedBytes.toLocaleString()} バイトが対象です。</p>}

      <div className="repository-text-controls" role="toolbar" aria-label="本文の表示とコピー">
        <div className="repository-text-line-jump">
          <label><span>行へ移動</span><input type="text" inputMode="numeric" value={lineQuery} onChange={(event) => setLineQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") navigateLine(goToLineNumber); }} placeholder="行番号" aria-label="移動先の行番号" /></label>
          <button type="button" disabled={goToLineNumber === null} onClick={() => navigateLine(goToLineNumber)}>移動</button>
          <span className="repository-text-control-status" role="status">{lineQuery === "" ? `1〜${lineNumber}行` : goToLineNumber === null ? `1〜${lineNumber}の整数を指定` : `${goToLineNumber}行目へ移動できます`}</span>
          {headings.length > 0 && <select className="repository-text-headings" aria-label="見出しへ移動" aria-controls={resultsId} value="" onChange={(event) => {
            const value = event.target.value;
            if (value === "") return;
            setLineQuery(value);
            navigateLine(Number(value));
          }}>
            <option value="" disabled>見出しへ移動</option>
            {headings.map(({ lineNumber, title }) => <option key={lineNumber} value={lineNumber}>{lineNumber}行目 · {title}</option>)}
          </select>}
        </div>
        <div className="repository-text-range-copy">
          <label><span>開始行</span><input type="text" inputMode="numeric" value={rangeStart} onChange={(event) => {
            setRangeStart(event.target.value);
            rangeAnchor.current = parseRepositoryLineNumber(event.target.value, lineNumber);
          }} placeholder="行番号" aria-label="範囲の開始行" /></label>
          <span aria-hidden="true">〜</span>
          <label><span>終了行</span><input type="text" inputMode="numeric" value={rangeEnd} onChange={(event) => setRangeEnd(event.target.value)} placeholder="行番号" aria-label="範囲の終了行" /></label>
          {range ? <CopyButton value={range.text} label={partialRange ? "取得済み部分をコピー" : `${range.start}〜${range.end}行目をコピー`} /> : <button type="button" className="copy-button" disabled aria-label="有効な行範囲を指定するとコピーできます">範囲をコピー</button>}
          {rangeHref && <CopyButton value={rangeHref} label="行範囲付きの固定版URLをコピー" />}
          {githubRangeHref && <CopyButton value={githubRangeHref} label="GitHub固定リンクをコピー" />}
          {onBlameRange && <button type="button" disabled={range === null || blameRangeError !== null} onClick={() => {
            if (range && blameRangeError === null) onBlameRange({ start: range.start, end: range.end });
          }}>この範囲の変更元</button>}
          <span className="repository-text-control-status" role="status">{rangeStart === "" && rangeEnd === "" ? "開始・終了行を入力するか、行番号を選択（Shiftで範囲選択）" : range === null ? `1〜${lineNumber}の有効な範囲を指定` : `${range.start}〜${range.end}行目を選択中`}</span>
          {blameRangeError && <span className="repository-text-control-status" role="status">{blameRangeError}</span>}
        </div>
        <div className="repository-text-display-controls">
          <button type="button" aria-pressed={showWhitespace} onClick={() => setShowWhitespace((value) => !value)}>{showWhitespace ? "空白記号を隠す" : "空白を可視化"}</button>
          <button type="button" aria-pressed={wrap} onClick={() => setWrap((value) => !value)}>{wrap ? "折り返しを解除" : "長い行を折り返す"}</button>
          <CopyButton value={text.slice(lines[visibleStart].start, lines[visibleEnd - 1].rawEnd)} label="表示中の本文をコピー" />
        </div>
      </div>

      <div id={resultsId} className={`repository-text-code${wrap ? " is-wrapped" : ""}`} role="region" aria-label="行番号付きの本文" tabIndex={0}>
        {visibleLines.map((line) => {
          const matchesForLine = matchesByLine.get(line.number) ?? [];
          const inRange = range !== null && line.number >= range.start && line.number <= range.end;
          return <div
            className="repository-text-line"
            data-line-number={line.number}
            data-range-selected={inRange || undefined}
            data-range-start={range?.start === line.number || undefined}
            data-range-end={range?.end === line.number || undefined}
            key={line.number}
            ref={(node) => { if (node) lineRefs.current.set(line.number, node); else lineRefs.current.delete(line.number); }}
            tabIndex={-1}
          >
            <button type="button" className="repository-text-number" tabIndex={-1} aria-label={`${line.number}行目を選択`} aria-pressed={inRange} onClick={(event) => selectLine(line.number, event.shiftKey)}>{line.number}</button>
            <span className="repository-text-content">{renderLineContent(line, matchesForLine, activeMatchId, showWhitespace, line.number === activeMatchLine ? activeMarkRef : null)}</span>
          </div>;
        })}
      </div>

      {lineNumber > REPOSITORY_TEXT_PAGE_LINES && <div className="repository-text-pagination">
        <span role="status">{(visibleStart + 1).toLocaleString()}〜{visibleEnd.toLocaleString()} / {lineNumber.toLocaleString()} 行を表示</span>
        {visibleStart > 0 && <button type="button" onClick={() => setLineWindow(pageForLine(visibleStart))}>前のページ</button>}
        {visibleEnd < lineNumber && <button type="button" onClick={() => setLineWindow((current) => ({ start: current.start, end: current.end + REPOSITORY_TEXT_PAGE_LINES }))}>次の{Math.min(REPOSITORY_TEXT_PAGE_LINES, lineNumber - visibleEnd)}行を表示</button>}
        {(visibleStart > 0 || visibleEnd < lineNumber) && <button type="button" onClick={() => setLineWindow({ start: 0, end: lineNumber })}>すべて表示</button>}
        {(visibleStart > 0 || visibleEnd > REPOSITORY_TEXT_PAGE_LINES) && <button type="button" onClick={() => setLineWindow(firstPage)}>先頭{REPOSITORY_TEXT_PAGE_LINES}行だけ表示</button>}
      </div>}
    </section>
  );
}
