import test from "node:test";
import assert from "node:assert/strict";
import {
  UNKNOWN_ACTOR_FILTER,
  UNKNOWN_OPERATION_KIND_FILTER,
  adjacentReflogRecords,
  deduplicateReflogByHash,
  encodeReflogActor,
  filterReflogCheckout,
  filterReflogInvestigation,
  hasUnknownReflogActor,
  hasUnknownReflogOperation,
  latestReflogOperations,
  reflogActors,
  reflogFilteredJson,
  reflogInvestigationMarkdown,
  reflogOperationKind,
  reflogOperationKinds,
  reflogPositionChanges,
  reflogRecordAtTime,
  reflogRecordIdentity,
  reflogRecordRange,
  reflogWorktreeOptions,
  sortReflog,
  withReflogRecordIdentities,
} from "../app/reflog-investigation-tools.mjs";

const records = [
  {
    hash: "a".repeat(40),
    selector: "HEAD@{2026-10-03T12:00:00+09:00}",
    message: "checkout: moving from main to feature",
    actor: "Alice <alice@example.test>",
    date: "2026-10-03T12:00:00+09:00",
  },
  {
    hash: "b".repeat(40),
    selector: "HEAD@{2026-10-02T12:00:00+09:00}",
    message: "merge origin/main: Fast-forward",
    actor: "Bob <bob@example.test>",
    date: "2026-10-02T12:00:00+09:00",
  },
  {
    hash: "c".repeat(40),
    selector: "HEAD@{2026-10-01T12:00:00+09:00}",
    message: "pull --ff-only origin main: Fast-forward",
    actor: "Alice <alice@example.test>",
    date: "2026-10-01T12:00:00+09:00",
  },
  {
    hash: "d".repeat(40),
    selector: "HEAD@{2026-09-30T12:00:00+09:00}",
    message: "commit (amend): adjust title",
    actor: null,
    date: "2026-09-30T12:00:00+09:00",
  },
  {
    hash: "e".repeat(40),
    selector: "HEAD@{unknown}",
    message: "metadata without prefix",
    actor: "Alice <alice@example.test>",
    date: null,
  },
];

function options(values = {}) {
  return {
    query: "",
    actorFilter: null,
    operationFilter: null,
    startDate: null,
    endDate: null,
    ...values,
  };
}

test("operation kinds derive from the command prefix and retain commit amend grouping", () => {
  assert.equal(reflogOperationKind(records[0]), "checkout");
  assert.equal(reflogOperationKind(records[1]), "merge");
  assert.equal(reflogOperationKind(records[2]), "pull");
  assert.equal(reflogOperationKind(records[3]), "commit (amend)");
  assert.equal(reflogOperationKind(records[4]), null);
  assert.deepEqual(reflogOperationKinds(records), ["checkout", "commit (amend)", "merge", "pull"]);
  assert.equal(hasUnknownReflogOperation(records), true);
});

test("actor filter uses exact values and exposes unknown actors", () => {
  assert.deepEqual(reflogActors(records), ["Alice <alice@example.test>", "Bob <bob@example.test>"]);
  assert.equal(hasUnknownReflogActor(records), true);
  assert.deepEqual(
    filterReflogInvestigation(records, options({ actorFilter: encodeReflogActor("Alice <alice@example.test>") })).map((record) => record.hash),
    [records[0].hash, records[2].hash, records[4].hash],
  );
  assert.deepEqual(
    filterReflogInvestigation(records, options({ actorFilter: UNKNOWN_ACTOR_FILTER })).map((record) => record.hash),
    [records[3].hash],
  );
  assert.deepEqual(
    filterReflogInvestigation(records, options({ operationFilter: "merge" })).map((record) => record.hash),
    [records[1].hash],
  );
  assert.deepEqual(
    filterReflogInvestigation(records, options({ operationFilter: UNKNOWN_OPERATION_KIND_FILTER })).map((record) => record.hash),
    [records[4].hash],
  );
});

test("a pasted selector distinguishes operations at the same destination commit", () => {
  const first = { ...records[0], selector: "HEAD@{3}" };
  const second = { ...first, selector: "HEAD@{13}" };
  const input = [first, second];
  assert.deepEqual(filterReflogInvestigation(input, options({ query: first.selector })), [first]);
  assert.deepEqual(filterReflogInvestigation(input, options({ query: second.selector })), [second]);
});

test("investigation conditions remain explicit and date bounds stay inclusive", () => {
  assert.throws(() => filterReflogInvestigation(records, { ...options(), endDate: undefined }), /provided explicitly/);
  assert.deepEqual(filterReflogInvestigation(records, options({ startDate: "2026-10-02", endDate: "2026-10-03" })).map((record) => record.hash), [records[0].hash, records[1].hash]);
  assert.deepEqual(filterReflogInvestigation(records, options({ startDate: "2026-10-04", endDate: "2026-10-02" })), []);
});

test("Git, newest, and oldest ordering is stable and leaves unknown dates last", () => {
  assert.deepEqual(sortReflog(records, "git"), records);
  assert.notStrictEqual(sortReflog(records, "git"), records);
  assert.deepEqual(sortReflog(records, "newest").map((record) => record.hash), [records[0].hash, records[1].hash, records[2].hash, records[3].hash, records[4].hash]);
  assert.deepEqual(sortReflog(records, "oldest").map((record) => record.hash), [records[3].hash, records[2].hash, records[1].hash, records[0].hash, records[4].hash]);
  assert.throws(() => sortReflog(records, "subject"), /Unknown reflog order/);
});

test("latest-per-hash keeps the first Git-order row and does not mutate input", () => {
  const duplicate = { ...records[2], hash: records[0].hash, selector: "HEAD@{2026-10-01T11:00:00+09:00}" };
  const input = [records[0], duplicate, records[1]];
  const reduced = latestReflogOperations(input);
  assert.deepEqual(reduced.map((record) => record.selector), [records[0].selector, records[1].selector]);
  assert.deepEqual(deduplicateReflogByHash(input), reduced);
  assert.deepEqual(input, [records[0], duplicate, records[1]]);
});

test("position changes compare Git-order neighbors before searching or sorting", () => {
  const commit = { ...records[0], message: "commit: fix" };
  const reset = { ...commit, message: "reset: moving to HEAD" };
  const inventory = [reset, commit, records[1], records[2]];
  const changed = reflogPositionChanges(inventory);
  assert.deepEqual(changed, [commit, records[1]]);
  assert.deepEqual(filterReflogInvestigation(changed, options({ query: "fix" })), [commit]);
  assert.deepEqual(sortReflog(changed, "oldest"), [records[1], commit]);
  assert.deepEqual(reflogPositionChanges([records[2]]), []);
});

test("time lookup uses the first eligible reflog entry in Git order", () => {
  const first = { ...records[1], date: "2026-10-02T03:00:00Z" };
  const inventory = [records[0], first, records[2], records[1], records[4]];
  assert.equal(reflogRecordAtTime(inventory, Date.parse("2026-10-02T12:00:00+09:00")), first);
  assert.equal(reflogRecordAtTime(inventory, Date.parse("2026-10-03T09:00:00+09:00")), first);
  assert.equal(reflogRecordAtTime(inventory, Date.parse("2026-10-01T11:59:59+09:00")), null);
  assert.throws(() => reflogRecordAtTime(inventory, undefined), /finite number/);
});

test("time lookup follows Git order when reflog timestamps are out of order", () => {
  const inventory = [records[0], records[2], records[1]];
  assert.equal(reflogRecordAtTime(inventory, Date.parse("2026-10-02T13:00:00+09:00")), records[2]);
});

test("checkout direction filters rows independently of hash with case-sensitive exact endpoints", () => {
  const outward = records[0];
  const inward = { ...outward, message: "checkout: moving from feature to main" };
  const malformed = { ...outward, message: "checkout: moving from main to" };
  const inventory = [outward, malformed, inward, records[1]];
  assert.deepEqual(filterReflogCheckout(inventory, "main", "feature"), [outward]);
  assert.deepEqual(filterReflogCheckout(inventory, "feature", "main"), [inward]);
  assert.deepEqual(filterReflogCheckout(inventory, null, "main"), [inward]);
  assert.deepEqual(filterReflogCheckout(inventory, "main", null), [outward]);
  assert.deepEqual(filterReflogCheckout(inventory, "Main", "feat"), []);
  assert.deepEqual(filterReflogCheckout(inventory, null, null), inventory);
  assert.throws(() => filterReflogCheckout(inventory, "main"), /non-empty string/);
});

test("adjacent navigation follows visible record identities, including duplicate hashes", () => {
  const visible = withReflogRecordIdentities([
    records[0],
    { ...records[1], hash: records[0].hash },
    records[2],
  ]);
  const selected = visible[1].recordId;
  assert.notEqual(visible[0].recordId, visible[1].recordId);
  assert.deepEqual(adjacentReflogRecords(visible, selected), { index: 1, count: 3, previous: visible[0], next: visible[2] });
  assert.deepEqual(adjacentReflogRecords(visible, visible[0].recordId).next, visible[1]);
  assert.deepEqual(adjacentReflogRecords(visible, null), { index: -1, count: 3, previous: null, next: null });
  assert.throws(() => adjacentReflogRecords(visible), /provided explicitly/);
});

test("reflog worktree options exclude the main path and unavailable worktrees", () => {
  const main = { path: "/repo/main", state: "ok", git_dir_missing: false };
  const linked = { path: "/repo/linked", state: "ok", git_dir_missing: false };
  const locked = { path: "/repo/locked", state: "locked", git_dir_missing: false };
  const prunable = { path: "/repo/prunable", state: "prunable", git_dir_missing: false };
  const missing = { path: "/repo/missing", state: "ok", git_dir_missing: true };
  const unknown = { path: "/repo/unknown", state: null, git_dir_missing: false };
  assert.deepEqual(reflogWorktreeOptions([main, linked, locked, prunable, missing, unknown], main.path), [linked, locked]);
});

test("reflog range includes both operations at the same SHA and all rows between them in Git order", () => {
  const inventory = withReflogRecordIdentities([records[0], records[1], records[2], records[1], records[4]]);
  const start = inventory[3].recordId;
  const end = inventory[1].recordId;
  assert.deepEqual(reflogRecordRange(inventory, start, end), inventory.slice(1, 4));
  assert.deepEqual(reflogRecordRange(inventory, end, start), inventory.slice(1, 4));
  assert.deepEqual(reflogRecordRange(inventory, null, end), []);
  assert.deepEqual(reflogRecordRange(inventory, "missing", end), []);
});

test("selected operation Markdown carries exact ref metadata and escapes content", () => {
  const selected = { ...records[0], recordId: "reflog-record:0", message: "checkout: title | <unsafe>\nnext" };
  const markdown = reflogInvestigationMarkdown(selected, "/repo/<unsafe>", "refs/heads/main");
  assert.match(markdown, /repository_path: \/repo\/&lt;unsafe&gt;/);
  assert.match(markdown, /ref: refs\/heads\/main/);
  assert.match(markdown, /record_id: reflog-record:0/);
  assert.match(markdown, /operation_kind: checkout/);
  assert.match(markdown, /message: checkout: title \\\| &lt;unsafe&gt;<br>next/);
  assert.ok(markdown.includes("read_only: true"));
  assert.equal(markdown.includes("<unsafe>"), false);
});

test("filtered JSON includes ref metadata, identities, derived kind, and only supplied records", () => {
  const selected = withReflogRecordIdentities(records.slice(0, 2));
  const value = JSON.parse(reflogFilteredJson({
    path: "/repo/project",
    ref: "HEAD",
    records: [selected[1]],
    available: true,
    truncated: false,
  }));
  assert.deepEqual(value, {
    repository_path: "/repo/project",
    ref: "HEAD",
    available: true,
    truncated: false,
    record_count: 1,
    records: [{
      record_id: selected[1].recordId,
      hash: selected[1].hash,
      selector: selected[1].selector,
      message: selected[1].message,
      operation_kind: "merge",
      actor: selected[1].actor,
      date: selected[1].date,
    }],
    read_only: true,
  });
  assert.throws(() => reflogFilteredJson({ path: "/repo", ref: "main", records: [], available: true, truncated: false }), /explicit/);
});
