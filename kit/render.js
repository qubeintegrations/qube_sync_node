"use strict";

// renderRunStatus(status, options) and renderQuestion(run, options): a record's sync status and
// its latest run's question, as HTML for the record's page, made of pieces (kit/pieces.js) from
// view-models (kit/views.js). renderAssets writes the behaviour script's and stylesheet's tags.
// README, "Run status and questions" and "Styling".

const path = require("path");

const { SyncStatus } = require("./sync-status");
const { QuestionView, RunStatusView, routes } = require("./views");
const { renderer, escapeHtml } = require("./pieces");

const QUESTION_SCRIPT_PATH = path.join(__dirname, "assets", "question.js");
const STYLESHEET_PATH = path.join(__dirname, "assets", "qubesync.css");
// Where the questions router serves them, under its mount.
const ASSET_ROUTES = Object.freeze({ script: "/qube/assets/question.js", stylesheet: "/qube/assets/qubesync.css" });

function renderQuestion(runOrStatus, options) {
  const opts = options || {};
  const { render, ctx } = renderer(opts);
  const run = runOf(runOrStatus);
  const question = QuestionView.fromRun(run, { urls: routes(opts.mount), error: opts.error || null, refusal: opts.refusal || null, messages: ctx.messages });
  return question ? render("question", question) : render("error", opts.error || null);
}

function renderRunStatus(statusOrRun, options) {
  const opts = options || {};
  const now = opts.now || new Date();
  const { render, ctx } = renderer(opts);
  const sync = syncOf(statusOrRun, now);
  const view = RunStatusView.fromSync(sync, { urls: routes(opts.mount), error: opts.error || null, connection: opts.connection || null, now, messages: ctx.messages });
  return render("run_status/status", view);
}

/**
 * A connection's actions, for the page that shows its QuickBooks status: "Set up QuickBooks again"
 * (a moved computer, a removed Web Connector, or a setup to finish after "Use a different company
 * file" or a cancel) once QuBe Sync has made it, and, while it's set up and not simulated, "Use a
 * different company file", each a form posting to the connect router (mounted at mount). Nothing
 * for a row QuBe Sync never made: offer Connect then. The words are the messages'
 * connection.set_up_again and connection.use_different_company_file.
 */
function renderManageConnection(connection, options) {
  const opts = options || {};
  if (!connection || typeof connection.setUpAgain !== "function" || !connection.setUpAgain()) return "";
  const { ctx } = renderer(opts);
  const base = `${String(opts.mount || "").replace(/\/+$/, "")}/quickbooks/connections/${encodeURIComponent(String(connection.id))}`;
  const button = (name, url, key) =>
    [
      `<form class="${name}-form" method="post" action="${ctx.escape(url)}" data-turbo="false">`,
      ctx.csrf,
      `<button type="submit" class="${ctx.escape(ctx.classes("button_secondary", name))}">${ctx.escape(ctx.t(key))}</button>`,
      `</form>`,
    ]
      .filter(Boolean)
      .join("\n");
  const html = [`<div class="qube-manage-connection" id="qube-manage-connection-${ctx.escape(connection.id)}">`];
  html.push(button("qube-set-up-again", `${base}/onboarding`, "connection.set_up_again"));
  if (connection.companyFileSwitchable()) html.push(button("qube-use-different-company-file", `${base}/company_file`, "connection.use_different_company_file"));
  html.push(`</div>`);
  return html.join("\n");
}

// At most this many show in renderReviewLinks, oldest first.
const REVIEW_LINKS_SHOWN = 100;

/**
 * A connection's links the new company file has under another name, after "Use a different
 * company file", for the customer to settle: each its record, the name it was kept with and
 * QuickBooks' name now, with "Same record" (confirmLink) and "Not the same" (rejectLink), posting to
 * the connect router (mounted at mount). Resolves to "" when none is under review. label: (record)
 * → its words, else its type (the recordType setting's). The words are the messages'
 * connection.review_links.*.
 */
async function renderReviewLinks(connection, options) {
  const opts = options || {};
  if (!connection || typeof connection.reviewLinks !== "function") return "";
  const links = await connection.reviewLinks({}, { limit: REVIEW_LINKS_SHOWN });
  if (links.length === 0) return "";
  const { ctx } = renderer(opts);
  const { settings } = require("./settings");
  const base = `${String(opts.mount || "").replace(/\/+$/, "")}/quickbooks/connections/${encodeURIComponent(String(connection.id))}/links`;
  const button = (name, url, key) =>
    [`<form class="${name}-form" method="post" action="${ctx.escape(url)}">`, ctx.csrf, `<button type="submit" class="${ctx.escape(ctx.classes("button_secondary", name))}">${ctx.escape(ctx.t(key))}</button>`, `</form>`]
      .filter(Boolean)
      .join("\n");
  const html = [`<section class="qube-review-links" id="qube-review-links-${ctx.escape(connection.id)}">`, `<p class="qube-review-links-intro">${ctx.escape(ctx.t("connection.review_links.intro"))}</p>`, `<ul class="qube-review-links-list">`];
  for (const link of links) {
    const found = link.recordType ? await settings().findRecord(link.recordType, link.recordId) : null;
    const record = found === undefined ? null : found;
    const words = typeof opts.label === "function" && record ? opts.label(record) : link.recordType || humanize(link.qbKind);
    const text = ctx.t("connection.review_links.renamed", { record: words, old_name: link.name || "", new_name: link.reviewName || "" });
    const at = `${base}/${encodeURIComponent(String(link.id))}`;
    html.push(
      `<li class="qube-review-link" id="qube-review-link-${ctx.escape(link.id)}">`,
      `<span class="qube-review-link-text">${ctx.escape(text)}</span>`,
      button("qube-confirm-link", `${at}/confirm`, "connection.review_links.same"),
      button("qube-reject-link", `${at}/reject`, "connection.review_links.not_same"),
      `</li>`
    );
  }
  html.push(`</ul>`, `</section>`);
  return html.join("\n");
}

function humanize(word) {
  const text = String(word === null || word === undefined ? "" : word).replace(/_/g, " ");
  return text === "" ? text : text[0].toUpperCase() + text.slice(1);
}

/**
 * The behaviour script's tag (deferred, with your CSP nonce when you pass one) and, with
 * stylesheet: true, the opt-in stylesheet's, for your layout's <head>. mount is where the
 * questions router (which serves them) is mounted.
 */
function renderAssets({ mount = "", stylesheet = false, nonce = null } = {}) {
  const base = String(mount || "").replace(/\/+$/, "");
  const tags = [];
  if (stylesheet) tags.push(`<link rel="stylesheet" href="${escapeHtml(base + ASSET_ROUTES.stylesheet)}">`);
  const nonceAt = nonce ? ` nonce="${escapeHtml(nonce)}"` : "";
  tags.push(`<script src="${escapeHtml(base + ASSET_ROUTES.script)}" defer${nonceAt}></script>`);
  return tags.join("\n");
}

// A SyncStatus as given, or a bare Run's (no link looked up).
function syncOf(statusOrRun, now) {
  if (statusOrRun instanceof SyncStatus) return statusOrRun;
  return SyncStatus.fromRun(isRun(statusOrRun) ? statusOrRun : null, { now });
}

function runOf(runOrStatus) {
  if (runOrStatus instanceof SyncStatus) return runOrStatus.run;
  return isRun(runOrStatus) ? runOrStatus : null;
}

function isRun(value) {
  return Boolean(value) && typeof value.summaryText === "function" && typeof value.openQuestion === "function";
}

module.exports = { renderQuestion, renderRunStatus, renderManageConnection, renderReviewLinks, REVIEW_LINKS_SHOWN, renderAssets, escapeHtml, QUESTION_SCRIPT_PATH, STYLESHEET_PATH, ASSET_ROUTES };
