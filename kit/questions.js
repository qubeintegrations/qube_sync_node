"use strict";

// Your user's answers to the questions a run asks, from renderQuestion's forms on the record's
// page, a record field's search, and renderRunStatus's buttons:
//   POST <mount>/qube/questions/runs/<run id>         a choice, with its fields
//   GET  <mount>/qube/questions/runs/<run id>/search  a record field's matches, as JSON
//   POST <mount>/qube/runs/<run id>/retry_start       a start QuBe Sync never confirmed, again
//   POST <mount>/qube/runs/<run id>/redeliver         a stuck run's latest event, sent again
// What can't go through goes back to the page with { status: 303, error }: the adapter keeps
// the message for the page to show once (renderRunStatus's error option).
// Each finds the run, its operation (the operations setting) and its record, as the webhooks do,
// and asks authorizeQuestion(request, record, run) before anything is sent: by default, whether
// the signed-in account owns the run's connection. The calls to QuBe Sync are made here, with the
// API key, so the browser only ever talks to your app.

const { APIError } = require("../client");
const { client, isNoAnswer } = require("./client");
const { Run } = require("./records");
const { RealtimeRequired, NotReady } = require("./errors");

function operationModule() {
  return require("./operation");
}
const { settings } = require("./settings");
const { t } = require("./messages");
const { FieldView } = require("./views");

// What the page says when it can't, as message keys (kit/messages.js); the results carry the words.
const QUESTION_CHANGED = "errors.question_changed";
// ... and when QuBe Sync says the question was answered or asked again since.
const MOVED_ON = "errors.question_moved_on";
// A refused answer's fields kept for the page to fill again: these types, this many characters.
const KEPT_TYPES = Object.freeze(["text", "number", "boolean", "select"]);
const KEPT_CHARACTERS = 1000;
const NOT_STARTING = "errors.not_starting";
const NOT_QUIET = "errors.not_quiet";
const REDELIVERY_REFUSED = Object.freeze({ 409: "errors.no_update_yet", 429: "errors.checked_just_now" });
const NO_ANSWER = "errors.unreachable";
const SEARCH_LIMITS = Object.freeze({ minQuery: 2, maxQuery: 100, maxField: 100, maxRow: 200 });

// The run a request names, with its operation and its record, once authorizeQuestion says true,
// as { found: { run, operation, record } }; else { status }. Only true lets it through: a truthy
// record, or a forgotten return, doesn't. A refusal answers as a run that doesn't exist does
// (404), so a user can't tell another customer's run is there. The run's id comes from the URL,
// so this is what keeps one customer's users off another's runs.
//
// The default policy reads currentAccount: unset, it throws NotConfigured, naming the config
// file, as any setting does at its first use.
async function authorizedRun(runId, request, action) {
  const run = await Run.get(String(runId));
  const OperationClass = run ? settings().operationClass(run.operation) : null;
  const record = OperationClass ? await OperationClass.recordFor(run) : null;
  if (record === null) return { status: 404 };

  const allowed = await settings().authorizeQuestion(request, record, run);
  if (allowed !== true) {
    console.warn(`QuBe Sync: refused ${action} for run ${run.id}: authorizeQuestion said no`);
    return { status: 404 };
  }

  return { found: { run, operation: new OperationClass(record, run), record } };
}

/**
 * Posts your user's choice, with its fields, to the question's links.decisions. Resolves to
 * { status: 303 } (back to the page), { status: 303, error } when it can't go through (the
 * question changed: QUESTION_CHANGED; QuBe Sync says it was answered or asked again since, a 409
 * or a 400: MOVED_ON, and the run reads as running), { status: 303, error, refusal } for a refused
 * answer (a 422: refusal is { token, choice, message, values }, what was typed in its simple
 * fields, for renderQuestion's refusal option), or { status: 404, message }. A cancel reads
 * "Cancelling…" until the run's next event. form is the posted form: choice, and data[name].
 */
async function answerQuestion({ runId, form, request }) {
  const { status, found } = await authorizedRun(runId, request, "an answer");
  if (!found) return { status, message: "Not found" };
  const question = found.run.openQuestion();
  const links = found.run.links || {};
  const sent = form || {};
  const choice = ((question && question.choices) || []).find((c) => c.id === sent.choice);
  if (!choice || !links.decisions) return back(QUESTION_CHANGED);

  try {
    await client().answer(links.decisions, { choice: choice.id, data: answerData(choice, sent) });
  } catch (err) {
    const refused = err instanceof APIError ? err.status : 0;
    if (![400, 409, 422].includes(refused)) throw err;
    // A field QuBe Sync couldn't take: its errors.detail says which.
    if (refused === 422) return refusedAnswer(question, choice, sent, refusalMessage(err));

    // Either way the run has moved past it: running until its next webhook says what came of it.
    await found.operation.answered(question.token, { taken: true });
    return back(MOVED_ON);
  }
  await found.operation.answered(question.token, { taken: true, cancelling: isCancel(choice) });
  return { status: 303 };
}

// A cancel: its role, or without roles its id.
function isCancel(choice) {
  return Object.prototype.hasOwnProperty.call(choice, "role") ? choice.role === "cancel" : choice.id === "cancel";
}

// Back to the question with why it was refused and what was typed in its own simple fields (not a
// search's pick or a rows field), when that fits a cookie.
function refusedAnswer(question, choice, form, message) {
  const nested = (form && typeof form.data === "object" && form.data) || {};
  const values = {};
  for (const field of choice.fields || []) {
    if (!KEPT_TYPES.includes(FieldView.typeOf(field))) continue;
    const flat = form[`data[${field.name}]`];
    const sent = flat !== undefined && flat !== null ? flat : nested[field.name];
    if (typeof sent === "string" && sent !== "") values[String(field.name)] = sent;
  }
  const size = Object.entries(values).reduce((sum, [name, value]) => sum + name.length + value.length, 0);
  const kept = size > KEPT_CHARACTERS ? {} : values;
  return { status: 303, error: message, refusal: { token: String(question.token || ""), choice: String(choice.id), message, values: kept } };
}

/**
 * The matches for a record field, for what your user typed: [{ value, label, detail }], at most
 * 20, from the question's links.search, which a run sets while it asks with one. Resolves to
 * { status, json }: [] for a query under 2 or over 100 characters or a field name over 100
 * (nothing is asked), 404 [] for a run that isn't there or
 * authorizeQuestion doesn't allow, 409 [] when the question no longer searches, and QuBe Sync's
 * own 4xx with []. row is a rows field's row key (sent when 1 to 200 characters).
 */
async function searchQuestion({ runId, field, q, row, request }) {
  const { status, found } = await authorizedRun(runId, request, "a search");
  if (!found) return { status, json: [] };
  const links = found.run.links || {};
  if (!links.search) return { status: 409, json: [] };
  const query = typeof q === "string" ? q.trim() : "";
  const name = typeof field === "string" ? field : "";
  if (!isSearchable(query, name)) return { status: 200, json: [] };

  try {
    const rowKey = typeof row === "string" && row.length <= SEARCH_LIMITS.maxRow ? row : "";
    return { status: 200, json: await client().search(links.search, { field: name, q: query, row: rowKey || null }) };
  } catch (err) {
    const refused = err instanceof APIError ? err.status : 0;
    if (refused < 400 || refused > 499) throw err;
    return { status: refused, json: [] }; // the question has changed (409), say
  }
}

// What a search is asked about: q of 2 to 100 characters, a field name of 1 to 100. Empty browses
// (the list's first records, as a box is focused); one letter isn't a search.
function isSearchable(query, name) {
  const { minQuery, maxQuery, maxField } = SEARCH_LIMITS;
  return (query.length === 0 || (query.length >= minQuery && query.length <= maxQuery)) && name.length >= 1 && name.length <= maxField;
}

/**
 * Sends a start QuBe Sync never confirmed (a run still "starting") again, with the same reference
 * (Run#retryStart). Resolves to { status: 303 } (the page's status says how it went),
 * { status: 303, error: NOT_STARTING } for a run that isn't starting, or { status: 404, message }.
 */
async function retryStart({ runId, request }) {
  const { status, found } = await authorizedRun(runId, request, "a start retry");
  if (!found) return { status, message: "Not found" };
  if (!operationModule().Operation.RETRYABLE_STATES.includes(found.run.state)) return back(NOT_STARTING);

  try {
    await found.run.retryStart();
  } catch (err) {
    if (!(err instanceof APIError) && !(err instanceof RealtimeRequired) && !(err instanceof NotReady) && !isNoAnswer(err)) throw err;
    // Refused (the run is now failed) or no answer again (still unconfirmed): the status on the
    // page says which.
    console.warn(`QuBe Sync: run ${found.run.id}'s start retry didn't go through (${err.name}${err.code ? ` ${err.code}` : ""})`);
  }
  return { status: 303 };
}

/**
 * Asks QuBe Sync to send a stuck run's latest event (Run#looksStuck) again, to the run's webhook
 * URL: renderRunStatus's "Check for updates". Resolves to { status: 303 }, { status: 303,
 * error } (not stuck: NOT_QUIET; refused: REDELIVERY_REFUSED[409 or 429]; no answer: NO_ANSWER),
 * or { status: 404, message }.
 */
async function redeliver({ runId, request }) {
  const { status, found } = await authorizedRun(runId, request, "a redelivery");
  if (!found) return { status, message: "Not found" };
  const { run } = found;
  if (!run.looksStuck()) return back(NOT_QUIET);

  try {
    await client().redeliverRun(run.connection.qubeId, run.qubeRunId);
  } catch (err) {
    if (err instanceof APIError && REDELIVERY_REFUSED[err.status]) return back(REDELIVERY_REFUSED[err.status]);
    if (isNoAnswer(err)) return back(NO_ANSWER);
    throw err;
  }
  return { status: 303 };
}

// Back to the page, with a message for it to show once: a key's words, or the words themselves.
function back(error) {
  return { status: 303, error: error.startsWith("errors.") ? t(error) : error };
}

/**
 * The choice's own fields from the form, each as its type: a checkbox true or false, a number as
 * a number (or as typed, for QuBe Sync's 422 to name), and a blank one left out. A rows field is
 * { row key: { column: value } } from data[name][row key][column], each row's asked columns only.
 * The form's data[name] is read whether your app's urlencoded parser nests it or not.
 */
function answerData(choice, form) {
  const nested = (form && typeof form.data === "object" && form.data) || {};
  const data = {};
  for (const field of choice.fields || []) {
    if (field.type === "rows") {
      data[field.name] = rowsData(field, form || {}, nested[field.name]);
      continue;
    }
    const flat = form ? form[`data[${field.name}]`] : undefined;
    const sent = flat !== undefined && flat !== null ? flat : nested[field.name];
    const text = String(sent === undefined || sent === null ? "" : sent).trim();
    if (field.type === "boolean") {
      data[field.name] = text === "true";
    } else if (text) {
      data[field.name] = field.type === "number" ? number(text) : text;
    }
  }
  return data;
}

// A rows field's answer: each row's filled columns, by row key. QuBe Sync drops a column the
// row's other answers say doesn't apply, and names any required one left out.
function rowsData(field, form, nestedField) {
  // An array too, which express.urlencoded({ extended: true }) makes for row keys 0, 1, 2..., but
  // only when the rows are exactly those keys: else an index could land on the wrong row.
  const keys = (field.rows || []).map((row) => String(row.key));
  const indexed = Array.isArray(nestedField) && keys.length === nestedField.length && keys.every((key, i) => key === String(i));
  const nested = isObject(nestedField) || indexed ? nestedField : {};
  const rows = {};
  for (const row of field.rows || []) {
    const given = Object.prototype.hasOwnProperty.call(nested, row.key) && isObject(nested[row.key]) ? nested[row.key] : {};
    const asked = row.columns || [];
    const values = {};
    for (const column of field.columns || []) {
      if (!asked.includes(column.name)) continue;
      const flat = form[`data[${field.name}][${row.key}][${column.name}]`];
      const sent = flat !== undefined && flat !== null ? flat : given[column.name];
      const text = typeof sent === "string" || typeof sent === "number" ? String(sent).trim() : "";
      // A checkbox, as a choice's: true or false (QuBe Sync drops one whose "when" doesn't hold).
      if (column.type === "boolean") values[column.name] = text === "true";
      else if (text) values[column.name] = column.type === "number" ? number(text) : text;
    }
    rows[row.key] = values;
  }
  return rows;
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// A whole number as an integer, a decimal as a number, and anything else as typed.
function number(text) {
  if (/^-?\d+$/.test(text)) return Number.parseInt(text, 10);
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : text;
}

/** What QuBe Sync said was wrong with an answer, in words (its errors.detail). */
function refusalMessage(err) {
  const errors = err && err.errors;
  const detail = errors && typeof errors === "object" && !Array.isArray(errors) ? errors.detail : null;
  if (detail) return t("errors.answer_refused_with", { detail });
  return t("errors.answer_refused");
}

module.exports = {
  QUESTION_CHANGED,
  MOVED_ON,
  KEPT_CHARACTERS,
  NOT_STARTING,
  NOT_QUIET,
  REDELIVERY_REFUSED,
  NO_ANSWER,
  SEARCH_LIMITS,
  authorizedRun,
  answerQuestion,
  searchQuestion,
  retryStart,
  redeliver,
  answerData,
  refusalMessage,
};
