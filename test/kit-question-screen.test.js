"use strict";

// The question screen as qube_rails 0.3.0 renders it: offered records, a decline and a search at
// once, the name clash's disclosure, one button row, "(optional)", "Choose…", a rows field that
// waits for the script, and a rows field's answer by type. Mirrors qube_rails' offered_records,
// question_partial and rows_question request specs.

const { describe, it: nodeIt } = require("node:test");
const assert = require("node:assert");

const support = require("./kit-support");
const { kit, tables, reset, makeConnection, makeRun } = support;

const it = (name, fn) => support.it(nodeIt, name, fn);

const sample = (key) => ({ ...JSON.parse(JSON.stringify(kit.storyboard.findScreen(key).sample.prompt)), token: "tok" });

async function asking(prompt, options = {}) {
  reset();
  const account = tables.Account.add({ name: "Riverbend" });
  const connection = await makeConnection(account);
  const invoice = tables.Invoice.add({ accountId: account.id, number: "1001" });
  const run = await makeRun(invoice, connection, { state: "awaiting_input" });
  const api = `${support.fake.base}/api/v2/connections/c/workflow-runs/r`;
  await run.update({ question: prompt, links: { decisions: `${api}/decisions?prompt_token=tok`, search: `${api}/search?prompt_token=tok` } });
  return { run, html: kit.renderQuestion(run, options) };
}

// The form for a choice (the first, or the one with kind), as HTML.
function form(html, id, kind = null) {
  const re = new RegExp(`<form[^>]*data-qube-choice="${id.replace(/[.:]/g, "\\$&")}"${kind ? ` data-qube-choice-kind="${kind}"` : ""}[^>]*>[\\s\\S]*?</form>`);
  const found = html.match(re);
  assert.ok(found, `no form for ${id}`);
  return found[0];
}

// The footer row and what follows it.
const footerOf = (html) => html.slice(html.indexOf(`class="qube-choice-footer"`));

// The tags a form opens: [tag, its attributes as text].
const openTag = (html) => html.match(/^<form[^>]*>/)[0];

describe("kit: offered records, a decline and a search, at once", () => {
  it("shows a near match's record and add-as-new as rows of equal weight, the search box under them", async () => {
    const { html } = await asking(sample("near_match"));
    const choices = html.split(`<div class="qube-choices">`)[1];
    // The picks, then the search box, then the footer, in that order.
    const order = ["qube-picks", "qube-search-inline", "qube-choice-footer"].map((c) => choices.indexOf(c));
    assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), String(order));
    const rows = [...html.matchAll(/<form class="qube-choice qube-pick-form"[^>]*data-qube-choice="([^"]+)" data-qube-choice-kind="pick" data-qube-choice-role="(\w+)"( hidden)?>/g)];
    assert.deepStrictEqual(rows.map((m) => [m[1], m[2], Boolean(m[3])]), [["use:1", "pick", false], ["use", "search", true], ["none", "decline", false]]);

    const decline = form(html, "none");
    assert.ok(decline.includes(`<span class="qube-pick-label" id="qube-tok-pick-2">Riverbend</span>`));
    assert.ok(/<span class="qube-pick-detail qube-pick-line"><span class="qube-detail-part">new customer in QuickBooks<\/span><\/span>/.test(decline));
    assert.ok(/aria-describedby="qube-tok-pick-2">Add as new<\/button>/.test(decline));
    assert.deepStrictEqual([...new Set([...html.split("qube-picks")[1].split("qube-search-inline")[0].matchAll(/data-qube-button="(\w+)"/g)].map((m) => m[1]))], ["secondary"]);
    assert.ok(!html.includes(`data-qube-button="primary"`));

    // The search: its box alone, "Search QuickBooks…", not required, no submit.
    const search = html.match(/<form class="qube-choice qube-search-inline"[^>]*>[\s\S]*?<\/form>/)[0];
    assert.ok(openTag(search).includes(`data-qube-choice="use" data-qube-choice-kind="form" data-qube-choice-role="search" data-qube-needs-script hidden`));
    const input = search.match(/<input type="search"[^>]*>/)[0];
    assert.ok(input.includes(`placeholder="Search QuickBooks…"`) && !/ required/.test(input));
    assert.ok(!search.includes("<button"));

    // Cancel alone in the footer; no divider.
    const footer = footerOf(html);
    assert.deepStrictEqual([...footer.matchAll(/data-qube-choice="([^"]+)"/g)].map((m) => m[1]), ["cancel"]);
    assert.ok(!html.includes("qube-choice-divider") && !html.includes("data-qube-branch"));
  });

  it("renders the row a pick in the search box fills, posting the search's choice with the match", async () => {
    const { run, html } = await asking(sample("near_match"));
    const slot = form(html, "use", "pick");
    assert.ok(openTag(slot).includes(`action="/qube/questions/runs/${run.id}"`) && openTag(slot).includes(" hidden"));
    assert.deepStrictEqual([...slot.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1], m[2]]), [["choice", "use"], ["data[list_id]", ""]]);
    assert.ok(/<div class="qube-pick">\n<span class="qube-pick-text">\n<span class="qube-pick-label" id="qube-tok-pick-1-picked"><\/span>\n<span class="qube-pick-detail"><\/span>/.test(slot));
    assert.ok(/data-qube-button="secondary"[^>]*>Use this one<\/button>/.test(slot));
  });

  it("answers with the match the row holds, as the search's choice", async () => {
    const { run } = await asking(sample("near_match"));
    support.answer(support.data({}));
    const result = await kit.answerQuestion({ runId: run.id, form: { choice: "use", "data[list_id]": "80000002" }, request: { account: tables.Account.find(1) } });
    assert.deepStrictEqual(result, { status: 303 });
    const [sent] = support.fake.received;
    assert.deepStrictEqual([sent.method, sent.path, sent.body], ["POST", "/api/v2/connections/c/workflow-runs/r/decisions", { choice: "use", data: { list_id: "80000002" } }]);
  });

  it("without the script, shows the offered records, the decline and cancel as forms that post", async () => {
    const { html } = await asking(sample("near_match"));
    const visible = [...html.matchAll(/<form([^>]*)>/g)].map((m) => m[1]).filter((at) => !/ hidden/.test(at));
    const ids = (list) => list.map((at) => at.match(/data-qube-choice="([^"]+)"/)[1]);
    assert.deepStrictEqual(ids(visible.filter((at) => at.includes("qube-pick-form"))), ["use:1", "none"]);
    const footer = footerOf(html);
    assert.deepStrictEqual([...footer.matchAll(/<form([^>]*)>/g)].map((m) => [m[1].match(/data-qube-choice="([^"]+)"/)[1], m[1].match(/method="(\w+)"/)[1], / hidden/.test(m[1])]), [["cancel", "post", false]]);
  });

  it("marks the search box after QuBe Sync refused the search's answer", async () => {
    const refusal = { token: "tok", choice: "use", message: "That answer couldn't be used: that customer is inactive", values: {} };
    const { html } = await asking(sample("near_match"), { refusal });
    assert.ok(html.includes(`<p class="qube-error" role="alert" id="qube-error-tok">That answer couldn&#39;t be used: that customer is inactive</p>`));
    const search = html.match(/<form class="qube-choice qube-search-inline"[^>]*>[\s\S]*?<\/form>/)[0];
    assert.ok(/<input type="search"[^>]*aria-invalid="true" aria-describedby="qube-error-tok">/.test(search));
  });

  it("keeps the first offered record the main action without a decline, the search box under them", async () => {
    const { html } = await asking(sample("record_search"));
    const picks = html.split("qube-picks")[1].split("qube-search-inline")[0];
    assert.deepStrictEqual([...picks.matchAll(/data-qube-choice="([^"]+)"/g)].map((m) => m[1]), ["use:1", "use:2", "use:3", "use"]);
    assert.strictEqual(html.match(/data-qube-button="primary"/g).length, 1);
    assert.ok(form(html, "use:1").includes(`data-qube-button="primary"`));
    assert.ok(/<\/div>\n<form class="qube-choice qube-search-inline"[^>]*data-qube-choice="use"/.test(html));
  });

  it("puts a decline with no row of its own just under the offered records, with their weight", async () => {
    const { html } = await asking(sample("choose"));
    assert.ok(/<\/div>\n<div class="qube-choice-alongside">\n<form[^>]*data-qube-choice="none"[^>]*>[\s\S]*?data-qube-button="secondary"/.test(html));
    assert.deepStrictEqual([...footerOf(html).matchAll(/data-qube-choice="([^"]+)"/g)].map((m) => m[1]), ["cancel"]);
    assert.ok(!html.includes(`data-qube-button="primary"`));
  });

  it("leads a name clash with the existing record; the rename waits behind a disclosure", async () => {
    const { html } = await asking(sample("name_clash"));
    const row = form(html, "use_existing");
    assert.ok(row.includes(`>RIVERBEND ELECTRIC</span>`));
    assert.strictEqual(row.split("qube-pick-line")[1].match(/qube-detail-part/g).length, 3);
    assert.deepStrictEqual([...row.matchAll(/<span class="qube-pick-fact-label">([^<]+)<\/span>/g)].map((m) => m[1]), ["Company", "Balance", "Added"]);
    assert.ok(row.includes(`<span class="qube-pick-fact"><span class="qube-pick-fact-label">Company</span> Riverbend Electric LLC</span>`));
    assert.ok(!row.includes("qube-pick-description"));
    assert.ok(/data-qube-button="primary"[^>]*>Use existing<\/button>/.test(row));
    assert.ok(!html.includes("qube-choice-divider"));

    const disclosure = html.match(/<details class="qube-choice-disclosure" data-qube-disclosure>[\s\S]*?<\/details>/)[0];
    assert.ok(disclosure.includes(`<summary class="qube-choice-button" data-qube-button="ghost">or add it under another name…</summary>`));
    assert.ok(/data-qube-choice="rename"[\s\S]*<button type="submit" class="qube-choice-button" data-qube-button="primary">/.test(disclosure));
    assert.deepStrictEqual([...footerOf(html).matchAll(/data-qube-choice="([^"]+)"/g)].map((m) => m[1]), ["cancel"]);
  });

  it("opens the name clash's rename on what was typed when QuBe Sync refused it", async () => {
    const refusal = { token: "tok", choice: "rename", message: "That answer couldn't be used: that name is taken", values: { name: "Riverbend" } };
    const { html } = await asking(sample("name_clash"), { refusal });
    assert.ok(/<details class="qube-choice-disclosure" data-qube-disclosure open>[\s\S]*value="Riverbend"/.test(html));
  });

  it("fills a refused field only from the refusal's own values, never the prototype", async () => {
    const prompt = { token: "tok", message: "?", choices: [{ id: "go", label: "Go", role: "answer", fields: [{ name: "constructor", type: "string", label: "C" }, { name: "toString", type: "string" }] }] };
    const { html } = await asking(prompt, { refusal: { token: "tok", choice: "go", message: "No", values: {} } });
    assert.ok(!/name="data\[constructor\]" value=/.test(html) && !/name="data\[toString\]" value=/.test(html));
    assert.ok(/name="data\[constructor\]"[^>]*aria-invalid="true"/.test(html));
  });

  it("leaves a question without offered records or a promoted row as it was", async () => {
    const p = sample("near_match");
    const noRoles = { ...p, choices: p.choices.map(({ role, ...rest }) => rest) };
    for (const prompt of [sample("enum_select"), sample("refusal"), noRoles]) {
      const { html } = await asking(prompt);
      assert.ok(!/qube-search-inline|qube-choice-alongside|qube-choice-disclosure/.test(html));
    }
  });
});

describe("kit: the question's button row and fields", () => {
  it('starts a select on "Choose…", and gives a search box its words for a question that changed', async () => {
    let { html } = await asking(sample("enum_select"));
    assert.ok(/<select[^>]*class="qube-select"[^>]*><option value="">Choose…<\/option>/.test(html));
    ({ html } = await asking(sample("near_match")));
    assert.ok(html.includes(`data-qube-text-search-changed="This question has changed. Reload the page to see the latest."`));
  });

  it("puts a lone form's submit and the exits in one row: cancel at the start, the rest at the end", async () => {
    const p = sample("refusal");
    const { html } = await asking({ ...p, choices: [...p.choices, { id: "skip", label: "Skip it", fields: [], role: "decline" }] });
    const rename = form(html, "rename");
    const start = rename.split(`<div class="qube-choice-actions-start">`)[1].split(`<div class="qube-choice-actions-end"`)[0];
    const end = rename.split(`data-qube-actions-end>`)[1];
    const cancelId = openTag(form(html, "cancel")).match(/ id="([^"]+)"/)[1];
    const skipId = openTag(form(html, "skip")).match(/ id="([^"]+)"/)[1];
    assert.ok(start.includes(`<button type="submit" form="${cancelId}" class="qube-choice-button" data-qube-button="ghost" data-qube-exit="cancel" data-qube-choice-role="cancel">`));
    assert.deepStrictEqual([...end.matchAll(/<button type="submit"(?: form="([^"]+)")?[^>]*>([^<]+)</g)].map((m) => [m[1] || null, m[2].trim()]), [[skipId, "Skip it"], [null, "Add it under another name"]]);
    // The exits' own forms are there, empty and hidden; no footer.
    for (const id of ["cancel", "skip"]) {
      const exit = form(html, id);
      assert.ok(openTag(exit).includes(" hidden") && !exit.includes("<button"), id);
    }
    assert.ok(!html.includes("qube-choice-footer"));
  });

  it("keeps the exits in their own row when there are picks, or an exit has a description", async () => {
    let { html } = await asking(sample("choose"));
    assert.ok(/<div class="qube-choice-footer-start">\n<form[^>]*data-qube-choice="cancel"[\s\S]*?<button/.test(html));
    assert.ok(!html.includes("data-qube-exit"));
    const p = sample("name_clash");
    ({ html } = await asking({ ...p, choices: [p.choices[1], { ...p.choices[2], description: "Stop here." }] }));
    assert.ok(/<div class="qube-choice-footer-start">\n<form[^>]*data-qube-choice="cancel"[\s\S]*?<p class="qube-choice-description">Stop here.<\/p>/.test(html));
  });

  it('says "(optional)" after the label of a field that isn\'t required', async () => {
    const p = sample("number_boolean");
    const fields = [
      { name: "name", type: "string", label: "Name", required: true },
      { name: "note", type: "string", label: "Note" },
      { name: "flag", type: "boolean", label: "Taxable" },
    ];
    const { html } = await asking({ ...p, choices: [{ ...p.choices[0], fields }, ...p.choices.slice(1)] });
    const labels = Object.fromEntries([...form(html, "adjust").matchAll(/<label for="[^"]*-(\w+)" class="qube-label">(.*?)<\/label>/g)].map((m) => [m[1], (m[2].match(/qube-optional">([^<]+)/) || [])[1] || null]));
    assert.deepStrictEqual(labels, { name: null, note: "(optional)", flag: null });
  });

  it("hides a rows field and its submit until the script shows them, and says why without it", async () => {
    const { html } = await asking(sample("rows"));
    const proceed = form(html, "proceed");
    assert.ok(/data-qube-rows data-qube-needs-script hidden/.test(proceed));
    assert.ok(/<button type="submit" class="qube-choice-button" data-qube-button="primary" data-qube-needs-script hidden>/.test(proceed));
    assert.ok(/<noscript>[^]*needs JavaScript/.test(proceed));
    assert.ok(/<button type="submit" form="[^"]+"[^>]*data-qube-exit="cancel"[^>]*>/.test(proceed) && !/data-qube-exit="cancel"[^>]* hidden/.test(proceed));
    assert.ok(!proceed.includes("qube-optional"));
  });

  it("gives the rows field's script its step words and button classes", async () => {
    reset({ uiClasses: { button: "btn btn-primary", button_secondary: "btn btn-outline" } });
    const account = tables.Account.add();
    const run = await makeRun(tables.Invoice.add({ number: "1" }), await makeConnection(account), { state: "awaiting_input" });
    await run.update({ question: sample("rows"), links: { decisions: "d" } });
    const html = kit.renderQuestion(run);
    for (const [name, value] of [
      ["step", "%{position} of %{count}"],
      ["back", "Back"],
      ["next", "Next"],
      ["use-for-all-one", "Use for the other record too"],
      ["use-for-all-other", "Use for the other %{count} records too"],
      ["used-for-all-one", "Also filled in on the other record."],
      ["used-for-all-other", "Also filled in on the other %{count} records."],
    ]) {
      assert.ok(html.includes(`data-qube-text-${name}="${value}"`), name);
    }
    assert.ok(html.includes(`data-qube-button-class="qube-choice-button btn btn-primary" data-qube-button-secondary-class="qube-choice-button btn btn-outline"`));
    assert.ok(!/data-qube-row="[^"]+"[^>]* hidden/.test(html)); // every record renders; the script steps them
  });

  it("answers a boolean or number column as its type, ticked or not", () => {
    const choice = {
      id: "proceed",
      fields: [
        {
          name: "records",
          type: "rows",
          columns: [
            { name: "action", type: "string" },
            { name: "taxable", type: "boolean" },
            { name: "price", type: "number" },
          ],
          rows: [
            { key: "a", columns: ["action"] },
            { key: "b", columns: ["action", "taxable", "price"] },
            { key: "c", columns: ["action", "taxable"] },
          ],
        },
      ],
    };
    const posted = { "data[records][a][action]": "use", "data[records][b][action]": "use", "data[records][b][taxable]": "true", "data[records][b][price]": "12.5", "data[records][c][action]": "use" };
    assert.deepStrictEqual(kit.answerData(choice, posted).records, { a: { action: "use" }, b: { action: "use", taxable: true, price: 12.5 }, c: { action: "use", taxable: false } });
  });

  it("takes the array express.urlencoded({ extended: true }) builds for small-integer row keys", () => {
    const qs = require(require.resolve("qs", { paths: [require.resolve("express")] })); // what express.urlencoded({ extended: true }) parses with
    const choice = { id: "proceed", fields: [{ name: "records", type: "rows", columns: [{ name: "action", type: "string" }, { name: "taxable", type: "boolean" }], rows: [{ key: "0", columns: ["action", "taxable"] }, { key: "1", columns: ["action"] }] }] };
    const form = qs.parse("choice=proceed&data[records][0][action]=use&data[records][0][taxable]=true&data[records][1][action]=create");
    assert.ok(Array.isArray(form.data.records));
    assert.deepStrictEqual(kit.answerData(choice, form).records, { 0: { action: "use", taxable: true }, 1: { action: "create" } });
  });

  it("treats an array as unreadable when the row keys aren't exactly 0..n-1, so nothing lands on the wrong row", () => {
    const qs = require(require.resolve("qs", { paths: [require.resolve("express")] }));
    const choice = { id: "proceed", fields: [{ name: "records", type: "rows", columns: [{ name: "action", type: "string" }], rows: [{ key: "1", columns: ["action"] }, { key: "2", columns: ["action"] }] }] };
    const form = qs.parse("choice=proceed&data[records][1][action]=use&data[records][2][action]=create");
    assert.ok(Array.isArray(form.data.records)); // qs compacts it to indexes 0 and 1
    assert.deepStrictEqual(kit.answerData(choice, form).records, { 1: {}, 2: {} });
  });

  it("browses a search with an empty box, and still asks nothing for one letter", async () => {
    const { run } = await asking(sample("near_match"));
    support.answer(support.data([{ value: "1", label: "Acme" }]));
    const request = { account: tables.Account.find(1) };
    const empty = await kit.searchQuestion({ runId: run.id, field: "list_id", q: "", request });
    assert.deepStrictEqual([empty.status, empty.json], [200, [{ value: "1", label: "Acme" }]]);
    assert.deepStrictEqual(support.fake.received.map((r) => r.query.q), [""]);
    const one = await kit.searchQuestion({ runId: run.id, field: "list_id", q: "a", request });
    assert.deepStrictEqual([one.json, support.fake.received.length], [[], 1]);
  });
});
