"use strict";

// The kit's rows, with what they mean: Connection (qube_connections), Run (qube_runs) and
// QueuedRequest (qube_requests), each a row from the store with its methods. QuickBooks ids are kept through a connection (link,
// qbIdFor, findLinked, quickbooksRecord) as plain rows of qube_quickbooks_records.

const { AsyncLocalStorage } = require("async_hooks");

const { client } = require("./client");
const { StoreConflict, UnknownOperation, LinkBeingChecked, LinkNeedsReview, NotConnected } = require("./errors");
const { settings } = require("./settings");
const { t } = require("./messages");
const { familyFor, inLinkState } = require("./store");

// Which connections' links are held now (connection id → why), for this async context: whichever
// Connection object a handler reaches, link writes stale on a held connection.
const heldLinks = new AsyncLocalStorage();

// The record key a LinkCheck request keeps: its record is the connection itself.
const CONNECTION_RECORD_TYPE = "qube_connection";

// The type and id a polymorphic column keeps for record: its type (the recordType setting, by
// default its class's name) and its id as a string, so an app's integer and UUID keys both fit.
function recordKey(record) {
  if (record === null || record === undefined) throw new TypeError("QuBe Sync: a record is needed here, not " + record);
  if (record instanceof Connection && !blank(record.id)) return [CONNECTION_RECORD_TYPE, String(record.id)];
  if (record.id === null || record.id === undefined || record.id === "") {
    throw new TypeError("QuBe Sync: this record has no id yet: save it first");
  }
  return [String(settings().recordType(record)), String(record.id)];
}

function blank(value) {
  return value === null || value === undefined || String(value) === "";
}

function hidden(object, name, value) {
  Object.defineProperty(object, name, { value, enumerable: false, writable: true, configurable: true });
}

function toDate(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// An ISO 8601 time, or null for anything else.
function parseTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  return toDate(value);
}

function humanize(word) {
  const text = String(word === null || word === undefined ? "" : word).replace(/_/g, " ");
  return text === "" ? text : text[0].toUpperCase() + text.slice(1);
}

// Required when first used: sync-status and link-check require this file.
function syncStatusModule() {
  return require("./sync-status");
}

function linkCheckModule() {
  return require("./link-check");
}

// Only the rows in state: a store that ignores where.state still never hands out a stale link.
function only(rows, state) {
  return rows.filter((row) => inLinkState(row, state));
}

function unknownSlug(operation) {
  return new TypeError(`QuBe Sync: no operation has the slug ${JSON.stringify(operation)} (the operations setting)`);
}

// ---------------------------------------------------------------------------

// One QuickBooks Desktop connection: a company file on a customer's computer, reached through
// the Web Connector. Its owner is the account (or shop, or whatever your app's customer is) that
// connected it, and an owner can have any number: two company files, or a new file after a
// reconnect.
//
// qubeId is QuBe Sync's id for it, null until QuBe Sync answers the create. status is "pending"
// until the setup ends, then "connected", "setup_cancelled" or "stalled" (with stallReason), kept
// up to date by its own webhooks (ConnectionEvents). revision is the last of those applied. A
// switch to another company file (connection.company_file_changed) sets it back to "pending",
// marks its QuickBooks ids stale and sets companyFileChangedAt and companyFileRevision.
// connectionType is "realtime", "standard" or "simulated": as onboarding made it, then as its
// events (or refreshType) say. Workflows don't run on standard.
//
// The QuickBooks ids your app learns are kept against it, by list family (link, qbIdFor,
// findLinked), since a ListID is unique only within one list family of one company file. After a
// company file change they're stale (unused) until LinkCheck checks them.
class Connection {
  constructor(row, store) {
    Object.assign(this, row);
    hidden(this, "store", store || settings().store);
    hidden(this, "ownerLoaded", null);
  }

  /** The connection with that id, or null. */
  static async get(id, store) {
    const using = store || settings().store;
    const row = await using.getConnection(id);
    return row ? new Connection(row, using) : null;
  }

  /** The connections owner has, newest first, whatever its key's type. */
  static async ownedBy(owner, store) {
    const using = store || settings().store;
    const [type, id] = recordKey(owner);
    return (await using.ownedBy(type, id)).map((row) => new Connection(row, using));
  }

  /** A new row for owner, "pending", with no qubeId: what Connect writes before asking QuBe Sync. */
  static async create(owner, { name = null, connectionType = null } = {}, store) {
    const using = store || settings().store;
    const [type, id] = recordKey(owner);
    // No type given: the column's default, realtime.
    const fields = { ownerType: type, ownerId: id, name, status: "pending", ...(blank(connectionType) ? {} : { connectionType }) };
    return new Connection(await using.createConnection(fields), using);
  }

  /** Where its events go: QUBE_WEBHOOK_URL/connections/<id>. */
  webhookUrl() {
    return `${settings().webhookUrl}/connections/${encodeURIComponent(String(this.id))}`;
  }

  connected() {
    return this.status === "connected";
  }

  /** Set up, and not being set up again: connected, or stalled since. */
  /** Whether to offer "Set up QuickBooks again": QuBe Sync has made it, set up or not (pending after a company file change, or its setup cancelled). */
  setUpAgain() {
    return !blank(this.qubeId);
  }

  // Made before the customer last switched this connection to another company file: the old file's.
  beforeCompanyFileChange(row) {
    const changedAt = toDate(this.companyFileChangedAt);
    const createdAt = row ? toDate(row.createdAt) : null;
    return Boolean(changedAt) && Boolean(createdAt) && createdAt.getTime() < changedAt.getTime();
  }

  // Runs fn with link writing its rows stale on this connection (reason is logged), whichever
  // Connection object reaches it (kept per connection id, for fn's async context): for the old
  // company file's answers, so LinkCheck looks them up on the file it opens now.
  // The hold ends when fn's promise settles: work fn leaves running (a timer, an un-awaited call)
  // writes as usual after that, as qube_rails' thread-local hold does.
  async holdingLinks(reason, fn) {
    const held = heldLinks.getStore() || {};
    const hold = { reason: String(reason), active: true };
    try {
      return await heldLinks.run({ ...held, [String(this.id)]: hold }, fn);
    } finally {
      hold.active = false;
    }
  }

  /** Why link writes stale here now, or null. */
  linksHeldReason() {
    const held = heldLinks.getStore();
    const hold = held && Object.prototype.hasOwnProperty.call(held, String(this.id)) ? held[String(this.id)] : null;
    return hold && hold.active ? hold.reason : null;
  }

  setUp() {
    return this.status === "connected" || this.status === "stalled";
  }

  simulated() {
    return this.connectionType === "simulated";
  }

  /** Workflows don't run on it: Operation.start throws RealtimeRequired. */
  standard() {
    return this.connectionType === "standard";
  }

  /** Whether to offer "Use a different company file": set up, and not simulated. */
  companyFileSwitchable() {
    return this.setUp() && !blank(this.qubeId) && !this.simulated();
  }

  // Reads its type from QuBe Sync (after an upgrade in the dashboard) and saves it.
  // remember: on a row no event has typed (revision null), revision 0 says QuBe Sync confirmed its
  // type, so Connect doesn't ask again; any event is newer. using: the client to ask with.
  async refreshType({ using = client(), remember = false } = {}) {
    if (blank(this.qubeId)) throw new NotConnected(`QuBe Sync: connection ${this.id} has no qubeId yet`);
    const made = await using.getConnection(this.qubeId);
    const type = made && typeof made === "object" ? made.type : null;
    if (Connection.TYPES.includes(type) && type !== this.connectionType) await this.update({ connectionType: type });
    if (remember) {
      // Only over no revision at all: an event applied since this row was loaded keeps its own.
      const row = await this.store.withConnectionLock(this.id, (tx, locked) => (locked && (locked.revision === null || locked.revision === undefined) ? tx.updateConnection(this.id, { revision: 0 }) : locked));
      if (row) Object.assign(this, row);
    }
    return this.connectionType || null;
  }

  // Stalled because the Web Connector isn't checking in (the QuickBooks computer is off, or the
  // Web Connector closed), rather than because it can't open QuickBooks.
  notCheckingIn() {
    return this.status === "stalled" && this.stallReason === "not_checking_in";
  }

  /** The account (or whatever your app's customer is) that connected it: the findRecord setting's. */
  async owner() {
    if (!this.ownerLoaded) this.ownerLoaded = Promise.resolve(settings().findRecord(this.ownerType, this.ownerId));
    return this.ownerLoaded;
  }

  /** Writes changes to its row, and takes the row as written. */
  async update(changes) {
    const row = await this.store.updateConnection(this.id, changes);
    if (row) Object.assign(this, row);
    return this;
  }

  /** record's newest run of operation on this connection, or null. */
  async latestRun(record, operation) {
    const [type, id] = recordKey(record);
    const row = await this.store.latestRun(type, id, String(operation), { connectionId: this.id });
    return row ? new Run(row, this.store, this) : null;
  }

  /** When its last completed run of workflow started, or null before one: a sync's next since. */
  async lastSyncedAt(workflow) {
    const mark = await this.store.getSyncMark(this.id, String(workflow));
    return mark ? toDate(mark.startedAt) : null;
  }

  // Deletes the row with its runs, requests, QuickBooks ids and sync marks, after your
  // connectionEvents class's disconnected(), all in one transaction. disconnectQuickbooks deletes
  // QuBe Sync's connection first.
  async disconnect() {
    await this.store.transaction(async (tx) => {
      const Events = settings().connectionEvents;
      await new Events(new Connection({ ...this }, tx)).disconnected();
      await tx.deleteConnection(this.id);
    });
  }

  /** Where record stands with QuickBooks here for operation: a SyncStatus, never stored. */
  async syncStatus(record, operation, options) {
    if (!settings().operationClass(operation)) throw unknownSlug(operation);
    return syncStatusModule().SyncStatus.for(this, record, operation, options);
  }

  // SQL conditions for your list pages (README, "Sync status"): table's rows with a link here,
  // without one, waiting for an answer, or on their way.
  inQuickbooksSql(table, options) {
    return syncStatusModule().inQuickbooksSql(this, table, options);
  }

  notInQuickbooksSql(table, options) {
    return syncStatusModule().notInQuickbooksSql(this, table, options);
  }

  needingAnswerSql(table, options) {
    return syncStatusModule().needingAnswerSql(this, table, options);
  }

  sendingSql(table, options) {
    return syncStatusModule().sendingSql(this, table, options);
  }

  // For a row without a qubeId: QuBe Sync's connection made for it, when a create landed but its
  // id was never saved (it didn't commit, or the process died between the call and the save).
  // Saves and returns the id, or null, so a second connection is never made for one row.
  //
  // It lists the app's connections (GET /api/v2/connections, which isn't paged) and adopts one
  // only when exactly one has this row's webhook URL, is unclaimed (it has never connected, or
  // it's simulated: a simulated connection connects as it's made), was made at or after this row
  // (its created_at), and has the row's name when the row has one. So a row id used again (MySQL 5.7 after a restart, a restored database) never takes
  // an old connection. A connection with no created_at (a server from before v2 sent it) is never
  // adopted. The listing only runs for a row without an id, which is rare.
  async adoptQubeConnection() {
    if (!blank(this.qubeId)) return this.qubeId;

    const answer = await client().listConnections();
    const listed = (Array.isArray(answer) ? answer : []).filter((made) => made !== null && typeof made === "object");
    if (listed.some((made) => blank(made.created_at) && this.#sameUrl(made))) {
      console.warn(
        `QuBe Sync: connection ${this.id}: QuBe Sync's connections carry no created_at, so none is adopted; a new one is made instead`
      );
    }
    const candidates = listed.filter((made) => this.#madeForThisRow(made));
    if (candidates.length > 1) {
      console.warn(
        `QuBe Sync: connection ${this.id} has no qube_id and ${candidates.length} of QuBe Sync's connections could be its; adopted none`
      );
      return null;
    }
    const found = candidates[0];
    if (!found) return null;

    console.log(`QuBe Sync: connection ${this.id} adopted QuBe Sync's connection ${found.id}, made for it before its id was saved`);
    await this.update({ qubeId: String(found.id), ...(Connection.TYPES.includes(found.type) ? { connectionType: found.type } : {}) });
    return this.qubeId;
  }

  // Keeps record's QuickBooks id for kind ("invoice", "customer", "item_service"...) on this
  // connection, with its EditSequence and its name (FullName, or RefNumber), and returns the row.
  // A record has one id per kind, so linking it again replaces its id. An id already linked in
  // that kind's family (familyFor) to another of your records moves to this one, and that's
  // logged: the same QuickBooks record can stand for one of yours at a time. The same record and
  // id linked with another kind of the family (an item converted from service to non-inventory)
  // changes the row's kind.
  async link(record, { qbKind, qbId, editSequence = null, name = null } = {}) {
    const qbKindText = blank(qbKind) ? "" : String(qbKind);
    const qbIdText = blank(qbId) ? "" : String(qbId);
    if (qbIdText === "") throw new TypeError("QuBe Sync: link needs a qbId");
    // Inside holdingLinks (a handler of a run or request from before the last company file change)
    // the row is written stale, to be checked, and never displaces a current link.
    const held = this.linksHeldReason();

    const list = familyFor(qbKindText);
    const [type, id] = recordKey(record);
    for (let attempt = 1; ; attempt += 1) {
      try {
        // A transaction (a savepoint inside a caller's, such as the job's run lock), so a
        // unique-key race can be tried again.
        return await this.store.transaction(async (tx) => {
          const lock = { limit: 1, lock: true };
          const [taken] = await tx.findQuickbooksRecords({ connectionId: this.id, list, qbId: qbIdText }, lock);
          const [mine] = await tx.findQuickbooksRecords({ connectionId: this.id, qbKind: qbKindText, recordType: type, recordId: id }, lock);
          if (held && [taken, mine].some((found) => found && inLinkState(found, "current"))) {
            console.log(`QuBe Sync: connection ${this.id}: kept no ${qbKindText} link for ${qbIdText}, a current link stands: ${held}`);
            return null;
          }
          if (this.#replaced(mine, taken)) {
            console.log(`QuBe Sync: connection ${this.id}: ${type} ${id}'s ${qbKindText} ${mine.qbId} replaced by ${qbIdText}`);
            await tx.deleteQuickbooksRecord(mine.id);
          }
          if (this.#moved(taken, [type, id])) {
            console.warn(`QuBe Sync: connection ${this.id}: ${qbKindText} ${qbIdText} moved from ${taken.recordType} ${taken.recordId} to ${type} ${id}`);
          }
          // Learned on the file it opens now: no longer the old file's. Held: to be checked.
          const fields = { qbKind: qbKindText, list, qbId: qbIdText, recordType: type, recordId: id, staleSince: held ? new Date() : null, missingSince: null, reviewSince: null, reviewName: null };
          if (editSequence !== null && editSequence !== undefined) fields.editSequence = String(editSequence);
          if (name !== null && name !== undefined) fields.name = name;
          const row = taken || mine;
          if (row) return tx.updateQuickbooksRecord(row.id, fields);
          return tx.createQuickbooksRecord({ connectionId: this.id, editSequence: null, name: null, ...fields });
        });
      } catch (err) {
        // Another worker linked the same record or id at the same moment: once more, now it's
        // there to find.
        if (err instanceof StoreConflict && attempt < 2) continue;
        throw err;
      }
    }
  }

  // record's QuickBooks id for kind on this connection, or null: its link of that kind, else,
  // outside the name family, its one link in that kind's family (an item linked as item_service,
  // asked for as item or item_non_inventory). In the name family each kind is its own QuickBooks
  // record (a customer and a vendor are two names), so a customer's id is never handed out as a
  // vendor's. Throws a TypeError when the family has several and none is that kind.
  async qbIdFor(record, { qbKind } = {}) {
    const [type, id] = recordKey(record);
    const mine = { connectionId: this.id, recordType: type, recordId: id };
    const [exact] = only(await this.store.findQuickbooksRecords({ ...mine, qbKind: blank(qbKind) ? "" : String(qbKind), state: "current" }, { limit: 1 }), "current");
    const family = familyFor(qbKind);
    if (exact || family === "name") return exact ? exact.qbId : null;

    const row = await this.#onlyOne({ ...mine, list: family }, `${type} ${id}'s ${qbKind}`);
    return row ? row.qbId : null;
  }

  /** Its links still to be checked against the company file it opens now (options.limit: at most so many). */
  async staleLinks(where = {}, options = {}) {
    return this.#links("stale", where, options);
  }

  /** Its links the company file it opens now doesn't have: unused, checked again on the next change. */
  async missingLinks(where = {}, options = {}) {
    return this.#links("missing", where, options);
  }

  /** Its links the new company file has under another name: unused until confirmLink or rejectLink. */
  async reviewLinks(where = {}, options = {}) {
    return this.#links("review", where, options);
  }

  /** Whether it has a stale link (of where's kind, say): one row read. */
  async hasStaleLinks(where = {}) {
    return (await this.#links("stale", where, { limit: 1 })).length > 0;
  }

  /** How many of its links are stale. */
  async countStaleLinks(where = {}) {
    return this.store.countQuickbooksRecords({ ...where, connectionId: this.id, state: "stale" });
  }

  /** The kinds its stale links have, sorted. */
  async staleKinds() {
    return [...(await this.store.quickbooksRecordKinds({ connectionId: this.id, state: "stale" }))].map(String).sort();
  }

  // While record's link here waits for its check, nothing is sent for it (Operation.start and
  // PlainRequest.queue throw LinkBeingChecked), so a record already in QuickBooks isn't added again.
  async checkingLink(record) {
    return (await this.#ownLinks(record, "stale")).length > 0;
  }

  /** While record's link here waits for your decision (reviewLinks), nothing is sent for it either. */
  async linkUnderReview(record) {
    return (await this.#ownLinks(record, "review")).length > 0;
  }

  // A held record first makes sure its links' check is going (LinkCheck.revive), in case the last
  // one failed or was lost; then throws LinkBeingChecked or LinkNeedsReview. what: the start's name.
  async waitForLinkCheck(record, what = "it") {
    let kinds = staleKinds(await this.#ownLinks(record, "stale"));
    if (kinds.length > 0) {
      await linkCheckModule().LinkCheck.revive(this, kinds);
      kinds = staleKinds(await this.#ownLinks(record, "stale"));
    }
    const [type, id] = recordKey(record);
    if (kinds.length > 0) {
      throw new LinkBeingChecked(
        `QuBe Sync: ${type} ${id}'s link on connection ${this.id} is being checked on its new company file; send ${what} again once it's settled`
      );
    }
    if (await this.linkUnderReview(record)) {
      throw new LinkNeedsReview(
        `QuBe Sync: ${type} ${id}'s link on connection ${this.id} has another name on its new company file; confirmLink or rejectLink it, then send ${what} again`
      );
    }
  }

  /** A link under review is the same record after all: current again, with the name QuickBooks has. */
  async confirmLink(link) {
    return this.store.transaction(async (tx) => {
      const row = await this.#ownReviewLink(link, tx);
      return tx.updateQuickbooksRecord(row.id, { name: blank(row.reviewName) ? row.name : row.reviewName, reviewSince: null, reviewName: null, missingSince: null, staleSince: null });
    });
  }

  /** A link under review isn't the same record: kept as missing, so the record is matched by name (or added) next time. */
  async rejectLink(link) {
    return this.store.transaction(async (tx) => {
      const row = await this.#ownReviewLink(link, tx);
      return tx.updateQuickbooksRecord(row.id, { reviewSince: null, reviewName: null, missingSince: new Date() });
    });
  }

  // Queues the checks of its stale links (LinkCheck), when it's connected and has any. The kit
  // does this on its events; call it to start them again after a check failed.
  async checkStaleLinks() {
    return linkCheckModule().LinkCheck.start(this);
  }

  async #links(state, where, options = {}) {
    const limit = options.limit === undefined ? {} : { limit: options.limit };
    return only(await this.store.findQuickbooksRecords({ ...where, connectionId: this.id, state }, limit), state);
  }

  async #ownLinks(record, state) {
    const [type, id] = recordKey(record);
    return this.#links(state, { recordType: type, recordId: id });
  }

  // Locked, so two settles of one link at once can't both take it.
  async #ownReviewLink(link, tx) {
    const linkId = link !== null && typeof link === "object" ? link.id : link;
    const found = blank(linkId) ? [] : await tx.findQuickbooksRecords({ connectionId: this.id, id: String(linkId), state: "review" }, { limit: 1, lock: true });
    const rows = only(found, "review").filter((row) => String(row.id) === String(linkId));
    if (rows.length === 0) {
      const err = new TypeError(`QuBe Sync: link ${JSON.stringify(linkId)} isn't under review on connection ${this.id}`);
      err.code = "not_under_review";
      throw err;
    }
    return rows[0];
  }

  /** Your record linked to that QuickBooks id (the findRecord setting's), or null. */
  async findLinked(qbId, { qbKind } = {}) {
    const row = await this.quickbooksRecord(qbId, { qbKind });
    if (!row || blank(row.recordType)) return null;
    const record = await settings().findRecord(row.recordType, row.recordId);
    return record === undefined ? null : record;
  }

  // The current (not stale) row for that QuickBooks id (with its kind, editSequence and name), or null. With a kind,
  // it's looked up in that kind's family; without one, in every family, and an id found in more
  // than one (the same counter value is a customer and an account) throws a TypeError, so the
  // caller says which kind it means.
  async quickbooksRecord(qbId, { qbKind } = {}) {
    const where = { connectionId: this.id, qbId: String(qbId) };
    if (qbKind !== null && qbKind !== undefined) {
      const [row] = only(await this.store.findQuickbooksRecords({ ...where, list: familyFor(qbKind), state: "current" }, { limit: 1 }), "current");
      return row || null;
    }
    return this.#onlyOne(where, `QuickBooks id ${qbId}`);
  }

  // The record's own link is a different row from the one holding this qbId, so it gives way.
  #replaced(mine, taken) {
    return Boolean(mine) && Boolean(taken) && String(taken.id) !== String(mine.id);
  }

  // This qbId was linked to another of your records.
  #moved(taken, to) {
    return Boolean(taken) && !blank(taken.recordId) && (taken.recordType !== to[0] || taken.recordId !== to[1]);
  }

  #sameUrl(made) {
    return String(made.webhook_url === null || made.webhook_url === undefined ? "" : made.webhook_url).replace(/\/$/, "") === this.webhookUrl();
  }

  #madeForThisRow(made) {
    if (blank(made.id)) return false;
    if (!this.#sameUrl(made)) return false;
    if (!this.#unclaimed(made)) return false;
    if (!blank(this.name) && made.name !== this.name) return false;

    const madeAt = parseTime(made.created_at);
    const rowAt = toDate(this.createdAt);
    if (!madeAt || !rowAt) return false;

    return madeAt.getTime() >= rowAt.getTime() - Connection.CLOCK_SKEW_SECONDS * 1000;
  }

  // Nobody can have set it up: it has never connected, or it's simulated and connected itself when
  // it was made. Either way, only the lost answer to the create carried its setup link.
  #unclaimed(made) {
    return made.last_connected_at === null || made.last_connected_at === undefined || made.type === "simulated";
  }

  async #onlyOne(given, what) {
    const where = { ...given, state: "current" };
    const rows = only(await this.store.findQuickbooksRecords(where, { limit: 2 }), "current");
    if (rows.length > 1) {
      const kinds = only(await this.store.findQuickbooksRecords(where), "current").map((row) => row.qbKind).sort().join(", ");
      throw new TypeError(`QuBe Sync: ${what} is linked as more than one kind (${kinds}): pass qbKind`);
    }
    return rows[0] || null;
  }
}

// Clock difference allowed between this app and QuBe Sync.
Connection.CLOCK_SKEW_SECONDS = 5 * 60;
Connection.TYPES = Object.freeze(["realtime", "standard", "simulated"]);

function staleKinds(rows) {
  return [...new Set(rows.map((row) => row.qbKind))].sort();
}

// ---------------------------------------------------------------------------

// One workflow run, of one operation, for one of your records, on one connection. Written before
// the run starts (Operation.start), so a webhook that arrives first finds it; its webhook URL is
// QUBE_WEBHOOK_URL/runs/<id>.
//
// reference is new for every run and sent with it, and every event is checked against it and the
// connection's qubeId. revision is the last event applied; state ("starting", then the run's own:
// "running", "awaiting_input", "completed", "failed", "cancelled") and outcome are the run's as of
// that event. question and links are the question it's asking, if any, for renderQuestion. input
// is what the run was started with. headline is its last event's sentence for a person (shown,
// never parsed). A start QuBe Sync refused (a 4xx), or whose input threw,
// leaves state "failed"; one that got no answer (a timeout, a 5xx, a dropped connection) stays
// "starting", for retryStart.
class Run {
  constructor(row, store, connection) {
    Object.assign(this, row);
    hidden(this, "store", store || settings().store);
    hidden(this, "connection", connection || null);
    // Set by Operation.start when it returned this run, one that hadn't ended. Not saved.
    hidden(this, "reused", false);
  }

  /** The run with that id, with its connection, or null. */
  static async get(id, store) {
    const using = store || settings().store;
    const row = await using.getRun(id);
    return row ? Run.load(row, using) : null;
  }

  /** A row from the store, with its connection. */
  static async load(row, store) {
    const using = store || settings().store;
    const connection = await using.getConnection(row.connectionId);
    return new Run(row, using, connection ? new Connection(connection, using) : null);
  }

  /** record's newest run of operation (a slug in the operations setting), or null. */
  static async latestFor(record, operation, store) {
    if (!settings().operationClass(operation)) throw unknownSlug(operation);
    const using = store || settings().store;
    const [type, id] = recordKey(record);
    const row = await using.latestRun(type, id, String(operation));
    return row ? Run.load(row, using) : null;
  }

  /** Writes changes to its row, and takes the row as written. */
  async update(changes) {
    const row = await this.store.updateRun(this.id, changes);
    if (row) Object.assign(this, row);
    return this;
  }

  // Sends a start that didn't get an answer again: same reference (the Idempotency-Key),
  // workflow, input and webhook URL, so QuBe Sync answers with the run the first one started, if
  // it did, instead of starting another. See Operation.retryStart.
  async retryStart() {
    const OperationClass = settings().operationClass(this.operation);
    if (!OperationClass) throw new UnknownOperation(`QuBe Sync: no operation has the slug ${JSON.stringify(this.operation)}`);
    return OperationClass.retryStart(this);
  }

  webhookUrl() {
    return `${settings().webhookUrl}/runs/${encodeURIComponent(String(this.id))}`;
  }

  /** Whether it has ended: completed, failed or cancelled. */
  ended() {
    return Run.ENDED_STATES.includes(this.state);
  }

  failed() {
    return this.state === "failed";
  }

  /** A start QuBe Sync refused because the connection is standard: kept, not ended; retryStart sends it once upgraded. */
  realtimeRequired() {
    return this.state === "realtime_required";
  }

  // Cancelled by your app (state "cancelled"), or a chart that ended on its own "cancelled"
  // outcome (the app chose to stop): neither is a success.
  cancelled() {
    return this.state === "cancelled" || (this.state === "completed" && this.outcome === "cancelled");
  }

  /** A start QuBe Sync hasn't confirmed for a minute: send it again with retryStart. */
  unconfirmed(now = new Date()) {
    const createdAt = toDate(this.createdAt);
    return this.state === "starting" && Boolean(createdAt) && createdAt.getTime() < now.getTime() - Run.UNCONFIRMED_AFTER_SECONDS * 1000;
  }

  // Confirmed, not ended, quiet for QUIET_AFTER_SECONDS, and running or waiting on a question
  // this app never received: its webhook may be lost, so the status offers to send it again.
  looksStuck(now = new Date()) {
    return this.#quietSince(now.getTime() - Run.QUIET_AFTER_SECONDS * 1000) && (this.state === "running" || this.state === "cancelling" || this.#questionMissing());
  }

  #quietSince(ms) {
    const updatedAt = toDate(this.updatedAt);
    return !blank(this.qubeRunId) && !this.ended() && Boolean(updatedAt) && updatedAt.getTime() < ms;
  }

  #questionMissing() {
    return this.state === "awaiting_input" && !this.openQuestion();
  }

  // Where it stands, in a few words for a person: "Added to QuickBooks", "Done", "Couldn't sync",
  // "Cancelled", "Needs your answer", "Sending to QuickBooks", "Still waiting for QuickBooks" or
  // "Syncing with QuickBooks" (the messages setting's words). Why is reasonText().
  summaryText(now = new Date(), messages) {
    const say = (key, vars) => t(key, vars, messages);
    if (this.cancelled()) return say("status.cancelled");

    switch (this.state) {
      case "starting":
        return say(this.unconfirmed(now) ? "status.unconfirmed" : "status.starting");
      case "completed": {
        const outcome = blank(this.outcome) ? "" : String(this.outcome);
        if (outcome === "added") return say("status.added");
        if (outcome === "" || outcome === "completed") return say("status.done");
        if (outcome.endsWith("_with_errors")) return say("status.done_with_errors");
        return say("status.done_with", { outcome: humanize(outcome) });
      }
      case "failed":
        return say("status.failed");
      case "realtime_required":
        return this.errorMessage(messages) || say("status.realtime_required");
      case "awaiting_input":
        return say("status.needs_answer");
      case "cancelling":
        return say("status.cancelling");
      default:
        return say("status.running");
    }
  }

  /** Why it failed (its error message) or was cancelled (the reason it carried), as a sentence, or null. */
  reasonText(messages) {
    let text = "";
    if (this.cancelled()) text = blank(this.cancelReason) ? "" : String(this.cancelReason).trim();
    else if (this.state === "failed") text = (this.errorMessage(messages) || "").trim();
    if (text === "") return null;
    text = text[0].toUpperCase() + text.slice(1);
    return /[.!?]$/.test(text) ? text : `${text}.`;
  }

  /** A completed run whose outcome has errors (push_records' pushed_with_errors): some of its records failed. */
  withErrors() {
    return this.state === "completed" && !blank(this.outcome) && String(this.outcome).endsWith("_with_errors");
  }

  /** Why it was cancelled: the reason it carried, else what a cancelled outcome means. */
  cancelReasonText(messages) {
    const reason = blank(this.cancelReason) ? "" : String(this.cancelReason).trim();
    return reason === "" ? t("status.cancel_reason", null, messages) : reason;
  }

  // A failed run's message: its error's own (a sentence, or the message of a code, message and
  // detail), else its outcome in words, or null.
  errorMessage(messages) {
    const { error } = this;
    let text = null;
    if (typeof error === "string") text = error;
    else if (error !== null && typeof error === "object" && !Array.isArray(error)) text = error.message || error.detail;
    text = blank(text) ? "" : String(text).trim();
    if (text !== "") return text;
    if (blank(this.outcome) && blank(this.endedAt)) return t("status.not_started", null, messages);

    return blank(this.outcome) || this.outcome === "failed" ? null : humanize(this.outcome);
  }

  /** What to do about the error (its hint, or an older error's detail), when it says more than its message. */
  errorDetail() {
    const { error } = this;
    if (error === null || typeof error !== "object" || Array.isArray(error)) return null;

    let detail = blank(error.hint) ? "" : String(error.hint).trim();
    if (detail === "") detail = blank(error.detail) ? "" : String(error.detail).trim();
    return detail === "" || detail === this.errorMessage() ? null : detail;
  }

  /** The question it's asking, as its webhook's prompt had it, or null. */
  openQuestion() {
    const { question } = this;
    return question !== null && typeof question === "object" && !Array.isArray(question) ? question : null;
  }
}

Run.ENDED_STATES = Object.freeze(["completed", "failed", "cancelled"]);
// How long a start may go unconfirmed before the status says so and offers to send it again.
Run.UNCONFIRMED_AFTER_SECONDS = 60;
// How long a confirmed run may go without news before the status offers to resend its latest event.
Run.QUIET_AFTER_SECONDS = 10 * 60;

// ---------------------------------------------------------------------------

// One plain v2 request (PlainRequest.queue) for one of your records, on one connection. Written
// before it's sent; its webhook URL is QUBE_WEBHOOK_URL/requests/<id>.
//
// state: "queued", "retryable", "response_received", "error", "timed_out", "discarded", or
// "failed" (QuBe Sync refused the queue, or params threw). endedAt is set once it's over: every
// page answered, or a final error. It never keeps a response body.
class QueuedRequest {
  constructor(row, store, connection) {
    Object.assign(this, row);
    hidden(this, "store", store || settings().store);
    hidden(this, "connection", connection || null);
    // Set by PlainRequest.queue when it returned this row rather than queueing another. Not saved.
    hidden(this, "reused", false);
  }

  static async get(id, store) {
    const using = store || settings().store;
    const row = await using.getRequest(id);
    return row ? QueuedRequest.load(row, using) : null;
  }

  static async load(row, store) {
    const using = store || settings().store;
    const connection = await using.getConnection(row.connectionId);
    return new QueuedRequest(row, using, connection ? new Connection(connection, using) : null);
  }

  async update(changes) {
    const row = await this.store.updateRequest(this.id, changes);
    if (row) Object.assign(this, row);
    return this;
  }

  webhookUrl() {
    return `${settings().webhookUrl}/requests/${encodeURIComponent(String(this.id))}`;
  }

  ended() {
    return !blank(this.endedAt);
  }

  /** Every page answered. */
  done() {
    return this.ended() && this.state === "response_received";
  }

  // Sends a queue QuBe Sync never confirmed again: same params and Idempotency-Key.
  async retryQueue() {
    const RequestClass = settings().requestClass(this.operation);
    if (!RequestClass) throw new UnknownOperation(`QuBe Sync: no operation has the slug ${JSON.stringify(this.operation)}`);
    return RequestClass.retryQueue(this);
  }
}

module.exports = { Connection, Run, QueuedRequest, recordKey, blank, toDate, only, CONNECTION_RECORD_TYPE };
