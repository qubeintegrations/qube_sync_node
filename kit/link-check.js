"use strict";

// Checks a connection's stale links (the old company file's, after connection.company_file_changed)
// against the file it opens now, once it's connected: a plain request per kind, querying up to
// BATCH of its ids (ListID or TxnID). An id found with the same name is kept (current again, with
// the answer's EditSequence); one found under another name waits for the app's review
// (Connection#confirmLink / #rejectLink); one not found is kept as missing. A kind that can't be
// looked up by id is kept as missing when the check starts, and so is one whose check failed
// MAX_ATTEMPTS times since the last change. README, "A different company file".
//
// Its record is the connection, and its slug "qubesync.check_links:<kind>", so it needs no entry in
// the operations setting. The stale rows are its state: a check queued again asks only about what
// is still stale.

const { OPERATIONS } = require("../operations/index.js");
const { APIError } = require("../client");
const { isRefused, isNoAnswer } = require("./client");
const { PlainRequest } = require("./request");
const { OldFileWorkPending } = require("./errors");
const { Connection, blank, only, CONNECTION_RECORD_TYPE } = require("./records");
const { inLinkState } = require("./store");
const { settings } = require("./settings");

const SLUG_PREFIX = "qubesync.check_links:";
const KIND_PATTERN = /^[a-z0-9_]+$/;
const kinds = new Map();

class LinkCheck extends PlainRequest {
  /** "list_id" or "txn_id": what kind's query looks records up by, or null when it can't. */
  static idParam(qbKind) {
    const entry = Object.prototype.hasOwnProperty.call(OPERATIONS, `${qbKind}.query`) ? OPERATIONS[`${qbKind}.query`] : null;
    return entry ? entry.idParam || null : null;
  }

  // Queues a check for each kind with stale links, when the connection is connected; a kind whose
  // check is still going keeps it. A kind with no id to query is settled as missing at once.
  // Resolves to the requests queued.
  static async start(connection) {
    if (!connection.connected() || blank(connection.qubeId)) return [];

    const queued = [];
    for (const qbKind of await connection.staleKinds()) {
      if (LinkCheck.idParam(qbKind) === null) {
        await LinkCheck.keepMissing(connection, qbKind);
        continue;
      }
      try {
        const row = await LinkCheck.for(qbKind).queue(connection, connection);
        if (row) queued.push(row);
      } catch (err) {
        if (err instanceof OldFileWorkPending) {
          console.log(`QuBe Sync: connection ${connection.id}: its ${qbKind} link check waits: ${err.message}`);
          continue;
        }
        if (!isRefused(err)) throw err;
        console.warn(`QuBe Sync: connection ${connection.id}: couldn't check its ${qbKind} links (${err.status})`);
        await LinkCheck.giveUpIfExhausted(connection, qbKind);
      }
    }
    return queued;
  }

  // From Connection#waitForLinkCheck, for a held record's stale kinds: queues a kind's check again
  // when its last one ended (or its queue got no answer) over RETRY_AFTER_MS ago, or it has none;
  // one QuBe Sync took but never answered for NO_ANSWER_AFTER_MS is failed first. Errors are
  // logged: the caller still throws LinkBeingChecked. Nothing is revived while it's stalled.
  static async revive(connection, staleKinds) {
    if (!connection.connected() || blank(connection.qubeId)) return;

    for (const qbKind of staleKinds) {
      try {
        if (LinkCheck.idParam(qbKind) === null) {
          await LinkCheck.keepMissing(connection, qbKind);
          continue;
        }
        const check = LinkCheck.for(qbKind);
        const last = await connection.store.latestRequest(CONNECTION_RECORD_TYPE, String(connection.id), check.slug, { connectionId: connection.id });
        if (last && !dormant(last, connection)) continue;

        if (last && blank(last.endedAt) && !blank(last.qubeId)) {
          if (!(await failUnanswered(connection, last))) continue;
          if (await LinkCheck.giveUpIfExhausted(connection, qbKind)) continue;
        } else if (last && blank(last.endedAt)) {
          // The back-off counts from this try.
          await connection.store.updateRequest(last.id, { updatedAt: new Date() });
        }
        await check.queue(connection, connection);
      } catch (err) {
        if (!(err instanceof APIError || err instanceof OldFileWorkPending || isNoAnswer(err))) throw err;
        console.warn(`QuBe Sync: connection ${connection.id}: couldn't queue its ${qbKind} link check again (${err.name})`);
        if (isRefused(err)) await LinkCheck.giveUpIfExhausted(connection, qbKind);
      }
    }
  }

  // A kind's stale links are kept as missing and reported once, since the last company file change
  // and the kind's last check that answered, MAX_ATTEMPTS of its checks have failed (an error, a
  // timeout, a discard, an answer it can't trust, no answer), or MAX_ATTEMPTS of its queues were
  // refused for good (LASTING_REFUSALS). Resolves to whether it gave up.
  static async giveUpIfExhausted(connection, qbKind) {
    const { failures, refusals } = await recentFailures(connection, qbKind);
    if (failures < LinkCheck.MAX_ATTEMPTS && refusals < LinkCheck.MAX_ATTEMPTS) return false;

    const why = failures >= LinkCheck.MAX_ATTEMPTS ? `${LinkCheck.MAX_ATTEMPTS} failed tries` : `${LinkCheck.MAX_ATTEMPTS} refused queues`;
    console.warn(`QuBe Sync: connection ${connection.id}: gave up on its ${qbKind} link check after ${why}; its links are kept as missing`);
    await LinkCheck.keepMissing(connection, qbKind);
    return true;
  }

  // A kind's stale links (one no query can look up, or one given up on): kept as missing, and
  // reported like a checked batch.
  static async keepMissing(connection, qbKind) {
    const settled = await connection.store.transaction(async (tx) => {
      const rows = only(await tx.findQuickbooksRecords({ connectionId: connection.id, qbKind, state: "stale" }), "stale");
      const now = new Date();
      const links = [];
      for (const row of rows) links.push(await tx.updateQuickbooksRecord(row.id, { staleSince: null, missingSince: now }));
      return links;
    });
    if (settled.length > 0) await report(connection, qbKind, { relinked: [], review: [], missing: settled });
  }

  /** The check for one kind, as its own class (a request is keyed by record and slug). */
  static for(qbKind) {
    const text = String(qbKind);
    if (!KIND_PATTERN.test(text)) throw new TypeError(`QuBe Sync: no kind ${JSON.stringify(text)} to check`);
    if (!kinds.has(text)) {
      const Check = class extends LinkCheck {};
      Object.defineProperty(Check, "name", { value: `LinkCheck(${text})` });
      Check.qbKind = text;
      Check.slug = `${SLUG_PREFIX}${text}`;
      Check.operation = `${text}.query`;
      kinds.set(text, Check);
    }
    return kinds.get(text);
  }

  /** The check class for a slug, or null when it isn't one. */
  static forSlug(slug) {
    if (typeof slug !== "string" || !slug.startsWith(SLUG_PREFIX)) return null;
    const qbKind = slug.slice(SLUG_PREFIX.length);
    return KIND_PATTERN.test(qbKind) ? LinkCheck.for(qbKind) : null;
  }

  static async queue(_record, connection) {
    const on = connection instanceof Connection ? connection : new Connection(connection);
    if (!on.connected() || LinkCheck.idParam(this.qbKind) === null) return null;
    if (!(await on.hasStaleLinks({ qbKind: this.qbKind }))) return null;

    return super.queue(on, on);
  }

  // Up to BATCH of the kind's stale links, oldest first.
  static async kindLinks(connection) {
    return connection.staleLinks({ qbKind: this.qbKind }, { limit: LinkCheck.BATCH });
  }

  // Its record is its connection.
  static async recordFor(queued) {
    return queued.connection;
  }

  /** The ids asked about: up to BATCH of the kind's stale links. */
  async params() {
    const links = await this.constructor.kindLinks(this.connection);
    const ids = links.map((link) => link.qbId);
    return { [LinkCheck.idParam(this.constructor.qbKind)]: ids };
  }

  // The answer settles each id it asked about that's still stale (or was given up on). Reported
  // here, inside the row's lock, so a linksChecked that throws rolls the answer back and the job's
  // retry settles and reports it again. A late answer (to a check failed for no answer) is
  // reported too, unless it settled nothing.
  async answered(event) {
    const late = this.queuedRequest.ended();
    this.settled = await this.#settle(event);
    if (!this.settled) return;
    const { relinked, review, missing } = this.settled;
    if (!(late && relinked.length === 0 && review.length === 0 && missing.length === 0)) await report(this.connection, this.constructor.qbKind, this.settled);
    this.next = true;
  }

  // Every page is in (one: a query by id isn't paged). An answer from the old file asks the new
  // one; one it can't trust fails the check.
  async done() {
    if (this.settled) return;
    if (this.#fromOldFile()) {
      this.next = true;
    } else {
      this.queuedRequest.state = "failed";
      this.failedCheck = true;
    }
  }

  // The links stay stale, unused: asked again on the next event or a held record's send (revive),
  // until MAX_ATTEMPTS have failed.
  async failed(event) {
    this.logEvent(event);
    this.failedCheck = true;
  }

  // After the row's lock: a give-up, and the next batch (revive queues one that can't go now).
  async handle(event) {
    await super.handle(event);
    if (this.failedCheck && !this.#fromOldFile()) await LinkCheck.giveUpIfExhausted(this.connection, this.constructor.qbKind);
    if (!this.next) return;

    try {
      await this.constructor.queue(this.connection, this.connection);
    } catch (err) {
      if (!(err instanceof APIError || err instanceof OldFileWorkPending || isNoAnswer(err))) throw err;
      console.warn(`QuBe Sync: connection ${this.connection.id}: couldn't queue its next ${this.constructor.qbKind} link check (${err.name})`);
      if (isRefused(err)) await LinkCheck.giveUpIfExhausted(this.connection, this.constructor.qbKind);
    }
  }

  // null when the answer isn't one it can trust (an error, rows it didn't ask for, an odd shape, or
  // an answer from a file the connection has switched from): nothing is settled.
  async #settle(event) {
    const { connection } = this;
    const { qbKind } = this.constructor;
    if (this.#fromOldFile()) {
      console.warn(`QuBe Sync: connection ${connection.id}: ${qbKind} link check ${this.queuedRequest.id} was queued before its company file changed; nothing settled`);
      return null;
    }

    const key = LinkCheck.idParam(qbKind);
    const params = this.queuedRequest.params || {};
    const asked = [].concat(params[key] === undefined || params[key] === null ? [] : params[key]).map(String);
    const found = foundRows(event, key, asked);
    if (!found) {
      console.warn(`QuBe Sync: connection ${connection.id}: ${qbKind} link check answered unexpectedly; nothing settled, its links stay stale`);
      return null;
    }

    // A missing id makes QuickBooks warn 500, naming only the first one, but every id it has still
    // comes back: one not in the answer isn't in the file.
    const result = { relinked: [], review: [], missing: [] };
    const now = new Date();
    for (const qbId of asked) {
      // Locked, as keepMissing and link do. A link given up on (missing) that this answer finds is found after all.
      const [row] = await connection.store.findQuickbooksRecords({ connectionId: connection.id, qbKind, qbId }, { limit: 1, lock: true });
      const link = row && (inLinkState(row, "stale") || inLinkState(row, "missing")) ? row : null;
      if (!link) continue; // settled already: a redelivery, or linked again by a run since

      const record = found.get(qbId);
      if (record) {
        await keep(connection, link, record, key, result);
      } else if (inLinkState(link, "stale")) {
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
// How long a check QuBe Sync took may go unanswered before a held record counts it failed.
LinkCheck.NO_ANSWER_AFTER_MS = 60 * 60 * 1000;
// Failed checks of a kind since the last company file change before its links are kept as missing.
LinkCheck.MAX_ATTEMPTS = 3;
LinkCheck.FAILED_STATES = Object.freeze(["error", "timed_out", "discarded", "failed"]);
// Refusals QuBe Sync will give again for the same check (the others pass: a key, a rate limit).
LinkCheck.LASTING_REFUSALS = Object.freeze([400, 404, 422]);

// Unanswered time counts only while the connection is connected: from the later of the row's last
// change and the connection's (its last event: connected, resumed...).
function dormant(row, connection) {
  const now = Date.now();
  if (!blank(row.endedAt)) return time(row.endedAt) < now - LinkCheck.RETRY_AFTER_MS;
  if (blank(row.qubeId)) return time(row.updatedAt) < now - LinkCheck.RETRY_AFTER_MS;
  return Math.max(time(row.updatedAt) || 0, time(connection.updatedAt) || 0) < now - LinkCheck.NO_ANSWER_AFTER_MS;
}

// Under the row's lock: false when an answer came meanwhile.
async function failUnanswered(connection, row) {
  return connection.store.withRequestLock(row.id, async (tx, locked) => {
    if (!locked || !blank(locked.endedAt)) return false;
    await tx.updateRequest(row.id, { state: "failed", endedAt: new Date(), error: { error_type: "no_answer" } });
    return true;
  });
}

// { failures, refusals } since the kind's last check that answered (and the last company file change).
async function recentFailures(connection, qbKind) {
  const rows = await connection.store.recentRequests({
    connectionId: connection.id,
    operation: LinkCheck.for(qbKind).slug,
    since: connection.companyFileChangedAt || null,
    limit: 4 * LinkCheck.MAX_ATTEMPTS,
  });
  let failures = 0;
  let refusals = 0;
  for (const row of rows) {
    if (blank(row.endedAt)) continue;
    if (!LinkCheck.FAILED_STATES.includes(row.state)) break; // it answered: the count starts again
    const refused = isObject(row.error) && row.error.error_type === "refused";
    if (!refused) failures += 1;
    else if (LinkCheck.LASTING_REFUSALS.includes(row.error.status)) refusals += 1;
  }
  return { failures, refusals };
}

async function report(connection, qbKind, { relinked, review, missing }) {
  const found = relinked.length + review.length;
  console.log(`QuBe Sync: connection ${connection.id}: ${qbKind} links checked: ${found} found (${review.length} to review), ${missing.length} missing`);
  const staleLeft = await connection.countStaleLinks();
  const Events = settings().connectionEvents;
  await new Events(connection).linksChecked({ qbKind, found, relinked, review, missing, staleLeft });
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
  const row = await connection.store.updateQuickbooksRecord(link.id, { staleSince: null, missingSince: null, reviewSince: new Date(), reviewName: newName, editSequence });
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
