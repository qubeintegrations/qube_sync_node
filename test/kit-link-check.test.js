"use strict";

// A connection's links after a company file change: stale and unused, then checked against the
// new file once it's connected again (qube_rails' spec/qube_rails/link_check_spec.rb).

const { describe, it: nodeIt } = require("node:test");
const assert = require("node:assert");

const support = require("./kit-support");
const { kit, fake, answer, data, loggedText, tables, calls, CreateInvoice, FindCustomer, reset, makeConnection, makeRun, vectorBody, CONN } = support;

const it = (name, fn) => support.it(nodeIt, name, fn);

const CUSTOMERS = `/api/v2/connections/${CONN}/customers`;
const INVOICES = `/api/v2/connections/${CONN}/invoices`;
const RIVERBEND = { list_id: "80000024-1760999990", full_name: "Riverbend Electric", edit_sequence: "777" };

async function runEvent(connection, name, changes = {}) {
  await kit.run({ kind: "connection", id: String(connection.id), body: vectorBody(name, changes) });
  return kit.Connection.get(connection.id);
}

// The answer QuBe Sync sends a check: data, and the 500 warning QuickBooks gives for an id it lacks.
async function answerCheck(row, value, { warning = false, pageRequestId = `pr-${row.id}` } = {}) {
  const json = { status: "success", data: value };
  if (warning) json.warning = { code: 500, message: "could not be found" };
  const body = vectorBody("request: an answer", {
    id: row.qubeId,
    page_request_id: pageRequestId,
    page: 1,
    iteration_state: "not_applicable",
    state: "response_received",
    response_json: json,
  });
  await kit.run({ kind: "request", id: String(row.id), body });
}

async function refuseCheck(row) {
  await kit.run({ kind: "request", id: String(row.id), body: vectorBody("request: QuickBooks refused it", { id: row.qubeId }) });
}

// Every check row of a kind, oldest first (the memory store's ids are 1, 2, 3...).
async function checks(kind) {
  const store = kit.settings().store;
  const rows = [];
  for (let id = 1; id <= 60; id += 1) {
    const row = await store.getRequest(id);
    if (row && row.operation === `qubesync.check_links:${kind}`) rows.push(row);
  }
  return rows;
}

function queued(path) {
  return fake.received.filter((r) => r.method === "GET" && r.path === path);
}

// Each queue answered with a new id.
function answerQueues(count = 6) {
  answer(...Array.from({ length: count }, (_, n) => data({ id: `check-q-${n + 1}`, state: "queued" }, 202)));
}

async function link(connection, record, qbKind, qbId, fields = {}) {
  return connection.link(record, { qbKind, qbId, ...fields });
}

async function find(connection, qbId) {
  const [row] = await kit.settings().store.findQuickbooksRecords({ connectionId: connection.id, qbId });
  return row;
}

// Rails' travel(ms) { ... }: the clock moved on by ms for fn, then back.
async function withClock(ms, fn) {
  support.travel(ms);
  try {
    return await fn();
  } finally {
    support.travelBack();
  }
}

// Linked on the old file, then switched (revision 5): pending, with three stale links.
async function switched() {
  reset();
  const account = tables.Account.add({ name: "Riverbend" });
  let connection = await makeConnection(account, { status: "pending" });
  const riverbend = tables.Customer.add({ accountId: account.id, name: "Riverbend Electric" });
  const northwind = tables.Customer.add({ accountId: account.id, name: "Northwind Builders" });
  const invoice = tables.Invoice.add({ accountId: account.id, number: "1001" });
  connection = await runEvent(connection, "connection.connected"); // revision 1
  await link(connection, riverbend, "customer", "80000024-1760999990", { editSequence: "100", name: "Riverbend Electric" });
  await link(connection, northwind, "customer", "80000025-1760999991", { editSequence: "200", name: "Northwind Builders" });
  await link(connection, invoice, "invoice", "1A-1760999990", { editSequence: "300", name: "1001" });
  connection = await runEvent(connection, "connection.company_file_changed"); // revision 5
  calls.length = 0;
  return { account, connection, riverbend, northwind, invoice };
}

// Switched, then connected again (revision 6): a check queued per kind.
async function checking() {
  const made = await switched();
  answerQueues();
  made.connection = await runEvent(made.connection, "connection.connected", { revision: 6 });
  calls.length = 0;
  return made;
}

describe("kit: LinkCheck queues", () => {
  it("queues nothing while it's set up again, then a check per kind by ListID and TxnID on connected", async () => {
    const { connection } = await switched();
    assert.strictEqual(fake.received.length, 0);
    assert.strictEqual(connection.status, "pending");

    answerQueues();
    await runEvent(connection, "connection.connected", { revision: 6 });
    assert.strictEqual(queued(CUSTOMERS).length, 1);
    assert.strictEqual(queued(INVOICES).length, 1);
    const [customers] = await checks("customer");
    assert.deepStrictEqual(
      [customers.recordType, customers.recordId, customers.qubeId, customers.state, customers.params],
      ["qube_connection", String(connection.id), "check-q-1", "queued", { list_id: ["80000024-1760999990", "80000025-1760999991"] }]
    );
    assert.deepStrictEqual((await checks("invoice"))[0].params, { txn_id: ["1A-1760999990"] });
    assert.strictEqual(queued(CUSTOMERS)[0].query.webhook_url, `${support.WEBHOOK_URL}/requests/${customers.id}`);
  });

  it("queues nothing on a connected with nothing stale, and nothing again while a check is going", async () => {
    const { connection, account } = await switched();
    const other = await makeConnection(account, { qubeId: "conn-q-2", status: "pending" });
    await kit.run({ kind: "connection", id: String(other.id), body: vectorBody("connection.connected", { connection: { id: "conn-q-2" }, revision: 9 }) });
    assert.strictEqual(fake.received.length, 0);

    answerQueues();
    await runEvent(connection, "connection.connected", { revision: 6 });
    await runEvent(connection, "connection.connected", { revision: 6 }); // retried
    await runEvent(connection, "connection.resumed", { revision: 7 });
    assert.strictEqual(queued(CUSTOMERS).length, 1);
    assert.strictEqual((await checks("customer")).length, 1);
  });
});

describe("kit: LinkCheck answers", () => {
  it("keeps an id found with the same name, ignoring case and spacing, with its new EditSequence", async () => {
    const { connection, riverbend } = await checking();
    const [row] = await checks("customer");
    await answerCheck(row, [
      { ...RIVERBEND, full_name: " riverbend  ELECTRIC" },
      { list_id: "80000025-1760999991", full_name: "Northwind Builders", edit_sequence: "888" },
    ]);
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
    const northwind = await connection.quickbooksRecord("80000025-1760999991", { qbKind: "customer" });
    assert.deepStrictEqual([northwind.editSequence, northwind.name], ["888", "Northwind Builders"]);
    assert.deepStrictEqual(calls, [["linksChecked", "customer", 2, ["80000024-1760999990", "80000025-1760999991"], [], [], 1]]);
  });

  it("holds an id found under another name for review: unused, reported, and its record waits", async () => {
    const { connection, riverbend, northwind } = await checking();
    const [row] = await checks("customer");
    await answerCheck(row, [RIVERBEND, { list_id: "80000025-1760999991", full_name: "Northwind Ltd", edit_sequence: "888" }]);

    const held = await find(connection, "80000025-1760999991");
    assert.deepStrictEqual([held.reviewName, held.name], ["Northwind Ltd", "Northwind Builders"]);
    assert.ok(held.reviewSince instanceof Date);
    assert.strictEqual(await connection.qbIdFor(northwind, { qbKind: "customer" }), null);
    assert.strictEqual(await connection.findLinked("80000025-1760999991", { qbKind: "customer" }), null);
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
    assert.deepStrictEqual(calls, [["linksChecked", "customer", 2, ["80000024-1760999990"], [[northwind.id, "Northwind Builders", "Northwind Ltd"]], [], 1]]);
    await assert.rejects(FindCustomer.queue(northwind, connection), (err) => err instanceof kit.LinkNeedsReview && /confirmLink or rejectLink/.test(err.message));
    await assert.rejects(FindCustomer.queue(northwind, connection), kit.NotReady);
  });

  it("confirms a link under review (current, with QuickBooks' name), or rejects it (missing)", async () => {
    const { connection, riverbend, northwind } = await checking();
    const [row] = await checks("customer");
    await answerCheck(row, [{ ...RIVERBEND, full_name: "Riverbend Electric Co" }, { list_id: "80000025-1760999991", full_name: "Northwind Ltd", edit_sequence: "888" }]);
    const [riverbendLink, northwindLink] = await connection.reviewLinks();

    await connection.confirmLink(riverbendLink);
    const confirmed = await connection.quickbooksRecord("80000024-1760999990", { qbKind: "customer" });
    assert.deepStrictEqual([confirmed.name, confirmed.editSequence, confirmed.reviewName], ["Riverbend Electric Co", "777", null]);
    assert.strictEqual(await connection.linkUnderReview(riverbend), false);

    await connection.rejectLink(northwindLink.id);
    assert.ok((await find(connection, "80000025-1760999991")).missingSince instanceof Date);
    assert.strictEqual(await connection.qbIdFor(northwind, { qbKind: "customer" }), null);
    assert.strictEqual(await connection.linkUnderReview(northwind), false);

    await assert.rejects(connection.confirmLink(northwindLink), /isn't under review/);
  });

  it("keeps an id found when the link was kept without a name, and checks a review link again on the next switch", async () => {
    const { connection, riverbend } = await checking();
    const kept = await find(connection, "80000024-1760999990");
    await kit.settings().store.updateQuickbooksRecord(kept.id, { name: null });
    const [row] = await checks("customer");
    await answerCheck(row, [{ ...RIVERBEND, full_name: "Anything" }, { list_id: "80000025-1760999991", full_name: "Northwind Ltd" }]);
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
    assert.ok((await find(connection, "80000025-1760999991")).reviewSince instanceof Date);

    await runEvent(connection, "connection.company_file_changed", { revision: 7 });
    const again = await find(connection, "80000025-1760999991");
    assert.deepStrictEqual([again.reviewSince, again.reviewName], [null, null]);
    assert.ok(again.staleSince instanceof Date);
  });

  it("keeps a transaction QuickBooks doesn't have as missing: unused, reported, and checked again on the next switch", async () => {
    const { connection, invoice } = await checking();
    const [row] = await checks("invoice");
    await answerCheck(row, [], { warning: true });

    const missing = await find(connection, "1A-1760999990");
    assert.ok(missing.missingSince instanceof Date);
    assert.strictEqual(missing.staleSince, null);
    assert.strictEqual(await connection.qbIdFor(invoice, { qbKind: "invoice" }), null);
    assert.strictEqual(await connection.checkingLink(invoice), false);
    assert.deepStrictEqual(calls, [["linksChecked", "invoice", 0, [], [], [String(invoice.id)], 2]]);

    await runEvent(connection, "connection.company_file_changed", { revision: 7 });
    const again = await find(connection, "1A-1760999990");
    assert.strictEqual(again.missingSince, null);
    assert.ok(again.staleSince instanceof Date);
  });

  it("gives a customer who switches back to the old file their links back", async () => {
    const { connection, riverbend, northwind } = await checking();
    await answerCheck((await checks("customer"))[0], [], { warning: true });
    assert.strictEqual((await connection.missingLinks()).length, 2);

    await runEvent(connection, "connection.company_file_changed", { revision: 7 });
    answerQueues();
    await runEvent(connection, "connection.connected", { revision: 8 });
    const latest = (await checks("customer")).pop();
    await answerCheck(latest, [RIVERBEND, { list_id: "80000025-1760999991", full_name: "Northwind Builders" }]);
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
    assert.strictEqual(await connection.qbIdFor(northwind, { qbKind: "customer" }), "80000025-1760999991");
    assert.deepStrictEqual(await connection.missingLinks({ qbKind: "customer" }), []);
  });

  // QuickBooks, 2026-11-27: a 500 warning names only the first missing id, and every id it has still
  // comes back (docs/quickbooks-findings in qube).
  it("keeps the ids a 500 answer returns and calls the rest missing, in one request", async () => {
    const { connection, riverbend } = await checking();
    await answerCheck((await checks("customer"))[0], [RIVERBEND], { warning: true });
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
    assert.ok((await find(connection, "80000025-1760999991")).missingSince instanceof Date);
    assert.strictEqual((await checks("customer")).length, 1); // nothing stale left of the kind
  });

  it("calls every id missing when a 500 answer returns none of them", async () => {
    const { connection } = await checking();
    await answerCheck((await checks("customer"))[0], [], { warning: true });
    assert.deepStrictEqual(await connection.staleLinks({ qbKind: "customer" }), []);
    assert.deepStrictEqual((await connection.missingLinks({ qbKind: "customer" })).map((l) => l.qbId).sort(), ["80000024-1760999990", "80000025-1760999991"]);
  });

  it("settles nothing from an answer with a row it didn't ask for, or an odd shape", async () => {
    const { connection } = await checking();
    support.capture();
    const [row] = await checks("customer");
    await answerCheck(row, [RIVERBEND, { list_id: "8000FFFF-1", full_name: "Who" }]);
    await answerCheck(row, { list_id: "80000024-1760999990" }, { pageRequestId: "pr-odd" });
    assert.strictEqual((await connection.staleLinks({ qbKind: "customer" })).length, 2);
    assert.deepStrictEqual(await connection.missingLinks(), []);
    assert.deepStrictEqual(calls, []);
    assert.strictEqual((await checks("customer")).length, 1);
    assert.match(loggedText(), /customer link check answered unexpectedly; nothing settled/);
  });

  it("is safe to deliver twice, and leaves a link a run linked since alone", async () => {
    const { connection, riverbend, northwind } = await checking();
    const [row] = await checks("customer");
    await link(connection, northwind, "customer", "80000099-1761000500", { name: "Northwind Builders" });
    await answerCheck(row, [RIVERBEND]);
    await answerCheck(row, [RIVERBEND]);
    assert.strictEqual(await connection.qbIdFor(northwind, { qbKind: "customer" }), "80000099-1761000500");
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
    assert.strictEqual(calls.length, 1);
  });

  it("queues the next batch when a kind has more than one", async () => {
    const batch = kit.LinkCheck.BATCH;
    kit.LinkCheck.BATCH = 1;
    try {
      const { connection } = await switched();
      await connection.update({ status: "connected" });
      answerQueues();
      await connection.checkStaleLinks();
      assert.deepStrictEqual((await checks("customer"))[0].params, { list_id: ["80000024-1760999990"] });

      await answerCheck((await checks("customer"))[0], [RIVERBEND]);
      const all = await checks("customer");
      assert.strictEqual(all.length, 2);
      assert.deepStrictEqual(all[1].params, { list_id: ["80000025-1760999991"] });
    } finally {
      kit.LinkCheck.BATCH = batch;
    }
  });

  it("settles nothing from an answer to a check queued before the file changed again, and asks the new file", async () => {
    const { connection, riverbend } = await checking();
    support.capture();
    const [row] = await checks("customer");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runEvent(connection, "connection.company_file_changed", { revision: 7 });
    answerQueues();
    await runEvent(connection, "connection.connected", { revision: 8 });
    // The old one is ended, not reused, and the new file is asked at once.
    assert.strictEqual((await checks("customer")).length, 2);
    const ended = await kit.settings().store.getRequest(row.id);
    assert.deepStrictEqual([ended.state, ended.error], ["failed", { error_type: "company_file_changed" }]);
    assert.ok(!fake.received.some((r) => r.path.includes("/queued-requests/"))); // ended at once, no call

    await answerCheck(row, [RIVERBEND]);
    assert.strictEqual((await connection.staleLinks({ qbKind: "customer" })).length, 2);
    assert.ok(!calls.some((call) => call[0] === "linksChecked"));
    assert.match(loggedText(), /was queued before its company file changed; nothing settled/);

    const all = await checks("customer");
    assert.strictEqual(all.length, 2);
    await answerCheck(all[1], [RIVERBEND]);
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
  });

  it("keeps a kind's links as missing, and reports them, once MAX_ATTEMPTS checks since the change have failed", async () => {
    const { connection } = await checking();
    support.capture();
    for (let n = 1; n < kit.LinkCheck.MAX_ATTEMPTS; n += 1) {
      await refuseCheck((await checks("invoice")).pop());
      assert.strictEqual((await connection.staleLinks({ qbKind: "invoice" })).length, 1);
      answerQueues();
      await connection.checkStaleLinks(); // the next event, or a held record, asks again
    }
    assert.strictEqual((await checks("invoice")).length, kit.LinkCheck.MAX_ATTEMPTS);
    assert.ok(!calls.some((c) => c[0] === "linksChecked"));

    await refuseCheck((await checks("invoice")).pop());
    assert.deepStrictEqual(await connection.staleLinks({ qbKind: "invoice" }), []);
    assert.deepStrictEqual((await connection.missingLinks({ qbKind: "invoice" })).map((l) => l.qbId), ["1A-1760999990"]);
    assert.ok(calls.some((c) => c[0] === "linksChecked" && c[1] === "invoice"));
    assert.match(loggedText(), new RegExp(`gave up on its invoice link check after ${kit.LinkCheck.MAX_ATTEMPTS}`));
    await connection.checkStaleLinks();
    assert.strictEqual((await checks("invoice")).length, kit.LinkCheck.MAX_ATTEMPTS);
  });

  it("counts an answer it can't trust as a failed check", async () => {
    await checking();
    const [row] = await checks("customer");
    await answerCheck(row, { list_id: "80000024-1760999990" });
    const after = await kit.settings().store.getRequest(row.id);
    assert.strictEqual(after.state, "failed");
    assert.ok(after.endedAt instanceof Date);
  });

  it("counts only checks since the last company file change", async () => {
    const { connection } = await checking();
    for (let n = 1; n < kit.LinkCheck.MAX_ATTEMPTS; n += 1) {
      await refuseCheck((await checks("invoice")).pop());
      answerQueues();
      await connection.checkStaleLinks();
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runEvent(connection, "connection.company_file_changed", { revision: 7 });
    answerQueues();
    await runEvent(connection, "connection.connected", { revision: 8 });
    await refuseCheck((await checks("invoice")).pop());
    assert.strictEqual((await connection.staleLinks({ qbKind: "invoice" })).length, 1);
  });

  it("queues again a check that got no answer for NO_ANSWER_AFTER_MS, when a held record is sent", async () => {
    const { connection, invoice } = await checking();
    const [row] = await checks("invoice");
    const wait = async (ms) => withClock(ms, () => assert.rejects((async () => (await kit.Connection.get(connection.id)).waitForLinkCheck(invoice, "it"))(), kit.LinkBeingChecked));
    await wait(kit.LinkCheck.RETRY_AFTER_MS + 1000);
    assert.strictEqual((await checks("invoice")).length, 1); // it may still be waiting for the Web Connector

    answerQueues();
    await wait(kit.LinkCheck.NO_ANSWER_AFTER_MS + 1000);
    const failed = await kit.settings().store.getRequest(row.id);
    assert.deepStrictEqual([failed.state, failed.error], ["failed", { error_type: "no_answer" }]);
    const all = await checks("invoice");
    assert.strictEqual(all.length, 2);
    assert.deepStrictEqual([all[1].state, all[1].qubeId], ["queued", "check-q-1"]);
  });

  it("revives nothing while the connection is stalled", async () => {
    const { connection, invoice } = await checking();
    await refuseCheck((await checks("invoice"))[0]);
    await connection.update({ status: "stalled", stallReason: "not_checking_in" });
    answerQueues();
    await withClock(kit.LinkCheck.RETRY_AFTER_MS + 1000, () => assert.rejects((async () => (await kit.Connection.get(connection.id)).waitForLinkCheck(invoice, "it"))(), kit.LinkBeingChecked));
    assert.strictEqual((await checks("invoice")).length, 1);
  });

  it("ends an old file's check at once on the next switch, though QuickBooks answered it and its webhook was lost", async () => {
    const { connection } = await checking();
    const [row] = await checks("customer");
    support.travel(1000);
    await runEvent(connection, "connection.company_file_changed", { revision: 7 });
    answerQueues();
    await runEvent(connection, "connection.connected", { revision: 8 });
    assert.strictEqual((await kit.settings().store.getRequest(row.id)).state, "failed");
    const all = await checks("customer");
    assert.deepStrictEqual([all.length, all[1].state], [2, "queued"]);
  });

  it("locks each link it settles", async () => {
    await checking();
    // Every transaction's store is a view of the memory store: spy on its prototype.
    const proto = Object.getPrototypeOf(kit.settings().store);
    const real = proto.findQuickbooksRecords;
    const locked = [];
    proto.findQuickbooksRecords = function findQuickbooksRecords(where, options) {
      if (options && options.lock && where.qbId) locked.push(where.qbId);
      return real.call(this, where, options);
    };
    try {
      await answerCheck((await checks("customer"))[0], [RIVERBEND]);
    } finally {
      proto.findQuickbooksRecords = real;
    }
    assert.ok(locked.includes("80000024-1760999990"));
  });

  it("counts failures since the kind's last check that answered: a batch that got through starts again", async () => {
    const batch = kit.LinkCheck.BATCH;
    kit.LinkCheck.BATCH = 1;
    try {
      const { connection } = await switched();
      await connection.update({ status: "connected" });
      support.capture();
      answerQueues(12);
      await connection.checkStaleLinks();
      for (let n = 1; n < kit.LinkCheck.MAX_ATTEMPTS; n += 1) {
        await refuseCheck((await checks("customer")).pop());
        await connection.checkStaleLinks();
      }
      await answerCheck((await checks("customer")).pop(), [RIVERBEND]); // batch 1 answers; batch 2 goes
      await refuseCheck((await checks("customer")).pop());
      assert.strictEqual((await connection.staleLinks({ qbId: "80000025-1760999991" })).length, 1);
      assert.doesNotMatch(loggedText(), /gave up/);
    } finally {
      kit.LinkCheck.BATCH = batch;
    }
  });

  it("never counts a refused queue as a failed check, but gives up after MAX_ATTEMPTS refusals", async () => {
    const { connection } = await checking();
    support.capture();
    answer({ status: 422, json: { errors: "no" } });
    await refuseCheck((await checks("invoice"))[0]); // one failed check
    for (let n = 1; n < kit.LinkCheck.MAX_ATTEMPTS; n += 1) await connection.checkStaleLinks();
    assert.deepStrictEqual((await checks("invoice")).pop().error, { error_type: "refused", status: 422 });
    assert.strictEqual((await connection.staleLinks({ qbKind: "invoice" })).length, 1); // 1 failure, 2 refusals

    await connection.checkStaleLinks();
    assert.strictEqual((await connection.missingLinks({ qbKind: "invoice" })).length, 1);
    assert.match(loggedText(), new RegExp(`gave up on its invoice link check after ${kit.LinkCheck.MAX_ATTEMPTS} refused queues`));
  });

  for (const status of [401, 403, 408, 429]) {
    it(`doesn't give up on queues refused ${status}: that refusal passes`, async () => {
      const { connection } = await checking();
      support.capture();
      answer({ status, json: { errors: "later" } });
      await refuseCheck((await checks("invoice"))[0]);
      for (let n = 0; n <= kit.LinkCheck.MAX_ATTEMPTS; n += 1) await connection.checkStaleLinks().catch(() => null);
      assert.strictEqual((await checks("invoice")).filter((r) => r.state === "failed").length, kit.LinkCheck.MAX_ATTEMPTS + 1);
      assert.strictEqual((await connection.staleLinks({ qbKind: "invoice" })).length, 1);
      assert.doesNotMatch(loggedText(), /gave up/);
    });
  }

  it("reports a late answer to a check failed for no answer, and settles it", async () => {
    const { connection, riverbend } = await checking();
    const [row] = await checks("customer");
    answerQueues();
    await withClock(kit.LinkCheck.NO_ANSWER_AFTER_MS + 1000, async () => {
      await assert.rejects((await kit.Connection.get(connection.id)).waitForLinkCheck(riverbend, "it"), kit.LinkBeingChecked);
      assert.strictEqual((await kit.settings().store.getRequest(row.id)).state, "failed");
      await answerCheck(row, [RIVERBEND, { list_id: "80000025-1760999991", full_name: "Northwind Builders" }]);
    });
    assert.deepStrictEqual(await connection.staleLinks({ qbKind: "customer" }), []);
    assert.strictEqual(calls.filter((c) => c[0] === "linksChecked").length, 1);
  });

  // Rails' give_up_by_no_answer: MAX_ATTEMPTS checks in a row, each unanswered for NO_ANSWER_AFTER_MS.
  async function giveUpByNoAnswer(connection, record) {
    const wait = kit.LinkCheck.NO_ANSWER_AFTER_MS + 1000;
    for (let i = 1; i <= kit.LinkCheck.MAX_ATTEMPTS; i += 1) {
      await withClock(i * wait, () => kit.Connection.get(connection.id).then((c) => c.waitForLinkCheck(record, "it")).catch((err) => assert.ok(err instanceof kit.LinkBeingChecked)));
    }
  }

  it("finds links it gave up on when a later answer from the new file has them", async () => {
    const { connection, riverbend } = await checking();
    const [first] = await checks("customer");
    answerQueues(12);
    await giveUpByNoAnswer(connection, riverbend);
    assert.strictEqual((await connection.missingLinks({ qbKind: "customer" })).length, 2);

    await answerCheck(first, [RIVERBEND]); // a late answer to the first try
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
    assert.deepStrictEqual((await connection.missingLinks({ qbKind: "customer" })).map((l) => l.qbId), ["80000025-1760999991"]);
  });

  it("gives up on a kind once MAX_ATTEMPTS checks in a row got no answer", async () => {
    const { connection, invoice } = await checking();
    answerQueues(12);
    const wait = kit.LinkCheck.NO_ANSWER_AFTER_MS + 1000;
    for (let i = 1; i < kit.LinkCheck.MAX_ATTEMPTS; i += 1) {
      await withClock(i * wait, async () => assert.rejects((await kit.Connection.get(connection.id)).waitForLinkCheck(invoice, "it"), kit.LinkBeingChecked));
    }
    // The last no-answer is the third failed try: its links are kept as missing, and the record goes.
    await withClock(kit.LinkCheck.MAX_ATTEMPTS * wait, async () => (await kit.Connection.get(connection.id)).waitForLinkCheck(invoice, "it"));
    assert.ok((await checks("invoice")).every((r) => r.state === "failed"));
    assert.strictEqual((await connection.missingLinks({ qbKind: "invoice" })).length, 1);
  });

  it("holds a link given up on and found later under another name for review, and confirming makes it current", async () => {
    const { connection, riverbend } = await checking();
    const [first] = await checks("customer");
    answerQueues(12);
    await giveUpByNoAnswer(connection, riverbend);
    await answerCheck(first, [{ ...RIVERBEND, full_name: "Riverbend Plumbing" }]);
    const [held] = await connection.reviewLinks({ qbId: "80000024-1760999990" });
    assert.deepStrictEqual([held.missingSince, held.reviewName], [null, "Riverbend Plumbing"]);
    await connection.confirmLink(held);
    assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
  });

  it("reports again, and queues the next batch, when the job retries an answer whose linksChecked threw", async () => {
    const batch = kit.LinkCheck.BATCH;
    kit.LinkCheck.BATCH = 1;
    const { Events } = support;
    const real = Events.prototype.linksChecked;
    try {
      const { connection, riverbend } = await switched();
      await connection.update({ status: "connected" });
      answerQueues();
      await connection.checkStaleLinks();
      const [row] = await checks("customer");
      let times = 0;
      Events.prototype.linksChecked = async function linksChecked() {
        times += 1;
        if (times === 1) throw new Error("mailer down");
      };
      await assert.rejects(answerCheck(row, [RIVERBEND]), /mailer down/);
      assert.strictEqual((await connection.staleLinks({ qbKind: "customer" })).length, 2); // rolled back
      await answerCheck(row, [RIVERBEND]); // the job's retry
      assert.strictEqual(times, 2);
      assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
      assert.strictEqual((await checks("customer")).length, 2);
    } finally {
      Events.prototype.linksChecked = real;
      kit.LinkCheck.BATCH = batch;
    }
  });

  it("doesn't count time the connection was stalled as no answer", async () => {
    const { connection, invoice } = await checking();
    const [row] = await checks("invoice");
    await withClock(2 * kit.LinkCheck.NO_ANSWER_AFTER_MS, async () => {
      await runEvent(connection, "connection.stalled", { revision: 7 });
      await runEvent(connection, "connection.resumed", { revision: 8 });
    });
    await withClock(2 * kit.LinkCheck.NO_ANSWER_AFTER_MS + kit.LinkCheck.RETRY_AFTER_MS + 1000, async () =>
      assert.rejects((await kit.Connection.get(connection.id)).waitForLinkCheck(invoice, "it"), kit.LinkBeingChecked)
    );
    assert.strictEqual((await kit.settings().store.getRequest(row.id)).state, "queued");
    assert.strictEqual((await checks("invoice")).length, 1);
  });

  it("leaves the links stale, unused, when the check fails", async () => {
    const { connection, invoice } = await checking();
    await refuseCheck((await checks("invoice"))[0]);
    assert.strictEqual((await connection.staleLinks({ qbKind: "invoice" })).length, 1);
    assert.strictEqual(await connection.qbIdFor(invoice, { qbKind: "invoice" }), null);
  });
});

describe("kit: LinkCheck holds what's sent", () => {
  it("holds a start or a request for a record whose link waits for its check, and lets one with no link go", async () => {
    let { connection, invoice, riverbend } = await checking();
    connection = await connection.update({ connectionType: "realtime" });
    await assert.rejects(CreateInvoice.start(invoice, connection), (err) => err instanceof kit.LinkBeingChecked && new RegExp(`Invoice ${invoice.id}'s link`).test(err.message));
    await assert.rejects(FindCustomer.queue(riverbend, connection), kit.NotReady);
    assert.strictEqual(await kit.Run.latestFor(invoice, "create_invoice"), null);

    await answerCheck((await checks("invoice"))[0], [], { warning: true }); // settled: missing
    answer(data({ id: "run-q-1", state: "running" }, 201));
    const run = await CreateInvoice.start(invoice, connection);
    assert.ok(run instanceof kit.Run);
    assert.strictEqual(await connection.checkingLink(tables.Invoice.add({ number: "1002" })), false);
  });

  it("queues a failed check again when a held record is sent, once RETRY_AFTER_MS has passed", async () => {
    let { connection, invoice } = await checking();
    connection = await connection.update({ connectionType: "realtime" });
    await refuseCheck((await checks("invoice"))[0]);

    await assert.rejects(CreateInvoice.start(invoice, connection), kit.LinkBeingChecked);
    assert.strictEqual((await checks("invoice")).length, 1); // too soon

    answerQueues();
    await withClock(kit.LinkCheck.RETRY_AFTER_MS + 1000, async () => {
      await assert.rejects(CreateInvoice.start(invoice, connection), kit.LinkBeingChecked);
      await assert.rejects(CreateInvoice.start(invoice, connection), kit.LinkBeingChecked);
    });
    const all = await checks("invoice");
    assert.strictEqual(all.length, 2); // the second found it going
    assert.deepStrictEqual([all[1].state, all[1].params], ["queued", { txn_id: ["1A-1760999990"] }]);
  });

  it("still holds the record when the check can't be queued again, and sends that queue again later", async () => {
    const { connection, invoice } = await checking();
    await refuseCheck((await checks("invoice"))[0]);
    support.capture();
    answer({ destroy: true });
    const step = kit.LinkCheck.RETRY_AFTER_MS + 1000;
    const tried = () => queued(INVOICES).length;
    const wait = async (ms) => withClock(ms, () => assert.rejects((async () => (await kit.Connection.get(connection.id)).waitForLinkCheck(invoice, "it"))(), kit.LinkBeingChecked));

    await wait(step);
    assert.match(loggedText(), /couldn't queue its invoice link check again/);
    const last = (await checks("invoice")).pop();
    assert.deepStrictEqual([last.qubeId, last.state], [null, "queued"]);
    const first = tried();
    await wait(2 * step); // that queue, sent again
    const second = tried();
    assert.ok(second > first);
    await wait(2 * step + 1000); // too soon after that try
    assert.strictEqual(tried(), second);

    answerQueues();
    await wait(3 * step);
    const all = await checks("invoice");
    assert.strictEqual(all.length, 2);
    assert.strictEqual(all[1].qubeId, "check-q-1");
  });

  it("keeps the answer when the next batch can't be queued, and a held record queues it later", async () => {
    const batch = kit.LinkCheck.BATCH;
    kit.LinkCheck.BATCH = 1;
    try {
      const { connection, riverbend, northwind } = await switched();
      await connection.update({ status: "connected" });
      answerQueues();
      await connection.checkStaleLinks();
      support.capture();
      answer({ status: 422, json: { errors: { code: "invalid", detail: "no" } } });
      await answerCheck((await checks("customer"))[0], [RIVERBEND]);
      assert.strictEqual(await connection.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
      assert.match(loggedText(), /couldn't queue its next customer link check/);

      answerQueues();
      await withClock(kit.LinkCheck.RETRY_AFTER_MS + 1000, async () => {
        await assert.rejects((await kit.Connection.get(connection.id)).waitForLinkCheck(northwind, "it"), kit.LinkBeingChecked);
      });
      const last = (await checks("customer")).pop();
      assert.deepStrictEqual([last.qubeId, last.params], ["check-q-1", { list_id: ["80000025-1760999991"] }]);
    } finally {
      kit.LinkCheck.BATCH = batch;
    }
  });
});

describe("kit: LinkCheck kinds", () => {
  it("keeps a kind it can't look up by id as missing when the check starts, reports it, and never queries it", async () => {
    const { connection, account } = await switched();
    const acme = tables.Customer.add({ name: "Acme" });
    await link(connection, account, "company", "C1");
    await link(connection, acme, "payment", "P1"); // a kind the app named itself
    await kit.settings().store.updateQuickbooksRecords({ connectionId: connection.id }, { staleSince: new Date() });
    await connection.update({ status: "connected" });
    answerQueues();

    assert.strictEqual(kit.LinkCheck.idParam("company"), null);
    assert.strictEqual(kit.LinkCheck.idParam("made_up"), null);
    await connection.checkStaleLinks();

    assert.deepStrictEqual(await checks("company"), []);
    assert.deepStrictEqual(await checks("payment"), []);
    assert.deepStrictEqual(await connection.staleLinks({ qbKind: "company" }), []);
    assert.strictEqual((await connection.missingLinks()).filter((l) => ["company", "payment"].includes(l.qbKind)).length, 2);
    assert.strictEqual(await connection.checkingLink(acme), false);
    assert.deepStrictEqual(calls, [
      ["linksChecked", "company", 0, [], [], [String(account.id)], 4],
      ["linksChecked", "payment", 0, [], [], [String(acme.id)], 3],
    ]);
    assert.strictEqual((await checks("customer")).length, 1);
  });

  it("takes which id each kind's query uses from the operations index", () => {
    const { OPERATIONS } = require("../operations/index.js");
    assert.strictEqual(kit.LinkCheck.idParam("invoice"), "txn_id");
    assert.strictEqual(kit.LinkCheck.idParam("item_service"), "list_id");
    assert.strictEqual(kit.LinkCheck.idParam("customer"), "list_id");
    assert.strictEqual(kit.LinkCheck.idParam("journal_entry"), "txn_id");
    const queries = Object.entries(OPERATIONS).filter(([id]) => id.endsWith(".query"));
    for (const [id, entry] of queries) assert.strictEqual(kit.LinkCheck.idParam(id.slice(0, -".query".length)), entry.idParam);
    assert.strictEqual(kit.settings().requestClass("qubesync.check_links:invoice"), kit.LinkCheck.for("invoice"));
    assert.strictEqual(kit.LinkCheck.for("invoice").operation, "invoice.query");
    assert.throws(() => kit.LinkCheck.for("bad kind"), /no kind/);
  });

  it("never sends a stale link's id: an input refers by name, and a run linking it on the new file makes it current", async () => {
    const { connection, invoice, riverbend } = await switched();
    const run = await makeRun(invoice, connection);
    const operation = new CreateInvoice(invoice, run);
    assert.deepStrictEqual(await operation.quickbooksRef(riverbend, { qbKind: "customer", name: "Riverbend Electric" }), { full_name: "Riverbend Electric" });

    await link(connection, riverbend, "customer", "80000024-1760999990", { name: "Riverbend Electric" });
    assert.deepStrictEqual(await operation.quickbooksRef(riverbend, { qbKind: "customer" }), { list_id: "80000024-1760999990" });
    assert.strictEqual((await connection.staleLinks({ qbKind: "customer" })).length, 1);
  });

  it("leaves another connection's links alone", async () => {
    const { connection, account, riverbend } = await switched();
    const other = await makeConnection(account, { qubeId: "conn-q-2" });
    await link(other, riverbend, "customer", "80000024-1760999990", { name: "Riverbend Electric" });
    answerQueues();
    await runEvent(connection, "connection.connected", { revision: 6 });
    await answerCheck((await checks("invoice"))[0], [], { warning: true });
    assert.strictEqual(await other.qbIdFor(riverbend, { qbKind: "customer" }), "80000024-1760999990");
    assert.deepStrictEqual(await other.staleLinks(), []);
    assert.deepStrictEqual(await other.missingLinks(), []);
  });
});

describe("kit: connection.company_file_changed", () => {
  // Connected (revision 1) with an invoice linked here and on another connection, and sync marks on both.
  async function linked() {
    reset();
    const account = tables.Account.add({ name: "Riverbend" });
    let connection = await makeConnection(account, { status: "pending" });
    const other = await makeConnection(account, { qubeId: "conn-q-2" });
    const invoice = tables.Invoice.add({ accountId: account.id, number: "1001" });
    connection = await runEvent(connection, "connection.connected");
    await link(connection, invoice, "invoice", "1A-1760999990", { editSequence: "1760999990", name: "1001" });
    await link(other, invoice, "invoice", "2B-1760999990");
    const store = kit.settings().store;
    await store.advanceSyncMark(connection.id, "sync_customer", new Date(Date.now() - 3600 * 1000));
    await store.advanceSyncMark(other.id, "sync_customer", new Date(Date.now() - 3600 * 1000));
    calls.length = 0;
    return { account, connection, other, invoice };
  }

  it("sets it back to pending, keeps its links but stale and unused, drops its sync marks, and calls the hook once", async () => {
    const { account, connection: before, invoice } = await linked();
    const connection = await runEvent(before, "connection.company_file_changed"); // revision 5
    assert.deepStrictEqual(
      [connection.status, connection.stallReason, connection.revision, connection.companyFileRevision, connection.connectionType],
      ["pending", null, 5, 5, "standard"]
    );
    assert.ok(Date.now() - connection.companyFileChangedAt.getTime() < 5000);
    const rows = await kit.settings().store.findQuickbooksRecords({ connectionId: connection.id });
    assert.deepStrictEqual(rows.map((r) => [r.qbId, r.editSequence]), [["1A-1760999990", "1760999990"]]);
    assert.strictEqual((await connection.staleLinks()).length, 1);
    assert.strictEqual(await connection.qbIdFor(invoice, { qbKind: "invoice" }), null);
    assert.strictEqual(await connection.findLinked("1A-1760999990", { qbKind: "invoice" }), null);
    assert.strictEqual(await connection.lastSyncedAt("sync_customer"), null);
    assert.deepStrictEqual(calls, [["companyFileChanged", connection.id, account.id, "pending"]]);
    assert.strictEqual(fake.received.length, 0);
  });

  it("leaves the account's other connections alone", async () => {
    const { connection, other, invoice } = await linked();
    await runEvent(connection, "connection.company_file_changed");
    const fresh = await kit.Connection.get(other.id);
    assert.strictEqual(await fresh.qbIdFor(invoice, { qbKind: "invoice" }), "2B-1760999990");
    assert.deepStrictEqual(await fresh.staleLinks(), []);
    assert.notStrictEqual(await fresh.lastSyncedAt("sync_customer"), null);
    assert.strictEqual(fresh.status, "connected");
  });

  it("does nothing for a replay, or for an event older than the last applied", async () => {
    const { connection, invoice } = await linked();
    await runEvent(connection, "connection.company_file_changed");
    await link(connection, invoice, "invoice", "9Z-1761000500"); // learned on the new file
    await runEvent(connection, "connection.company_file_changed"); // the same delivery again
    await runEvent(connection, "connection.company_file_changed", { revision: 4, delivery_id: "late" });
    assert.strictEqual(await connection.qbIdFor(invoice, { qbKind: "invoice" }), "9Z-1761000500");
    assert.deepStrictEqual(await connection.staleLinks(), []);
    assert.deepStrictEqual(calls.map((c) => c[0]), ["companyFileChanged"]);
  });

  it("still forgets the old file and runs the hook when it comes after a later event, keeping status and revision, and checks its links", async () => {
    const { connection, invoice } = await linked();
    answerQueues();
    await runEvent(connection, "connection.resumed", { revision: 7 });
    let after = await runEvent(connection, "connection.company_file_changed"); // revision 5, came late
    assert.deepStrictEqual([after.status, after.revision, after.companyFileRevision], ["connected", 7, 5]);
    assert.strictEqual((await after.staleLinks()).length, 1);
    assert.strictEqual(await after.qbIdFor(invoice, { qbKind: "invoice" }), null);
    assert.strictEqual(await after.lastSyncedAt("sync_customer"), null);
    assert.deepStrictEqual(calls.map((c) => c[0]), ["resumed", "companyFileChanged"]);
    assert.strictEqual(queued(INVOICES).length, 1);

    await link(after, invoice, "invoice", "9Z-1761000500"); // learned on the new file
    await runEvent(connection, "connection.company_file_changed", { delivery_id: "redelivered" });
    after = await runEvent(connection, "connection.company_file_changed", { revision: 4, delivery_id: "older" });
    assert.deepStrictEqual(await after.staleLinks(), []);
    assert.deepStrictEqual([after.status, after.revision, after.companyFileRevision], ["connected", 7, 5]);
  });

  it("makes a record sent on the old file read as not sent until its link is checked", async () => {
    const { connection, invoice } = await linked();
    await makeRun(invoice, connection, { state: "completed", endedAt: new Date() });
    assert.strictEqual((await connection.syncStatus(invoice, "create_invoice")).status, "in_quickbooks");

    await new Promise((resolve) => setTimeout(resolve, 5));
    const after = await runEvent(connection, "connection.company_file_changed");
    assert.strictEqual((await after.syncStatus(invoice, "create_invoice")).status, "not_sent");

    await new Promise((resolve) => setTimeout(resolve, 5));
    await makeRun(invoice, after, { reference: "create_invoice-after" });
    assert.strictEqual((await after.syncStatus(invoice, "create_invoice")).status, "sending");
  });

  it("logs in the base handlers", async () => {
    const { connection } = await linked();
    support.capture();
    const event = require("../index.js").parse(vectorBody("connection.company_file_changed"));
    const events = new kit.ConnectionEvents(connection);
    await events.companyFileChanged(event);
    await events.linksChecked({ qbKind: "invoice", found: 3, relinked: [], review: [{}], missing: [1], staleLeft: 0 });
    assert.match(loggedText(), new RegExp(`connection ${connection.id}: connection.company_file_changed \\(revision 5\\)`));
    assert.match(loggedText(), /invoice links checked on its company file: 3 found \(1 to review\), 1 missing, 0 still to check/);
  });
});

describe("kit: renderManageConnection", () => {
  it("offers Set up again and Use a different company file on a connected or stalled connection, only Set up again on a simulated, pending or cancelled one, and nothing for one QuBe Sync never made", async () => {
    reset();
    const account = tables.Account.add();
    const connected = await makeConnection(account, { qubeId: "q-1" });
    const html = kit.renderManageConnection(connected, { mount: "/app/", csrfToken: "tok", uiClasses: { button_secondary: "btn" } });
    assert.ok(html.includes(`id="qube-manage-connection-${connected.id}"`));
    assert.ok(html.includes(`<form class="qube-set-up-again-form" method="post" action="/app/quickbooks/connections/${connected.id}/onboarding" data-turbo="false">`));
    assert.ok(html.includes(`action="/app/quickbooks/connections/${connected.id}/company_file"`));
    assert.ok(html.includes(`<button type="submit" class="qube-use-different-company-file btn">Use a different company file</button>`));
    assert.ok(html.includes(`name="_csrf" value="tok"`));

    const stalled = await makeConnection(account, { qubeId: "q-2", status: "stalled" });
    assert.ok(kit.renderManageConnection(stalled).includes("qube-use-different-company-file-form"));
    const simulated = await (await makeConnection(account, { qubeId: "q-3" })).update({ connectionType: "simulated" });
    const shown = kit.renderManageConnection(simulated);
    assert.ok(shown.includes("qube-set-up-again-form"));
    assert.ok(!shown.includes("qube-use-different-company-file-form"));
    for (const status of ["pending", "setup_cancelled"]) {
      const shown = kit.renderManageConnection(await makeConnection(account, { qubeId: `q-${status}`, status }));
      assert.ok(shown.includes("qube-set-up-again-form") && !shown.includes("qube-use-different-company-file-form"), status);
    }
    assert.strictEqual(kit.renderManageConnection(await makeConnection(account, { qubeId: null, status: "pending" })), "");
    assert.strictEqual(kit.renderManageConnection(null), "");
  });
});
