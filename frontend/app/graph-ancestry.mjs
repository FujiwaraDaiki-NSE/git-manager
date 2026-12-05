// Stop at the other endpoint so missing parents beyond it do not affect the path.
function walkParents(byHash, start, end) {
  const visited = new Set();
  const pending = [start];
  let incomplete = false;
  while (pending.length > 0) {
    const hash = pending.pop();
    if (visited.has(hash)) continue;
    visited.add(hash);
    const row = byHash.get(hash);
    if (!row) incomplete = true;
    else if (hash !== end) pending.push(...row.parents);
  }
  return { visited, incomplete };
}

export function graphAncestry(rows, first, second) {
  const segments = new Map();
  const byHash = new Map(rows.map((row) => [row.hash, row]));
  if (!byHash.has(first) || !byHash.has(second)) return { segments, incomplete: true };

  let ancestor = second;
  let walk = walkParents(byHash, first, second);
  if (!walk.visited.has(second)) {
    const reverse = walkParents(byHash, second, first);
    if (!reverse.visited.has(first)) {
      return { segments, incomplete: walk.incomplete || reverse.incomplete };
    }
    ancestor = first;
    walk = reverse;
  }

  // The API lists children above their parents. In reverse order, retain every
  // edge that can reach the ancestor and is reachable from the descendant.
  const pathHashes = new Set([ancestor]);
  const outgoing = new Map();
  for (const row of rows.slice().reverse()) {
    if (row.hash === ancestor || !walk.visited.has(row.hash)) continue;
    const indices = row.parents.flatMap((parent, index) => pathHashes.has(parent) ? [index] : []);
    if (indices.length === 0) continue;
    pathHashes.add(row.hash);
    outgoing.set(row.hash, indices);
  }

  // A lane can carry several edges to the same parent, then be reused by an
  // unrelated commit. Mark the outgoing edge by parent index, and track its
  // lane only until it reaches the parent row.
  const activeLanes = new Set();
  for (const row of rows) {
    const incoming = row.in_lanes.filter((lane) => activeLanes.has(lane));
    const through = row.through.filter((lane) => activeLanes.has(lane));
    const outgoingIndices = outgoing.has(row.hash) ? outgoing.get(row.hash) : [];
    if (pathHashes.has(row.hash) || through.length > 0) {
      segments.set(row.hash, { node: pathHashes.has(row.hash), incoming, through, outgoingIndices });
    }
    for (const lane of row.in_lanes) activeLanes.delete(lane);
    for (const index of outgoingIndices) activeLanes.add(row.out_lanes[index]);
  }
  return { segments, incomplete: walk.incomplete };
}
