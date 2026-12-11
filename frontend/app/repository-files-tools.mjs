export const REPOSITORY_FILES_MAX_PREVIEW_BYTES = 64 * 1024;
export const REPOSITORY_FILES_MAX_BLOB_BYTES = 1024 * 1024;

function requiredString(value, name) {
  if (typeof value !== "string") throw new TypeError(`${name} must be provided explicitly`);
  return value;
}

/** Build an inventory request with every API input present, including empty filters. */
export function repositoryFilesQuery(path, revision, directory, query) {
  requiredString(path, "path");
  requiredString(revision, "revision");
  requiredString(directory, "directory");
  requiredString(query, "query");
  return new URLSearchParams({ path, revision, directory, query }).toString();
}

/** Build an exact blob request.  No implicit current revision or path is used. */
export function repositoryFileQuery(path, revision, file) {
  requiredString(path, "path");
  requiredString(revision, "revision");
  requiredString(file, "file");
  return new URLSearchParams({ path, revision, file }).toString();
}

/**
 * @param {Pick<URLSearchParams, "has" | "getAll">} params
 * @returns {{path: string, revision: string, file: string, range: {start: number, end: number} | null} | {error: string} | null}
 */
export function readRepositoryFileLink(params) {
  const hasRange = params.has("fileLineStart") || params.has("fileLineEnd");
  if (!params.has("fileRevision") && !params.has("filePath") && !hasRange) return null;
  const projects = params.getAll("path");
  const revisions = params.getAll("fileRevision");
  const files = params.getAll("filePath");
  const [path] = projects;
  const [revision] = revisions;
  const [file] = files;
  if (projects.length !== 1 || !path.startsWith("/") || path.includes("\0")) {
    return { error: "プロジェクトのパスを1つ指定してください。" };
  }
  if (revisions.length !== 1 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(revision)) {
    return { error: "完全なコミットSHAを1つ指定してください。" };
  }
  if (files.length !== 1 || /^(?:[a-z]:)?[\\/]/iu.test(file) || file.includes("\0")
    || file.split("/").some((part) => part === "" || part === "." || part === "..")
    || file.split("\\").includes("..")) {
    return { error: "ファイルの相対パスを1つ指定してください。" };
  }
  if (!hasRange) return { path, revision, file, range: null };
  const starts = params.getAll("fileLineStart");
  const ends = params.getAll("fileLineEnd");
  if (starts.length !== 1 || ends.length !== 1) {
    return { error: "開始行と終了行を1つずつ指定してください。" };
  }
  const [startValue] = starts;
  const [endValue] = ends;
  const start = Number(startValue);
  const end = Number(endValue);
  if (![startValue, endValue].every((value) => /^[1-9]\d*$/u.test(value))
    || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    return { error: "開始行と終了行には正の整数を指定してください。" };
  }
  if (start > end) return { error: "終了行は開始行以降を指定してください。" };
  return { path, revision, file, range: { start, end } };
}

/**
 * @param {string} origin
 * @param {string} path
 * @param {string} revision
 * @param {string} file
 */
export function buildRepositoryFileHref(origin, path, revision, file) {
  const url = new URL("/project", origin);
  url.searchParams.set("path", requiredString(path, "path"));
  url.searchParams.set("tab", "files");
  url.searchParams.set("fileRevision", requiredString(revision, "revision"));
  url.searchParams.set("filePath", requiredString(file, "file"));
  return url.href;
}

/** @param {string} href @param {{start: number, end: number}} range */
export function buildRepositoryFileRangeHref(href, range) {
  const url = new URL(href);
  url.searchParams.set("fileLineStart", String(range.start));
  url.searchParams.set("fileLineEnd", String(range.end));
  return url.href;
}

/**
 * Show complete Git lines around the requested line, even from a bounded prefix.
 * @param {string} text
 * @param {boolean} truncated
 * @param {number} line
 */
export function repositoryFileLineContext(text, truncated, line) {
  const lines = text.split("\n");
  if (truncated || lines.at(-1) === "") lines.pop();
  if (line < 1 || line > lines.length) return null;
  const surroundingLines = 5;
  const start = Math.max(0, line - 1 - surroundingLines);
  return lines.slice(start, line + surroundingLines).map((content, index) => ({
    number: start + index + 1,
    content,
  }));
}

/** Look up one relative symlink target in the retrieved Git tree. */
export function findRepositorySymlinkTarget(entries, linkPath, linkText) {
  if (!linkText || /^(?:[a-z]:)?[\\/]/iu.test(linkText)) return null;

  const parts = linkPath.split("/").slice(0, -1);
  for (const part of linkText.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      const directory = parts.join("/");
      if (!entries.some((entry) => entry.path === directory && entry.type === "tree")) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  const path = parts.join("/");
  const target = entries.find((entry) => entry.path === path);
  const requiresDirectory = linkText.endsWith("/") || linkText.endsWith("/.");
  if (!target || (requiresDirectory && target.type !== "tree")) return null;
  return target;
}

function normalizedDirectory(directory) {
  requiredString(directory, "directory");
  if (directory === "" || directory === ".") return "";
  if (directory.startsWith("/") || directory.endsWith("/") || directory.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new TypeError("directory must be a normalized relative path");
  }
  return directory;
}

function entryPath(entry) {
  if (!entry || typeof entry.path !== "string" || entry.path.length === 0) return null;
  return entry.path;
}

function compareEntries(left, right) {
  const a = entryPath(left) || "";
  const b = entryPath(right) || "";
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Return immediate children of one normalized directory from the retrieved inventory. */
export function listRepositoryDirectoryEntries(entries, directory) {
  if (!Array.isArray(entries)) throw new TypeError("entries must be provided explicitly");
  const current = normalizedDirectory(directory);
  const prefix = current ? `${current}/` : "";
  const children = new Map();
  for (const entry of entries) {
    const path = entryPath(entry);
    if (!path || !path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf("/");
    if (slash < 0) {
      children.set(path, entry);
      continue;
    }
    const childPath = `${prefix}${rest.slice(0, slash)}`;
    if (!children.has(childPath)) {
      children.set(childPath, {
        path: childPath,
        mode: "040000",
        type: "tree",
        hash: null,
      });
    }
  }
  return Array.from(children.values()).sort(compareEntries);
}

/** Search the requested kinds of retrieved paths, with whitespace-separated terms. */
export function searchRepositoryFileEntries(entries, query, searchKind) {
  if (!Array.isArray(entries)) throw new TypeError("entries must be provided explicitly");
  requiredString(query, "query");
  if (searchKind !== "all" && searchKind !== "directory" && searchKind !== "file") throw new TypeError("searchKind must be provided explicitly");
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  return entries
    .filter((entry) => entryPath(entry) && (searchKind === "all" || (entry.type === "tree") === (searchKind === "directory")))
    .filter((entry) => {
      const path = entry.path.toLocaleLowerCase();
      return terms.every((term) => path.includes(term));
    })
    .sort(compareEntries);
}

/** Keep a local directory view tied to the same retrieved inventory. */
export function filterRepositoryFileEntries(entries, directory, query, searchKind, withinDirectory) {
  requiredString(query, "query");
  if (typeof withinDirectory !== "boolean") throw new TypeError("withinDirectory must be provided explicitly");
  const current = normalizedDirectory(directory);
  if (query.trim() === "") return listRepositoryDirectoryEntries(entries, current);
  const matches = searchRepositoryFileEntries(entries, query, searchKind);
  return withinDirectory && current !== ""
    ? matches.filter((entry) => entry.path.startsWith(`${current}/`))
    : matches;
}

/**
 * @param {boolean} searching
 * @param {string | null} kindLabel
 * @param {boolean} truncated
 */
export function repositoryInventoryEmptyMessage(searching, kindLabel, truncated) {
  if (searching) return "検索に一致する取得済みパスはありません。";
  if (truncated) return kindLabel === null
    ? "この階層に取得済みのファイルはありません。"
    : `この階層に取得済みの${kindLabel}はありません。`;
  return kindLabel === null
    ? "このディレクトリにファイルはありません。"
    : `この階層に${kindLabel}はありません。`;
}

/** Limit text by encoded UTF-8 bytes so the preview cap is meaningful for CJK text too. */
export function boundedRepositoryText(text, maxBytes = REPOSITORY_FILES_MAX_PREVIEW_BYTES) {
  requiredString(text, "text");
  if (!Number.isInteger(maxBytes) || maxBytes < 0) throw new TypeError("maxBytes must be a non-negative integer");
  if (typeof TextEncoder === "undefined" || typeof TextDecoder === "undefined") return text.slice(0, maxBytes);
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let end = maxBytes; end > 0; end -= 1) {
    try {
      return decoder.decode(bytes.slice(0, end));
    } catch {
      // A UTF-8 code point may straddle the exact byte cap.  Remove only the
      // incomplete suffix so the returned text remains valid and bounded.
    }
  }
  return "";
}

/** Convert an API base64 payload back to exact bytes for a binary-preserving download. */
export function repositoryBase64ToBytes(value) {
  requiredString(value, "base64");
  if (typeof atob !== "function") throw new Error("base64 decoding is unavailable");
  let decoded;
  try {
    decoded = atob(value);
  } catch {
    throw new TypeError("base64 is invalid");
  }
  const result = new Uint8Array(decoded.length);
  for (let index = 0; index < decoded.length; index += 1) result[index] = decoded.charCodeAt(index);
  return result;
}

/** @param {{kind: string, truncated: boolean, size: number | null, content_base64: string}} file */
export function repositoryImagePreviewSrc(file) {
  if (file.kind !== "blob" || file.truncated || file.size === null) return null;
  let bytes;
  try {
    bytes = repositoryBase64ToBytes(file.content_base64);
  } catch {
    return null;
  }
  if (bytes.byteLength !== file.size) return null;
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (pngSignature.every((byte, index) => bytes[index] === byte)) {
    return `data:image/png;base64,${file.content_base64}`;
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return `data:image/jpeg;base64,${file.content_base64}`;
  }
  return null;
}

/**
 * @param {string | null} remote
 * @param {string} revision
 * @param {string} file
 * @param {{start: number, end: number} | null} range
 */
export function buildRepositoryGitHubRangeHref(remote, revision, file, range) {
  if (remote === null || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(revision) || !range) return null;
  const match = /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/iu.exec(remote.trim());
  if (!match) return null;
  const [, owner, repository] = match;
  const parts = file.split("/");
  if ([owner, repository, ...parts].some((part) => part === "" || part === "." || part === "..")) return null;
  if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 1 || range.end < range.start) return null;
  return `https://github.com/${owner}/${repository}/blob/${revision}/${parts.map(encodeURIComponent).join("/")}#L${range.start}-L${range.end}`;
}

/** Create the existing file-history investigation link without starting the investigation. */
export function buildRepositoryFileHistoryHref(href, path, revision, file, follow) {
  requiredString(href, "href");
  requiredString(path, "path");
  requiredString(revision, "revision");
  requiredString(file, "file");
  if (!/^[0-9a-f]{40,64}$/iu.test(revision)) throw new TypeError("revision must be a full resolved hash");
  if (!file) throw new TypeError("file must be a non-empty path");
  if (typeof follow !== "boolean") throw new TypeError("follow must be provided explicitly");
  const url = new URL(href, "http://localhost");
  url.searchParams.set("path", path);
  url.searchParams.set("tab", "info");
  for (const key of ["investigation", "investigationBase", "investigationTarget", "investigationMode", "investigationRevision", "investigationFile", "investigationFollow"]) url.searchParams.delete(key);
  url.searchParams.set("investigation", "file-history");
  url.searchParams.set("investigationRevision", revision);
  url.searchParams.set("investigationFile", file);
  url.searchParams.set("investigationFollow", String(follow));
  return /^[a-z][a-z\d+.-]*:/iu.test(href) ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
}

export function repositoryFileName(file) {
  requiredString(file, "file");
  const parts = file.split("/");
  return parts.at(-1) || "gitdash-file";
}
