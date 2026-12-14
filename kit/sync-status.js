"use strict";

// Where one of your records stands with QuickBooks on one connection, for one operation, worked
// out from the kit's rows (its runs and its link): never stored. The README's "Sync status" has
// the rules. A run made before the connection last changed company file (companyFileChangedAt)
// counts as none, unless it completed and the record's link has checked out on the new file, or it
// hasn't ended here (being settled with QuBe Sync: sending); a stale link counts as no link.

const { Run, recordKey, only } = require("./records");
const { t } = require("./messages");

const STATUSES = Object.freeze(["not_sent", "sending", "needs_answer", "in_quickbooks", "done", "failed", "cancelled"]);

class SyncStatus {
  /** record's status on connection for operation (a slug). */
  static async for(connection, record, operation, { now = new Date() } = {}) {
    let run = await connection.latestRun(record, operation);
    const link = await newestLink(connection, record);
    if (run && beforeFileChange(run, connection)) {
      // Not ended here: being settled with QuBe Sync (OldFileWork), so it's on its way, not unsent.
      if (!run.ended()) return new SyncStatus("sending", run, link, now);
      // Otherwise it counts once it completed and the record's link checked out on this file.
      if (!(run.state === "completed" && link)) run = null;
    }
    return new SyncStatus(statusOf(run, link), run, link, now);
  }

  /** record's status on the connection its latest run of operation went out on; not_sent with no run. */
  static async latest(record, operation, { now = new Date(), store } = {}) {
    const run = await Run.latestFor(record, operation, store);
    if (!run || !run.connection) return new SyncStatus("not_sent", null, null, now);
    return SyncStatus.for(run.connection, record, operation, { now });
  }

  /** A run's status with no link looked up (what renderRunStatus makes of a bare Run). */
  static fromRun(run, { now = new Date() } = {}) {
    return new SyncStatus(statusOf(run || null, null), run || null, null, now);
  }

  constructor(status, run, link, now = new Date()) {
    this.status = status;
    this.run = run;
    this.link = link;
    this.qbId = link ? link.qbId : null;
    this.error = status === "failed" && run ? run.error : null;
    this.unconfirmed = status === "sending" && Boolean(run) && run.unconfirmed(now);
    // Starting again makes sense only when nothing in QuickBooks stands for the record.
    this.retry = (status === "failed" || status === "cancelled") && !link;
    // Whether the page offers its start button; a realtime_required refusal has its own Try again.
    this.offerStart = status === "not_sent" || status === "done" || (this.retry && !(run && run.realtimeRequired()));
    this.summaryText = summaryOf(status, run, now);
  }

  toString() {
    return this.status;
  }

  toJSON() {
    const { status, qbId, error, retry, offerStart, unconfirmed, summaryText } = this;
    return { status, qbId, error, retry, offerStart, unconfirmed, summaryText };
  }
}

SyncStatus.STATUSES = STATUSES;

// The newest word wins: a run going, a stop since the link, the link, a run done, nothing.
function statusOf(run, link) {
  // A start refused as realtime_required: failed whatever the link, until it's sent again.
  if (run && run.realtimeRequired()) return "failed";
  if (run && !run.ended()) return run.state === "awaiting_input" ? "needs_answer" : "sending";
  if (stoppedSinceLink(run, link)) return run.cancelled() ? "cancelled" : "failed";
  if (link) return "in_quickbooks";
  if (run && run.state === "completed") return "done";
  return "not_sent";
}

function stoppedSinceLink(run, link) {
  if (!run || !(run.failed() || run.cancelled())) return false;
  if (!link) return true;
  const ended = run.endedAt || run.updatedAt;
  return time(link.updatedAt) <= time(ended);
}

// The pill's few words; messages are a render's own words over the setting's.
function summaryOf(status, run, now, messages) {
  if (status === "not_sent") return null;
  if (status === "in_quickbooks" && (!run || run.state !== "completed")) return t("status.in_quickbooks", null, messages);
  return run.summaryText(now, messages);
}

function time(value) {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

async function newestLink(connection, record) {
  const [type, id] = recordKey(record);
  const rows = only(await connection.store.findQuickbooksRecords({ connectionId: connection.id, recordType: type, recordId: id, state: "current" }), "current");
  return rows.reduce((newest, row) => (newest && isOlder(row, newest) ? newest : row), null);
}

// A run from before the customer switched the connection to another company file: the old file's.
function beforeFileChange(run, connection) {
  const changedAt = connection.companyFileChangedAt;
  return changedAt !== null && changedAt !== undefined && time(run.createdAt) < time(changedAt);
}

function isOlder(row, than) {
  const diff = time(row.updatedAt) - time(than.updatedAt);
  return diff < 0 || (diff === 0 && Number(row.id) < Number(than.id));
}

// ---------------------------------------------------------------------------
// SQL conditions for list pages: one EXISTS on the kit's tables per row of your table.

const DIALECTS = Object.freeze(["postgres", "mysql", "sqlite"]);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)?$/;
// Inlined as literals, so only characters that need no escaping on any database.
const SAFE_VALUE = /^[A-Za-z0-9_.:\-/ ]{1,255}$/;

function scopeSql(connection, table, options, { from, extra = [], negate = false }) {
  const { recordType, primaryKey = "id", dialect = "postgres", collation = null } = options || {};
  const where = [
    `${from}.connection_id = ${idLiteral(connection.id)}`,
    `${from}.record_type = ${literal(recordType, "recordType")}`,
    `${from}.record_id = ${idAsText(identifier(table, "table"), identifier(primaryKey, "primaryKey"), dialect, collation)}`,
    ...extra,
  ];
  return `${negate ? "NOT EXISTS" : "EXISTS"} (SELECT 1 FROM ${from} WHERE ${where.join(" AND ")})`;
}

function runScopeSql(connection, table, options, states) {
  const operation = literal((options || {}).operation, "operation");
  const inStates = states.map((state) => `'${state}'`).join(", ");
  return scopeSql(connection, table, options, {
    from: "qube_runs",
    extra: [`qube_runs.operation = ${operation}`, `qube_runs.state IN (${inStates})`],
  });
}

// Your primary key as the text record_id keeps (integer or UUID alike).
function idAsText(table, primaryKey, dialect, collation) {
  if (!DIALECTS.includes(dialect)) throw new TypeError(`QuBe Sync: dialect is one of ${DIALECTS.join(", ")}, not ${JSON.stringify(dialect)}`);
  const column = `${table}.${primaryKey}`;
  if (dialect !== "mysql") return `CAST(${column} AS VARCHAR(255))`;
  if (collation === null || collation === undefined) return `CAST(${column} AS CHAR)`;
  // MySQL casts in the connection's collation, which can clash with the column's.
  const name = identifier(collation, "collation");
  return `CONVERT(CAST(${column} AS CHAR) USING ${name.split("_")[0]}) COLLATE ${name}`;
}

function identifier(value, name) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new TypeError(`QuBe Sync: ${name} must be a plain SQL name (letters, digits, _), not ${JSON.stringify(value)}`);
  }
  return value;
}

function literal(value, name) {
  if (typeof value !== "string" || !SAFE_VALUE.test(value)) {
    throw new TypeError(`QuBe Sync: ${name} must be a string of letters, digits and _ . : - /, not ${JSON.stringify(value)}`);
  }
  return `'${value}'`;
}

function idLiteral(id) {
  const text = String(id);
  return /^\d{1,19}$/.test(text) ? text : literal(text, "the connection's id");
}

// Only current links count: not stale, missing or under review.
const CURRENT_LINK = [
  "qube_quickbooks_records.stale_since IS NULL",
  "qube_quickbooks_records.missing_since IS NULL",
  "qube_quickbooks_records.review_since IS NULL",
];

/** records in table with a current QuickBooks link on connection. */
function inQuickbooksSql(connection, table, options) {
  return scopeSql(connection, table, options, { from: "qube_quickbooks_records", extra: CURRENT_LINK });
}

function notInQuickbooksSql(connection, table, options) {
  return scopeSql(connection, table, options, { from: "qube_quickbooks_records", extra: CURRENT_LINK, negate: true });
}

/** records whose run of options.operation on connection waits for your user's answer. */
function needingAnswerSql(connection, table, options) {
  return runScopeSql(connection, table, options, ["awaiting_input"]);
}

/** records whose run of options.operation on connection is on its way (starting or running). */
function sendingSql(connection, table, options) {
  return runScopeSql(connection, table, options, ["starting", "running"]);
}

module.exports = { SyncStatus, STATUSES, summaryOf, inQuickbooksSql, notInQuickbooksSql, needingAnswerSql, sendingSql };
