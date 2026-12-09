"use strict";

// qubesync/kit/store-tests: the checks a store has to pass, for memoryStore() and for your app's
// own. Run them from a test file of their own, with node:test:
//
//   const storeTests = require("qubesync/kit/store-tests");
//   storeTests(async () => makeMyStore(await freshDatabase()));
//
// makeStore is called once per test and resolves to an empty store. Each check is about the
// store's part (rows, keys, transactions, locks, notifications, request deliveries, sync marks,
// disconnecting and pruning) and the kit's link rules on top of it, so every store behaves alike.
// options.describe and options.it replace node:test's.
// options.query(store, sql) resolves to the rows of a query on the store's database: with it, the
// sync status SQL conditions are checked too (options.dialect, default "postgres").

const assert = require("assert");

const { StoreConflict } = require("./errors");
const { STORE_METHODS } = require("./store");

class StoreTestAccount {
  constructor(id) {
    this.id = id;
  }
}
class StoreTestCustomer extends StoreTestAccount {}
class StoreTestItem extends StoreTestAccount {}
class StoreTestInvoice extends StoreTestAccount {}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

async function rejectsConflict(fn) {
  await assert.rejects(fn, (err) => err instanceof StoreConflict);
}

function storeTests(makeStore, options) {
  const nodeTest = require("node:test");
  const describe = (options && options.describe) || nodeTest.describe;
  const it = (options && options.it) || nodeTest.it;

  async function withConnection(store, fields = {}) {
    return store.createConnection({ ownerType: "StoreTestAccount", ownerId: "1", status: "connected", qubeId: null, ...fields });
  }

  async function withRun(store, connection, fields = {}) {
    return store.createRun({
      connectionId: connection.id,
      operation: "create_invoice",
      recordType: "Invoice",
      recordId: "7",
      reference: `ref-${Math.random().toString(36).slice(2)}`,
      state: "starting",
      revision: 0,
      ...fields,
    });
  }

  async function withRequest(store, connection, fields = {}) {
    return store.createRequest({
      connectionId: connection.id,
      operation: "find_customer",
      recordType: "Customer",
      recordId: "7",
      reference: `req-${Math.random().toString(36).slice(2)}`,
      ...fields,
    });
  }

  describe("store: its methods", () => {
    it("has every method a store has", async () => {
      const store = await makeStore();
      for (const name of STORE_METHODS) assert.strictEqual(typeof store[name], "function", `${name} is missing`);
    });
  });

  describe("store: connections", () => {
    it("creates a row with its defaults and timestamps, and reads it back by its id as a string", async () => {
      const store = await makeStore();
      const made = await store.createConnection({ ownerType: "StoreTestAccount", ownerId: "1", name: null });
      assert.ok(made.id !== null && made.id !== undefined);
      assert.strictEqual(made.status, "pending");
      assert.strictEqual(made.qubeId, null);
      assert.strictEqual(made.revision, null);
      assert.strictEqual(made.connectionType, "realtime"); // the column's default, as qube_rails'
      assert.ok(made.createdAt instanceof Date && made.updatedAt instanceof Date);
      const found = await store.getConnection(String(made.id));
      assert.strictEqual(String(found.id), String(made.id));
      assert.strictEqual(found.ownerType, "StoreTestAccount");
      assert.strictEqual(found.ownerId, "1");
    });

    it("keeps a connection's type and its company file change", async () => {
      const store = await makeStore();
      const made = await store.createConnection({ ownerType: "StoreTestAccount", ownerId: "1", connectionType: "standard" });
      assert.strictEqual(made.connectionType, "standard");
      assert.strictEqual(made.companyFileChangedAt, null);
      assert.strictEqual(made.companyFileRevision, null);
      const at = new Date("2026-11-24T10:00:00.000Z");
      const updated = await store.updateConnection(made.id, { connectionType: "realtime", companyFileChangedAt: at, companyFileRevision: 5 });
      assert.strictEqual(updated.connectionType, "realtime");
      assert.strictEqual(updated.companyFileChangedAt.getTime(), at.getTime());
      assert.strictEqual(updated.companyFileRevision, 5);
      assert.strictEqual((await store.getConnection(made.id)).companyFileChangedAt.getTime(), at.getTime());
    });

    it("answers null for an id that isn't there, or isn't an id at all", async () => {
      const store = await makeStore();
      await withConnection(store);
      for (const id of ["0", "999999999", "abc", "1; DROP TABLE qube_connections", ""]) {
        assert.strictEqual(await store.getConnection(id), null, `getConnection(${JSON.stringify(id)})`);
        assert.strictEqual(await store.getRun(id), null, `getRun(${JSON.stringify(id)})`);
      }
    });

    it("updates a row and answers it as written, or null for one that isn't there", async () => {
      const store = await makeStore();
      const made = await withConnection(store);
      const updated = await store.updateConnection(made.id, { qubeId: "q-1", status: "stalled", stallReason: "not_checking_in", revision: 3 });
      assert.strictEqual(updated.qubeId, "q-1");
      assert.strictEqual(updated.stallReason, "not_checking_in");
      assert.strictEqual(updated.revision, 3);
      assert.strictEqual((await store.getConnection(made.id)).status, "stalled");
      assert.strictEqual(await store.updateConnection("999999999", { status: "connected" }), null);
    });

    it("keeps qubeId unique, and lets any number of rows have none", async () => {
      const store = await makeStore();
      await withConnection(store, { qubeId: "q-1" });
      await rejectsConflict(() => withConnection(store, { qubeId: "q-1" }));
      await withConnection(store);
      await withConnection(store);
    });

    it("lists an owner's connections, newest first, and no one else's", async () => {
      const store = await makeStore();
      const first = await withConnection(store);
      await tick();
      const second = await withConnection(store);
      await withConnection(store, { ownerId: "2" });
      await withConnection(store, { ownerType: "Shop" });
      const listed = await store.ownedBy("StoreTestAccount", "1");
      assert.deepStrictEqual(listed.map((row) => String(row.id)), [String(second.id), String(first.id)]);
    });
  });

  describe("store: runs", () => {
    it("creates a row with its defaults, and keeps the JSON columns as they were written", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const made = await store.createRun({
        connectionId: connection.id,
        operation: "create_invoice",
        recordType: "Invoice",
        recordId: "7",
        reference: "ref-1",
      });
      assert.strictEqual(made.state, "starting");
      assert.strictEqual(made.revision, 0);
      for (const field of ["qubeRunId", "input", "outcome", "error", "cancelReason", "endedAt", "question", "links", "runUrl", "cancelUrl", "headline"]) {
        assert.strictEqual(made[field], null, field);
      }
      assert.strictEqual((await store.updateRun(made.id, { headline: "Added invoice 1001." })).headline, "Added invoice 1001.");
      await store.updateRun(made.id, { headline: null });
      const input = { operation: "invoice.create", params: { lines: [{ amount: 1.5 }], memo: "é ✓" } };
      const question = { token: "tok", choices: [{ id: "a", label: "A", fields: [] }] };
      const endedAt = new Date("2026-10-25T12:00:00.000Z");
      await store.updateRun(made.id, { input, error: "Customer not found", question, links: { decisions: "d", search: null }, endedAt });
      const found = await store.getRun(String(made.id));
      assert.deepStrictEqual(found.input, input);
      assert.strictEqual(found.error, "Customer not found");
      assert.deepStrictEqual(found.question, question);
      assert.deepStrictEqual(found.links, { decisions: "d", search: null });
      assert.strictEqual(found.endedAt.getTime(), endedAt.getTime());
      await store.updateRun(made.id, { error: { code: "x", message: "m", detail: "d" }, question: null });
      const again = await store.getRun(made.id);
      assert.deepStrictEqual(again.error, { code: "x", message: "m", detail: "d" });
      assert.strictEqual(again.question, null);
    });

    it("writes the updatedAt a run update gives (each start stamps one), and now when it gives none", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const made = await withRun(store, connection);
      const later = new Date(Date.now() + 3600 * 1000);
      assert.strictEqual((await store.updateRun(made.id, { updatedAt: later })).updatedAt.getTime(), later.getTime());
      assert.strictEqual((await store.getRun(made.id)).updatedAt.getTime(), later.getTime());
      await new Promise((resolve) => setTimeout(resolve, 15));
      const bumped = await store.updateRun(made.id, { state: "running" });
      assert.ok(bumped.updatedAt.getTime() > made.updatedAt.getTime() && bumped.updatedAt.getTime() < later.getTime());
    });

    it("keeps reference unique", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      await withRun(store, connection, { reference: "ref-1" });
      await rejectsConflict(() => withRun(store, connection, { reference: "ref-1" }));
    });

    it("finds a record's newest run of an operation, and nothing for another record or operation", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      await withRun(store, connection);
      await tick();
      const newest = await withRun(store, connection);
      await withRun(store, connection, { operation: "sync_customer" });
      await withRun(store, connection, { recordId: "8" });
      await withRun(store, connection, { recordType: "Estimate" });
      assert.strictEqual(String((await store.latestRun("Invoice", "7", "create_invoice")).id), String(newest.id));
      assert.strictEqual(await store.latestRun("Invoice", "9", "create_invoice"), null);
    });

    it("finds a record's newest run of an operation on one connection, with connectionId", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      const mine = await withRun(store, connection);
      await tick();
      const theirs = await withRun(store, other);
      const on = (c) => store.latestRun("Invoice", "7", "create_invoice", { connectionId: c.id });
      assert.strictEqual(String((await on(connection)).id), String(mine.id));
      assert.strictEqual(String((await on(other)).id), String(theirs.id));
      assert.strictEqual(String((await store.latestRun("Invoice", "7", "create_invoice", {})).id), String(theirs.id));
      const third = await withConnection(store, { ownerId: "3" });
      assert.strictEqual(await on(third), null);
    });
  });

  describe("store: transactions and locks", () => {
    it("rolls back what a transaction wrote when its function throws, and keeps it when it returns", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.updateConnection(connection.id, { status: "stalled" });
          await tx.createRun({ connectionId: connection.id, operation: "x", recordType: "Invoice", recordId: "7", reference: "rolled-back" });
          throw new Error("boom");
        }),
        /boom/
      );
      assert.strictEqual((await store.getConnection(connection.id)).status, "connected");
      assert.strictEqual(await store.latestRun("Invoice", "7", "x"), null);

      const kept = await store.transaction((tx) => tx.updateConnection(connection.id, { status: "setup_cancelled" }));
      assert.strictEqual(kept.status, "setup_cancelled");
      assert.strictEqual((await store.getConnection(connection.id)).status, "setup_cancelled");
    });

    it("rolls a nested transaction back alone, and the outer one with everything in it", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      await store.transaction(async (tx) => {
        await tx.updateConnection(connection.id, { name: "outer" });
        await assert.rejects(
          tx.transaction(async (inner) => {
            await inner.updateConnection(connection.id, { status: "stalled" });
            throw new Error("inner");
          }),
          /inner/
        );
      });
      const after = await store.getConnection(connection.id);
      assert.strictEqual(after.name, "outer");
      assert.strictEqual(after.status, "connected");

      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.transaction((inner) => inner.updateConnection(connection.id, { status: "stalled" }));
          throw new Error("outer");
        }),
        /outer/
      );
      assert.strictEqual((await store.getConnection(connection.id)).status, "connected");
    });

    it("hands withRunLock and withConnectionLock the row as it is now, or null", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const made = await withRun(store, connection);
      await store.updateRun(made.id, { revision: 4 });
      await store.withRunLock(String(made.id), async (tx, row) => {
        assert.strictEqual(row.revision, 4);
        await tx.updateRun(row.id, { revision: 5 });
      });
      assert.strictEqual((await store.getRun(made.id)).revision, 5);
      await store.withConnectionLock(String(connection.id), async (tx, row) => {
        assert.strictEqual(row.status, "connected");
      });
      assert.strictEqual(await store.withRunLock("999999999", async (tx, row) => row), null);
      assert.strictEqual(await store.withConnectionLock("999999999", async (tx, row) => row), null);
    });

    it("rolls back what a lock's function wrote when it throws", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const made = await withRun(store, connection);
      await assert.rejects(
        store.withRunLock(made.id, async (tx) => {
          await tx.updateRun(made.id, { revision: 9 });
          throw new Error("boom");
        }),
        /boom/
      );
      assert.strictEqual((await store.getRun(made.id)).revision, 0);
    });

    for (const [name, lock] of [
      ["withRunLock", (store, row) => (fn) => store.withRunLock(row.run.id, fn)],
      ["withConnectionLock", (store, row) => (fn) => store.withConnectionLock(row.connection.id, fn)],
      ["withRequestLock", (store, row) => (fn) => store.withRequestLock(row.request.id, fn)],
    ]) {
      it(`holds one ${name} at a time per row, and takes it again inside its own transaction`, async () => {
        const store = await makeStore();
        const connection = await withConnection(store);
        const run = await withRun(store, connection);
        const request = await withRequest(store, connection);
        const locked = lock(store, { run, connection, request });
        const order = [];
        const release = deferred();
        const first = locked(async (tx) => {
          order.push("first in");
          await release.promise;
          // Again, inside the transaction that holds it: no deadlock.
          await lock(tx, { run, connection, request })(async () => order.push("first again"));
          order.push("first out");
        });
        await tick();
        const second = locked(async () => order.push("second in"));
        await tick();
        assert.deepStrictEqual(order, ["first in"]);
        release.resolve();
        await Promise.all([first, second]);
        assert.deepStrictEqual(order, ["first in", "first again", "first out", "second in"]);
      });
    }
  });

  // The kit holds a run's links for its handler with an AsyncLocalStorage (an old company file's
  // work): a store must call back within the caller's async context, as plain promises do.
  describe("store: async context", () => {
    it("runs the callbacks of once, transaction and the locks in the caller's async context, and a later call outside it doesn't see it", async () => {
      const { AsyncLocalStorage } = require("async_hooks");
      const als = new AsyncLocalStorage();
      const store = await makeStore();
      const connection = await withConnection(store);
      const run = await withRun(store, connection);
      const request = await withRequest(store, connection);
      const seen = [];
      const look = (name) => () => {
        seen.push([name, als.getStore()]);
        return Promise.resolve();
      };
      await als.run("held", async () => {
        await store.transaction(look("transaction"));
        await store.once(run.id, "d-1", look("once"));
        await store.withRunLock(run.id, look("withRunLock"));
        await store.withConnectionLock(connection.id, look("withConnectionLock"));
        await store.withRequestLock(request.id, look("withRequestLock"));
      });
      assert.deepStrictEqual(seen, ["transaction", "once", "withRunLock", "withConnectionLock", "withRequestLock"].map((name) => [name, "held"]));
      seen.length = 0;
      await store.transaction(look("later"));
      await store.withRunLock(run.id, look("later lock"));
      assert.deepStrictEqual(seen, [["later", undefined], ["later lock", undefined]]);
    });
  });

  describe("store: notifications", () => {
    it("runs once per run and delivery id, and answers whether it ran", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const run = await withRun(store, connection);
      const other = await withRun(store, connection);
      const ran = [];
      assert.strictEqual(await store.once(run.id, "d-1", async () => ran.push("first")), true);
      assert.strictEqual(await store.once(run.id, "d-1", async () => ran.push("again")), false);
      assert.strictEqual(await store.once(other.id, "d-1", async () => ran.push("other run")), true);
      assert.strictEqual(await store.once(run.id, "d-2", async () => ran.push("other delivery")), true);
      assert.deepStrictEqual(ran, ["first", "other run", "other delivery"]);
    });

    it("leaves nothing taken when the function throws, so the redelivery runs it", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const run = await withRun(store, connection);
      await assert.rejects(store.once(run.id, "d-1", async () => Promise.reject(new Error("handler"))), /handler/);
      let ran = 0;
      assert.strictEqual(await store.once(run.id, "d-1", async () => (ran += 1)), true);
      assert.strictEqual(ran, 1);
    });

    it("takes it in the run lock's transaction: rolled back with it", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const run = await withRun(store, connection);
      await assert.rejects(
        store.withRunLock(run.id, async (tx) => {
          await tx.once(run.id, "d-1", async () => {});
          throw new Error("after");
        }),
        /after/
      );
      let ran = 0;
      await store.withRunLock(run.id, (tx) => tx.once(run.id, "d-1", async () => (ran += 1)));
      assert.strictEqual(ran, 1);
    });
  });

  describe("store: QuickBooks records", () => {
    async function record(store, connection, fields) {
      return store.createQuickbooksRecord({ connectionId: connection.id, qbKind: "customer", list: "name", qbId: "80000001-1", ...fields });
    }

    it("creates rows with their defaults, finds them by any of their fields, and keeps their order", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const first = await record(store, connection, { recordType: "Customer", recordId: "1", editSequence: "171", name: "Riverbend" });
      const second = await record(store, connection, { qbKind: "item_service", list: "item", qbId: "80000001-1" });
      assert.strictEqual(second.editSequence, null);
      assert.strictEqual(second.recordType, null);
      assert.strictEqual(second.recordId, null);
      const all = await store.findQuickbooksRecords({ connectionId: connection.id });
      assert.deepStrictEqual(all.map((row) => String(row.id)), [String(first.id), String(second.id)]);
      const byQbId = await store.findQuickbooksRecords({ connectionId: connection.id, qbId: "80000001-1" }, { limit: 1 });
      assert.strictEqual(byQbId.length, 1);
      const byRecord = await store.findQuickbooksRecords({ connectionId: connection.id, qbKind: "customer", recordType: "Customer", recordId: "1" });
      assert.strictEqual(byRecord[0].editSequence, "171");
      assert.strictEqual(byRecord[0].name, "Riverbend");
      assert.deepStrictEqual(await store.findQuickbooksRecords({ connectionId: connection.id, list: "account" }), []);
      const locked = await store.findQuickbooksRecords({ connectionId: connection.id, list: "item", qbId: "80000001-1" }, { limit: 1, lock: true });
      assert.strictEqual(String(locked[0].id), String(second.id));
    });

    it("keeps a qbId unique per connection and family, and a record's kind unique per connection", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      await record(store, connection, { recordType: "Customer", recordId: "1" });
      await rejectsConflict(() => record(store, connection, { qbKind: "vendor" }));
      await rejectsConflict(() => record(store, connection, { qbId: "80000002-1", recordType: "Customer", recordId: "1" }));
      await record(store, other, { recordType: "Customer", recordId: "1" });
      await record(store, connection, { qbKind: "account", list: "account" });
      await record(store, connection, { qbKind: "vendor", qbId: "80000002-1", recordType: "Customer", recordId: "1" });
      // Rows with no record never clash on the record key.
      await record(store, connection, { qbId: "80000003-1" });
      await record(store, connection, { qbId: "80000004-1" });
    });

    it("updates and deletes a row", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const made = await record(store, connection);
      const updated = await store.updateQuickbooksRecord(made.id, { qbKind: "vendor", editSequence: "172", recordType: "Customer", recordId: "1" });
      assert.strictEqual(updated.qbKind, "vendor");
      assert.strictEqual(updated.editSequence, "172");
      await rejectsConflict(async () => {
        const second = await record(store, connection, { qbId: "80000002-1" });
        await store.updateQuickbooksRecord(second.id, { qbId: "80000001-1" });
      });
      await store.deleteQuickbooksRecord(made.id);
      assert.deepStrictEqual(await store.findQuickbooksRecords({ connectionId: connection.id, qbId: "80000001-1" }), []);
    });

    it("keeps a link's state, finds rows by it (where.state), and updates every row matching at once", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      const current = await record(store, connection, { recordType: "Customer", recordId: "1" });
      assert.deepStrictEqual([current.staleSince, current.missingSince, current.reviewSince, current.reviewName], [null, null, null, null]);
      const second = await record(store, connection, { qbId: "80000002-1", recordType: "Customer", recordId: "2" });
      const theirs = await record(store, other, { recordType: "Customer", recordId: "1" });
      const at = new Date("2026-11-24T10:00:00.000Z");
      const changed = await store.updateQuickbooksRecords({ connectionId: connection.id }, { staleSince: at, missingSince: null, reviewSince: null, reviewName: null });
      assert.strictEqual(changed, 2);
      const ids = async (where) => (await store.findQuickbooksRecords(where)).map((row) => String(row.id));
      assert.deepStrictEqual(await ids({ connectionId: connection.id, state: "stale" }), [String(current.id), String(second.id)]);
      assert.deepStrictEqual(await ids({ connectionId: connection.id, state: "current" }), []);
      assert.deepStrictEqual(await ids({ connectionId: other.id, state: "current" }), [String(theirs.id)]);
      assert.strictEqual((await store.findQuickbooksRecords({ connectionId: connection.id, qbKind: "customer", state: "stale" }, { limit: 1 })).length, 1);

      await store.updateQuickbooksRecord(current.id, { staleSince: null, missingSince: at });
      const review = await store.updateQuickbooksRecord(second.id, { staleSince: null, reviewSince: at, reviewName: "Northwind Ltd" });
      assert.strictEqual(review.reviewSince.getTime(), at.getTime());
      assert.strictEqual(review.reviewName, "Northwind Ltd");
      assert.deepStrictEqual(await ids({ connectionId: connection.id, state: "missing" }), [String(current.id)]);
      assert.deepStrictEqual(await ids({ connectionId: connection.id, state: "review" }), [String(second.id)]);
      assert.deepStrictEqual(await ids({ connectionId: connection.id, state: "stale" }), []);
      assert.strictEqual((await store.findQuickbooksRecords({ connectionId: connection.id })).length, 2);
    });

    it("finds nothing for an id that isn't one of its ids, or isn't an id at all", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const made = await record(store, connection);
      for (const id of ["abc", `${made.id}abc`, "-1", "", "999999"]) {
        assert.deepStrictEqual(await store.findQuickbooksRecords({ connectionId: connection.id, id }), [], JSON.stringify(id));
      }
    });

    it("counts the rows where matches, lists their kinds, and finds one by id", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      const first = await record(store, connection, { recordType: "Customer", recordId: "1" });
      await record(store, connection, { qbKind: "invoice", list: "invoice", qbId: "1A-1", recordType: "Invoice", recordId: "1" });
      await record(store, connection, { qbKind: "invoice", list: "invoice", qbId: "1B-1", recordType: "Invoice", recordId: "2" });
      await record(store, other, { qbKind: "account", list: "account" });
      await store.updateQuickbooksRecords({ connectionId: connection.id, qbKind: "invoice" }, { staleSince: new Date() });
      assert.strictEqual(await store.countQuickbooksRecords({ connectionId: connection.id }), 3);
      assert.strictEqual(await store.countQuickbooksRecords({ connectionId: connection.id, state: "stale" }), 2);
      assert.deepStrictEqual([...(await store.quickbooksRecordKinds({ connectionId: connection.id }))].sort(), ["customer", "invoice"]);
      assert.deepStrictEqual([...(await store.quickbooksRecordKinds({ connectionId: connection.id, state: "stale" }))], ["invoice"]);
      assert.deepStrictEqual([...(await store.quickbooksRecordKinds({ connectionId: other.id, state: "stale" }))], []);
      const [byId] = await store.findQuickbooksRecords({ connectionId: connection.id, id: String(first.id) }, { limit: 1 });
      assert.strictEqual(String(byId.id), String(first.id));
      assert.deepStrictEqual(await store.findQuickbooksRecords({ connectionId: other.id, id: String(first.id) }), []);
    });

    it("updates rows at once inside a transaction, rolled back with it", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      await record(store, connection);
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.updateQuickbooksRecords({ connectionId: connection.id }, { staleSince: new Date() });
          throw new Error("boom");
        }),
        /boom/
      );
      assert.strictEqual((await store.findQuickbooksRecords({ connectionId: connection.id, state: "current" })).length, 1);
    });
  });

  describe("store: plain requests", () => {
    // LinkCheck backs off from a request's updatedAt: an update writes the updatedAt it's given
    // (LinkCheck's touch), and now when it's given none.
    it("writes the updatedAt an update gives, and now when it gives none", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const made = await withRequest(store, connection);
      const later = new Date(Date.now() + 3600 * 1000);
      assert.strictEqual((await store.updateRequest(made.id, { updatedAt: later })).updatedAt.getTime(), later.getTime());
      assert.strictEqual((await store.getRequest(made.id)).updatedAt.getTime(), later.getTime());
      await new Promise((resolve) => setTimeout(resolve, 15));
      const bumped = await store.updateRequest(made.id, { state: "retryable" });
      assert.ok(bumped.updatedAt.getTime() > made.updatedAt.getTime() && bumped.updatedAt.getTime() < later.getTime());
    });

    it("creates a row with its defaults, and keeps params and error as they were written", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const made = await withRequest(store, connection, { params: { full_name: "Riverbend é ✓", lines: [1, 2] } });
      assert.strictEqual(made.state, "queued");
      assert.strictEqual(made.pagesAnswered, 0);
      for (const field of ["qubeId", "error", "lastPage", "endedAt"]) assert.strictEqual(made[field], null, field);
      assert.ok(made.createdAt instanceof Date && made.updatedAt instanceof Date);
      const endedAt = new Date("2026-10-27T12:00:00.000Z");
      const error = { error_code: 3100, user_message: "Already in use" };
      const updated = await store.updateRequest(made.id, { qubeId: "q-1", state: "error", error, pagesAnswered: 2, lastPage: 3, endedAt });
      assert.strictEqual(updated.qubeId, "q-1");
      const found = await store.getRequest(String(made.id));
      assert.deepStrictEqual(found.params, { full_name: "Riverbend é ✓", lines: [1, 2] });
      assert.deepStrictEqual(found.error, error);
      assert.deepStrictEqual([found.state, found.pagesAnswered, found.lastPage], ["error", 2, 3]);
      assert.strictEqual(found.endedAt.getTime(), endedAt.getTime());
      assert.strictEqual(await store.updateRequest("999999999", { state: "error" }), null);
      for (const id of ["0", "999999999", "abc", ""]) assert.strictEqual(await store.getRequest(id), null, `getRequest(${JSON.stringify(id)})`);
    });

    it("keeps reference unique", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      await withRequest(store, connection, { reference: "req-1" });
      await rejectsConflict(() => withRequest(store, connection, { reference: "req-1" }));
    });

    it("finds a record's newest request of a slug, on one connection with connectionId", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      const mine = await withRequest(store, connection);
      await tick();
      const theirs = await withRequest(store, other);
      await withRequest(store, connection, { operation: "other_slug" });
      await withRequest(store, connection, { recordId: "8" });
      const on = (c) => store.latestRequest("Customer", "7", "find_customer", { connectionId: c.id });
      assert.strictEqual(String((await on(connection)).id), String(mine.id));
      assert.strictEqual(String((await on(other)).id), String(theirs.id));
      assert.strictEqual(String((await store.latestRequest("Customer", "7", "find_customer")).id), String(theirs.id));
      assert.strictEqual(await store.latestRequest("Customer", "9", "find_customer"), null);
    });

    it("takes a delivery once per request and key, and lists them in order", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const request = await withRequest(store, connection);
      const other = await withRequest(store, connection);
      assert.strictEqual(await store.takeRequestDelivery(request.id, "pr-1:response_received", { page: 1, state: "response_received" }), true);
      assert.strictEqual(await store.takeRequestDelivery(request.id, "pr-1:response_received", { page: 1, state: "response_received" }), false);
      assert.strictEqual(await store.takeRequestDelivery(request.id, "pr-1:retryable", { page: 1, state: "retryable" }), true);
      assert.strictEqual(await store.takeRequestDelivery(request.id, "", { page: null, state: "error" }), true);
      assert.strictEqual(await store.takeRequestDelivery(other.id, "pr-1:response_received", { page: 1, state: "response_received" }), true);
      const listed = await store.findRequestDeliveries(String(request.id));
      assert.deepStrictEqual(
        listed.map((row) => [row.dedupeKey, row.page, row.state]),
        [
          ["pr-1:response_received", 1, "response_received"],
          ["pr-1:retryable", 1, "retryable"],
          ["", null, "error"],
        ]
      );
    });

    it("takes a delivery in the request lock's transaction: rolled back with it", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const request = await withRequest(store, connection);
      await assert.rejects(
        store.withRequestLock(request.id, async (tx, row) => {
          assert.strictEqual(String(row.id), String(request.id));
          await tx.takeRequestDelivery(request.id, "pr-1:response_received", { page: 1, state: "response_received" });
          await tx.updateRequest(request.id, { state: "response_received" });
          throw new Error("handler");
        }),
        /handler/
      );
      assert.deepStrictEqual(await store.findRequestDeliveries(request.id), []);
      assert.strictEqual((await store.getRequest(request.id)).state, "queued");
      assert.strictEqual(await store.withRequestLock("999999999", async (tx, row) => row), null);
    });
  });

  describe("store: sync marks", () => {
    it("advances a connection's mark for a workflow, never back, and keeps connections and workflows apart", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      assert.strictEqual(await store.getSyncMark(connection.id, "pull_changes"), null);
      const first = new Date("2026-10-27T10:00:00.000Z");
      const later = new Date("2026-10-27T11:00:00.000Z");
      await store.advanceSyncMark(connection.id, "pull_changes", first);
      await store.advanceSyncMark(connection.id, "pull_changes", later);
      await store.advanceSyncMark(connection.id, "pull_changes", first);
      const mark = await store.getSyncMark(String(connection.id), "pull_changes");
      assert.strictEqual(mark.startedAt.getTime(), later.getTime());
      assert.strictEqual(mark.workflow, "pull_changes");
      assert.strictEqual(await store.getSyncMark(other.id, "pull_changes"), null);
      assert.strictEqual(await store.getSyncMark(connection.id, "add_transaction"), null);
      await store.advanceSyncMark(other.id, "pull_changes", first);
      assert.strictEqual((await store.getSyncMark(other.id, "pull_changes")).startedAt.getTime(), first.getTime());
    });

    it("deletes every mark of one connection, and no other's", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      const at = new Date("2026-10-27T10:00:00.000Z");
      await store.advanceSyncMark(connection.id, "pull_changes", at);
      await store.advanceSyncMark(connection.id, "add_transaction", at);
      await store.advanceSyncMark(other.id, "pull_changes", at);
      await store.deleteSyncMarks(connection.id);
      assert.strictEqual(await store.getSyncMark(connection.id, "pull_changes"), null);
      assert.strictEqual(await store.getSyncMark(connection.id, "add_transaction"), null);
      assert.notStrictEqual(await store.getSyncMark(other.id, "pull_changes"), null);
    });

    it("advances inside a transaction, rolled back with it", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.advanceSyncMark(connection.id, "pull_changes", new Date());
          throw new Error("boom");
        }),
        /boom/
      );
      assert.strictEqual(await store.getSyncMark(connection.id, "pull_changes"), null);
    });
  });

  describe("store: disconnecting and pruning", () => {
    it("says whether a connection has a run or request that hasn't ended", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      const endedStates = ["completed", "failed", "cancelled"];
      assert.strictEqual(await store.hasWorkGoing(connection.id, { endedStates }), false);
      const run = await withRun(store, connection, { state: "running" });
      await withRun(store, other, { state: "running" });
      assert.strictEqual(await store.hasWorkGoing(connection.id, { endedStates }), true);
      await store.updateRun(run.id, { state: "completed" });
      assert.strictEqual(await store.hasWorkGoing(connection.id, { endedStates }), false);
      const request = await withRequest(store, connection, { state: "retryable" });
      assert.strictEqual(await store.hasWorkGoing(connection.id, { endedStates }), true);
      await store.updateRequest(request.id, { state: "response_received", endedAt: new Date() });
      assert.strictEqual(await store.hasWorkGoing(connection.id, { endedStates }), false);
      // ignoringOperationPrefix: the kit's own link checks don't count.
      await withRequest(store, connection, { operation: "qubesync.check_links:customer", reference: "check-x" });
      assert.strictEqual(await store.hasWorkGoing(connection.id, { endedStates }), true);
      assert.strictEqual(await store.hasWorkGoing(connection.id, { endedStates, ignoringOperationPrefix: "qubesync.check_links:" }), false);
    });

    it("lists a connection's requests of an operation since a time, newest first, at most limit", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const other = await withConnection(store, { ownerId: "2" });
      const op = "qubesync.check_links:invoice";
      const first = await withRequest(store, connection, { operation: op, reference: "c1", state: "error" });
      const second = await withRequest(store, connection, { operation: op, reference: "c2", state: "failed" });
      const third = await withRequest(store, connection, { operation: op, reference: "c3", state: "queued" });
      await withRequest(store, connection, { operation: "find_customer", reference: "c4", state: "failed" });
      await withRequest(store, other, { operation: op, reference: "c5", state: "failed" });
      const ids = async (where) => (await store.recentRequests(where)).map((r) => String(r.id));
      assert.deepStrictEqual(await ids({ connectionId: connection.id, operation: op, limit: 10 }), [third, second, first].map((r) => String(r.id)));
      assert.deepStrictEqual(await ids({ connectionId: connection.id, operation: op, limit: 2 }), [third, second].map((r) => String(r.id)));
      assert.deepStrictEqual(await ids({ connectionId: connection.id, operation: op, limit: 10, since: new Date(Date.now() + 60 * 1000) }), []);
      assert.strictEqual((await store.recentRequests({ connectionId: connection.id, operation: op, limit: 1 }))[0].state, "queued");
    });

    it("deletes a connection with its runs, notifications, requests, deliveries, QuickBooks ids and sync marks, and nothing else", async () => {
      const store = await makeStore();
      const connection = await withConnection(store, { qubeId: "q-1" });
      const other = await withConnection(store, { ownerId: "2" });
      const run = await withRun(store, connection, { state: "completed" });
      const kept = await withRun(store, other, { state: "completed" });
      await store.once(run.id, "d-1", async () => {});
      const request = await withRequest(store, connection);
      const keptRequest = await withRequest(store, other);
      await store.takeRequestDelivery(request.id, "pr-1:response_received", { page: 1, state: "response_received" });
      await store.createQuickbooksRecord({ connectionId: connection.id, qbKind: "customer", list: "name", qbId: "Q1" });
      await store.createQuickbooksRecord({ connectionId: other.id, qbKind: "customer", list: "name", qbId: "Q1" });
      await store.advanceSyncMark(connection.id, "pull_changes", new Date());
      await store.advanceSyncMark(other.id, "pull_changes", new Date());

      await store.transaction((tx) => tx.deleteConnection(String(connection.id)));

      assert.strictEqual(await store.getConnection(connection.id), null);
      assert.strictEqual(await store.getRun(run.id), null);
      assert.strictEqual(await store.getRequest(request.id), null);
      assert.deepStrictEqual(await store.findRequestDeliveries(request.id), []);
      assert.deepStrictEqual(await store.findQuickbooksRecords({ connectionId: connection.id }), []);
      assert.strictEqual(await store.getSyncMark(connection.id, "pull_changes"), null);
      assert.ok(await store.getConnection(other.id));
      assert.ok(await store.getRun(kept.id));
      assert.ok(await store.getRequest(keptRequest.id));
      assert.strictEqual((await store.findQuickbooksRecords({ connectionId: other.id })).length, 1);
      assert.ok(await store.getSyncMark(other.id, "pull_changes"));
      // Its qubeId is free again.
      await withConnection(store, { qubeId: "q-1" });
    });

    it("rolls a delete back with its transaction", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const run = await withRun(store, connection);
      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.deleteConnection(connection.id);
          throw new Error("boom");
        }),
        /boom/
      );
      assert.ok(await store.getConnection(connection.id));
      assert.ok(await store.getRun(run.id));
    });

    it("prunes runs in the given states ended (or, with no endedAt, last updated) before a time, a batch at a time", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const states = ["completed", "failed", "cancelled"];
      const ended = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      const old1 = await withRun(store, connection, { state: "completed", endedAt: ended });
      const old2 = await withRun(store, connection, { state: "cancelled", endedAt: ended });
      await store.once(old1.id, "d-1", async () => {});
      const noEnd = await withRun(store, connection, { state: "failed" }); // updated just now
      const going = await withRun(store, connection, { state: "running", endedAt: ended });
      const recent = await withRun(store, connection, { state: "completed", endedAt: new Date() });
      const before = new Date(Date.now() - 24 * 60 * 60 * 1000);

      assert.strictEqual(await store.pruneRuns({ states, before, limit: 1 }), 1);
      assert.strictEqual(await store.pruneRuns({ states, before, limit: 500 }), 1);
      assert.strictEqual(await store.pruneRuns({ states, before, limit: 500 }), 0);
      assert.strictEqual(await store.getRun(old1.id), null);
      assert.strictEqual(await store.getRun(old2.id), null);
      for (const row of [noEnd, going, recent]) assert.ok(await store.getRun(row.id));
      assert.strictEqual(await store.pruneRuns({ states, before: new Date(Date.now() + 60 * 1000), limit: 500 }), 2);
      assert.strictEqual(await store.getRun(noEnd.id), null);
    });

    it("prunes requests ended before a time, with their deliveries, a batch at a time", async () => {
      const store = await makeStore();
      const connection = await withConnection(store);
      const ended = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      const old1 = await withRequest(store, connection, { state: "response_received", endedAt: ended });
      await withRequest(store, connection, { state: "error", endedAt: ended });
      await store.takeRequestDelivery(old1.id, "pr-1:response_received", { page: 1, state: "response_received" });
      const going = await withRequest(store, connection, { state: "retryable" });
      const recent = await withRequest(store, connection, { state: "response_received", endedAt: new Date() });
      const before = new Date(Date.now() - 24 * 60 * 60 * 1000);

      assert.strictEqual(await store.pruneRequests({ before, limit: 1 }), 1);
      assert.strictEqual(await store.pruneRequests({ before, limit: 500 }), 1);
      assert.strictEqual(await store.getRequest(old1.id), null);
      assert.deepStrictEqual(await store.findRequestDeliveries(old1.id), []);
      assert.ok(await store.getRequest(going.id));
      assert.ok(await store.getRequest(recent.id));
    });
  });

  describe("store: sync status on it", () => {
    const { SyncStatus } = require("./sync-status");

    async function connectionOn(store, fields) {
      const { Connection } = require("./records");
      return new Connection(await withConnection(store, fields), store);
    }

    it("reads the latest run and the newest link on the connection", async () => {
      const store = await makeStore();
      const connection = await connectionOn(store);
      const elsewhere = await connectionOn(store, { ownerId: "2" });
      const invoice = new StoreTestInvoice(7);
      const status = () => SyncStatus.for(connection, invoice, "create_invoice");
      assert.strictEqual((await status()).status, "not_sent");
      const run = await withRun(store, connection, { recordType: "StoreTestInvoice", state: "awaiting_input" });
      await withRun(store, elsewhere, { recordType: "StoreTestInvoice", state: "running" });
      assert.strictEqual((await status()).status, "needs_answer");
      await store.updateRun(run.id, { state: "completed", outcome: "added", endedAt: new Date() });
      await tick();
      await connection.link(invoice, { qbKind: "invoice", qbId: "T1" });
      const linked = await status();
      assert.deepStrictEqual([linked.status, linked.qbId], ["in_quickbooks", "T1"]);
      assert.strictEqual((await SyncStatus.for(elsewhere, invoice, "create_invoice")).status, "sending");
    });

    it("says failed after a link when the latest run failed since", async () => {
      const store = await makeStore();
      const connection = await connectionOn(store);
      const invoice = new StoreTestInvoice(7);
      await connection.link(invoice, { qbKind: "invoice", qbId: "T1" });
      await tick();
      await withRun(store, connection, { recordType: "StoreTestInvoice", state: "failed", endedAt: new Date(), error: "Refused" });
      const status = await SyncStatus.for(connection, invoice, "create_invoice");
      assert.deepStrictEqual([status.status, status.qbId, status.error, status.retry], ["failed", "T1", "Refused", false]);
    });

    // Only with options.query: a store without SQL (memoryStore) has no database to ask.
    const sqlIt = options && options.query ? it : () => {};
    sqlIt("has SQL conditions for list pages, one EXISTS each, on the store's database", async () => {
      const dialect = options.dialect || "postgres";
      const store = await makeStore();
      const query = (sql) => options.query(store, sql);
      await query("CREATE TABLE IF NOT EXISTS qube_store_test_invoices (id integer PRIMARY KEY)");
      await query("DELETE FROM qube_store_test_invoices");
      await query("INSERT INTO qube_store_test_invoices (id) VALUES (1), (2), (3), (4)");
      const connection = await connectionOn(store);
      const elsewhere = await connectionOn(store, { ownerId: "2" });
      await connection.link(new StoreTestInvoice(1), { qbKind: "invoice", qbId: "T1" });
      await elsewhere.link(new StoreTestInvoice(2), { qbKind: "invoice", qbId: "T2" });
      const run = (id, state, on = connection) => withRun(store, on, { recordType: "StoreTestInvoice", recordId: String(id), state });
      await run(2, "awaiting_input");
      await run(3, "running");
      await run(4, "starting");
      await run(4, "completed");
      await run(1, "awaiting_input", elsewhere);
      const scope = { recordType: "StoreTestInvoice", dialect, operation: "create_invoice" };
      const ids = async (condition) =>
        (await query(`SELECT id FROM qube_store_test_invoices WHERE ${condition} ORDER BY id`)).map((row) => Number(row.id));
      try {
        assert.deepStrictEqual(await ids(connection.inQuickbooksSql("qube_store_test_invoices", scope)), [1]);
        assert.deepStrictEqual(await ids(connection.notInQuickbooksSql("qube_store_test_invoices", scope)), [2, 3, 4]);
        assert.deepStrictEqual(await ids(connection.needingAnswerSql("qube_store_test_invoices", scope)), [2]);
        assert.deepStrictEqual(await ids(connection.sendingSql("qube_store_test_invoices", scope)), [3, 4]);
        assert.deepStrictEqual(await ids(elsewhere.needingAnswerSql("qube_store_test_invoices", scope)), [1]);
      } finally {
        await query("DROP TABLE qube_store_test_invoices");
      }
    });
  });

  describe("store: the kit's link rules on it", () => {
    async function connectionOn(store, fields) {
      const { Connection } = require("./records");
      return new Connection(await withConnection(store, fields), store);
    }

    it("links a record by kind, and reads it back both ways", async () => {
      const store = await makeStore();
      const connection = await connectionOn(store);
      const customer = new StoreTestCustomer(1);
      await connection.link(customer, { qbKind: "customer", qbId: "80000001-1", editSequence: "171", name: "Riverbend" });
      assert.strictEqual(await connection.qbIdFor(customer, { qbKind: "customer" }), "80000001-1");
      const row = await connection.quickbooksRecord("80000001-1", { qbKind: "customer" });
      assert.deepStrictEqual([row.qbKind, row.list, row.editSequence, row.name, row.recordType, row.recordId], ["customer", "name", "171", "Riverbend", "StoreTestCustomer", "1"]);
    });

    it("replaces a record's id for a kind, moves an id between records, and keeps connections apart", async () => {
      const store = await makeStore();
      const connection = await connectionOn(store);
      const second = await connectionOn(store, { ownerId: "2" });
      const a = new StoreTestCustomer(1);
      const b = new StoreTestCustomer(2);
      await connection.link(a, { qbKind: "customer", qbId: "Q1" });
      await connection.link(a, { qbKind: "customer", qbId: "Q2" });
      assert.strictEqual(await connection.qbIdFor(a, { qbKind: "customer" }), "Q2");
      await connection.link(b, { qbKind: "customer", qbId: "Q2" });
      assert.strictEqual(await connection.qbIdFor(a, { qbKind: "customer" }), null);
      assert.strictEqual(await connection.qbIdFor(b, { qbKind: "customer" }), "Q2");
      await second.link(a, { qbKind: "customer", qbId: "Q2" });
      assert.strictEqual(await second.qbIdFor(a, { qbKind: "customer" }), "Q2");
      assert.strictEqual((await store.findQuickbooksRecords({ connectionId: connection.id })).length, 1);
    });

    it("falls back within the item family, never the name family, and changes an item's kind", async () => {
      const store = await makeStore();
      const connection = await connectionOn(store);
      const item = new StoreTestItem(5);
      const contact = new StoreTestCustomer(1);
      await connection.link(item, { qbKind: "item_service", qbId: "I1" });
      assert.strictEqual(await connection.qbIdFor(item, { qbKind: "item" }), "I1");
      assert.strictEqual(await connection.qbIdFor(item, { qbKind: "item_non_inventory" }), "I1");
      await connection.link(item, { qbKind: "item_non_inventory", qbId: "I1" });
      assert.strictEqual((await connection.quickbooksRecord("I1")).qbKind, "item_non_inventory");
      await connection.link(contact, { qbKind: "customer", qbId: "N1" });
      assert.strictEqual(await connection.qbIdFor(contact, { qbKind: "vendor" }), null);
      await connection.link(contact, { qbKind: "account", qbId: "N1" });
      await assert.rejects(connection.quickbooksRecord("N1"), /more than one kind \(account, customer\)/);
    });
  });
}

module.exports = storeTests;
module.exports.storeTests = storeTests;
