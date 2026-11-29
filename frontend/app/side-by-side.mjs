/** Pair consecutive deletion/addition blocks without crossing metadata or hunks. */
export function sideBySideRows(rows) {
  const result = [];
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (row.line.kind === "deletion" || row.line.kind === "addition") {
      const left = [], right = [];
      const start = i;
      const contiguous = () => i === start || rows[i].lineIndex === rows[i - 1].lineIndex + 1;
      while (i < rows.length && contiguous() && rows[i].line.kind === "deletion") left.push(rows[i++]);
      while (i < rows.length && contiguous() && rows[i].line.kind === "addition") right.push(rows[i++]);
      for (let j = 0; j < Math.max(left.length,right.length); j++) result.push({left:left[j] ?? null,right:right[j] ?? null,shared:null});
    } else { result.push(row.line.kind === "context" ? {left:row,right:row,shared:null} : {left:null,right:null,shared:row}); i++; }
  }
  return result;
}

/** @typedef {{start: number, end: number}} PatchChangeRange */
/** @typedef {{text: string, kind: string, prefixLength: number}} PatchLine */

/** @param {PatchLine | null} left @param {PatchLine | null} right
 * @returns {[PatchChangeRange | null, PatchChangeRange | null]} */
export function pairedLineChanges(left, right) {
  if (left?.kind !== "deletion" || right?.kind !== "addition") return [null, null];
  const before = left.text.slice(left.prefixLength);
  const after = right.text.slice(right.prefixLength);
  const length = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < length && before[prefix] === after[prefix]) prefix++;
  // Do not split a Unicode character when two code points share a surrogate.
  if (prefix > 0 && /[\uD800-\uDBFF]/.test(before[prefix - 1])) prefix--;
  let suffix = 0;
  while (suffix < length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  if (suffix > 0 && /[\uDC00-\uDFFF]/.test(before[before.length - suffix])) suffix--;

  const beforeEnd = left.text.length - suffix;
  const afterEnd = right.text.length - suffix;
  const beforeStart = left.prefixLength + prefix;
  const afterStart = right.prefixLength + prefix;
  return [
    beforeStart < beforeEnd ? { start: beforeStart, end: beforeEnd } : null,
    afterStart < afterEnd ? { start: afterStart, end: afterEnd } : null,
  ];
}
