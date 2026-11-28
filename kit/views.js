"use strict";

// The view-models the pieces render from: the override contract, kept stable across versions
// (README, "Styling"). Built from the prompt QuBe Sync sent and from a SyncStatus; the same
// fields as qube_rails' QuestionView, ChoiceView, FieldView, RowsView, RowView, CellView and
// RunStatusView, in camelCase.

const { summaryOf } = require("./sync-status");
const { t } = require("./messages");

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function objects(list) {
  return Array.isArray(list) ? list.filter(isObject) : [];
}

function text(value) {
  return value === null || value === undefined ? "" : String(value);
}

function presence(value) {
  const s = text(value);
  return s.trim() === "" ? null : s;
}

function trimMount(mount) {
  return String(mount || "").replace(/\/+$/, "");
}

/** The kit's routes under mount (where the questions router is mounted). */
function routes(mount = "") {
  const base = trimMount(mount);
  const id = (run) => encodeURIComponent(String(run.id));
  return {
    question: (run) => `${base}/qube/questions/runs/${id(run)}`,
    retryStart: (run) => `${base}/qube/runs/${id(run)}/retry_start`,
    redeliver: (run) => `${base}/qube/runs/${id(run)}/redeliver`,
  };
}

// A run's open question, or the run's own (a SyncStatus's run, or a bare Run). The same contract
// as qube_rails 0.3.0's QuestionView.
class QuestionView {
  /**
   * The question run is asking, or null when it isn't asking. urls: routes(mount), or your own.
   * refusal: a refused answer kept for the page ({ token, choice, message, values }), used when it's
   * this question's.
   */
  static fromRun(run, { urls = routes(), error = null, refusal = null, messages } = {}) {
    const prompt = run && typeof run.openQuestion === "function" ? run.openQuestion() : null;
    if (!prompt) return null;
    const action = urls.question(run);
    return new QuestionView(prompt, { actionUrl: action, searchUrl: `${action}/search`, error, refusal, messages });
  }

  constructor(prompt, { actionUrl, searchUrl, error = null, refusal = null, messages } = {}) {
    this.prompt = prompt;
    this.message = text(prompt.message);
    this.token = text(prompt.token);
    this.refusedChoice = null;
    this.refusedValues = {};
    let shown = error || null;
    if (isObject(refusal) && text(refusal.token) === this.token) {
      shown = shown || refusal.message || null;
      this.refusedChoice = text(refusal.choice);
      this.refusedValues = isObject(refusal.values) ? refusal.values : {};
    }
    hide(this, "messages", messages);
    this.details = objects(prompt.details).map((row) => ({ label: row.label, value: row.value }));
    this.actionUrl = actionUrl;
    this.searchUrl = searchUrl;
    this.error = shown;
    this.choices = objects(prompt.choices).map((choice, n) => new ChoiceView(choice, n, this));
    this.#arrange();
  }

  // The choices by where they show: picks (option rows), the search boxes under offered records
  // (searches), declines beside them (alongside), forms (a section each, "or" between), forms
  // behind "or <its label>…" (disclosed), then exits (a footer row, cancel last).

  /** The offered records, a slot per search box for its picked match (hidden until the script fills it), then the rest. */
  get picks() {
    const offered = this.choices.filter((c) => c.kind === "pick" && c.role === "pick");
    const rest = this.choices.filter((c) => c.kind === "pick" && c.role !== "pick");
    return [...offered, ...this.searches.map((c) => new PickedView(c)), ...rest];
  }

  get forms() {
    return this.choices.filter((c) => c.kind === "form" && !this.searches.includes(c) && !this.disclosed.includes(c));
  }

  /** With records offered, a search is a box under them; its picked match becomes a row. */
  get searches() {
    return this.searchList || [];
  }

  /** A decline beside offered records with no row of its own: a button just under them. */
  get alongside() {
    return this.alongsideList || [];
  }

  /** The forms after a promoted row (a name clash's rename), each behind "or <its label>…". */
  get disclosed() {
    return this.disclosedList || [];
  }

  get exits() {
    const exits = this.choices.filter((c) => c.kind === "exit" && !this.alongside.includes(c));
    return [...exits.filter((c) => !c.cancel), ...exits.filter((c) => c.cancel)];
  }

  /** Neither a pick nor a form: one row, the first choice primary. */
  get plain() {
    return this.picks.length === 0 && this.forms.length === 0;
  }

  /** The one form whose button row also holds the exits: no picks, one form, exits without descriptions. Else null. */
  get joinedForm() {
    const { forms } = this;
    if (this.picks.length > 0 || forms.length !== 1 || this.exits.some((c) => c.description)) return null;
    return forms[0];
  }

  /** How many records QuBe Sync offers. */
  get offeredCount() {
    return this.choices.filter((c) => c.kind === "pick" && c.role === "pick").length;
  }

  /** Whether QuBe Sync said each choice's role (prompt.choices[].role). */
  get roles() {
    return this.choices.some((c) => c.role !== null);
  }

  get matches() {
    return this.offeredCount > 0;
  }

  /** The id of the refusal's message, which the refused choice's fields point at (aria-describedby). */
  get errorId() {
    return `qube-error-${this.token}`;
  }

  /** Whether an "or" goes before form n: another form before it, or the picks. */
  divided(_choice, n) {
    return n > 0 || this.picks.length > 0;
  }

  /** A label as it reads after "or": its first letter lowercased. */
  midSentence(label) {
    const s = text(label);
    return s === "" ? "" : s[0].toLowerCase() + s.slice(1);
  }

  /** One of the kit's own words for this question (question.<key>): the one place they're looked up. */
  uiText(key, vars) {
    return t(`question.${key}`, vars, this.messages);
  }

  // Kinds and button styles. With roles: the offered records are picks, the first the one primary
  // action; a search is a form; decline and cancel are exits; an answer shows by its shape. Without
  // roles, every choice by its shape. Offered records beside a decline weigh the same as it; a
  // promoted row (a name clash's "Use the existing record") leads, the forms after it behind
  // "or <its label>…".
  #arrange() {
    const roles = this.roles;
    for (const c of this.choices) c.arrange(roles ? kindByRole(c) : c.kind, null);
    const promoted = this.#promoteRows();
    const offered = this.choices.filter((c) => c.kind === "pick" && c.role === "pick");
    const allForms = this.choices.filter((c) => c.kind === "form");
    const plain = !this.choices.some((c) => c.kind === "pick") && allForms.length === 0;
    const promotedFirst = promoted[0] || null;
    const primary =
      offered[0] || promotedFirst || (plain ? this.choices.find((c) => !c.cancel) : allForms.find((c) => c.role !== "search") || allForms[0]) || null;
    const level = offered.length > 0 && this.choices.some((c) => c.role === "decline");
    for (const choice of this.choices) {
      let kind = choice.kind;
      let style;
      if (kind === "pick") style = offered.includes(choice) || promoted.includes(choice) ? (choice === primary ? "primary" : "secondary") : null;
      else if (choice === primary || (kind === "form" && promotedFirst)) style = "primary";
      else if (choice.cancel) style = "ghost";
      else style = "secondary";
      if (level && choice.role === "decline") {
        if (choice.row) kind = "pick";
        style = "secondary";
      } else if (level && offered.includes(choice)) {
        style = "secondary";
      }
      choice.arrange(kind, style);
    }
    this.alongsideList = level ? this.choices.filter((c) => c.role === "decline" && c.kind === "exit") : [];
    this.searchList = offered.length > 0 ? this.choices.filter((c) => c.kind === "form" && c.role === "search") : [];
    for (const c of this.searchList) for (const field of c.fields) field.markInline();
    this.disclosedList = promotedFirst ? this.choices.filter((c) => c.kind === "form" && c.role !== "search") : [];
  }

  // With no picks but a form, a plain choice before the first form (a name clash's "Use the
  // existing record") is an option row too. Returns those.
  #promoteRows() {
    if (this.choices.some((c) => c.kind === "pick")) return [];
    const firstForm = this.choices.findIndex((c) => c.kind === "form");
    if (firstForm < 0) return [];
    const promoted = this.choices.slice(0, firstForm).filter((c) => !c.cancel && c.role !== "decline" && c.role !== "cancel");
    for (const c of promoted) c.arrange("pick", null);
    return promoted;
  }
}

function kindByRole(choice) {
  switch (choice.role) {
    case "pick":
      return "pick";
    case "search":
      return "form";
    case "decline":
    case "cancel":
      return "exit";
    default:
      return choice.fields.length > 0 ? "form" : "exit";
  }
}

const ROLES = Object.freeze(["pick", "search", "decline", "cancel", "answer"]);

// One thing the user can pick: a form of its own, posting choice=<id> and data[...] for its fields.
// kind is "pick" (an option row), "form" (a choice with fields) or "exit" (none, cancel and the
// like); style is its button's: "primary", "secondary" or "ghost" (cancel), or null for a pick
// without a button of its own. Set by the QuestionView.
class ChoiceView {
  constructor(choice, index, question) {
    this.id = text(choice.id);
    // QuBe Sync's role for it, null when the prompt has none; one this version doesn't know is answer.
    this.role = Object.prototype.hasOwnProperty.call(choice, "role") ? (ROLES.includes(choice.role) ? choice.role : "answer") : null;
    this.label = text(choice.label);
    // A choice about one record can say what it is as a row: title in place of its label, action
    // as its button, lines and facts in place of detail.
    this.title = presence(choice.title);
    this.action = presence(choice.action);
    this.detail = presence(choice.detail);
    this.lines = (Array.isArray(choice.lines) ? choice.lines : []).map(presence).filter((line) => line !== null);
    this.facts = objects(choice.facts)
      .map((f) => ({ label: presence(f.label), value: presence(f.value) }))
      .filter((f) => f.label && f.value);
    this.description = presence(choice.description);
    this.index = index;
    this.actionUrl = question.actionUrl;
    this.token = question.token;
    this.refused = question.refusedChoice === this.id;
    this.fields = objects(choice.fields).map((field) => FieldView.fromPrompt(field, question, index, { refused: this.refused }));
    if (this.fields.length > 0) this.kind = "form";
    else if (/:\d+$/.test(this.id)) this.kind = "pick";
    else this.kind = "exit";
    this.style = null;
  }

  arrange(kind, style) {
    this.kind = kind;
    this.style = style;
  }

  /** A text's parts (QuBe Sync joins them with " · "), each but the last ending in " ·". The detail's by default. */
  detailParts(value = this.detail) {
    const parts = text(value).split(" · ").filter((part, i, all) => part !== "" || all.length > 1);
    return parts.map((part, i) => (i < parts.length - 1 ? `${part} ·` : part));
  }

  /** A choice that ends the request: its role cancel, or without roles its id. */
  get cancel() {
    return this.role !== null ? this.role === "cancel" : this.id === "cancel";
  }

  get secondary() {
    return this.cancel;
  }

  /** The uiClasses piece for its button: button, button_secondary or button_ghost. */
  get buttonPiece() {
    if (this.style === "primary") return "button";
    return this.style === "ghost" ? "button_ghost" : "button_secondary";
  }

  /** Its form's id: an exit's button in another form's row names it (the form attribute). */
  get formId() {
    return `qube-${this.token}-choice-${this.index}`;
  }

  /** The id of an offered record's name, which its button is described by. */
  get labelId() {
    return `qube-${this.token}-pick-${this.index}${this.slot ? "-picked" : ""}`;
  }

  /** Whether one of its fields is a rows field (which needs the behaviour script). */
  get hasRows() {
    return this.fields.some((f) => f.type === "rows");
  }

  /** A search's submit ("Use this one"): hidden until a match is picked, which the script shows. */
  get waitsForPick() {
    return this.role === "search" && this.fields.some((f) => f.type === "search");
  }

  /** Whether it says what it is as a row of its own (title, action, lines or facts). */
  get row() {
    return this.title !== null || this.action !== null || this.lines.length > 0 || this.facts.length > 0;
  }

  /** The hidden data[...] inputs its pick's form posts (a picked match's value). */
  get data() {
    return {};
  }

  /** Whether it's a slot the script fills (a search box's picked match), hidden until then. */
  get slot() {
    return false;
  }
}

// The row a search box under offered records shows its picked match in: an option row whose "Use
// this one" answers the search's choice with the match. Rendered empty and hidden; the script fills it.
class PickedView extends ChoiceView {
  constructor(search) {
    super({ id: search.id, role: search.role, label: "" }, search.index, { actionUrl: search.actionUrl, token: search.token, refusedChoice: null });
    this.search = search;
    this.kind = "pick";
    this.style = "secondary";
  }

  get data() {
    return Object.fromEntries(this.search.fields.filter((f) => f.type === "search").map((f) => [f.inputName, ""]));
  }

  get slot() {
    return true;
  }
}

const FIELD_TYPES = Object.freeze(["text", "number", "boolean", "select", "search", "rows"]);

// One input: a choice's field, or a field of a rows field's row (context "cell").
class FieldView {
  /** A choice's field, as QuBe Sync sends it; refused: its choice's answer was just refused, so it's marked invalid and holds what was typed. */
  static fromPrompt(field, question, choiceIndex, { refused = false } = {}) {
    const name = text(field.name);
    const inputName = `data[${name}]`;
    const type = FieldView.typeOf(field);
    const rows = type === "rows" ? new RowsView(field, { inputName, searchUrl: question.searchUrl, question }) : null;
    const values = question.refusedValues || {};
    // Own properties only: a field named "constructor" never fills from the prototype.
    const kept = refused && type !== "rows" && Object.prototype.hasOwnProperty.call(values, name) && typeof values[name] === "string" ? values[name] : undefined;
    return new FieldView({
      name,
      inputName,
      domId: `qube-${question.token}-${choiceIndex}-${name}`,
      type,
      label: field.label || name,
      required: field.required === true,
      options: FieldView.optionsOf(field),
      kind: field.kind,
      searchUrl: question.searchUrl,
      searchField: name,
      rows,
      value: kept === undefined ? null : kept,
      errorId: refused ? question.errorId : null,
      messages: question.messages,
    });
  }

  /** What a prompt field shows as: a record a search, an enum a select, else by its type. */
  static typeOf(field) {
    if (field.type === "rows") return "rows";
    if (field.type === "record") return "search";
    if (Array.isArray(field.enum) && field.enum.length > 0) return "select";
    if (field.type === "boolean" || field.type === "number") return field.type;
    return "text";
  }

  static optionsOf(field) {
    return objects(field.enum).map((e) => ({ value: e.value, label: text(e.label || e.value) }));
  }

  constructor({
    name,
    type,
    label,
    inputName = null,
    domId = null,
    required = false,
    options = [],
    kind = null,
    searchUrl = null,
    searchField = null,
    rowKey = null,
    when = null,
    rows = null,
    context = "choice",
    disabled = false,
    value = null,
    errorId = null,
    optional = null,
    messages,
  }) {
    if (!FIELD_TYPES.includes(type)) throw new TypeError(`QuBe Sync: no field type ${JSON.stringify(type)}`);
    Object.assign(this, { name, type, label: text(label), inputName, domId, options, kind: kind || null });
    Object.assign(this, { searchUrl, searchField, rowKey, when: when || {}, rows, context, disabled, value, errorId });
    hide(this, "declaredRequired", required);
    hide(this, "declaredOptional", optional === null || optional === undefined ? !required : optional);
    hide(this, "isInline", false);
    hide(this, "messages", messages);
  }

  /** A search box under offered records: never required (its pick is a row of its own), and it says "Search QuickBooks…". */
  markInline() {
    this.isInline = true;
  }

  get inline() {
    return this.isInline;
  }

  get required() {
    return this.declaredRequired && !this.inline;
  }

  get placeholder() {
    return this.inline ? t("question.search_quickbooks", null, this.messages) : null;
  }

  /** Whether it may be left empty: its label says "(optional)". Not a checkbox or a rows field. */
  get optional() {
    return Boolean(this.declaredOptional) && this.type !== "boolean" && this.type !== "rows";
  }

  /** Whether it's in a refused answer: aria-invalid, described by the refusal. */
  get invalid() {
    return this.errorId !== null && this.errorId !== undefined;
  }

  /** The aria attributes that say so. */
  get ariaInvalid() {
    return this.invalid ? { "aria-invalid": "true", "aria-describedby": this.errorId } : {};
  }

  /** The piece that renders it: "fields/<type>". */
  get piece() {
    return `fields/${this.type}`;
  }

  /** A field of a rows field's row. */
  get cell() {
    return this.context === "cell";
  }

  /** Shown with its own label: always. */
  get labelled() {
    return true;
  }

  /** The input's data attributes the behaviour script keys on. */
  get data() {
    return this.cell ? { "qube-rows-input": "" } : {};
  }

  /** A cell's select of one to three options, shown as a segmented control. */
  get segmented() {
    return this.cell && this.type === "select" && this.options.length >= 1 && this.options.length <= 3;
  }
}

function hide(object, name, value) {
  Object.defineProperty(object, name, { value, enumerable: false, writable: true, configurable: true });
}

// A rows field: the same columns asked of each row, posted as data[<field>][<row key>][<column>],
// shown as a block per record.
class RowsView {
  constructor(field, { inputName, searchUrl, question = null }) {
    this.name = text(field.name);
    // A blank label stays blank (no heading); a missing one is the name.
    this.label = text(field.label === undefined || field.label === null ? this.name : field.label);
    this.inputName = inputName;
    this.searchUrl = searchUrl;
    hide(this, "question", question);
    const declared = objects(field.columns);
    this.columns = declared.map((column) => this.#columnField(column));
    this.rows = objects(field.rows).map((row, n) => new RowView(row, declared, this, n));
  }

  /** The question's words (QuestionView#uiText), else the messages'. */
  uiText(key, vars) {
    return this.question ? this.question.uiText(key, vars) : t(`question.${key}`, vars);
  }

  /** A column's control for one row: not required in the markup while hidden; value, its default. */
  cellField(column, rowKey, rowIndex, shown, value = null) {
    const col = text(column.name);
    return new FieldView({
      name: col,
      type: FieldView.typeOf(column),
      label: column.label || col,
      inputName: `${this.inputName}[${rowKey}][${col}]`,
      domId: `qube-${this.inputName.replace(/[^A-Za-z0-9]+/g, "-")}${rowIndex}-${col}`.replace(/-+/g, "-"),
      required: column.required === true && shown,
      options: FieldView.optionsOf(column),
      kind: column.kind,
      searchUrl: this.searchUrl,
      searchField: `${this.name}.${col}`,
      rowKey,
      when: this.whenOf(column),
      context: "cell",
      disabled: !shown,
      value,
      optional: column.required !== true,
    });
  }

  whenOf(column) {
    return isObject(column.when) ? column.when : {};
  }

  /** The column "Set all to:" sets: the first segmented one two rows or more ask; else null. */
  get setAll() {
    if (this.rows.length < 2) return null;
    return (
      this.columns.find(
        (column) =>
          column.type === "select" &&
          column.options.length >= 1 &&
          column.options.length <= 3 &&
          this.rows.filter((row) => row.cells.some((cell) => cell.column === column.name && cell.field)).length >= 2
      ) || null
    );
  }

  #columnField(column) {
    const col = text(column.name);
    return new FieldView({
      name: col,
      type: FieldView.typeOf(column),
      label: column.label || col,
      required: column.required === true,
      options: FieldView.optionsOf(column),
      kind: column.kind,
      searchUrl: this.searchUrl,
      searchField: `${this.name}.${col}`,
      when: this.whenOf(column),
      context: "cell",
    });
  }
}

// One record: its cells (the columns it asks, and the values it already has).
class RowView {
  constructor(row, declared, rows, index = 0) {
    this.key = text(row.key);
    this.label = text(row.label || this.key);
    this.detail = presence(row.detail) === null ? null : text(row.detail);
    this.values = isObject(row.values) ? row.values : {};
    this.index = index;
    const asks = Array.isArray(row.columns) ? row.columns.map(String) : [];
    // A column's default (one of its enum values) starts chosen in a row that asks it.
    this.defaults = {};
    for (const column of declared) {
      const col = text(column.name);
      if (asks.includes(col) && column.default !== undefined && column.default !== null) this.defaults[col] = column.default;
    }
    this.cells = [];
    for (const column of declared) {
      const col = text(column.name);
      const when = rows.whenOf(column);
      const shown = this.#applies(when);
      const label = text(column.label || col);
      if (asks.includes(col)) {
        const field = rows.cellField(column, this.key, index, shown, this.defaults[col] === undefined ? null : this.defaults[col]);
        this.cells.push(new CellView({ column: col, label, field, when, shown, required: column.required === true }));
      } else if (text(this.values[col]) !== "") {
        this.cells.push(new CellView({ column: col, label, preset: presetText(column, this.values[col]), when, shown }));
      }
    }
  }

  /** The values it already has, as JSON, for data-qube-values. */
  get valuesJson() {
    return JSON.stringify(this.values);
  }

  /** The segmented cells (the row's choice, such as create or use). */
  get segmentedCells() {
    return this.cells.filter((cell) => cell.segmented);
  }

  get fieldCells() {
    return this.cells.filter((cell) => !cell.segmented);
  }

  // Before the user picks anything, a column shows when its "when" holds for the row's values.
  #applies(when) {
    const chosen = { ...this.defaults, ...this.values };
    return Object.entries(when).every(([col, allowed]) => (Array.isArray(allowed) ? allowed : allowed === undefined || allowed === null ? [] : [allowed]).includes(chosen[col]));
  }
}

// A value the row already has, by its enum label when it has one.
function presetText(column, value) {
  const entry = objects(column.enum).find((e) => e.value === value);
  return entry ? text(entry.label || entry.value) : text(value);
}

// One field of a row: a field to fill, or what the row already has (preset, read-only).
class CellView {
  constructor({ column, label = null, field = null, preset = null, when = {}, shown = true, required = false }) {
    Object.assign(this, { column, label: label || column, field, preset, when, shown, required });
  }

  get whenJson() {
    return JSON.stringify(this.when);
  }

  get hidden() {
    return !this.shown;
  }

  get segmented() {
    return Boolean(this.field) && this.field.segmented;
  }
}

const STALL_REASONS = Object.freeze(["not_checking_in", "quickbooks_unavailable"]);

// Where a record stands: status is SyncStatus's, state the latest run's (or null). summary is a
// few words for the pill; reason, why it failed or was cancelled; detail, what to do.
class RunStatusView {
  /**
   * From a SyncStatus. connection: the one the page is about (else the latest run's); while it's
   * stalled, a "sending" status says why and offers no redelivery.
   */
  static fromSync(sync, { urls = routes(), error = null, connection = null, now = new Date(), messages } = {}) {
    const say = (key) => t(key, null, messages);
    const run = sync.run || null;
    const state = run ? (run.cancelled() ? "cancelled" : run.state) : null;
    const failed = sync.status === "failed";
    const reason = run && (failed || run.cancelled()) ? run.reasonText(messages) : null;
    const detail = failed && run ? run.errorDetail() : null;
    const on = connection || (run && run.connection) || null;
    const stall = sync.status === "sending" ? RunStatusView.stallOf(on) : null;
    const stuck = run && !stall ? run.looksStuck(now) : false;
    const headline = run && run.ended() && !reason && text(run.headline).trim() !== "" ? text(run.headline).trim() : null;
    return new RunStatusView({
      status: sync.status,
      state,
      summary: stall ? say("status.waiting_for_quickbooks") : summaryOf(sync.status, run, now, messages),
      reason,
      detail,
      quietText: stuck ? say("status.quiet") : null,
      retryUrl: sync.unconfirmed || (run && run.realtimeRequired()) ? urls.retryStart(run) : null,
      redeliverUrl: stuck ? urls.redeliver(run) : null,
      error,
      stall,
      headline,
      withErrors: run ? run.withErrors() : false,
      messages,
    });
  }

  /** A stalled connection's reason ("other" when it gives none), or null. */
  static stallOf(connection) {
    if (!connection || connection.status !== "stalled") return null;
    const reason = text(connection.stallReason);
    return reason === "" ? "other" : reason;
  }

  constructor({ status, state = null, summary = null, reason = null, detail = null, quietText = null, retryUrl = null, redeliverUrl = null, error = null, stall = null, headline = null, withErrors = false, messages }) {
    Object.assign(this, { status: String(status), state, summary, reason, detail, quietText, retryUrl, redeliverUrl, error: error || null, stall, headline, withErrors: Boolean(withErrors) });
    this.stallText = stall ? t(`status.stalled.${STALL_REASONS.includes(stall) ? stall : "other"}`, null, messages) : null;
  }

  /** Nothing is shown before the record is sent (the error aside). */
  get visible() {
    return this.status !== "not_sent";
  }

  /** qube-run-status qube-sync-<status> qube-run-<state>, and qube-connection-stalled while stalled. */
  get cssClass() {
    return ["qube-run-status", `qube-sync-${this.status}`, this.state && `qube-run-${this.state}`, this.stall && "qube-connection-stalled", this.withErrors && "qube-run-with-errors"]
      .filter(Boolean)
      .join(" ");
  }
}

module.exports = {
  routes,
  QuestionView,
  ChoiceView,
  PickedView,
  FieldView,
  RowsView,
  RowView,
  CellView,
  RunStatusView,
  FIELD_TYPES,
  STALL_REASONS,
};
