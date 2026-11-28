"use strict";

// A record's last run or plain request, made before its connection last switched company file
// (companyFileChangedAt) and not ended here: settled with QuBe Sync before the record is sent
// again, so the old file's ids and input never go out twice (qube_rails 0.3.1's OldFileWork).
// README, "Work from the old file", and its rules list.
//
// Known at QuBe Sync (a qube id, or found by its reference): cancelled there (a request
// discarded) and ended here once QuBe Sync says it failed or was cancelled. One QuBe Sync ran to
// the end waits for its own webhook (its links come in stale, for LinkCheck). Never known: ended
// here once UNCONFIRMED_AFTER_MS has passed since its last send. Otherwise OldFileWorkPending.
// Called outside the connection's lock: it calls QuBe Sync.

const { APIError } = require("../client");
const { parse } = require("../index");
const { client, isNoAnswer } = require("./client");
const { OldFileWorkPending } = require("./errors");
const { t } = require("./messages");
const { Run, QueuedRequest, Connection, blank, toDate } = require("./records");
const { settings } = require("./settings");

const REASON = "The connection was switched to another company file.";
const RUN_ENDED = Object.freeze(["completed", "failed", "cancelled"]);
const REQUEST_ENDED = Object.freeze(["response_received", "error", "timed_out", "discarded"]);
const REQUEST_WAITING = Object.freeze(["waiting", "retryable"]);

function linkCheck() {
  return require("./link-check").LinkCheck;
}

const OldFileWork = {
  // A start or queue QuBe Sync never acknowledged can't still land this long after its last send
  // (the client gives up after 60 seconds).
  UNCONFIRMED_AFTER_MS: 5 * 60 * 1000,
  // How long a request QuickBooks answered (or a run QuBe Sync completed) waits for its webhook
  // before it's ended here without it (QuBe Sync retries for about 8 hours).
  DELIVERY_WINDOW_MS: 24 * 60 * 60 * 1000,
  REASON,

  /** A run (kind "run") or request ("request") made before the connection's last company file change, and not ended here. */
  old(row, connection, kind) {
    if (!row || !connection) return false;
    const ended = kind === "request" ? !blank(row.endedAt) : Run.ENDED_STATES.includes(row.state);
    return !ended && connection.beforeCompanyFileChange(row);
  },

  /** Ends run here once QuBe Sync confirms it's over, or throws OldFileWorkPending. */
  async settleRun(row, connection) {
    if (!row || !OldFileWork.old(row, connection, "run")) return;
    const run = row instanceof Run ? row : new Run(row, connection.store, connection);
    if (run.state === "realtime_required") return endRun(run, connection, "cancelled"); // QuBe Sync stored nothing

    try {
      let remote = blank(run.qubeRunId) ? await findByReference(run, connection) : null;
      if (blank(run.qubeRunId) && !remote) {
        if (lastSent(run) < now() - OldFileWork.UNCONFIRMED_AFTER_MS) return endRun(run, connection, "cancelled");
        pending(run, "its start may still reach QuBe Sync");
      }
      remote = !blank(run.cancelUrl) ? await cancelRun(run, connection, run.cancelUrl) : remote || (await readRun(run, connection));
      if (remote && !RUN_ENDED.includes(remote.state) && blank(run.cancelUrl)) {
        const url = isObject(remote.links) ? remote.links.cancel : null;
        if (!blank(url)) remote = await cancelRun(run, connection, url);
      }
      if (!remote) return endRun(run, connection, "cancelled"); // QuBe Sync no longer has it
      if (remote.state === "completed") return await awaitEnding(run, connection, remote);
      if (RUN_ENDED.includes(remote.state)) return endRun(run, connection, remote.state);
      pending(run, "QuBe Sync hasn't ended it yet");
    } catch (err) {
      if (err instanceof APIError || isNoAnswer(err)) pending(run, `QuBe Sync didn't answer (${err.name})`);
      throw err;
    }
  },

  /** Ends the request here once QuBe Sync confirms it's over (or discards it), or throws OldFileWorkPending. */
  async settleRequest(row, connection) {
    if (!row || !OldFileWork.old(row, connection, "request")) return;
    const queued = row instanceof QueuedRequest ? row : new QueuedRequest(row, connection.store, connection);
    // An old file's link check: its answer settles nothing anyway, so the new file's goes at once.
    if (String(queued.operation).startsWith(linkCheck().SLUG_PREFIX)) return endRow(queued, connection, "failed", null);

    if (blank(queued.qubeId)) {
      if (lastSent(queued) < now() - OldFileWork.UNCONFIRMED_AFTER_MS) return endRow(queued, connection, "failed", null);
      pending(queued, "its queue may still reach QuBe Sync");
    }
    try {
      let remote = await requestAtQube(queued, connection);
      if (remote && REQUEST_WAITING.includes(remote.state)) {
        await client().discardRequest(connection.qubeId, queued.qubeId);
        remote = await requestAtQube(queued, connection);
      }
      if (!remote) return endRow(queued, connection, "failed", null); // QuBe Sync no longer has it
      if (remote.state === "response_received" && lastSent(queued) > now() - OldFileWork.DELIVERY_WINDOW_MS) {
        pending(queued, "QuickBooks answered it; its webhook brings the answer");
      }
      if (REQUEST_ENDED.includes(remote.state)) return endRow(queued, connection, remote.state, remote.error || null);
      pending(queued, `QuickBooks has it (${remote.state})`);
    } catch (err) {
      if (err instanceof APIError || isNoAnswer(err)) pending(queued, `QuBe Sync didn't answer (${err.name})`);
      throw err;
    }
  },

  // After an old file's event wrote links stale: checked at once when the connection is connected.
  async checkHeldLinks(connection) {
    let fresh = connection;
    try {
      fresh = (await Connection.get(connection.id, connection.store)) || connection;
      if (fresh.connected() && (await fresh.hasStaleLinks())) await linkCheck().start(fresh);
    } catch (err) {
      if (!(err instanceof APIError || err instanceof OldFileWorkPending || isNoAnswer(err))) throw err;
      console.warn(`QuBe Sync: connection ${fresh.id}: couldn't check the links an old run wrote (${err.name})`);
    }
  },

  /** The later of a row's createdAt and updatedAt, which each start, queue and retry stamps. */
  lastSent,

  pending,
};

function now() {
  return Date.now();
}

function lastSent(row) {
  return Math.max(...[row.createdAt, row.updatedAt].map((v) => (toDate(v) ? toDate(v).getTime() : 0)));
}

// A run QuBe Sync completed: its ending webhook is asked for again, and the record waits for it,
// since the run may have added it to the file the connection opens now. After DELIVERY_WINDOW_MS
// from its last send, the run QuBe Sync returns stands in for the ending.
async function awaitEnding(run, connection, remote) {
  if (lastSent(run) < now() - OldFileWork.DELIVERY_WINDOW_MS) return applyEnding(run, connection, remote);
  try {
    await client().redeliverRun(connection.qubeId, run.qubeRunId);
  } catch (err) {
    if (!(err instanceof APIError && [409, 429].includes(err.status))) throw err;
  }
  return pending(run, "QuBe Sync completed it; waiting for its ending");
}

// The run as QuBe Sync returns it, applied as its completed webhook would be (links stale, by the
// operation's own handler), or the run just ended here when that can't be done.
async function applyEnding(run, connection, remote) {
  const OperationClass = settings().operationClass(run.operation);
  const record = OperationClass ? await OperationClass.recordFor(run) : null;
  if (!record || remote.reference !== run.reference) {
    console.warn(`QuBe Sync: run ${run.id}'s ending never came; ended here as completed, no links`);
    return endRun(run, connection, "completed");
  }
  const body = { event: "workflow_run.completed", run_id: remote.id, run_state: "completed", connection_id: connection.qubeId };
  for (const key of ["reference", "workflow", "revision", "outcome", "headline", "output", "summary", "error"]) if (key in remote) body[key] = remote[key];
  console.warn(`QuBe Sync: run ${run.id}'s ending never came; applying the run QuBe Sync returns`);
  await new OperationClass(record, run).handle(parse(JSON.stringify(body)));
  return endRun(run, connection, "completed"); // in case its revision was applied already
}

async function findByReference(run, connection) {
  const listed = await client().listRuns(connection.qubeId, { reference: run.reference });
  const found = (Array.isArray(listed) ? listed : []).find((made) => isObject(made) && made.reference === run.reference);
  if (!found) return null;
  const links = isObject(found.links) ? found.links : {};
  // Its own updatedAt: finding it isn't a send, so the one-day window keeps counting from the last one.
  await run.update({ qubeRunId: found.id === undefined ? null : String(found.id), runUrl: links.self || null, cancelUrl: links.cancel || null, updatedAt: toDate(run.updatedAt) || new Date() });
  return found;
}

// null when QuBe Sync no longer has it.
async function readRun(run, connection) {
  try {
    return await client().getRun(connection.qubeId, run.qubeRunId);
  } catch (err) {
    if (err instanceof APIError && err.status === 404) return null;
    throw err;
  }
}

// Its answer once cancelled; one already over (409) or gone (404) is read again.
async function cancelRun(run, connection, url) {
  try {
    return await client().cancelRun(url, { reason: REASON });
  } catch (err) {
    if (!(err instanceof APIError && [404, 409].includes(err.status))) throw err;
    return readRun(run, connection);
  }
}

async function requestAtQube(row, connection) {
  try {
    return await client().getRequest(connection.qubeId, row.qubeId);
  } catch (err) {
    if (err instanceof APIError && err.status === 404) return null;
    throw err;
  }
}

// Under its lock, and only if nothing ended it meanwhile. The revision stays, so its webhooks still
// apply (with links held).
async function endRun(run, connection, state) {
  const ending = RUN_ENDED.includes(state) ? state : "cancelled";
  await connection.store.withRunLock(run.id, async (tx, row) => {
    if (!row || Run.ENDED_STATES.includes(row.state)) return;
    const reason = ending === "cancelled" ? t("status.company_file_changed") : row.cancelReason;
    const at = new Date();
    Object.assign(run, await tx.updateRun(run.id, { state: ending, endedAt: at, updatedAt: at, cancelUrl: null, question: null, links: null, cancelReason: reason }));
    console.warn(`QuBe Sync: run ${run.id}, from before its connection's company file changed, ended as ${ending}`);
  });
  return null;
}

async function endRow(row, connection, state, error) {
  await connection.store.withRequestLock(row.id, async (tx, locked) => {
    if (!locked || !blank(locked.endedAt)) return;
    const at = new Date();
    Object.assign(row, await tx.updateRequest(row.id, { state, endedAt: at, updatedAt: at, error: error || { error_type: "company_file_changed" } }));
    console.warn(`QuBe Sync: request ${row.id}, from before its connection's company file changed, ended as ${state}`);
  });
  return null;
}

function pending(row, why) {
  const what = row instanceof Run || (row && "qubeRunId" in row && !("pagesAnswered" in row)) ? "run" : "request";
  throw new OldFileWorkPending(`QuBe Sync: ${what} ${row.id} is from before its connection's company file changed and isn't over yet: ${why}; try again shortly`);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

module.exports = { OldFileWork };
