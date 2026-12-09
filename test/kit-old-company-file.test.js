"use strict";

// Work from before a connection switched company file (companyFileChangedAt) is the old file's: its
// late events keep their links stale and no sync mark, and before the record is sent again it's
// settled with QuBe Sync (cancelled there, ended here once QuBe Sync says so), never ended on the
// kit's say-so (qube_rails 0.3.1's spec/qube_rails/old_company_file_work_spec.rb).

const { describe, it: nodeIt } = require("node:test");
const assert = require("node:assert");

const support = require("./kit-support");
const { kit, fake, data, apiError, loggedText, tables, CreateInvoice, FindCustomer, reset, makeConnection, makeRun, runBody, vectorBody, travel, CONN } = support;

const it = (name, fn) => support.it(nodeIt, name, fn);

const REALTIME = { connection: { id: CONN, type: "realtime" } };
const RUNS = `/api/v2/connections/${CONN}/workflow-runs`;
const INVOICES = `/api/v2/connections/${CONN}/invoices`;
const CUSTOMERS = `/api/v2/connections/${CONN}/customers`;
const REQUEST = `/api/v2/connections/${CONN}/queued-requests/req-q-old`;
const SECOND = 1000;
const cancelUrl = () => `${fake.base}${RUNS}/run-q-old/cancel`;
const store = () => kit.settings().store;

// Routes for the fake: method + path → an answer, or a list of answers taken in turn (the last
// repeats). Anything else 404s, so an unexpected call shows.
function route(table) {
  const queues = Object.fromEntries(Object.entries(table).map(([key, value]) => [key, [].concat(value)]));
  fake.router = (req) => {
    const list = queues[`${req.method} ${req.path}`];
    if (!list) return { status: 404, json: { errors: { code: "not_found" } } };
    return list.length > 1 ? list.shift() : list[0];
  };
}

const calledTimes = (method, path) => fake.received.filter((r) => r.method === method && r.path === path).length;
const runAnswer = (state, { id = "run-q-old", reference = null, ...rest } = {}) => data({ id, state, reference, links: state === "running" ? { cancel: cancelUrl() } : {}, ...rest });
const conflict = () => ({ status: 409, json: { errors: { code: "already_finished" } } });

async function connectionEvent(connection, name, changes = {}) {
  await kit.run({ kind: "connection", id: String(connection.id), body: vectorBody(name, { ...REALTIME, ...changes }) });
  return kit.Connection.get(connection.id);
}

async function setup(extra = {}) {
  reset(extra);
  const account = tables.Account.add({ name: "Riverbend" });
  const connection = await (await makeConnection(account)).update({ connectionType: "realtime" });
  const invoice = tables.Invoice.add({ accountId: account.id, number: "1001" });
  const customer = tables.Customer.add({ accountId: account.id, name: "Riverbend Electric" });
  return { account, connection, invoice, customer };
}

// Rails' switch_file: a second on, then the change (revision 5) and connected (6).
async function switchFile(connection) {
  travel(SECOND);
  await connectionEvent(connection, "connection.company_file_changed", { revision: 5 });
  return connectionEvent(connection, "connection.connected", { revision: 6 });
}

const completedBody = (run, output = { record: { txn_id: "T-OLD", ref_number: "1001" } }) => runBody("workflow_run.completed", run, { revision: 4, workflow: "add_transaction", output });
const deliver = (run, body) => kit.run({ kind: "run", id: String(run.id), body });
const rows = async (connection, where) => store().findQuickbooksRecords({ connectionId: connection.id, ...where });
const started = () => fake.received.filter((r) => r.method === "POST" && r.path === RUNS);

describe("kit: a late run event from the old company file", () => {
  it("keeps the run's ending and its link stale, checks the link on the open file, and keeps no sync mark", async () => {
    const { connection, invoice } = await setup();
    const run = await makeRun(invoice, connection);
    await switchFile(connection);
    route({ [`GET ${INVOICES}`]: data({ id: "check-q-1", state: "queued" }, 202) });
    support.capture();
    await deliver(run, completedBody(run));
    const after = await kit.Run.get(run.id);
    assert.deepStrictEqual([after.state, after.revision], ["completed", 4]);
    assert.strictEqual(invoice.status, "sent"); // the handler still ran
    assert.strictEqual(await connection.lastSyncedAt("add_transaction"), null);
    const fresh = await kit.Connection.get(connection.id);
    assert.strictEqual((await fresh.staleLinks({ qbId: "T-OLD" })).length, 1);
    assert.strictEqual(await fresh.qbIdFor(invoice, { qbKind: "invoice" }), null);
    assert.strictEqual(calledTimes("GET", INVOICES), 1);
    assert.match(loggedText(), /was started before its connection's company file changed/);
  });

  it("counts the run once its link checks out on the open file: in QuickBooks, by that run", async () => {
    const { connection, invoice } = await setup();
    const run = await makeRun(invoice, connection);
    await switchFile(connection);
    route({ [`GET ${INVOICES}`]: data({ id: "check-q-1", state: "queued" }, 202) });
    await deliver(run, completedBody(run));
    const [check] = await store().recentRequests({ connectionId: connection.id, operation: "qubesync.check_links:invoice", limit: 1 });
    const body = vectorBody("request: an answer", { id: "check-q-1", page_request_id: "pr-1", page: 1, iteration_state: "not_applicable", state: "response_received", response_json: { status: "success", data: [{ txn_id: "T-OLD", ref_number: "1001", edit_sequence: "9" }] } });
    await kit.run({ kind: "request", id: String(check.id), body });
    const status = await (await kit.Connection.get(connection.id)).syncStatus(invoice, "create_invoice");
    assert.deepStrictEqual([status.status, status.qbId, String(status.run.id)], ["in_quickbooks", "T-OLD", String(run.id)]);
  });

  it("never lets a held link displace a current one", async () => {
    const { connection, invoice } = await setup();
    const run = await makeRun(invoice, connection);
    const after = await switchFile(connection);
    await after.link(invoice, { qbKind: "invoice", qbId: "T-NEWER", name: "1001" }); // a newer run's
    await deliver(run, completedBody(run));
    assert.strictEqual(await after.qbIdFor(invoice, { qbKind: "invoice" }), "T-NEWER");
    assert.deepStrictEqual(await rows(connection, { qbId: "T-OLD" }), []);
  });

  it("leaves a stale link stale rather than making the old file's id current", async () => {
    const { connection, invoice } = await setup();
    await connection.link(invoice, { qbKind: "invoice", qbId: "T-OLD", name: "1001" });
    const run = await makeRun(invoice, connection);
    travel(SECOND);
    const pending = await connectionEvent(connection, "connection.company_file_changed", { revision: 5 }); // stays pending: no check yet
    await deliver(run, completedBody(run));
    assert.strictEqual((await pending.staleLinks({ qbId: "T-OLD" })).length, 1);
    assert.strictEqual(await pending.qbIdFor(invoice, { qbKind: "invoice" }), null);
  });

  it("keeps links stale through linkReferences in the run's real handler, and through another copy of the connection", async () => {
    class Linker extends CreateInvoice {
      static slug = "linker";
      async ended(event) {
        const customer = [...tables.Customer.rows.values()].find((c) => c.name === "Riverbend Electric");
        await this.linkReferences(event, () => customer);
        await (await kit.Connection.get(this.connection.id)).link(customer, { qbKind: "customer", qbId: "80-ELSEWHERE" });
      }
    }
    const { connection, invoice } = await setup({ operations: { create_invoice: CreateInvoice, find_customer: FindCustomer, linker: Linker } });
    route({ [`GET ${CUSTOMERS}`]: data({ id: "check-q-1", state: "queued" }, 202) });
    const old = await makeRun(invoice, connection, { operation: "linker" });
    await switchFile(connection);
    await deliver(old, completedBody(old, { refs: { customer_ref: { list_id: "80-OLD", type: "customer" } } }));
    assert.strictEqual((await kit.Run.get(old.id)).state, "completed");
    const customerRows = (await rows(connection, { qbKind: "customer" })).filter((r) => ["80-OLD", "80-ELSEWHERE"].includes(r.qbId));
    assert.strictEqual(customerRows.length, 1); // one customer link
    assert.ok(customerRows.every((r) => r.staleSince instanceof Date));
  });

  it("advances the mark and links as before for a run started on the new file", async () => {
    const { connection, invoice } = await setup();
    const after = await switchFile(connection);
    const run = await makeRun(invoice, after);
    await deliver(run, completedBody(run));
    assert.strictEqual((await after.lastSyncedAt("add_transaction")).getTime(), run.createdAt.getTime());
    assert.strictEqual(await after.qbIdFor(invoice, { qbKind: "invoice" }), "T-OLD");
  });
});

describe("kit: a late request answer from the old company file", () => {
  it("runs the handler with links written stale", async () => {
    const { connection, customer } = await setup();
    const row = await store().createRequest({ connectionId: connection.id, operation: "find_customer", recordType: "Customer", recordId: String(customer.id), reference: "find_customer-1-x", state: "queued", qubeId: "req-q-1" });
    await switchFile(connection);
    route({ [`GET ${CUSTOMERS}`]: data({ id: "check-q-1", state: "queued" }, 202) });
    const linked = [];
    class Linker extends FindCustomer {
      async answered() {
        linked.push(await this.connection.link(this.record, { qbKind: "customer", qbId: "80-OLD" }));
      }
    }
    await new Linker(customer, await kit.QueuedRequest.get(row.id)).handle(require("../index.js").parse(vectorBody("request: an answer", { id: "req-q-1" })));
    assert.deepStrictEqual(linked.map((l) => l.staleSince instanceof Date), [true]);
    assert.strictEqual(await (await kit.Connection.get(connection.id)).qbIdFor(customer, { qbKind: "customer" }), null);
  });
});

describe("kit: starting a record whose last run is from before the change", () => {
  const confirmedOld = async (invoice, connection) => makeRun(invoice, connection, { qubeRunId: "run-q-old", cancelUrl: cancelUrl() });

  it("cancels a confirmed run at QuBe Sync, ends it once QuBe Sync says so, then starts a new one", async () => {
    const { connection, invoice } = await setup();
    const old = await confirmedOld(invoice, connection);
    const after = await switchFile(connection);
    route({ [`POST ${RUNS}/run-q-old/cancel`]: runAnswer("cancelled"), [`POST ${RUNS}`]: data({ id: "run-q-new", state: "running" }, 201) });
    const run = await CreateInvoice.start(invoice, after);
    assert.strictEqual(calledTimes("POST", `${RUNS}/run-q-old/cancel`), 1);
    assert.strictEqual(started().length, 1);
    assert.deepStrictEqual([run.qubeRunId, run.reused], ["run-q-new", false]);
    const ended = await kit.Run.get(old.id);
    assert.deepStrictEqual([ended.state, ended.revision, ended.cancelReason], ["cancelled", 0, kit.t("status.company_file_changed")]);
  });

  it("starts nothing while QuBe Sync can't confirm the old run ended (no answer, or still running)", async () => {
    const { connection, invoice } = await setup();
    await confirmedOld(invoice, connection);
    const after = await switchFile(connection);
    route({ [`POST ${RUNS}/run-q-old/cancel`]: { destroy: true } });
    await assert.rejects(CreateInvoice.start(invoice, after), kit.OldFileWorkPending);
    route({ [`POST ${RUNS}/run-q-old/cancel`]: runAnswer("running") });
    await assert.rejects(CreateInvoice.start(invoice, after), kit.OldFileWorkPending);
    assert.strictEqual(started().length, 0);
    const only = await kit.Run.latestFor(invoice, "create_invoice");
    assert.strictEqual(only.state, "running");
  });

  it("takes a failed or cancelled ending QuBe Sync reports for a run that had already ended there", async () => {
    const { connection, invoice } = await setup();
    const old = await confirmedOld(invoice, connection);
    const after = await switchFile(connection);
    route({ [`POST ${RUNS}/run-q-old/cancel`]: conflict(), [`GET ${RUNS}/run-q-old`]: runAnswer("failed"), [`POST ${RUNS}`]: data({ id: "run-q-new", state: "running" }, 201) });
    await CreateInvoice.start(invoice, after);
    assert.strictEqual((await kit.Run.get(old.id)).state, "failed");
  });

  it("starts nothing after a run QuBe Sync completed: it asks for its ending, whose link is then checked", async () => {
    const { connection, invoice } = await setup();
    const old = await confirmedOld(invoice, connection);
    const after = await switchFile(connection);
    route({
      [`POST ${RUNS}/run-q-old/cancel`]: conflict(),
      [`GET ${RUNS}/run-q-old`]: runAnswer("completed"),
      [`POST ${RUNS}/run-q-old/redeliver`]: data({}),
      [`GET ${INVOICES}`]: data({ id: "check-q-1", state: "queued" }, 202),
    });
    await assert.rejects(CreateInvoice.start(invoice, after), (err) => err instanceof kit.OldFileWorkPending && /waiting for its ending/.test(err.message));
    assert.strictEqual(calledTimes("POST", `${RUNS}/run-q-old/redeliver`), 1);
    assert.strictEqual(started().length, 0);

    await deliver(old, completedBody(old, { record: { txn_id: "T-NEW", ref_number: "1001" } }));
    await assert.rejects(CreateInvoice.start(invoice, await kit.Connection.get(connection.id)), kit.LinkBeingChecked);
    assert.strictEqual(started().length, 0);
  });

  it("reads as sending while it's held, and after DELIVERY_WINDOW applies the run QuBe Sync returns, links stale", async () => {
    const { connection, invoice } = await setup();
    const old = await confirmedOld(invoice, connection);
    const after = await switchFile(connection);
    route({
      [`POST ${RUNS}/run-q-old/cancel`]: { status: 409, json: {} },
      [`GET ${RUNS}/run-q-old`]: runAnswer("completed", { reference: old.reference, revision: 9, workflow: "add_transaction", outcome: "added", output: { record: { txn_id: "T-NEW", ref_number: "1001" } } }),
      [`POST ${RUNS}/run-q-old/redeliver`]: data({}),
      [`GET ${INVOICES}`]: data({ id: "check-q-1", state: "queued" }, 202),
    });
    await assert.rejects(CreateInvoice.start(invoice, after), kit.OldFileWorkPending);
    assert.strictEqual((await after.syncStatus(invoice, "create_invoice")).status, "sending");

    travel(kit.OldFileWork.DELIVERY_WINDOW_MS + SECOND);
    await assert.rejects(CreateInvoice.start(invoice, after), kit.LinkBeingChecked);
    const ended = await kit.Run.get(old.id);
    assert.deepStrictEqual([ended.state, ended.revision, ended.outcome], ["completed", 9, "added"]);
    assert.strictEqual(invoice.status, "sent"); // the operation's own handler ran
    assert.strictEqual((await (await kit.Connection.get(connection.id)).staleLinks({ qbId: "T-NEW" })).length, 1);
    assert.strictEqual(calledTimes("GET", INVOICES), 1);
    assert.strictEqual(started().length, 0);
  });

  it("just ends a held run after DELIVERY_WINDOW when its operation can't take the ending, then starts afresh", async () => {
    const { connection, invoice } = await setup();
    const old = await confirmedOld(invoice, connection);
    const after = await switchFile(connection);
    route({
      [`POST ${RUNS}/run-q-old/cancel`]: { status: 409, json: {} },
      [`GET ${RUNS}/run-q-old`]: runAnswer("completed", { reference: "someone-else" }),
      [`POST ${RUNS}`]: data({ id: "run-q-new", state: "running" }, 201),
    });
    travel(kit.OldFileWork.DELIVERY_WINDOW_MS + SECOND);
    await CreateInvoice.start(invoice, after);
    assert.strictEqual((await kit.Run.get(old.id)).state, "completed");
    assert.strictEqual(started().length, 1);
  });

  it("cancels a live old run even while its record's links are being checked", async () => {
    const { connection, invoice } = await setup();
    await connection.link(invoice, { qbKind: "invoice", qbId: "T-1", name: "1001" });
    const old = await confirmedOld(invoice, connection);
    route({ [`GET ${INVOICES}`]: data({ id: "check-q-1", state: "queued" }, 202), [`POST ${RUNS}/run-q-old/cancel`]: runAnswer("cancelled") });
    const after = await switchFile(connection);
    await assert.rejects(CreateInvoice.start(invoice, after), kit.LinkBeingChecked);
    assert.strictEqual(calledTimes("POST", `${RUNS}/run-q-old/cancel`), 1);
    assert.strictEqual((await kit.Run.get(old.id)).state, "cancelled");
  });

  it("finds a start QuBe Sync never confirmed by its reference, and cancels it there", async () => {
    const { connection, invoice } = await setup();
    const old = await makeRun(invoice, connection, { state: "starting" });
    const after = await switchFile(connection);
    route({
      [`GET ${RUNS}`]: data([{ id: "run-q-old", state: "running", reference: old.reference, links: { cancel: cancelUrl() } }]),
      [`POST ${RUNS}/run-q-old/cancel`]: runAnswer("cancelled"),
      [`POST ${RUNS}`]: data({ id: "run-q-new", state: "running" }, 201),
    });
    const run = await CreateInvoice.start(invoice, after);
    assert.deepStrictEqual(fake.received.find((r) => r.method === "GET" && r.path === RUNS).query, { reference: old.reference });
    assert.strictEqual(calledTimes("POST", `${RUNS}/run-q-old/cancel`), 1);
    const ended = await kit.Run.get(old.id);
    assert.deepStrictEqual([ended.state, ended.qubeRunId], ["cancelled", "run-q-old"]);
    assert.notStrictEqual(String(run.id), String(old.id));
  });

  it("ends a start QuBe Sync never took once it can't still land, and never sends its reference again", async () => {
    const { connection, invoice } = await setup();
    const old = await makeRun(invoice, connection, { state: "starting" });
    const after = await switchFile(connection);
    route({ [`GET ${RUNS}`]: data([]), [`POST ${RUNS}`]: data({ id: "run-q-new", state: "running" }, 201) });
    await assert.rejects(CreateInvoice.start(invoice, after), kit.OldFileWorkPending); // it may still be on its way
    travel(kit.OldFileWork.UNCONFIRMED_AFTER_MS + SECOND);
    const run = await CreateInvoice.start(invoice, after);
    assert.strictEqual((await kit.Run.get(old.id)).state, "cancelled");
    assert.notStrictEqual(String(run.id), String(old.id));
    assert.strictEqual(started().length, 1);
    assert.ok(!started().some((r) => r.headers["idempotency-key"] === old.reference));
  });

  it("ends one refused as realtime_required at once: QuBe Sync stored nothing", async () => {
    const { connection, invoice } = await setup();
    const waiting = await makeRun(invoice, connection, { state: "realtime_required" });
    const after = await switchFile(connection);
    route({ [`POST ${RUNS}`]: data({ id: "run-q-new", state: "running" }, 201) });
    assert.notStrictEqual(String((await CreateInvoice.start(invoice, after)).id), String(waiting.id));
    assert.strictEqual((await kit.Run.get(waiting.id)).state, "cancelled");
  });

  it("reuses as before a run made on the file the connection opens now", async () => {
    const { connection, invoice } = await setup();
    const after = await switchFile(connection);
    const going = await makeRun(invoice, after, { state: "starting" });
    route({ [`POST ${RUNS}`]: data({ id: "run-q-1", state: "running" }, 201) });
    assert.strictEqual(String((await CreateInvoice.start(invoice, after)).id), String(going.id));
  });

  it("starts nothing while a run QuBe Sync finished, started as a company_file_changed was late, waits for its ending", async () => {
    const { connection, invoice } = await setup();
    route({ [`POST ${RUNS}`]: data({ id: "run-q-old", state: "running", links: { cancel: cancelUrl() } }, 201) });
    const on = await connectionEvent(connection, "connection.connected", { revision: 3 });
    const first = await CreateInvoice.start(invoice, on);
    travel(2 * SECOND);
    const late = await connectionEvent(connection, "connection.company_file_changed", { revision: 2 }); // came late
    route({
      [`POST ${RUNS}`]: data({ id: "run-q-new", state: "running" }, 201),
      [`POST ${RUNS}/run-q-old/cancel`]: { status: 409, json: {} },
      [`GET ${RUNS}/run-q-old`]: runAnswer("completed"),
      [`POST ${RUNS}/run-q-old/redeliver`]: { status: 429, json: {} },
    });
    await assert.rejects(CreateInvoice.start(invoice, late), kit.OldFileWorkPending);
    assert.strictEqual(started().length, 1);
    assert.strictEqual((await kit.Run.get(first.id)).state, "running"); // until its ending comes
  });

  it("settles a run started while a company_file_changed was late at QuBe Sync before starting another", async () => {
    const { connection, invoice } = await setup();
    route({ [`POST ${RUNS}`]: data({ id: "run-q-old", state: "running", links: { cancel: cancelUrl() } }, 201) });
    const on = await connectionEvent(connection, "connection.connected", { revision: 3 });
    const first = await CreateInvoice.start(invoice, on);
    travel(2 * SECOND);
    const late = await connectionEvent(connection, "connection.company_file_changed", { revision: 2 });
    route({ [`POST ${RUNS}/run-q-old/cancel`]: runAnswer("cancelled"), [`POST ${RUNS}`]: data({ id: "run-q-2", state: "running" }, 201) });
    const second = await CreateInvoice.start(invoice, late);
    assert.strictEqual(calledTimes("POST", `${RUNS}/run-q-old/cancel`), 1);
    assert.strictEqual((await kit.Run.get(first.id)).state, "cancelled");
    assert.strictEqual(second.qubeRunId, "run-q-2");
  });
});

describe("kit: old-file windows and holds", () => {
  it("doesn't restart the one-day window when it finds an unconfirmed run by its reference", async () => {
    const { connection, invoice } = await setup();
    const old = await makeRun(invoice, connection, { state: "starting" }); // its start's answer was lost
    const after = await switchFile(connection);
    const remote = { id: "run-q-old", state: "completed", reference: old.reference, outcome: "added", revision: 4, workflow: "add_transaction", output: { record: { txn_id: "T-1", ref_number: "1001" } }, links: {} };
    route({
      [`GET ${RUNS}`]: data([remote]),
      [`GET ${RUNS}/run-q-old`]: data(remote),
      [`POST ${RUNS}/run-q-old/redeliver`]: data({}, 202),
      [`GET ${INVOICES}`]: data({ id: "check-q-1", state: "queued" }, 202),
    });
    travel(2 * kit.OldFileWork.DELIVERY_WINDOW_MS); // first sent again two days after its last send
    await assert.rejects(CreateInvoice.start(invoice, after), kit.LinkBeingChecked); // its ending applied, its link checked
    const ended = await kit.Run.get(old.id);
    assert.deepStrictEqual([ended.state, ended.qubeRunId, ended.outcome], ["completed", "run-q-old", "added"]);
  });

  it("ends the hold when the handler settles: work it leaves running links as usual", async () => {
    let later = null;
    class Leaver extends CreateInvoice {
      static slug = "leaver";
      async ended() {
        const customer = [...tables.Customer.rows.values()][0];
        await this.connection.link(customer, { qbKind: "customer", qbId: "80-HELD" });
        const { id } = this.connection;
        later = new Promise((resolve) => setTimeout(async () => resolve(await (await kit.Connection.get(id)).link(tables.Invoice.add({ number: "9" }), { qbKind: "invoice", qbId: "T-LATER" })), 30));
      }
    }
    const { connection, invoice } = await setup({ operations: { create_invoice: CreateInvoice, find_customer: FindCustomer, leaver: Leaver } });
    route({ [`GET ${CUSTOMERS}`]: data({ id: "check-q-1", state: "queued" }, 202) });
    const old = await makeRun(invoice, connection, { operation: "leaver" });
    await switchFile(connection);
    await deliver(old, completedBody(old));
    assert.ok((await rows(connection, { qbId: "80-HELD" }))[0].staleSince instanceof Date); // held while it ran
    const leftover = await later;
    assert.strictEqual(leftover.staleSince, null); // after it settled: as usual
  });
});

describe("kit: retrying an old start", () => {
  it("refuses, as before, a retry of one that has ended, and one whose record is gone", async () => {
    const { connection, invoice, account } = await setup();
    const ended = await makeRun(invoice, connection, { state: "cancelled" });
    const goneInvoice = tables.Invoice.add({ accountId: account.id, number: "1002" });
    const gone = await makeRun(goneInvoice, connection, { state: "realtime_required" });
    await switchFile(connection);
    tables.Invoice.rows.delete(String(goneInvoice.id));
    await assert.rejects((await kit.Run.get(ended.id)).retryStart(), /is cancelled/);
    await assert.rejects((await kit.Run.get(gone.id)).retryStart(), /is gone/);
  });

  it("counts the margin for a start that never reached QuBe Sync from its last send, not its creation", async () => {
    const { connection, invoice } = await setup();
    const old = await makeRun(invoice, connection, { state: "starting" });
    const after = await switchFile(connection);
    travel(kit.OldFileWork.UNCONFIRMED_AFTER_MS + SECOND);
    await store().updateRun(old.id, { updatedAt: new Date(Date.now() - 30 * SECOND) }); // retried 30 seconds ago
    route({ [`GET ${RUNS}`]: data([]) });
    await assert.rejects(CreateInvoice.start(invoice, after), kit.OldFileWorkPending);
  });

  it("never resends the old reference and input: it's settled, and the record started afresh", async () => {
    const { connection, invoice } = await setup();
    const old = await makeRun(invoice, connection, { state: "starting", input: { old: "ids" } });
    await switchFile(connection);
    travel(kit.OldFileWork.UNCONFIRMED_AFTER_MS + SECOND);
    route({ [`GET ${RUNS}`]: data([]), [`POST ${RUNS}`]: data({ id: "run-q-new", state: "running" }, 201) });
    const run = await (await kit.Run.get(old.id)).retryStart();
    assert.strictEqual(started().length, 1);
    assert.ok(!started().some((r) => r.headers["idempotency-key"] === old.reference));
    assert.deepStrictEqual(started()[0].body.input, { operation: "invoice.create", params: { ref_number: "1001" } });
    assert.notStrictEqual(String(run.id), String(old.id));
    assert.strictEqual((await kit.Run.get(old.id)).state, "cancelled");
  });
});

describe("kit: queueing a record whose last request is from before the change", () => {
  const oldRequest = async (connection, customer, fields = {}) =>
    store().createRequest({ connectionId: connection.id, operation: "find_customer", recordType: "Customer", recordId: String(customer.id), reference: "find_customer-1-old", state: "queued", params: { full_name: "Riverbend Electric" }, ...fields });
  const queued = () => calledTimes("GET", CUSTOMERS);

  it("discards one QuickBooks hasn't picked up, ends it once QuBe Sync says so, then queues a new one", async () => {
    const { connection, customer } = await setup();
    const old = await oldRequest(connection, customer, { qubeId: "req-q-old" });
    const after = await switchFile(connection);
    route({
      [`GET ${REQUEST}`]: [data({ id: "req-q-old", state: "waiting" }), data({ id: "req-q-old", state: "discarded", error: { error_type: "discarded" } })],
      [`POST ${REQUEST}/discard`]: data({ id: "req-q-old" }),
      [`GET ${CUSTOMERS}`]: data({ id: "req-q-new", state: "queued" }, 202),
    });
    const row = await FindCustomer.queue(customer, after);
    assert.strictEqual(calledTimes("POST", `${REQUEST}/discard`), 1);
    assert.strictEqual(queued(), 1);
    assert.deepStrictEqual([row.qubeId, row.reused], ["req-q-new", false]);
    const ended = await kit.QueuedRequest.get(old.id);
    assert.deepStrictEqual([ended.state, ended.error], ["discarded", { error_type: "discarded" }]);
  });

  it("waits for the webhook of one QuickBooks answered, for a day", async () => {
    const { connection, customer } = await setup();
    const old = await oldRequest(connection, customer, { qubeId: "req-q-old" });
    const after = await switchFile(connection);
    route({ [`GET ${REQUEST}`]: data({ id: "req-q-old", state: "response_received" }), [`GET ${CUSTOMERS}`]: data({ id: "req-q-new", state: "queued" }, 202) });
    await assert.rejects(FindCustomer.queue(customer, after), kit.OldFileWorkPending);
    travel(kit.OldFileWork.DELIVERY_WINDOW_MS + SECOND);
    await FindCustomer.queue(customer, after);
    assert.strictEqual((await kit.QueuedRequest.get(old.id)).state, "response_received");
    assert.strictEqual(queued(), 1);
  });

  it("queues nothing while QuickBooks has the old one", async () => {
    const { connection, customer } = await setup();
    await oldRequest(connection, customer, { qubeId: "req-q-old" });
    const after = await switchFile(connection);
    route({ [`GET ${REQUEST}`]: data({ id: "req-q-old", state: "sent" }) });
    await assert.rejects(FindCustomer.queue(customer, after), kit.OldFileWorkPending);
    assert.strictEqual(queued(), 0);
  });

  it("ends one QuBe Sync never acknowledged once it can't still land", async () => {
    const { connection, customer } = await setup();
    const old = await oldRequest(connection, customer);
    const after = await switchFile(connection);
    route({ [`GET ${CUSTOMERS}`]: data({ id: "req-q-new", state: "queued" }, 202) });
    await assert.rejects(FindCustomer.queue(customer, after), kit.OldFileWorkPending);
    travel(kit.OldFileWork.UNCONFIRMED_AFTER_MS + SECOND);
    const row = await FindCustomer.queue(customer, after);
    assert.notStrictEqual(String(row.id), String(old.id));
    assert.strictEqual(queued(), 1);
    const ended = await kit.QueuedRequest.get(old.id);
    assert.deepStrictEqual([ended.state, ended.error], ["failed", { error_type: "company_file_changed" }]);
  });

  it("settles one again on retryQueue rather than resending its old params", async () => {
    const { connection, customer } = await setup();
    const old = await oldRequest(connection, customer);
    await switchFile(connection);
    travel(kit.OldFileWork.UNCONFIRMED_AFTER_MS + SECOND);
    route({ [`GET ${CUSTOMERS}`]: data({ id: "req-q-new", state: "queued" }, 202) });
    const row = await (await kit.QueuedRequest.get(old.id)).retryQueue();
    assert.notStrictEqual(String(row.id), String(old.id));
    assert.strictEqual(queued(), 1);
    assert.strictEqual((await kit.QueuedRequest.get(old.id)).state, "failed");
  });

  it("keeps a refused queue's refusal on the row", async () => {
    const { connection, customer } = await setup();
    route({ [`GET ${CUSTOMERS}`]: apiError(422, { code: "invalid" }) });
    await assert.rejects(FindCustomer.queue(customer, connection), (err) => err.status === 422);
    const [row] = await store().recentRequests({ connectionId: connection.id, operation: "find_customer", limit: 1 });
    assert.deepStrictEqual([row.state, row.error], ["failed", { error_type: "refused", status: 422 }]);
  });
});
