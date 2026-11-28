"use strict";

// Checks a connection's stale links (the old company file's, after connection.company_file_changed)
// against the file it opens now, once it's connected: a plain request per kind, querying up to
// BATCH of its ids (ListID or TxnID). An id found with the same name is kept (current again, with
// the answer's EditSequence); one found under another name waits for the app's review
// (Connection#confirmLink / #rejectLink); one not found is kept as missing. A kind that can't be
// looked up by id is kept as missing when the check starts. README, "A different company file".
//
// Its record is the connection, and its slug "qubesync.check_links:<kind>", so it needs no entry in
// the operations setting. The stale rows are its state: a check queued again asks only about what
// is still stale.

const { OPERATIONS } = require("../operations/index.js");
const { APIError } = require("../client");
const { isRefused, isNoAnswer } = require("./client");
const { PlainRequest } = require("./request");
const { Connection, blank, only, CONNECTION_RECORD_TYPE } = require("./records");
const { settings } = require("./settings");

const SLUG_PREFIX = "qubesync.check_links:";
const KIND_PATTERN = /^[a-z0-9_]+$/;
const kinds = new Map();

class LinkCheck extends PlainRequest {
  /** "list_id" or "txn_id": what kind's query looks records up by, or null when it can't. */
  static idParam(kind) {
    const entry = Object.prototype.hasOwnProperty.call(OPERATIONS, `${kind}.query`) ? OPERATIONS[`${kind}.query`] : null;
    return entry ? entry.idParam || null : null;
  }

  // The clock the retry wait reads (tests move it).
  static now() {
    return new Date();
  }

  // Queues a check for each kind with stale links, when the connection is connected; a kind whose
  // check is still going keeps it. A kind with no id to query is settled as missing at once.
  // Resolves to the requests queued.
  static async start(connection) {
    if (!connection.connected() || blank(connection.qubeId)) return [];

    const queued = [];
    for (const kind of await connection.staleKinds()) {
      if (LinkCheck.idParam(kind) === null) {
        await settleUnqueryable(connection, kind);
        continue;
      }
      try {
        const row = await LinkCheck.for(kind).queue(connection, connection);
        if (row) queued.push(row);
      } catch (err) {
        if (!isRefused(err)) throw err;
        console.warn(`QuBe Sync: connection ${connection.id}: couldn't check its ${kind} links (${err.status})`);
      }
    }
    return queued;
  }

  // From Connection#waitForLinkCheck, for a held record's stale kinds: queues a kind's check again
  // when its last one ended (or its queue got no answer) over RETRY_AFTER_MS ago, or it has none.
  // Errors are logged: the caller still throws LinkBeingChecked.
  static async revive(connection, staleKinds) {
    if (!connection.connected() || blank(connection.qubeId)) return;

    for (const kind of staleKinds) {
      try {
        if (LinkCheck.idParam(kind) === null) {
          await settleUnqueryable(connection, kind);
          continue;
        }
        const check = LinkCheck.for(kind);
        const last = await connection.store.latestRequest(CONNECTION_RECORD_TYPE, String(connection.id), check.slug, { connectionId: connection.id });
        if (last && !dormant(last)) continue;

        // The back-off counts from this try.
        if (last && blank(last.endedAt)) await connection.store.updateRequest(last.id, { updatedAt: LinkCheck.now() });
        await check.queue(connection, connection);
      } catch (err) {
        if (!(err instanceof APIError || isNoAnswer(err))) throw err;
        console.warn(`QuBe Sync: connection ${connection.id}: couldn't queue its ${kind} link check again (${err.name})`);
      }
    }
  }

  /** The check for one kind, as its own class (a request is keyed by record and slug). */
  static for(kind) {
    const text = String(kind);
    if (!KIND_PATTERN.test(text)) throw new TypeError(`QuBe Sync: no kind ${JSON.stringify(text)} to check`);
    if (!kinds.has(text)) {
      const Check = class extends LinkCheck {};
      Object.defineProperty(Check, "name", { value: `LinkCheck(${text})` });
      Check.kind = text;
      Check.slug = `${SLUG_PREFIX}${text}`;
      Check.operation = `${text}.query`;
      kinds.set(text, Check);
    }
    return kinds.get(text);
  }

  /** The check class for a slug, or null when it isn't one. */
  static forSlug(slug) {
    if (typeof slug !== "string" || !slug.startsWith(SLUG_PREFIX)) return null;
    const kind = slug.slice(SLUG_PREFIX.length);
    return KIND_PATTERN.test(kind) ? LinkCheck.for(kind) : null;
  }

  static async queue(_record, connection) {
    const on = connection instanceof Connection ? connection : new Connection(connection);
    if (!on.connected() || LinkCheck.idParam(this.kind) === null) return null;
    if (!(await on.hasStaleLinks({ kind: this.kind }))) return null;

    return super.queue(on, on);
  }

  // Up to BATCH of the kind's stale links, oldest first.
  static async kindLinks(connection) {
    return connection.staleLinks({ kind: this.kind }, { limit: LinkCheck.BATCH });
  }

  // Its record is its connection.
  static async recordFor(queued) {
    return queued.connection;
  }

  /** The ids asked about: up to BATCH of the kind's stale links. */
  async params() {
    const links = await this.constructor.kindLinks(this.connection);
    const ids = links.map((link) => link.qbId);
    return { [LinkCheck.idParam(this.constructor.kind)]: ids };
  }

  // The answer settles each id it asked about that's still stale.
  async answered(event) {
    this.settled = await this.#settle(event);
  }

  // Every page is in (one: a query by id isn't paged): the app hears, and the next batch goes.
  async done() {
    const result = this.settled;
    // An answer from the old file: ask the new one.
    if (!result && this.#fromOldFile()) this.next = true;
    if (!result) return;

    this.next = true;
    await report(this.connection, this.constructor.kind, result);
  }

  // The links stay stale, unused: a held record queues the check again after RETRY_AFTER_MS.
  async failed(event) {
    this.logEvent(event);
  }

  // A next batch that can't be queued now is queued again by revive.
  async handle(event) {
    await super.handle(event);
    if (!this.next) return;

    try {
      await this.constructor.queue(this.connection, this.connection);
    } catch (err) {
      if (!(err instanceof APIError || isNoAnswer(err))) throw err;
      console.warn(`QuBe Sync: connection ${this.connection.id}: couldn't queue its next ${this.constructor.kind} link check (${err.name})`);
    }
  }

  // null when the answer isn't one it can trust (an error, rows it didn't ask for, an odd shape, or
  // an answer from a file the connection has switched from): nothing is settled.
  async #settle(event) {
    const { connection } = this;
    const { kind } = this.constructor;
    if (this.#fromOldFile()) {
      console.warn(`QuBe Sync: connection ${connection.id}: ${kind} link check ${this.queuedRequest.id} was queued before its company file changed; nothing settled`);
      return null;
    }

    const key = LinkCheck.idParam(kind);
    const params = this.queuedRequest.params || {};
    const asked = [].concat(params[key] === undefined || params[key] === null ? [] : params[key]).map(String);
    const found = foundRows(event, key, asked);
    if (!found) {
      console.warn(`QuBe Sync: connection ${connection.id}: ${kind} link check answered unexpectedly; nothing settled, its links stay stale`);
      return null;
    }

    // A missing id makes QuickBooks warn 500, naming only the first one, but every id it has still
    // comes back: one not in the answer isn't in the file.
    const result = { relinked: [], review: [], missing: [] };
    const now = new Date();
    for (const qbId of asked) {
      const [link] = only(await connection.store.findQuickbooksRecords({ connectionId: connection.id, kind, qbId, state: "stale" }), "stale");
      if (!link) continue; // settled already: a redelivery, or linked again by a run since

      const record = found.get(qbId);
      if (record) {
        await keep(connection, link, record, key, result);
      } else {
        result.missing.push(await connection.store.updateQuickbooksRecord(link.id, { staleSince: null, missingSince: now }));
      }
    }
    return result;
  }

  #fromOldFile() {
    const changedAt = time(this.connection.companyFileChangedAt);
    const createdAt = time(this.queuedRequest.createdAt);
    return changedAt !== null && createdAt !== null && createdAt < changedAt;
  }
}

LinkCheck.SLUG_PREFIX = SLUG_PREFIX;
LinkCheck.BATCH = 50;
// How long after a check ended (or a queue got no answer) a held record queues it again.
LinkCheck.RETRY_AFTER_MS = 5 * 60 * 1000;

function dormant(row) {
  const since = !blank(row.endedAt) ? row.endedAt : blank(row.qubeId) ? row.updatedAt : null;
  const at = time(since);
  return at !== null && at < LinkCheck.now().getTime() - LinkCheck.RETRY_AFTER_MS;
}

// Links of a kind no query can look up: kept as missing, and reported like a checked batch.
async function settleUnqueryable(connection, kind) {
  const settled = await connection.store.transaction(async (tx) => {
    const rows = only(await tx.findQuickbooksRecords({ connectionId: connection.id, kind, state: "stale" }), "stale");
    const now = new Date();
    const links = [];
    for (const row of rows) links.push(await tx.updateQuickbooksRecord(row.id, { staleSince: null, missingSince: now }));
    return links;
  });
  if (settled.length > 0) await report(connection, kind, { relinked: [], review: [], missing: settled });
}

async function report(connection, kind, { relinked, review, missing }) {
  const found = relinked.length + review.length;
  console.log(`QuBe Sync: connection ${connection.id}: ${kind} links checked: ${found} found (${review.length} to review), ${missing.length} missing`);
  const staleLeft = await connection.countStaleLinks();
  const Events = settings().connectionEvents;
  await new Events(connection).linksChecked({ kind, found, relinked, review, missing, staleLeft });
}

// The answer's rows by id, or null when it isn't a success holding only rows it asked about.
function foundRows(event, key, asked) {
  const answer = event.responseJson;
  const ok = isObject(answer) && answer.status === "success";
  const data = ok ? answer.data : null;
  if (!Array.isArray(data) || !data.every((row) => isObject(row) && asked.includes(String(row[key])))) return null;
  return new Map(data.map((row) => [String(row[key]), row]));
}

// An id is stamped with its record's creation time, so finding it only says the files share an
// origin. The same name (or no name kept) keeps it; another name may be a repurposed record.
async function keep(connection, link, record, key, result) {
  const theirs = key === "txn_id" ? record.ref_number : record.full_name || record.name;
  const editSequence = blank(record.edit_sequence) ? link.editSequence : String(record.edit_sequence);
  if (blank(link.name) || normal(link.name) === normal(theirs)) {
    result.relinked.push(await connection.store.updateQuickbooksRecord(link.id, { staleSince: null, missingSince: null, editSequence }));
    return;
  }
  const newName = blank(theirs) ? "" : String(theirs);
  const row = await connection.store.updateQuickbooksRecord(link.id, { staleSince: null, reviewSince: new Date(), reviewName: newName, editSequence });
  const found = blank(row.recordType) ? null : await settings().findRecord(row.recordType, row.recordId);
  result.review.push({ link: row, record: found === undefined ? null : found, oldName: link.name, newName });
}

function normal(name) {
  return String(name === null || name === undefined ? "" : name)
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function time(value) {
  if (value === null || value === undefined) return null;
  const at = (value instanceof Date ? value : new Date(value)).getTime();
  return Number.isNaN(at) ? null : at;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

module.exports = { LinkCheck };
