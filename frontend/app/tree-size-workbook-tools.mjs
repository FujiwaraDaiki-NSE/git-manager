/** @typedef {{path:string, mode:string, type:string, hash:string, size:number|null}} Entry */
/** @typedef {{path:string, kind:"追加"|"削除"|"変更"|"判定不能", before:Entry|null, after:Entry|null, delta:number|null}} Change */

/** @param {unknown} error @param {boolean} hasBaseline */
export function workbookBaselineError(error, hasBaseline) {
  const reason = error instanceof Error ? error.message : String(error);
  return `比較元を取得できませんでした（${reason}）。${hasBaseline ? "前回の比較元は保持しています。" : ""}`;
}
/** @param {string} text */
export function optionalWholeNumber(text) {
  if (text === "") return { value: null, error: null };
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(Number(text)))
    return { value: null, error: "0以上の安全な整数を指定してください。" };
  return { value: Number(text), error: null };
}
/** @param {Entry[]} entries @param {{exclude:string, mode:string|null, hash:string, depth:number|null, extension:string|null, hideReviewed:boolean}} filters @param {Set<string>} reviewed */
export function workbookEntries(entries, filters, reviewed) {
  return entries.filter(
    (e) =>
      (filters.exclude === "" ||
        !e.path.toLowerCase().includes(filters.exclude.toLowerCase())) &&
      (filters.mode === null || e.mode === filters.mode) &&
      (filters.hash === "" ||
        e.hash.toLowerCase() === filters.hash.toLowerCase()) &&
      (filters.depth === null ||
        e.path.split("/").length - 1 <= filters.depth) &&
      (filters.extension === null ||
        workbookExtension(e.path) === filters.extension) &&
      (!filters.hideReviewed || !reviewed.has(e.path)),
  );
}
/** @param {string} path */
export function workbookExtension(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}
/** @param {Entry[]} entries */
export function workbookExtensions(entries) {
  /** @type {Map<string,{extension:string,count:number,bytes:number,unknown:number}>} */
  const groups = new Map();
  for (const e of entries) {
    const extension = workbookExtension(e.path);
    let group = groups.get(extension);
    if (!group) {
      group = { extension, count: 0, bytes: 0, unknown: 0 };
      groups.set(extension, group);
    }
    group.count++;
    if (e.size === null) group.unknown++;
    else group.bytes += e.size;
  }
  return [...groups.values()].sort(
    (a, b) => b.bytes - a.bytes || a.extension.localeCompare(b.extension),
  );
}
/** @param {Entry[]} entries */
export function workbookDuplicates(entries) {
  /** @type {Map<string,Entry[]>} */
  const groups = new Map();
  for (const e of entries) {
    const key = `${e.type}:${e.hash}`;
    const rows = groups.get(key);
    if (rows) rows.push(e);
    else groups.set(key, [e]);
  }
  return [...groups.values()].filter((g) => g.length > 1);
}
/** @param {Entry[]} entries @param {number} count */
export function workbookCoverage(entries, count) {
  const known = entries
    .filter((e) => e.size !== null)
    .sort(
      (a, b) =>
        /** @type {number} */ (b.size) - /** @type {number} */ (a.size) ||
        a.path.localeCompare(b.path),
    );
  const total = known.reduce((n, e) => n + /** @type {number} */ (e.size), 0);
  const largest = known.slice(0, count);
  const bytes = largest.reduce((n, e) => n + /** @type {number} */ (e.size), 0);
  return {
    largest,
    bytes,
    total,
    percent: total === 0 ? null : (bytes / total) * 100,
    unknown: entries.length - known.length,
  };
}
/** @typedef {{entries:Entry[], truncated:boolean}} ComparisonInventory */
/** @param {ComparisonInventory} before @param {ComparisonInventory} after @returns {Change[]} */
export function workbookDelta(before, after) {
  const old = new Map(before.entries.map((e) => [e.path, e]));
  const next = new Map(after.entries.map((e) => [e.path, e]));
  return [...new Set([...old.keys(), ...next.keys()])]
    .sort()
    .flatMap((path) => {
      const a = old.get(path);
      const b = next.get(path);
      if (
        a &&
        b &&
        a.hash === b.hash &&
        a.type === b.type &&
        a.mode === b.mode &&
        a.size === b.size
      )
        return [];
      const undetermined = (!a && before.truncated) || (!b && after.truncated);
      return [
        {
          path,
          kind: undetermined ? "判定不能" : !a ? "追加" : !b ? "削除" : "変更",
          before: a ?? null,
          after: b ?? null,
          delta:
            undetermined || (a && a.size === null) || (b && b.size === null)
              ? null
              : (b ? /** @type {number} */ (b.size) : 0) -
                (a ? /** @type {number} */ (a.size) : 0),
        },
      ];
    });
}

/** @param {Change[]} changes */
export function workbookDirectoryDeltas(changes) {
  /** @type {Map<string,{directory:string, bytes:number, unknown:number, rows:{path:string, delta:number|null}[]}>} */
  const groups = new Map();
  for (const change of changes) {
    const { delta } = change;
    if (delta === 0) continue;

    const slash = change.path.indexOf("/");
    const directory = slash === -1 ? "" : change.path.slice(0, slash);
    let group = groups.get(directory);
    if (!group) {
      group = { directory, bytes: 0, unknown: 0, rows: [] };
      groups.set(directory, group);
    }
    group.rows.push({ path: change.path, delta });
    if (delta === null) group.unknown++;
    else group.bytes += delta;
  }
  return [...groups.values()].sort(
    (a, b) => b.bytes - a.bytes || a.directory.localeCompare(b.directory),
  );
}

/** @param {Change[]} changes @param {number} threshold */
export function workbookThresholdCrossings(changes, threshold) {
  return changes.flatMap(({ before, after }) =>
    before && after && before.size !== null && after.size !== null &&
    before.size < threshold && after.size >= threshold
      ? [{ before, after }]
      : [],
  );
}

/** @param {Change[]} changes */
export function workbookSameSizeContentChanges(changes) {
  return changes.flatMap(({ before, after }) =>
    before?.type === "blob" && after?.type === "blob" &&
    before.size !== null && before.size === after.size &&
    before.hash && after.hash && before.hash !== after.hash
      ? [{ before, after }]
      : [],
  );
}

/** @param {Change[]} changes */
export function workbookMovedFiles(changes) {
  /** @type {Map<string,{before:Entry[],after:Entry[]}>} */
  const byHash = new Map();
  for (const change of changes) {
    const entry = change.kind === "削除" ? change.before : change.kind === "追加" ? change.after : null;
    if (entry === null || entry.type !== "blob") continue;
    const hash = entry.hash;
    const group = byHash.get(hash) ?? { before: [], after: [] };
    if (change.kind === "削除") group.before.push(entry);
    else group.after.push(entry);
    byHash.set(hash, group);
  }
  return [...byHash.values()]
    .flatMap(({ before, after }) =>
      before.length === 1 && after.length === 1
        ? [{ before: before[0], after: after[0] }]
        : [],
    )
    .sort((a, b) => a.before.path.localeCompare(b.before.path));
}

/** @param {string} path @param {{revision:string,pinned_hash:string,truncated:boolean}} inventory @param {Entry[]} entries @param {object} conditions */
export function workbookMarkdown(path, inventory, entries, conditions) {
  const known = entries.reduce((n, e) => n + (e.size === null ? 0 : e.size), 0);
  return [
    "# ファイル容量の調査記録",
    "",
    `リポジトリ: ${JSON.stringify(path)}`,
    `revision: ${JSON.stringify(inventory.revision)}`,
    `固定コミット: ${inventory.pinned_hash}`,
    `取得上限による省略: ${inventory.truncated ? "あり（部分集計）" : "なし"}`,
    `対象: ${entries.length} path / 既知サイズ合計: ${known} B / 不明: ${entries.filter((e) => e.size === null).length} path`,
    "パスの参照容量です。ディスク使用量・削減可能容量ではありません。",
    "",
    "## 表示条件",
    "",
    "```json",
    JSON.stringify(conditions, null, 2),
    "```",
    "",
    "## パス",
    "",
    "```json",
    JSON.stringify(entries, null, 2),
    "```",
    "",
  ].join("\n");
}
