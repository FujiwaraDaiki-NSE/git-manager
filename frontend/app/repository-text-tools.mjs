import {
  boundedRepositoryText as boundedRepositoryFileText,
  REPOSITORY_FILES_MAX_PREVIEW_BYTES,
} from "./repository-files-tools.mjs";
import { MAX_BLAME_LINES } from "./blame-explorer-tools.mjs";

export const REPOSITORY_TEXT_MAX_PREVIEW_BYTES = REPOSITORY_FILES_MAX_PREVIEW_BYTES;
export const REPOSITORY_TEXT_PAGE_LINES = 300;
export const REPOSITORY_TEXT_MAX_HIGHLIGHTS = 512;
// Keep in sync with backend/app/blame.py MAX_BLOB_BYTES.
const MAX_BLAME_BLOB_BYTES = 2 * 1024 * 1024;

function requiredString(value, name) {
  if (typeof value !== "string") throw new TypeError(`${name} must be provided explicitly`);
  return value;
}

function requiredLineCount(value) {
  if (!Number.isInteger(value) || value < 0) throw new TypeError("lineCount must be a non-negative integer");
  return value;
}

/**
 * Limit a preview by UTF-8 bytes while keeping the returned JavaScript string valid.
 * The caller must pass the byte limit explicitly so a hidden cap is never inferred.
 */
export function boundedRepositoryText(text, maxBytes) {
  requiredString(text, "text");
  if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new TypeError("maxBytes must be a non-negative integer");
  return boundedRepositoryFileText(text, maxBytes);
}

/**
 * Split text into display rows while retaining exact source offsets and line endings.
 * `end` excludes the line ending; `rawEnd` includes it for lossless range copies.
 */
export function splitRepositoryText(text) {
  requiredString(text, "text");
  const lines = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = cursor;
    while (cursor < text.length && text[cursor] !== "\r" && text[cursor] !== "\n") cursor += 1;
    const end = cursor;
    let ending = "";
    if (cursor < text.length) {
      if (text[cursor] === "\r" && text[cursor + 1] === "\n") {
        ending = "\r\n";
        cursor += 2;
      } else {
        ending = text[cursor];
        cursor += 1;
      }
    }
    lines.push({
      number: lines.length + 1,
      text: text.slice(start, end),
      start,
      end,
      rawEnd: cursor,
      ending,
    });
  }
  return lines;
}

/** @param {ReturnType<typeof splitRepositoryText>} lines @param {boolean} truncated @param {number} end */
export function repositoryTextRangeEndsInPartialLine(lines, truncated, end) {
  return truncated && end === lines.length && lines.at(-1)?.ending === "";
}

/** @param {ReturnType<typeof splitRepositoryText>} lines */
export function repositoryMarkdownHeadings(lines) {
  const headings = [];
  const frontMatterClose = /^\uFEFF?---[ \t]*$/u.test(lines[0]?.text)
    ? lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/u.test(line.text))
    : -1;
  const frontMatterBody = frontMatterClose > 0 ? lines.slice(1, frontMatterClose) : [];
  const frontMatterEnd = frontMatterBody.some((line) => /^[\w.-]+:/u.test(line.text))
    && frontMatterBody.every((line) => !/^ {0,3}#{1,6}(?:[ \t]|$)/u.test(line.text))
    ? frontMatterClose
    : -1;
  let fence = null;
  let previous = null;
  for (let index = frontMatterEnd + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (fence !== null) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line.text);
      if (closing && closing[1][0] === fence[0] && closing[1].length >= fence.length) fence = null;
      continue;
    }

    const opening = /^ {0,3}(`{3,}(?!`)(?=[^`]*$)|~{3,})/u.exec(line.text);
    if (opening) {
      fence = opening[1];
      previous = null;
      continue;
    }

    const atx = /^ {0,3}#{1,6}(?=[ \t]|$)(.*)$/u.exec(line.text);
    if (atx) {
      const heading = atx[1];
      let end = heading.length;
      while (end > 0 && (heading[end - 1] === " " || heading[end - 1] === "\t")) end--;
      const title = heading.slice(0, end).replace(/[ \t]#+$/u, "").trim();
      if (title !== "") headings.push({ lineNumber: line.number, title });
      previous = null;
      continue;
    }

    if (/^ {0,3}(?:=+|-+)[ \t]*$/u.test(line.text)) {
      if (previous !== null) headings.push({ lineNumber: previous.number, title: previous.text.trim() });
      previous = null;
      continue;
    }
    previous = /^(?! {4}| {0,3}(?:\t|>|[-+*][ \t]|\d{1,9}[.)][ \t]))\s*\S/u.test(line.text) ? line : null;
  }
  return headings;
}

/** Parse a 1-based line number, returning null for every invalid or empty value. */
export function parseRepositoryLineNumber(value, lineCount) {
  requiredLineCount(lineCount);
  if (typeof value !== "string" || !/^[1-9]\d*$/u.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number <= lineCount ? number : null;
}

/** Validate both range endpoints without choosing an implicit endpoint. */
export function validateRepositoryTextRange(start, end, lineCount) {
  requiredLineCount(lineCount);
  const first = parseRepositoryLineNumber(start, lineCount);
  const last = parseRepositoryLineNumber(end, lineCount);
  if (first === null || last === null || first > last) return null;
  return { start: first, end: last };
}

/** Return an exact, line-inclusive range from the original text, or null when invalid. */
export function repositoryTextRange(text, start, end) {
  requiredString(text, "text");
  const lines = splitRepositoryText(text);
  const range = validateRepositoryTextRange(start, end, lines.length);
  if (range === null) return null;
  const first = lines[range.start - 1];
  const last = lines[range.end - 1];
  return {
    start: range.start,
    end: range.end,
    text: text.slice(first.start, last.rawEnd),
  };
}

/** @param {ReturnType<typeof splitRepositoryText>} lines @param {{start: number, end: number} | null} range @param {number | null} blobSize */
export function repositoryTextBlameRangeError(lines, range, blobSize) {
  if (blobSize !== null && blobSize > MAX_BLAME_BLOB_BYTES) return "ファイルが2 MiBを超えるため、変更元を取得できません。";
  if (range === null) return null;
  if (range.end - range.start + 1 > MAX_BLAME_LINES) return `変更元を一度に取得できるのは${MAX_BLAME_LINES}行までです。`;
  // The preview treats bare CR as a line ending, while Git counts only LF.
  if (lines.slice(0, range.end).some((line) => line.ending === "\r")) {
    return "この範囲は原文とGitの行番号が一致しないため、変更元を取得できません。";
  }
  return null;
}

/** Find every non-overlapping literal occurrence, preserving UTF-16 source offsets. */
export function findRepositoryTextMatches(text, query, caseSensitive) {
  requiredString(text, "text");
  requiredString(query, "query");
  if (typeof caseSensitive !== "boolean") throw new TypeError("caseSensitive must be provided explicitly");
  if (query === "") return [];
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped, caseSensitive ? "gu" : "giu");
  const matches = [];
  let occurrence;
  while ((occurrence = pattern.exec(text)) !== null) {
    const length = occurrence[0].length;
    if (length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    matches.push({ offset: occurrence.index, length, end: occurrence.index + length });
  }
  return matches;
}

/** Return the 1-based row containing a source offset, or null when there are no rows. */
export function repositoryTextLineAtOffset(lines, offset) {
  if (!Array.isArray(lines)) throw new TypeError("lines must be provided explicitly");
  if (!Number.isInteger(offset) || offset < 0) throw new TypeError("offset must be a non-negative integer");
  if (lines.length === 0) return null;
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (offset < lines[middle].rawEnd) high = middle;
    else low = middle + 1;
  }
  return lines[low].number;
}

/** Count matching rows and list the first match on each selectable row. */
export function repositoryTextMatchRows(lines, matches) {
  const rows = [];
  let totalLineCount = 0;
  let previousLine = null;
  for (let matchIndex = 0; matchIndex < matches.length; matchIndex += 1) {
    const match = matches[matchIndex];
    if (previousLine !== null && match.offset < previousLine.rawEnd) continue;
    const lineNumber = repositoryTextLineAtOffset(lines, match.offset);
    if (lineNumber === null) break;
    const line = lines[lineNumber - 1];
    previousLine = line;
    totalLineCount += 1;
    if (rows.length >= REPOSITORY_TEXT_MAX_HIGHLIGHTS) continue;
    const start = Math.max(0, match.offset - line.start - 20);
    const end = start + 80;
    const excerpt = `${start > 0 ? "…" : ""}${line.text.slice(start, end)}${end < line.text.length ? "…" : ""}`;
    rows.push({ lineNumber, matchIndex, excerpt });
  }
  return { rows, totalLineCount };
}

/** Build only the highlight segments needed for the displayed rows, prioritizing the active match. */
export function indexRepositoryTextMatches(lines, matches, visibleStart, visibleEnd, activeMatchIndex) {
  const matchesByLine = new Map();
  if (visibleStart >= visibleEnd || matches.length === 0) return matchesByLine;
  const startOffset = lines[visibleStart].start;
  const endOffset = lines[visibleEnd - 1].rawEnd;
  let remaining = REPOSITORY_TEXT_MAX_HIGHLIGHTS;
  const addMatch = (match, index) => {
    const firstLine = repositoryTextLineAtOffset(lines, Math.max(startOffset, match.offset));
    const lastLine = repositoryTextLineAtOffset(lines, Math.min(endOffset, match.end) - 1);
    const id = `match-${index}-${match.offset}`;
    for (let lineNumber = firstLine; lineNumber <= lastLine && remaining > 0; lineNumber += 1) {
      const line = lines[lineNumber - 1];
      const start = Math.max(line.start, match.offset);
      const end = Math.min(line.end, match.end);
      if (start >= end) continue;
      if (!matchesByLine.has(lineNumber)) matchesByLine.set(lineNumber, []);
      matchesByLine.get(lineNumber).push({ offset: start - line.start, length: end - start, id });
      remaining -= 1;
    }
  };

  const activeMatch = matches[activeMatchIndex];
  if (activeMatch !== undefined && activeMatch.end > startOffset && activeMatch.offset < endOffset) {
    addMatch(activeMatch, activeMatchIndex);
  }

  let low = 0;
  let high = matches.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (matches[middle].end <= startOffset) low = middle + 1;
    else high = middle;
  }
  for (let index = low; index < matches.length && remaining > 0; index += 1) {
    const match = matches[index];
    if (match.offset >= endOffset) break;
    if (index !== activeMatchIndex) addMatch(match, index);
  }
  for (const segments of matchesByLine.values()) segments.sort((left, right) => left.offset - right.offset);
  return matchesByLine;
}

/** Convert only the visual representation; callers must keep the original text for copying. */
export function visibleRepositoryWhitespace(value, visible) {
  requiredString(value, "value");
  if (typeof visible !== "boolean") throw new TypeError("visible must be provided explicitly");
  return visible ? value.replaceAll(" ", "·").replaceAll("\t", "⇥") : value;
}
