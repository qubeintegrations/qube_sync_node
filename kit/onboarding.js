"use strict";

// Connects a customer's QuickBooks Desktop. QuBe Sync hosts the setup and walks them through the
// Web Connector, on the computer where QuickBooks is installed, and tells the connection how it
// went by webhook (ConnectionEvents, then your connectionEvents class): connection.connected, or
// connection.setup_cancelled.
//
// An account can have any number of connections (a company file each), so each is its own row
// (Connection), owned by the signed-in account (the currentAccount setting). Both routes go
// behind your sign-in.

const { APIError } = require("../client");
const { client, quickClient, isNoAnswer } = require("./client");
const { Connection, Run, blank, recordKey } = require("./records");
const { settings } = require("./settings");
const { t } = require("./messages");

// The statuses of a connection that has never connected.
const NEVER_CONNECTED = Object.freeze(["pending", "setup_cancelled"]);
// The types Connect makes.
const CONNECT_TYPES = Object.freeze(["realtime", "standard"]);

/**
 * POST quickbooks/connections, from a "Connect QuickBooks Desktop" button, with an optional name.
 * Best clicked on the computer where QuickBooks is installed. It sends the account's newest
 * connection that has never connected (pending, or its setup cancelled) back through setup, so
 * clicking Connect again doesn't pile up connections; it makes a new one when the account has
 * none, or with another: true (new=1, from a "Connect another company file" button). A new row is
 * written first, so the connection's webhook URL names it; if QuBe Sync doesn't answer, the row is
 * left without a qubeId and the next click picks it up. Until connection.connected comes, show it
 * as waiting for QuickBooks: the setup doesn't come back here.
 *
 * Resolves to { status: 303, location } (the setup page), or { status: 401 } when currentAccount
 * finds no signed-in account.
 *
 * simulated: true (simulated=1), outside production (NODE_ENV), connects a simulated company file
 * on a new row instead, connected as it's made, and resolves to { status: 303 }: back to the page.
 * In production it's { status: 404 }.
 */
async function connectQuickbooks({ request, name, another = false, simulated = false, type } = {}) {
  const account = await signedInAccount(request, "a connect");
  if (!account) return { status: 401 };
  if (simulated) return connectSimulated(account, name);

  const wanted = blank(type) ? settings().connectionType : String(type);
  if (!CONNECT_TYPES.includes(wanted)) return { status: 422 };

  if (!another) {
    // Newest first, as the store lists them.
    const owned = await Connection.ownedBy(account);
    const neverConnected = owned.filter((connection) => NEVER_CONNECTED.includes(connection.status));
    const waiting = neverConnected.find((connection) => connection.connectionType === wanted) || (await untypedNeverConnected(neverConnected, wanted));
    if (waiting) return sendToSetup(waiting);
  }

  const made = await Connection.create(account, { name: connectionName(name), connectionType: wanted });
  return sendToSetup(made, { fresh: true });
}

/**
 * POST quickbooks/connections/:id/onboarding: sends one of the signed-in account's connections
 * back through setup (a new company file, a Web Connector set up again), with its webhook URL
 * brought up to date. Resolves to { status: 303, location }, { status: 401 } with no signed-in
 * account, or { status: 404 } for a connection that isn't there or is another account's.
 */
async function resendOnboarding({ request, id } = {}) {
  const account = await signedInAccount(request, "an onboarding");
  if (!account) return { status: 401 };

  const connection = await Connection.get(String(id));
  if (!connection || !isOwnedBy(connection, account)) return { status: 404 };

  return sendToSetup(connection);
}

/**
 * POST quickbooks/connections/:id/company_file: sends the customer to switch one of the signed-in
 * account's connections to another company file (its links.company_file, renewed as onboarding's
 * is). QuBe Sync then sends connection.company_file_changed. Resolves to { status: 303, location },
 * { status: 401 }, or { status: 404 } for a simulated connection, one QuBe Sync never answered, or
 * another account's.
 */
async function switchCompanyFile({ request, id } = {}) {
  const account = await signedInAccount(request, "a company file switch");
  if (!account) return { status: 401 };

  const connection = await Connection.get(String(id));
  if (!connection || !isOwnedBy(connection, account) || blank(connection.qubeId) || connection.simulated()) return { status: 404 };

  return sendToSetup(connection, { link: "company_file" });
}

/**
 * POST quickbooks/connections/:id/links/:linkId/confirm and /reject, from renderReviewLinks: one of
 * the signed-in account's connections' links under review is the same record (confirmLink) or not
 * (rejectLink), then back to the page. One settled already (a second click, another tab) goes back
 * as it is. Resolves to { status: 303 }, { status: 401 }, or { status: 404 } for another account's
 * connection or a link not on it.
 */
async function settleLink({ request, id, linkId, how } = {}) {
  if (how !== "confirm" && how !== "reject") throw new TypeError(`QuBe Sync: a link is confirmed or rejected, not ${JSON.stringify(how)}`);
  const account = await signedInAccount(request, `a link ${how}`);
  if (!account) return { status: 401 };

  const connection = await Connection.get(String(id));
  if (!connection || !isOwnedBy(connection, account) || blank(linkId)) return { status: 404 };
  const [link] = await connection.store.findQuickbooksRecords({ connectionId: connection.id, id: String(linkId) }, { limit: 1 });
  if (!link || String(link.id) !== String(linkId) || String(link.connectionId) !== String(connection.id)) return { status: 404 };

  if (link.reviewSince !== null && link.reviewSince !== undefined) {
    try {
      await (how === "confirm" ? connection.confirmLink(link) : connection.rejectLink(link));
    } catch (err) {
      if (!(err && err.code === "not_under_review")) throw err; // settled meanwhile (a second click)
    }
  }
  return { status: 303 };
}

// What the page says when it can't, as message keys (kit/messages.js); the results carry the words.
const RUNS_GOING = "errors.still_syncing";
const DISCONNECT_NO_ANSWER = "errors.disconnect_unreachable";

/**
 * DELETE quickbooks/connections/:id: disconnects one of the signed-in account's connections.
 * QuBe Sync deletes its connection (already gone counts), then connection.disconnect() deletes the
 * row with its runs, requests, QuickBooks ids and sync marks. Resolves to { status: 303 } (back to
 * the page), { status: 303, error } (RUNS_GOING while a run or request hasn't ended;
 * DISCONNECT_NO_ANSWER), { status: 401 }, or { status: 404 } for another account's connection.
 */
async function disconnectQuickbooks({ request, id } = {}) {
  const account = await signedInAccount(request, "a disconnect");
  if (!account) return { status: 401 };

  const connection = await Connection.get(String(id));
  if (!connection || !isOwnedBy(connection, account)) return { status: 404 };
  // A start refused as realtime_required isn't syncing: it waits for an upgrade that may never come.
  // Nor is the kit's own link check: it goes with the connection.
  const endedStates = [...Run.ENDED_STATES, "realtime_required"];
  const going = await connection.store.hasWorkGoing(connection.id, { endedStates, ignoringOperationPrefix: require("./link-check").LinkCheck.SLUG_PREFIX });
  if (going) return { status: 303, error: t(RUNS_GOING) };

  try {
    await deleteOnQube(connection);
  } catch (err) {
    if (isNoAnswer(err)) return { status: 303, error: t(DISCONNECT_NO_ANSWER) };
    throw err;
  }
  await connection.disconnect();
  return { status: 303 };
}

// Already gone there (404) is gone.
async function deleteOnQube(connection) {
  if (blank(connection.qubeId)) return;
  try {
    await client().deleteConnection(connection.qubeId);
  } catch (err) {
    if (!(err instanceof APIError && err.status === 404)) throw err;
  }
}

// How many never-connected rows of another type Connect asks QuBe Sync about.
const UNTYPED_LOOKUPS = 3;

// A never-connected row no event has typed (revision null) whose type QuBe Sync says is type: a row
// from before the type was kept, which the upgrade labelled realtime. Each lookup is short (the
// quick client), the first that gets no answer ends them, and one checked isn't asked again
// (refreshType's remember writes revision 0).
async function untypedNeverConnected(rows, type) {
  const candidates = rows.filter((row) => (row.revision === null || row.revision === undefined) && row.connectionType !== type && row.connectionType !== "simulated" && !blank(row.qubeId));
  for (const row of candidates.slice(0, UNTYPED_LOOKUPS)) {
    try {
      if ((await row.refreshType({ using: quickClient(), remember: true })) === type) return row;
    } catch (err) {
      if (!(err instanceof APIError) && !isNoAnswer(err)) throw err;
      console.warn(`QuBe Sync: couldn't read connection ${row.id}'s type (${err.name}); not reusing it`);
      if (!(err instanceof APIError)) return null; // no more waiting on QuBe Sync for this click
    }
  }
  return null;
}

// Never in production: a customer's user can't connect a fake company file.
async function connectSimulated(account, name) {
  if (process.env.NODE_ENV === "production") return { status: 404 };

  const connection = await Connection.create(account, { name: connectionName(name), connectionType: "simulated" });
  const made = await client().createConnection({ webhookUrl: connection.webhookUrl(), name: connection.name || undefined, type: "simulated" });
  await connection.update({ qubeId: String(made.id) });
  return { status: 303 };
}

async function signedInAccount(request, what) {
  const account = await settings().currentAccount(request);
  if (account === null || account === undefined) {
    console.warn(`QuBe Sync: refused ${what}: currentAccount found no signed-in account (is the route behind your sign-in?)`);
    return null;
  }
  return account;
}

// The connection is the account's: the same type and id the row keeps.
function isOwnedBy(connection, account) {
  const [type, id] = recordKey(account);
  return connection.ownerType === type && String(connection.ownerId) === id;
}

function connectionName(name) {
  const text = typeof name === "string" ? name.trim() : "";
  return text === "" ? null : text.slice(0, 255);
}

// fresh: a row this request wrote, which no earlier create can have been made for. link: the
// connection's link to send them to, else its onboarding.
async function sendToSetup(connection, { fresh = false, link = "onboarding" } = {}) {
  // An earlier create that landed before its id was saved: that connection, not a second one.
  if (!fresh && blank(connection.qubeId)) await connection.adoptQubeConnection();
  let made;
  if (!blank(connection.qubeId)) {
    await client().updateConnection(connection.qubeId, { webhookUrl: connection.webhookUrl() });
    made = await client().regenerateOnboarding(connection.qubeId);
  } else {
    made = await client().createConnection({
      webhookUrl: connection.webhookUrl(),
      name: connection.name || undefined,
      type: connection.connectionType || settings().connectionType,
    });
    await connection.update({ qubeId: String(made.id) });
  }

  // 303, so the browser follows the POST with a GET.
  const links = made && made.links ? made.links : {};
  return { status: 303, location: links[link] || links.onboarding };
}

module.exports = { connectQuickbooks, resendOnboarding, switchCompanyFile, settleLink, disconnectQuickbooks, RUNS_GOING, DISCONNECT_NO_ANSWER };
