# qubesync (Node)

The [QuBe Sync](https://qubesync.com) v2 API client, and webhook verification and parsing:
QuickBooks Desktop through qubesync.com. Plain JavaScript, zero dependencies, Node 16.17 and
later, CommonJS and ESM, TypeScript declarations included. API docs: https://docs.qubesync.com.
For an Express app, [the integration kit](#the-integration-kit-qubesynckit-and-qubesyncexpress) is
the webhook endpoint, onboarding, the question routes and the tables behind them, ready to mount.

```bash
npm install qubesync
```

## The v2 client

Make one client with your app's API key. The library never reads the environment, so pass the
key in (and hold a sandbox and a production client at once if you need both):

```js
const { Client, APIError } = require("qubesync"); // or: import { Client, APIError } from "qubesync";

const qube = new Client({ apiKey: process.env.QUBE_API_KEY });
```

`new Client({ apiKey, baseUrl = "https://qubesync.com", connectTimeout = 5000, timeout = 30000, maxRetries = 2, totalTimeout = 60000, onRetry })`.
Timeouts are in milliseconds: `connectTimeout` to open the connection, `timeout` for the socket to
sit idle waiting for the answer, and `totalTimeout` for the whole call (see below). Every method returns a Promise of the response's `data`, with
the API's own snake_case keys (`webhook_url`, `total_pages`), or `null` for an empty answer.

### Onboarding a customer

```js
const connection = await qube.createConnection({ webhookUrl: "https://app.example.com/webhooks/qube", name: "Acme" });
// Store connection.id, and send your customer to connection.links.onboarding.
// A connection.connected webhook arrives once their Web Connector checks in.

const fresh = await qube.regenerateOnboarding(connection.id); // a new onboarding link
```

`createConnection({ webhookUrl, type: "simulated" })` makes a connection to a simulated
QuickBooks company file instead, connected as it's made (`connection.connected` comes at once), for
testing without a Windows computer.

A connection's `links.company_file` is a page where the customer switches the connection to
another company file (`null` for a simulated connection). Offer it as "Use a different company
file" beside your set-up-again link. It expires with `links.onboarding`, and
`regenerateOnboarding(id)` renews both. After a switch QuBe Sync sends
`connection.company_file_changed`: stop using every ListID and TxnID you stored for that
connection (they belong to the old file) and treat it as not connected until
`connection.connected` arrives again. Then query the new file by those ids: keep each found under
the same name (a renamed, moved or copied file keeps most of them), ask your customer about each
found under another name, and treat the rest as not in QuickBooks. The kit does all of this for
you ([A different company file](#a-different-company-file)).

Also `getConnection(id)`, `listConnections()`, `updateConnection(id, { webhookUrl, name })`,
`deleteConnection(id)`, and for setup without hosted onboarding `setPassword(id, { password })`
(leave `password` out to have one generated) and `getQwc(id)` (the QWC file's XML, a string).

### Starting a run and answering its question

```js
const run = await qube.startRun(connectionId, "customer_sync", { customer: { name: "Acme" } }, {
  reference: "customer-1042", // your own id for the run, and its Idempotency-Key
  webhookUrl: "https://app.example.com/webhooks/qube",
});

// Later, in the workflow_run.awaiting_input webhook (event.prompt), answer by choice:
await qube.answer(event.prompt.links.decisions, { choice: "use_existing", data: { customer: "80000001-1700000000" } });
// A question's record field: search QuickBooks with the prompt's search link.
const matches = await qube.search(event.prompt.links.search, { field: "customer", q: "Acm" });
```

Also `getRun(runUrl)` (a run's `links.run`) or `getRun(connectionId, runId)`,
`listRuns(connectionId, { reference, state, outcome })`, `cancelRun(run.links.cancel, { reason })`,
`redeliverRun(connectionId, runId)` and `runEvents(connectionId, runId, { after, limit })`, which
returns the whole body, `{ data, next_after }`.

`redeliverRun` has QuBe Sync send the run's latest event again (its ending, or the question it's
waiting on) to the run's webhook URL, signed, with the revision it carries: for an app that missed
it, or was down for longer than the webhook retries. It resolves to `{ run_id, event, revision,
webhook_url }`; a run with nothing to send yet answers 409 (`APIError`, code
`nothing_to_redeliver`), and one asked again too soon 429.

Links (`links.run`, `links.decisions`, `links.search`, `links.cancel`) are used as they come, query
string included. A link on another origin than the client's `baseUrl` (scheme, host and port) is
refused with a `TypeError` before any request, so the API key only ever goes to QuBe Sync.

### Typed workflow starts

`npx qubesync workflows` fetches your app's workflow input types (`GET /api/v2/workflows/types`)
and writes them as a module you check in, `qube-workflows.js` with its types in
`qube-workflows.d.ts`: a start method per workflow, and per branch of its input, whose operation
bodies have the same types and field docs as the operation methods below.

```sh
QUBE_API_KEY=... npx qubesync workflows           # qube-workflows.js, qube-workflows.d.ts
QUBE_API_KEY=... npx qubesync workflows --check   # in CI: exits 1 when the file is out of date
```

```js
const { Client } = require("qubesync");
const { setClient, addTransaction } = require("./qube-workflows");

setClient(new Client({ apiKey: process.env.QUBE_API_KEY })); // once, at boot

await addTransaction.invoice(connectionId, {
  customer_ref: { list_id: "80000001-1700000000" },
  invoice_line_add: [{ item_ref: { full_name: "Consulting" }, amount: 100 }],
}, {
  adds: [{ kind: "customer", add: { name: "Acme Ltd" } }],
  reference: `invoice-${invoice.id}`,
  webhookUrl: "https://myapp.example/qube/runs",
});

// The input alone, for start or a qubesync/kit Operation's input (an AddTransactionInvoiceInput):
addTransaction.invoiceInput(params, { adds });
```

- A workflow whose input has branches (add_transaction's `operation`, upsert's `kind`) gets one
  method per branch, named by the branch (camelCased: `upsert.itemService`), with the
  discriminator filled in. A workflow's one operation body (add_transaction's `params`) comes
  second in every branch; the other inputs go in the options object, camelCased (`txnId` for
  `txn_id`; the input keeps the snake_case key), and so does every input of a workflow with two
  bodies (upsert's `add` and `update`). `start(connection, input, options)` takes any branch's
  input. A workflow without branches gets `start(connection, { ...inputs, reference, webhookUrl })`
  and `input({ ...inputs })`. Each `*Input` leaves out null and undefined values. `connection` may
  be anything with a `qubeId` (a qubesync/kit `Connection`).
- Each start takes `reference`, `webhookUrl`, `version` (the published one unless given) and
  `client` (the one `setClient` set unless given), and resolves to the run as `startRun` does. An
  input named like one of those (`version`) is `version_` in the options, and a name JavaScript
  reserves takes a trailing underscore where it would be a variable (`class_` for a workflow named
  `class`).
- The `.d.ts` exports a type per branch's input (`AddTransactionInvoiceInput`) and per workflow's
  (`AddTransactionInput`, the union of its branches'), each operation body that operation's params
  type (`InvoiceCreateParams`, from `qubesync/operations/invoice`), and a nested entry with
  branches (an `adds` item) a union of an interface per branch. An operation newer than your
  qubesync is `Record<string, unknown>`, with a warning when the served operations aren't the
  package's. A field the workflow sets itself (QuBe Sync lists them as `set_by_workflow`: upsert's
  `list_id` and `edit_sequence`) is optional in that body, which then gets a type of its own
  (`RecordPaymentPaymentBody`, `UpsertCustomerUpdateBody`), and its docs say a value given for it
  is overwritten.
- QuBe Sync still checks every start: a field the operation doesn't take is a 422 at the call, its
  error's `path` the body (`input.params`) and its `message` naming the field (`unknown parameter:
  "customer_rf"`).
- `--drafts` types each workflow's draft where it has one, so you can build against a workflow
  before publishing it. The header records the digest and the flag, and `--check` fetches with the
  same flag, sending the digest as `If-None-Match`. When QuBe Sync can't be reached or answers 5xx,
  `--check` warns and exits 0; a 401 exits 1.
- `--output PATH` chooses the module (its types go beside it; a `.cjs`, for a package with
  `"type": "module"`, gets a `.d.cts`); `QUBE_BASE_URL` another host, with or without `/api/v2`.
- The generated module requires nothing and runs on Node 16. `qubesync/workflow-types` has the
  renderer (`render(document, { source })`) and `check` for a script of your own; the client call
  is `qube.workflowTypes({ includeDrafts, etag })`, which resolves to `NOT_MODIFIED` on a 304.

### Queueing an operation

Every QuickBooks operation is a method, entity then action: `create`, `update`, `query`, `delete` or
`execute`. Each takes the connection id, the params (the API's own snake_case fields) and
`{ webhookUrl, idempotencyKey }`, and resolves to the queued request; the answer arrives at
`webhookUrl`.

```js
// POST /connections/{id}/customers
const queued = await qube.customer.create(connectionId, {
  name: "Acme",
  bill_address: { addr1: "1 Main St", city: "Austin", state: "TX", postal_code: "78701" },
}, { webhookUrl: "https://app.example.com/webhooks/qube" });

// GET /connections/{id}/invoices: a query's params go in the query string.
await qube.invoice.query(connectionId, {
  modified_date_range_filter: { from_modified_date: "2026-10-01T00:00:00Z" },
  include_line_items: true,
}, { webhookUrl: "https://app.example.com/webhooks/qube" });

await qube.customerMsg.query(connectionId, {}, { webhookUrl: "https://app.example.com/webhooks/qube" });
await qube.txnVoid.execute(connectionId, { txn_id: "1A2B-1700000000", txn_void_type: "Invoice" }, {
  webhookUrl: "https://app.example.com/webhooks/qube",
});
```

Each entity's module loads the first time you use it (`qube.customer`), so the 124 of them cost
nothing until then. A bundled app can import one alone:
`const { Customer } = require("qubesync/operations/customer"); new Customer(qube).create(...)`.

The types are in `operations/<entity>.d.ts` (and nested ones shared between entities in
`operations/types.d.ts`): every field with its description, required where QuickBooks requires it,
enums as literal unions, so an editor completes and checks the params. Each method's doc says whether
QuickBooks answers in pages (each page comes as its own webhook) and links its
[API reference](https://docs.qubesync.com) page. They're generated from the QuBe Sync operations
manifest (`node scripts/generate-operations.js`), not written by hand.

`queue(operationId, connectionId, params, { webhookUrl, idempotencyKey, method, path })` queues an
operation by its id, the same as the method: `qube.queue("customer.create", connectionId, params, options)`.
For an operation newer than this version, pass `method` and `path` (relative to the connection):
`qube.queue("widget.create", connectionId, params, { webhookUrl, method: "POST", path: "widgets" })`.

qbXML as written:

```js
await qube.queueQbxml(connectionId, requestXml, { webhookUrl: "https://app.example.com/webhooks/qube" });
```

Also `getRequest(connectionId, id)` (or `getRequest(url)`), `requestPages(connectionId, id)`, `discardRequest(connectionId, id)`,
and `listRequests(connectionId, { page, pageSize, state, webhookState, sort, sortDirection, searchPhrase })`,
which returns the whole body, `{ data, meta: { page, total_pages } }`. To walk every page:

```js
for await (const request of qube.eachRequest(connectionId, { state: "errored" })) {
  console.log(request.id);
}
```

### Anything else

`request(method, pathOrUrl, body, { query, headers })` sends any v2 call, a path under `/api/v2`
(`"/workflows"`) or a same-origin URL, and returns the parsed body whole.

### Retries and idempotency

A request that's safe to send again (a GET, PUT or DELETE, or one with an `Idempotency-Key`) is
retried up to `maxRetries` times, 0.5 s then 1 s apart, when the connection fails or times out, or
QuBe Sync answers 429, 502, 503 or 504 (a 429 or 503's `Retry-After` is honoured, up to 30 s).

- `startRun` sends `reference` as the Idempotency-Key, so a retried start never starts two runs.
- Every operation method, `queue` and `queueQbxml` take `idempotencyKey`; left out, the client makes
  a UUID per call and sends it again on that call's retries, so a retry never queues a request twice.
- `answer` is retried when its link has a `prompt_token` (a run's `links.decisions` always does
  while it asks). A retry after a lost answer may reject with a `409` whose `code` is
  `prompt_changed`: the question has been answered, by the first attempt or by someone else.
  Without a `prompt_token` it's sent once, since a repeat could be taken for the run's next question.
- The other POSTs (`createConnection`, `cancelRun`, `setPassword`, `getQwc`,
  `regenerateOnboarding`, `discardRequest`) are sent once.
- A retried DELETE (`deleteConnection`, or `request("DELETE", ...)`) that gets a `404` resolves to
  `null`, as a 204 would, when an earlier attempt's answer was lost after the request could have
  arrived (a read timeout, a connection reset after it opened, a 502 or 504): that attempt may have
  deleted it. Any other 404 still rejects, including a retry's after a refused connection, a
  connect timeout, a 429 or a 503.

A call returns or rejects within `totalTimeout` (60 s), retries and their waits included: each
attempt's timeouts are cut to the time left, and a retry is skipped (the last answer or error
rejects) when its wait, a `Retry-After` included, would leave under a second. Pass `maxRetries: 0`
for calls made while a user waits on a page, if 60 s is too long.

`onRetry` is called before each retry's wait with a frozen object: `attempt` (1, 2...),
`maxRetries`, `delayMs`, `elapsedMs`, `method`, `url` (without its query string), and `status` for
a retried status or `error` for a network failure or timeout (the other is `null`). It's never
given the API key, headers or body, and it isn't called when no retry is made. Anything it throws
stops the call, which rejects with that error:

```js
const qube = new Client({
  apiKey: process.env.QUBE_API_KEY,
  onRetry: ({ attempt, maxRetries, delayMs, method, url, status, error }) =>
    console.warn(`QuBe Sync retry ${attempt}/${maxRetries} in ${Math.round(delayMs)} ms: ${method} ${url} (${status ?? error.code})`),
});
```

### Errors

Any answer outside 2xx rejects with `APIError`:

```js
try {
  await qube.answer(decisionsUrl, { choice: "create" });
} catch (error) {
  if (!(error instanceof APIError)) throw error; // Node's own error: the connection failed after the retries
  error.status;    // 409
  error.code;      // "prompt_changed", when errors carries a code
  error.errors;    // the body's errors as parsed: a sentence, { detail, code }, fields, or [{ path, message }]
  error.message;   // "QuBe Sync answered 409: ...", one line, safe to log
  error.body;      // the raw body
  error.requestId; // the x-request-id header, for support
}
```

A connection that still fails after the retries rejects with Node's own error (`ECONNREFUSED`,
`ECONNRESET`, or `ETIMEDOUT` for a timeout), unchanged. Neither ever holds the API key, and
`util.inspect(client)` and `JSON.stringify(client)` show only the `baseUrl`. See
[error handling](https://docs.qubesync.com/error_handling).

## Webhooks

Every delivery carries an `X-QUBE-Signature` header: `t=<unix seconds>,v1=<hex>[,v1=<hex>...]`,
one `v1` per active secret while you rotate. `verify` checks it against the **raw** body, then
parses the body into a typed event:

```js
const { verify, SignatureError } = require("qubesync"); // or: import { verify, SignatureError } from "qubesync";

const SECRETS = [process.env.QUBE_WEBHOOK_SECRET]; // add the new secret here while you rotate

function handleDelivery(rawBody, signatureHeader) {
  let event;
  try {
    event = verify(rawBody, signatureHeader, { secrets: SECRETS });
  } catch (error) {
    if (error instanceof SignatureError) return 401; // error.reason: missing | malformed | stale | mismatch
    throw error;
  }

  switch (event.type) {
    case "request":
      // A queued request's answer. Dedupe on (page_request_id, state): event.dedupeKey.
      // A paginated query is done when you hold pages 1..N for the page_request_id.
      if (alreadyProcessed(event.dedupeKey)) return 200;
      saveAnswer(event.pageRequestId, event.page, event.state, event.responseJson, event.error);
      // event.perhapsApplied: timed_out, outcome_unknown or response_too_large (event.errorType).
      // QuickBooks may have applied it: query the record before sending a write again. A query is
      // safe to resend; page a response_too_large one (iterator, smaller max_returned) or narrow it.
      // event.responseXmlOmitted: the body was over 1 MB; await qube.responseXmlFor(event) fetches it.
      break;

    case "workflow_run":
      // awaiting_input, completed, failed or cancelled. Deliveries can arrive out of order:
      // apply one only when it's newer than the revision you stored for the run.
      if (!event.newerThan(storedRunRevision(event.runId))) return 200;
      saveRun(event.runId, event.reference, event.revision, event.runState, event.output, event.prompt);
      // event.headline, event.outcome, event.summary.changes, and when failed, event.error.message.
      break;

    case "notification":
      // Data a run sends along the way. Dedupe on event.dedupeKey (the delivery id);
      // never skip one by revision.
      if (alreadyProcessed(event.dedupeKey)) return 200;
      saveNotification(event.runId, event.name, event.seq, event.data);
      break;

    case "connection":
      // connected, setup_cancelled, stalled, resumed or company_file_changed (event.connected,
      // event.companyFileChanged...). Dedupe on the delivery id and apply only when newer than the
      // connection's stored revision. companyFileChanged: set aside the connection's ListIDs and
      // TxnIDs, and check them on the new file once connected arrives again.
      if (alreadyProcessed(event.dedupeKey) || !event.newerThan(storedConnectionRevision(event.connectionId))) return 200;
      saveConnection(event.connectionId, event.event, event.revision, event.stallReason);
      break;

    case "name_index":
      saveNameIndex(event.connectionId, event.nameIndex);
      break;

    default:
      // "unknown": an event newer than this library. Accept it; event.body has everything.
      break;
  }
  return 200;
}
```

`verify(rawBody, header, { secrets, tolerance = 300, now })`:

- `rawBody` is the body exactly as received, as a `Buffer` or string (a string is signed as its
  UTF-8 bytes). A parsed object throws a `TypeError`: re-serialized JSON never matches.
- `header` is the `X-QUBE-Signature` value. Node lowercases header names, so read
  `req.headers["x-qube-signature"]`.
- `secrets` is one secret or an array of them. An empty or missing list throws a `TypeError`. The
  library never reads the environment.
- `tolerance` is how many seconds the timestamp may be off either way. `now` is unix seconds or a
  `Date` and defaults to the current time.
- On failure it throws `SignatureError`, whose `reason` is `missing`, `malformed`, `stale` or
  `mismatch`, checked in that order. Its message is safe to log: it never holds the secret, the
  signatures or the body.

`parse(rawBody)` builds the same typed event without verifying, for tests and for code that
verified elsewhere.

### Events

Every event has `type`, `event` (or `null` for a request's answer), `timestamp`, `appId`,
`sandbox`, `revision`, `reference`, `dedupeKey` and `body` (the whole parsed body). Missing keys
read as `null`; nothing throws.

| `type` | when | also |
| --- | --- | --- |
| `request` | no `event`, has `page_request_id` | `id`, `pageRequestId`, `state`, `page`, `iterationState`, `responseJson`, `responseXml`, `error`, `errorType`, `links`, `selfLink`, `perhapsApplied`, `responseXmlOmitted`; `dedupeKey` is `"<page_request_id>:<state>"` |
| `workflow_run` | `workflow_run.awaiting_input`, `.completed`, `.failed`, `.cancelled` | `runId`, `reference`, `revision`, `runState`, `workflow`, `workflowId`, `connectionId`, `headline`, `prompt`, `outcome`, `output`, `error` (a `WorkflowRunError`), `summary`, `cancelReason`, `links`, `newerThan(stored)` |
| `notification` | `workflow_run.notification` | `runId`, `reference`, `revision`, `deliveryId`, `seq`, `name`, `state`, `from`, `data`, `headline`; `dedupeKey` is the delivery id; no `newerThan` |
| `connection` | `connection.*` | `deliveryId`, `revision`, `connection`, `connectionId`, `stallReason`, `connected`, `setupCancelled`, `stalled`, `resumed`, `companyFileChanged`, `newerThan(stored)`; `dedupeKey` is the delivery id |
| `name_index` | `name_index.*` | `connectionId`, `nameIndex` |
| `unknown` | anything else | the common fields only |

`newerThan(stored)` is `true` when `stored` is `null` or `undefined`, else `revision > stored`.

A request event is `perhapsApplied` when it `timed_out`, or ended in an `error` whose `errorType` is
`outcome_unknown` (the Web Connector reported an error mid-write) or `response_too_large`
(QuickBooks ran it, but its answer was too big to keep). QuickBooks may have saved it, so look
before you send a create or an update again. A query is safe to resend; page a `response_too_large`
one (`iterator` and a smaller `max_returned`), or narrow it when QuickBooks doesn't page it. Other
errors, such as `quickbooks_business_error`, `xml_error` or a read's `unexpected_error`, are not,
and neither is a `discarded` request.

A request event whose body would be over 1 MB comes with `responseXml` null, `responseXmlOmitted`
true and `selfLink` (its `links.self`). `responseJson` always comes. `await qube.responseXmlFor(event)`
returns the event's `responseXml`, or fetches it from `selfLink` when it was omitted;
`qube.getRequest(event.selfLink)` returns the whole request. `links.self` may be a v1 or a v2 URL,
depending on whether the request was queued through v1 or v2.

Workflow run and notification events have `headline`, one plain sentence for a person (a log line,
a status on your page). Never parse it: branch on `event`, `outcome`, `output` and `error`.
`workflowId` is the workflow's id, null once that workflow is deleted and for a built-in chart.

A failed run's `error` is a `WorkflowRunError` with `code` (QuickBooks' status code, such as 3100),
`type` (a stable name to branch on, such as `name_in_use`), `message` (safe to show),
`quickbooksMessage` and `hint`; all but `message` may be null. `String(event.error)` is the message.
An error from an older server, a string, reads as one with only `message`; `event.body.error` is
the raw value. `JSON.stringify(event.error)` keeps every field with the wire's keys
(`quickbooks_message`), so it can be stored as it is.

Each outcome has its own `output`, with only the keys that ending sets; read `event.outcome`, not
`output.outcome`. `push_records` ends `pushed` or `pushed_with_errors`, with `output.items` (one per
record, a failed one with its own `error` object) and `output.counts`. On the endings,
`summary.changes` lists what the run changed in QuickBooks. `links` holds only the links that work:
`decisions` and `search` only while the run is `awaiting_input`, `cancel` until it ends. The library
passes `output`, `summary` and `prompt` through as they come.

### Express

Verify before any JSON body parser touches the request: mount `express.raw` on the webhook route
so `req.body` is the raw `Buffer`.

```js
const express = require("express");
const { verify, SignatureError } = require("qubesync");

const app = express();

app.post("/webhooks/qube", express.raw({ type: "application/json" }), (req, res) => {
  let event;
  try {
    event = verify(req.body, req.get("X-QUBE-Signature"), { secrets: [process.env.QUBE_WEBHOOK_SECRET] });
  } catch (error) {
    if (error instanceof SignatureError) return res.sendStatus(401);
    throw error;
  }
  // Route by event.type as above, then answer quickly.
  res.sendStatus(200);
});
```

## The integration kit: `qubesync/kit` and `qubesync/express`

Everything an Express app's QuBe Sync integration has that's the same in every app:

- tables of its own, kept through your app's **store**: your customers' **connections** (an
  account can have several, one per company file), the **runs** your app starts (and any
  [plain **requests**](#plain-requests)), the notifications each run has taken, the **QuickBooks
  ids** it learns and each sync's mark, each kept against its connection;
- onboarding: make a connection for the signed-in account, send one of its connections back
  through QuBe Sync's setup, or disconnect one;
- the webhook endpoint (verify the signature, find the row, enqueue) and its job (check the event
  is that run's or that connection's, apply it, call your handler);
- the question routes (answer by choice, search a record field), a start sent again, a stuck
  run's latest event sent again, and their HTML;
- each record's [sync status](#sync-status), worked out from those tables, and SQL conditions for
  list pages;
- `Operation`, `PlainRequest` and `ConnectionEvents`, the bases of your classes.

Your app keeps its own code, which this package never names, in `quickbooks-desktop/`: one config
file, a store, an operation class per way it starts a workflow, and a class for a connection's
events. Your own tables need no QuBe columns. `npm update qubesync` updates the rest; don't copy it
into your app. `qubesync/kit` is framework-free; `qubesync/express` mounts it in Express 4 or 5.

```bash
npm install "qubesync@>=0.3.0" express
```

The environment, read at first use: `QUBE_API_KEY`, `QUBE_URL` (default `https://qubesync.com`) and
`QUBE_WEBHOOK_SECRET`, which `qube env --write .env` writes, and `QUBE_WEBHOOK_URL`, the base of
every run's and connection's webhook URL: `qube listen --write-env .env` writes it in development,
and in production it's your app's `/webhooks/qube`.

### The store: `quickbooks-desktop/store.js`

Node has no standard ORM, so the kit says what a store does and your app's store does it, on your
database and your query builder. The integration kit generates one for your stack; `memoryStore()`
is one for tests. A store is plain reads and writes, each async; what they mean (an id that moves
between records, the item family's fallback, a notification taken once) is the kit's, above the
store, so every store behaves alike.

The tables are `qubesync/kit/schema.sql` (PostgreSQL, with notes for MySQL and SQLite):
`qube_connections`, `qube_runs`, `qube_notifications`, `qube_quickbooks_records`,
`qube_sync_marks`, `qube_requests` and `qube_request_deliveries`, the same as qube_rails'
migrations. Rows are camelCase in JavaScript (`STORE_COLUMNS` maps each field to its column);
`input`, `error`, `question`, `links` and `params` are JSON kept as text; times are `Date`s.

| Method | What it does |
| --- | --- |
| `transaction(fn)` | `fn(tx)` in a transaction, with the store bound to it (a savepoint when called on `tx`); rolled back when `fn` throws |
| `createConnection(fields)` / `getConnection(id)` / `updateConnection(id, changes)` | a `qube_connections` row; `update` answers the row as written, or `null` |
| `ownedBy(ownerType, ownerId)` | an owner's connections, newest first |
| `withConnectionLock(id, fn)` | `fn(tx, row)` in a transaction holding the row's lock (`SELECT ... FOR NO KEY UPDATE`), with the row as it is now or `null`; re-entrant in its own transaction |
| `createRun(fields)` / `getRun(id)` / `updateRun(id, changes)` | a `qube_runs` row; `updateRun` writes the `updatedAt` it's given (each start stamps one), else now |
| `latestRun(recordType, recordId, operation, { connectionId })` | a record's newest run of an operation (on that connection, with `connectionId`), or `null` |
| `withRunLock(id, fn)` | as `withConnectionLock`, for a run |
| `once(runId, deliveryId, fn)` | runs `fn` unless the run has taken that delivery id (`qube_notifications`), in the same transaction, and answers whether it ran |
| `findQuickbooksRecords(where, { limit, lock })` | `qube_quickbooks_records` rows by `connectionId` and any of `id`, `qbKind`, `list`, `qbId`, `recordType`, `recordId`, in id order; `where.state` (`LINK_STATES`) narrows to `"current"` (`stale_since`, `missing_since` and `review_since` all `NULL`), `"stale"`, `"missing"` or `"review"` (that column not `NULL`) |
| `createQuickbooksRecord(fields)` / `updateQuickbooksRecord(id, changes)` / `deleteQuickbooksRecord(id)` | |
| `updateQuickbooksRecords(where, changes)` | writes `changes` to every row `where` matches (as `findQuickbooksRecords` takes it), and answers how many |
| `countQuickbooksRecords(where)` / `quickbooksRecordKinds(where)` | how many rows `where` matches; their distinct `qbKind`s (`SELECT COUNT(*)`, `SELECT DISTINCT qb_kind`), so a link check never loads every stale row |
| `deleteConnection(id)` | deletes the connection's runs (their notifications cascade), requests (their deliveries cascade), QuickBooks ids and sync marks, then the row; the kit calls it in a transaction |
| `hasWorkGoing(connectionId, { endedStates, ignoringOperationPrefix })` | whether the connection has a run whose `state` isn't one of `endedStates`, or a request with no `endedAt` (one whose `operation` starts with `ignoringOperationPrefix`, the kit's own link checks, aside) |
| `recentRequests({ connectionId, operation, since, limit })` | the connection's requests of `operation` made at or after `since` when given, newest first (id descending), at most `limit` (a link check's recent tries) |
| `getSyncMark(connectionId, workflow)` | the `qube_sync_marks` row, or `null` |
| `deleteSyncMarks(connectionId)` | deletes every mark of the connection |
| `advanceSyncMark(connectionId, workflow, startedAt)` | writes the mark, or moves it to `startedAt` when that's later: never back (`INSERT ... ON CONFLICT (connection_id, workflow) DO UPDATE ... WHERE started_at < EXCLUDED.started_at`) |
| `pruneRuns({ states, before, limit })` | deletes up to `limit` runs in `states` whose `COALESCE(ended_at, updated_at)` is before `before`, and answers how many |
| `pruneRequests({ before, limit })` | deletes up to `limit` requests whose `ended_at` is before `before`, and answers how many |
| `createRequest(fields)` / `getRequest(id)` / `updateRequest(id, changes)` | a `qube_requests` row; `updateRequest` writes the `updatedAt` it's given (a link check's touch), else now |
| `latestRequest(recordType, recordId, operation, { connectionId })` | as `latestRun`, for requests |
| `withRequestLock(id, fn)` | as `withConnectionLock`, for a request |
| `takeRequestDelivery(requestId, dedupeKey, { page, state })` | inserts the `qube_request_deliveries` row unless `(request_id, dedupe_key)` is taken (`ON CONFLICT DO NOTHING`), in the caller's transaction, and answers whether it did |
| `findRequestDeliveries(requestId)` | a request's deliveries, in id order |

A write that breaks one of `schema.sql`'s unique keys throws `StoreConflict`. An id from a URL
that isn't a valid id (`"abc"`, for a row or `findQuickbooksRecords`' `where.id`) finds nothing.
Every callback a store takes (`transaction`, `once` and the three locks) must run in the caller's
async context, as a plain promise chain does: the kit holds an old company file's links for its
handler with an `AsyncLocalStorage`, and a driver that calls back from a pooled socket's own
context would lose it (the old file's links would be written current, a new file's held). The suite
checks it. Check your store with the suite, from a test file of
its own; with `query`, it checks the [sync status SQL conditions](#sync-status) on your database
too:

```js
// test/qube-store.test.js
const storeTests = require("qubesync/kit/store-tests");
const { makeStore } = require("../quickbooks-desktop/store");

storeTests(async () => makeStore(await freshTestDatabase()), {
  query: async (store, sql) => (await store.pool.query(sql)).rows, // your driver's
  dialect: "postgres", // or "mysql", "sqlite"
});
```

Tables made from an earlier `schema.sql` need its two sync status indexes:

```sql
CREATE INDEX index_qube_runs_on_connection_record_and_state ON qube_runs (connection_id, record_type, record_id, operation, state);
CREATE INDEX index_qube_quickbooks_records_on_connection_and_record ON qube_quickbooks_records (connection_id, record_type, record_id);
```

and, from 0.3.0, the `qube_sync_marks`, `qube_requests` and `qube_request_deliveries` tables, with
their indexes: copy those three `CREATE TABLE`s and their `CREATE INDEX`es from `schema.sql`.

**Upgrading to 0.4.0.** Before 0.4.0 serves any traffic, add these columns (every link read
filters on them, so without them every link reads as unknown and every sync fails), and give your
store `updateQuickbooksRecords`, `countQuickbooksRecords`, `quickbooksRecordKinds`, `recentRequests`,
`deleteSyncMarks`, `hasWorkGoing`'s `ignoringOperationPrefix` and `findQuickbooksRecords`'
`where.state` and `where.id`, and
keep the new fields (`connectionType`, `companyFileChangedAt`, `companyFileRevision`, `headline`,
`staleSince`, `missingSince`, `reviewSince`, `reviewName`). `configure` refuses a store without the
five new methods; run `qubesync/kit/store-tests` against yours.

```sql
ALTER TABLE qube_connections ADD COLUMN connection_type varchar(20) NOT NULL DEFAULT 'realtime';
ALTER TABLE qube_connections ADD COLUMN company_file_changed_at timestamp;
ALTER TABLE qube_connections ADD COLUMN company_file_revision integer;
ALTER TABLE qube_runs ADD COLUMN headline text;
ALTER TABLE qube_quickbooks_records ADD COLUMN stale_since timestamp;
ALTER TABLE qube_quickbooks_records ADD COLUMN missing_since timestamp;
ALTER TABLE qube_quickbooks_records ADD COLUMN review_since timestamp;
ALTER TABLE qube_quickbooks_records ADD COLUMN review_name varchar;
```

Existing connections take `connection_type` `'realtime'`, as qube_rails' migration gives them (it
was onboarding's only type before); a standard one is corrected by its next event or
`connection.refreshType()`, so the column means the same in a Rails app and a Node one. On MySQL
write `datetime(6)` for `timestamp` and `varchar(255)` for a `varchar` with no length, and say `NULL`
on the timestamp columns (`ADD COLUMN stale_since datetime(6) NULL`): with
`explicit_defaults_for_timestamp` off, MySQL makes an unqualified timestamp column `NOT NULL`.

**Upgrading past 0.4.** A link's QuickBooks record kind is `qbKind` in JavaScript and `qb_kind` in
`qube_quickbooks_records` (it was `kind`), as in qube_rails. Rename the column before the new
version serves traffic; the rename keeps the rows and the unique index on them (PostgreSQL, MySQL
8.0+ and SQLite 3.25+), and your store maps `qbKind` to it (`STORE_COLUMNS` has it):

```sql
ALTER TABLE qube_quickbooks_records RENAME COLUMN kind TO qb_kind;
```



### The config file: `quickbooks-desktop/config.js`

The only place the kit reads your app from. A setting it needs and you haven't written throws
`NotConfigured` the first time it's needed, naming this file, so nothing silently passes.

```js
const { configure } = require("qubesync/kit"); // or: import { configure } from "qubesync/kit";

const { Account, Customer, Invoice } = require("../models");
const store = require("./store");
const CreateInvoice = require("./create-invoice");
const ConnectionEvents = require("./connection-events");

const MODELS = { Account, Customer, Invoice };

module.exports = configure({
  store,
  operations: { create_invoice: CreateInvoice },
  connectionEvents: ConnectionEvents,
  currentAccount: (req) => (req.user ? Account.findByPk(req.user.accountId) : null),
  // Your record of a type the kit kept (a run's, a connection's owner, a linked QuickBooks id).
  findRecord: (type, id) => (MODELS[type] ? MODELS[type].findByPk(id) : null),
  // Optional: a durable queue (below).
  // enqueue: (delivery) => queue.add("webhook", delivery, { attempts: 10 }),
});
```

| Setting | What it is | Default |
| --- | --- | --- |
| `store` | your store | none: throws |
| `operations` | slug → `Operation` or `PlainRequest` class (each class's static `slug` is its key) | none: throws |
| `connectionEvents` | your `ConnectionEvents` class | none: throws |
| `currentAccount` | `(req) → account`: the signed-in customer's account, which owns its connections. `null` answers 401. | none: throws |
| `authorizeQuestion` | `(req, record, run) → true` when the signed-in user may answer or search that run's question, or send its start again. The run carries its `operation` and its `connection` (whose `ownerType` and `ownerId` say who connected it). Only `true` allows; anything else answers 404 (search: `[]` with 404), as for a missing run, and is logged. | allows only when `currentAccount` owns the run's connection (compared by type and id, so a null account, or one with no id, never matches); with neither this nor `currentAccount` set, throws `NotConfigured` naming the config file (a 500), as any unset setting does |
| `recordType` | `(record) → type`: the type a row keeps for one of your records | its class's name (a plain object, as Prisma returns, needs this set) |
| `findRecord` | `(type, id) → record`: your record of that type | none: an operation needs its own `findRecord`, and `findLinked` and `owner()` throw |
| `enqueue` | `(delivery) →` hands `{ kind, id, body }` (kind `"run"`, `"connection"` or `"request"`) to your queue; `false` or a throw answers 503 | `job(delivery)` in this process, after the response, with a warning |
| `jobAttempts` | how many times `job()` runs a delivery whose work threw, with a growing wait, before it logs an error and throws | `10` |
| `pruneRunsAfter` | milliseconds ended runs and requests are kept before `pruneRuns()` deletes them: a day (`DAY_MS`) or more ([Storage](#storage)) | `null`: never |
| `connectionType` | the type onboarding creates connections as: `"realtime"` or `"standard"` (anything else throws). Workflows run only on realtime connections, billed as realtime. | `"realtime"` |
| `uiClasses` | your CSS framework's classes by piece, beside the `qube-` ones ([Styling](#styling)) | none |
| `pieces` | your own pieces by name, in place of the kit's ([Styling](#styling)) | the kit's |
| `messages` | your words for the screens and the routes' messages, by key ([Wording and translations](#wording-and-translations)) | English |
| `storyboard` | whether `storyboard()` shows its screens ([The storyboard](#the-storyboard)) | `true` when `NODE_ENV` is `"development"` |
| `apiKey`, `baseUrl`, `webhookSecret`, `webhookUrl` | | the environment above; `webhookSecret` may be a list while one rotates |

The secrets never show: `console.log` and `JSON.stringify` of the settings say only whether each is
set. Set `authorizeQuestion` only to change who may answer: to check more (that this user may see
the record), or less (staff who act for any account):

```js
authorizeQuestion: async (req, record, run) =>
  run.connection.ownerId === String(req.user.accountId) && req.user.canEdit(record),
```

### Mounting the routers: `app.js`

Three routers, each optional, since they mount in different places, and a fourth for development
([the storyboard](#the-storyboard)). Their paths are relative to where they're mounted.

```js
const express = require("express");
const qube = require("qubesync/express"); // or: import { webhooks, connect, questions } from "qubesync/express";
const config = require("./quickbooks-desktop/config");

const app = express();
app.use(qube.webhooks(config)); // before express.json(): the raw body, no sign-in, no CSRF
app.use(express.json());
app.use(requireSignIn); // your sign-in, and your CSRF protection
app.use(qube.connect(config));
app.use(qube.questions(config));
app.use(qube.storyboard()); // GET /qube/storyboard, in development only
```

| Route | What it does |
| --- | --- |
| `POST quickbooks/connections` | Connect, for the signed-in account. Sends its newest connection that has never connected (`pending` or `setup_cancelled`) back through setup, so clicking Connect again doesn't pile up connections. Makes a new one (the row, then QuBe Sync's connection with the row's webhook URL and the `connectionType` setting's type, then its `qubeId`, with an optional `name`) when the account has none, or with `new=1`. `type=realtime` or `type=standard` picks the type (any other answers 422), and only a waiting connection of that type is sent back. Redirects (303) to the setup. With `simulated=1`, outside production, it connects a simulated company file instead (below). |
| `POST quickbooks/connections/:id/onboarding` | One of the signed-in account's connections, back through setup, with its webhook URL brought up to date (or made at QuBe Sync, for a row QuBe Sync never answered). Another account's connection answers 404. |
| `POST quickbooks/connections/:id/company_file` | One of the signed-in account's connections, to QuBe Sync's page for switching it to another company file (its renewed `links.company_file`, else its onboarding). A simulated connection, one QuBe Sync never answered, or another account's answers 404 ([A different company file](#a-different-company-file)). |
| `DELETE quickbooks/connections/:id` | Disconnects one of the signed-in account's connections: QuBe Sync deletes its connection (already gone counts), then the row goes, with its runs, requests, QuickBooks ids and sync marks ([below](#disconnecting)). Goes back (303) with `RUNS_GOING` while a run or request hasn't ended, or `DISCONNECT_NO_ANSWER`; another account's connection answers 404. |
| `POST quickbooks/connections/:id/disconnect` | The same, for an HTML form, which can't send `DELETE`. |
| `POST webhooks/qube/runs/:id` | A run's webhooks. |
| `POST webhooks/qube/connections/:id` | A connection's webhooks. |
| `POST webhooks/qube/requests/:id` | A plain request's webhooks ([Plain requests](#plain-requests)). |
| `POST qube/questions/runs/:id` | Your user's answer to the run's question, from `renderQuestion`'s forms. |
| `GET qube/questions/runs/:id/search` | A record field's matches, as JSON. |
| `POST qube/runs/:id/retry_start` | A start QuBe Sync never confirmed, sent again with the same reference, from `renderRunStatus`. |
| `POST qube/runs/:id/redeliver` | A run that looks stuck: asks QuBe Sync to send its latest event again (`redeliverRun`), from `renderRunStatus`'s "Check for updates". |
| `GET qube/assets/question.js`, `GET qube/assets/qubesync.css` | The behaviour script and the opt-in stylesheet, from `questions()` ([Styling](#styling)). |
| `GET qube/storyboard`, `GET qube/storyboard/:screen` | Every screen with sample data, from `storyboard()`, while the `storyboard` setting is true ([The storyboard](#the-storyboard)). |

The webhook routes verify the signature, answer 404 when the row isn't there, enqueue, and answer
200, or 503 when the enqueue didn't take it. Any content type, up to 5 MB (413 beyond). Each id in
a URL is only a pointer: the job checks the signed event's reference and connection id against the
row (a request's event, its id). A signature that doesn't check out answers 401 and logs its reason, the path and what to
check, never the secret or the body (`SIGNATURE_HINTS`):

| Reason | What to check |
| --- | --- |
| `mismatch` | `QUBE_WEBHOOK_SECRET` (the `webhookSecret` setting) isn't this app's webhook secret: `qube env --write .env` writes it; restart, and QuBe Sync sends it again |
| `stale` | the signature's time is over 5 minutes from this server's clock: check the clock |
| `missing`, `malformed` | no `X-Qube-Signature`, or not `t=<seconds>,v1=<hex>`: it isn't from QuBe Sync |

The question routes, the start retry and the redelivery ask `authorizeQuestion` before anything
else (404 otherwise). What can't go through redirects back to the page (303) with a message for it
to show once ([below](#run-status-and-questions)): a question that changed (QuBe Sync's 409, or any
400, which also forgets it: `QUESTION_CHANGED`), an answer QuBe Sync can't take (422: its
`errors.detail`), a retry of a run that isn't starting (`NOT_STARTING`), and a redelivery that
isn't due (`NOT_QUIET`), refused (`REDELIVERY_REFUSED[409]`, `[429]`) or unanswered (`NO_ANSWER`).
A plain 409 or 422 page would show nothing useful to someone who clicked a button. Those constants
are message keys (`"errors.question_changed"`); the results carry their words, `t(key)`, which the
`messages` setting can change.

Passing `config` (what `configure` returns) makes sure the config file is loaded before the routes
are; a router also takes more settings in its argument. `connect()` and `questions()` parse their
own forms, after your middleware: if your CSRF protection reads its token from the body, mount
`express.urlencoded({ extended: false })` before it. Two buttons cover connecting:

```html
<form method="post" action="/quickbooks/connections"><button>Connect QuickBooks Desktop</button></form>
<form method="post" action="/quickbooks/connections">
  <input type="hidden" name="new" value="1"><input type="hidden" name="name" value="Second file">
  <button>Connect another company file</button>
</form>
```

To test with no Windows computer, a third button connects a simulated QuickBooks company file:
a new row whose QuBe Sync connection (`type: "simulated"`) is connected as it's made, so
`connection.connected` comes at once, and back to the page the button was on rather than to the
setup. Outside production only: with `NODE_ENV=production` it answers 404, so a customer's user
can't connect a fake company file.

```html
<form method="post" action="/quickbooks/connections">
  <input type="hidden" name="simulated" value="1"><button>Connect a simulated company file</button>
</form>
```

### Connections

A `Connection` is one company file: `ownerType` and `ownerId` (your account), `qubeId` (QuBe
Sync's id, `null` until it answers), `name`, `status` (`pending`, `connected`, `setup_cancelled`,
`stalled`), `stallReason`, `revision`, `connectionType` (`realtime`, `standard` or `simulated`,
as Connect made it and its events say; `connection.refreshType()` reads it from QuBe Sync after an
upgrade) and `companyFileChangedAt`. `Connection.ownedBy(account)` lists an account's, and
`Connection.get(id)` finds one. `connection.notCheckingIn()` is a stall because the Web Connector
isn't calling in; `connection.webhookUrl()` is `QUBE_WEBHOOK_URL/connections/<id>`.

A start on a connection known to be `standard()` throws `RealtimeRequired` before anything is
written or sent: workflows run on realtime connections. Connect takes `type=realtime` or
`type=standard` (default the `connectionType` setting; any other answers 422) and sends back
through setup only a never-connected connection of that type.

Its own events update `status`, `stallReason`, `connectionType` and `revision` when the event is for that connection
(`qubeId`) and newer than the last one applied, under the row's lock. Then your class runs, with
`this.connection` and `await this.owner()`.

An event can come before the row has its `qubeId`: a simulated connection sends
`connection.connected` as it's made, before `createConnection` has answered. Such an event finds
QuBe Sync's connection made with the row's webhook URL and keeps its id, or throws `NotReady`, so
the job tries again shortly. Connect does the same for a row left without an id (a crash between
the create and the save), so one row never gets two connections. Adopting lists the app's
connections and takes only the one with the row's webhook URL that has never connected, or is simulated (a
simulated connection connects as it's made, so nobody else can have set it up), was made at
or after the row (its `created_at`, with five minutes allowed for clock difference), and has the
row's name when the row has one; if two qualify it takes neither, and one with no `created_at` is
never adopted.

```js
// quickbooks-desktop/connection-events.js
const { ConnectionEvents } = require("qubesync/kit");

class QuickbooksConnectionEvents extends ConnectionEvents {
  // QuickBooks is connected: start syncing.
  async connected(event) {
    await InitialImport.start(await this.owner(), this.connection);
  }

  // They chose "Cancel setup": offer to set it up again.
  async setupCancelled(event) {
    this.logEvent(event);
  }

  // this.connection.stallReason: "not_checking_in" (turn on the QuickBooks computer and check the
  // Web Connector runs) or "quickbooks_unavailable" (open QuickBooks with the company file).
  async stalled(event) {
    await mailer.quickbooksStalled(await this.owner(), this.connection);
  }

  async resumed(event) {
    this.logEvent(event);
  }
}

module.exports = QuickbooksConnectionEvents;
```

#### Disconnecting

```html
<form method="post" action="/quickbooks/connections/42/disconnect"><button>Disconnect</button></form>
```

Disconnecting deletes QuBe Sync's connection (the Web Connector stops syncing that company file; a
404 counts as gone), then, in one transaction, calls your class's `disconnected()`, where you
delete your own rows that point at the connection, and deletes the row with its runs, requests,
QuickBooks ids and sync marks (`connection.disconnect()`). `this.store` there is that
transaction's, and a throw rolls it all back. It's refused while a run
or request hasn't ended (`RUNS_GOING`: "It has a run or request that hasn't ended: wait for it, or
answer its question, first."), and when QuBe Sync doesn't answer, nothing is deleted
(`DISCONNECT_NO_ANSWER`). Show the message with `takeError`.

```js
// in your ConnectionEvents class
async disconnected() {
  await Sync.destroy({ where: { connectionId: this.connection.id } }); // your rows that point at it
}
```

#### A different company file

A customer whose company file was renamed, moved, restored or replaced chooses "Use a different
company file" for the connection: `POST quickbooks/connections/:id/company_file` (`switchCompanyFile`)
renews the connection's links and sends them to its `links.company_file` (404 for a simulated
connection). `renderManageConnection(connection, { mount, csrfToken })` writes "Set up QuickBooks
again" for any connection QuBe Sync has made (`connection.setUpAgain()`: `pending` right after a
switch, or `setup_cancelled`, too, so the customer can finish the setup) and "Use a different company
file" for a set-up one that isn't simulated (`connection.companyFileSwitchable()`); nothing for a row
QuBe Sync never made. The words are the messages' `connection.set_up_again` and
`connection.use_different_company_file`.

QuBe Sync then sends `connection.company_file_changed`. The kit sets the connection back to
`pending`, marks every QuickBooks id kept for it stale (`staleSince`, the ids kept), deletes its sync
marks, sets `companyFileChangedAt` and `companyFileRevision`, and calls your class's
`companyFileChanged(event)`. A stale link is never used: `qbIdFor`, `findLinked`,
`quickbooksRecord`, the sync status and `inQuickbooksSql` / `notInQuickbooksSql` read current links
only, and a run made before the change no longer counts (the record reads `not_sent`). Linking a
record again makes its row current. One that comes late (a retry after `connected`) still forgets
the file when it's newer than `companyFileRevision`, leaving `status` and `revision` alone.

**Work from the old file.** A run or plain request made before `companyFileChangedAt` (as this app
applied the change, `connection.beforeCompanyFileChange(row)`) is the old file's. That time is when
the webhook was applied, not when the customer switched, so a run started in between counts as the
old file's too. It may have run on either file, so its ids are checked rather than trusted or
dropped.

- Its late events are still applied (state, outcome, revision) and your handlers still run. No sync
  mark advances, and `connection.link` (so `linkReferences` too) writes its link stale, with the id
  the answer gave, however the handler reaches the connection (`connection.holdingLinks(reason,
  fn)`, per connection id for the handler's async context, until the handler's promise settles:
  work it leaves running links as usual, as qube_rails' thread-local hold does). A held link never
  displaces a current one: then nothing is written and `link` resolves to `null`. Once the connection is connected,
  `LinkCheck` looks the stale links up on the open file: an old file's id goes missing, one the open
  file has is current again. A completed old run then counts for the sync status once its record's
  link is current.
- It's never sent again, and never ended here on the kit's say-so alone. Before `Operation.start`,
  `PlainRequest.queue`, `run.retryStart()` or `queuedRequest.retryQueue()` sends a record whose last
  run or request is the old file's and hasn't ended here, the kit settles it with QuBe Sync first
  (`OldFileWork`), outside the connection's lock and before it checks the record's links, so a live
  old run is cancelled even while they're checked. The rules below say how. Anything still going
  throws `OldFileWorkPending` (a `NotReady`) and sends nothing: retry it from a job.

  Once it has ended, a new run or request is made with a new reference, built from the record as it
  is now. Its revision isn't touched, so its last webhooks still apply. A retry of a row that has
  ended throws a `TypeError`, as before, and so does one whose record is gone.

Two things it doesn't do, by design: an old-window handler that links an id already current keeps
the current row as it is, EditSequence included, and a plain request QuickBooks answered whose
webhook never came within a day is ended without its answer, so queueing the record again sends it
again.

#### The rules, in one place

The same rules as qube_rails 0.3.1's README. "Old" means: made before the connection's
`companyFileChangedAt` and not ended here. "Last send" is the later of `createdAt` and `updatedAt`,
which each start, queue and retry stamps.

1. **Late events of old work** are applied as usual and your handlers run, but no sync mark
   advances and every `link` on that connection writes the row stale with the id given; a link onto
   an id or record that's current writes nothing (`null`). Then, if the connection is connected, its
   stale links are checked.
2. **Sending a record whose latest run or request is old** (start, queue or a retry) first settles
   it with QuBe Sync, outside the connection lock and before the record's link check; a retry of an
   ended row, or one whose record is gone, throws a `TypeError`.
   - Run, `realtime_required`: ended here `cancelled`.
   - Run without a `qubeRunId`: looked up by reference (`GET .../workflow-runs?reference=`); not
     found and last sent over 5 minutes ago (`OldFileWork.UNCONFIRMED_AFTER_MS`), ended here
     `cancelled` (`cancelReason` the messages' `status.company_file_changed`); not found and sooner,
     pending.
   - Run QuBe Sync knows: cancelled there (`links.cancel`; a 409 or 404 is read again). `failed` or
     `cancelled`: ended here so. `completed`: redelivered and pending, until a day after its last
     send (`OldFileWork.DELIVERY_WINDOW_MS`), then the run QuBe Sync returns is applied as its
     completed webhook, through your operation's own handler (links stale), or, when the operation
     or record is gone, it's just ended `completed`. Anything else: pending.
   - The kit's own link check: ended here `failed` at once (its answer settles nothing).
   - Request without a `qubeId`: last sent over 5 minutes ago, ended here `failed` (`error` `{
     error_type: "company_file_changed" }`); sooner, pending.
   - Request QuBe Sync knows: read; `waiting` / `retryable` discarded and read again; 404 ended
     `failed`; `response_received` pending until a day after its last send, then ended so;
     `error` / `timed_out` / `discarded` ended with QuBe Sync's state and error; anything else
     pending.
   - Pending throws `OldFileWorkPending` and sends nothing. Ending here writes the state under the
     row lock, only if it hasn't ended meanwhile, and keeps the revision.
3. **Sync status**: an old run not ended here reads `sending`; an old run that completed counts once
   the record's link is current; any other old run counts as none.
4. **Link checks give up** on a kind when, among its checks since the change, counted newest first
   and stopping at the first ended one that isn't failed, 3 failed (an error, a timeout, a discard,
   an answer it can't trust, no answer) or 3 queues were refused 400, 404 or 422
   (`LinkCheck.LASTING_REFUSALS`; a refused queue is kept `failed` with `error` `{ error_type:
   "refused", status }`, counted on its own; 401, 403, 408, 429 and 5xx don't count). Its stale
   links are then kept missing and reported. A later trusted answer settles stale and missing links
   alike (each locked): found under the same name, current; under another, held for review with
   missing cleared.
5. **No answer**: a check QuBe Sync took, unanswered for an hour (`LinkCheck.NO_ANSWER_AFTER_MS`)
   counted from the later of its own and the connection's last change (so time the connection was
   stalled or set up again doesn't count), is failed under its lock (`error_type` `no_answer`) and
   queued again when a held record is sent while the connection is connected. A late answer to it
   is still settled and reported.
6. **Reports** (`linksChecked`) run inside the answer's row lock, so one that throws rolls the
   answer back and the job's retry settles and reports it again; the next batch is queued after.

On the next `connection.connected` the kit's `LinkCheck` queues a plain request per kind with stale
links: `<kind>.query` by up to 50 ListIDs or TxnIDs (the operations index's `idParam`). QuickBooks
answers a query by several ids where some are missing with a 500 warning that names only the first,
and still returns every record it has, so an id the answer leaves out is missing:

- found with the same name (case and spacing ignored), or kept without a name: current again, with
  the answer's EditSequence;
- found under another name: held for review (`reviewSince`, `reviewName`, unused). Ids carry their
  record's creation time, so a shared id means a copied file, and a rename may be a repurposed
  record. `connection.confirmLink(link)` makes it current with QuickBooks' name;
  `connection.rejectLink(link)` makes it missing;
- not found: kept as missing (`missingSince`, unused). The next company file change makes all of
  them stale again, so a customer who switches back gets them back.

A kind no query can look up by id is kept as missing when the check starts. An answer with rows it
didn't ask for or an odd shape settles nothing and fails the check (`state` `failed`); one to a
check queued before the last change settles nothing. A failed check is asked again on the
connection's next event, by `connection.checkStaleLinks()`, or when your app sends one of its
records, until the rules above give up on it. After
each batch your class's `linksChecked({ qbKind, found, relinked, review, missing, staleLeft })` runs
(it logs by default); `staleLeft` is 0 once every check is done. `connection.checkStaleLinks()`
starts the checks again by hand.

While a record's link is stale, `Operation.start` and `PlainRequest.queue` throw `LinkBeingChecked`
(queuing its kind's check again first when the last one ended, or never got an answer, over
`LinkCheck.RETRY_AFTER_MS`, five minutes, ago); while it's under review, `LinkNeedsReview`. Both are
`NotReady`, so nothing is sent for it until its link is settled.

```js
// in your ConnectionEvents class
async companyFileChanged(event) {
  await mailer.finishQuickbooksSetup(await this.owner(), this.connection); // ask them to finish the setup
}

async linksChecked({ qbKind, review, missing, staleLeft }) {
  for (const { link, record, oldName, newName } of review) await Reviews.create({ linkId: link.id, record, oldName, newName });
  // missing: not in the new file. Check a missing transaction before it's sent again.
}

// once your customer has decided
await connection.confirmLink(review.linkId); // the same record, renamed
await connection.rejectLink(review.linkId);  // another record: matched by name (or added) when next sent
```

Or let the kit ask: `await renderReviewLinks(connection, { mount, csrfToken, label })` lists the
connection's links under review (the oldest `REVIEW_LINKS_SHOWN`, 100), each with its record (its
type, or `label(record)`'s words), the name it was kept with and QuickBooks' name now, and "Same
record" / "Not the same" buttons posting to `POST quickbooks/connections/:id/links/:linkId/confirm`
and `/reject` (`settleLink`, and `connect()`'s routes), which call `confirmLink` / `rejectLink` and go
back to the page (303). They're scoped like `company_file`: another account's connection or a link on
another connection answers 404; a link settled already (a second click, another tab) or a current
one goes back as it is. It resolves to `""` when none is under
review. The words are the messages' `connection.review_links.intro`, `.renamed`, `.same` and
`.not_same`.

#### QuickBooks ids

Every ListID and TxnID your app learns is kept against its connection and its list family.
QuickBooks gives out ListIDs from one counter per family, so an id is unique only within its family
of one company file: customers, vendors, employees and other names share one, every item type
shares another, each other list (accounts, classes, terms...) has its own (`familyFor(qbKind)`).
TxnIDs are kept per transaction type.

```js
await connection.link(customer, { qbKind: "customer", qbId: listId, editSequence: "171", name: "Riverbend Electric" });
await connection.qbIdFor(customer, { qbKind: "customer" });     // "80000001-1738310400", or null
await connection.findLinked(listId, { qbKind: "customer" });    // your Customer (findRecord), or null
await connection.findLinked(entityRefListId);                   // any family; throws if the id is in several
await connection.quickbooksRecord(listId, { qbKind: "item" });  // the row, with qbKind, editSequence and name
```

`qbKind` is the QuickBooks record kind (`"customer"`, `"invoice"`, `"item_service"`, or a family
such as `"item"`). A record has one id per kind on a connection; linking it again replaces it. One contact can be
linked as a customer and as a vendor. An id already linked in that family to another of your
records moves to this one, and that's logged; linked again with another kind of the same family
(an item converted from service to non-inventory), the row's kind changes. `qbIdFor` finds an item
linked as `item_service` when asked for `item` or `item_non_inventory`, but never hands out a
customer's id as a vendor's.

### Writing an operation: `quickbooks-desktop/create-invoice.js`

```js
const { Operation, get } = require("qubesync/kit");
const { Invoice } = require("../models");

class CreateInvoice extends Operation {
  static workflow = "add_transaction";
  static slug = "create_invoice";

  // Optional: your record, by the id its run keeps. Leave it out and the findRecord setting finds
  // it by its type; write it to load what the input reads.
  static async findRecord(id) {
    return Invoice.findByPk(id, { include: ["customer", { association: "lines", include: ["item"] }] });
  }

  // The run's input, from the record. withoutNils leaves out a field your record doesn't have yet.
  async input() {
    const lines = await Promise.all(
      this.record.lines.map(async (line) => ({
        item_ref: await this.quickbooksRef(line.item, { qbKind: "item", name: get(line, "item", "name") }),
        amount: line.total,
      }))
    );
    return this.withoutNils({
      operation: "invoice.create",
      params: {
        // Its ListID on this connection when it's linked, otherwise its name.
        customer_ref: await this.quickbooksRef(this.record.customer, { qbKind: "customer", name: get(this.record, "customer", "name") }),
        ref_number: this.record.number,
        invoice_line_add: lines,
      },
    });
  }

  // The records the add named, found or made, by the input's path: linked, so the next run refers
  // to them by id. A "records" notification carries them as each pass settles them, with their
  // names; an ending's output.refs, their ids.
  recordForPath(path) {
    if (path === "customer_ref") return this.record.customer;
    const line = /^invoice_line_add\.(\d+)\.item_ref$/.exec(path);
    return line ? get(this.record.lines[Number(line[1])], "item") : null;
  }

  // How the run ended: event.outcome says which, event.output holds the result.
  async ended(event) {
    await this.linkReferences(event, (path) => this.recordForPath(path));
    if (event.outcome !== "added") return;

    const txn = (event.output && event.output.record) || {};
    await this.connection.link(this.record, { qbKind: "invoice", qbId: txn.txn_id, editSequence: txn.edit_sequence, name: txn.ref_number });
    await this.record.update({ status: "sent" });
  }

  // A run that failed, or that your app cancelled.
  async failed(event) {
    await this.record.update({ status: "failed" });
  }

  // What a running workflow sends along (a sync's pages, add_transaction's records): taken once
  // per delivery_id.
  async notification(event) {
    if (event.name === "records") await this.linkReferences(event, (path) => this.recordForPath(path));
  }
}

module.exports = CreateInvoice;
```

```js
const run = await CreateInvoice.start(invoice, connection);
```

With [typed workflow starts](#typed-workflow-starts), `input` can return the generated builder's
input, and in TypeScript say so: `input(): AddTransactionInvoiceInput` returning
`addTransaction.invoiceInput(params, { adds })`, both from `require("../qube-workflows")` (the
module `npx qubesync workflows` writes at your app's root). It's an object as before, so nothing
else changes; run `npx qubesync workflows --check` in CI to keep it current.

`start` takes a connection QuBe Sync has made (it throws `NotConnected` for one with no `qubeId`).
While the record's last run of the operation on that connection hasn't ended (completed, failed or
cancelled), it starts nothing new: it resolves to that run, with `run.reused` true, sending its
start again first when QuBe Sync hasn't confirmed it, with the same reference and input. The
reference is the Idempotency-Key, so a double click gets the same run back from QuBe Sync, never a
second invoice; a new reference is made only once the last run has ended. The check and the new row
(with its input, worked out before the row is written) happen under the connection row's lock
(`withConnectionLock`), so two starts at once find one row. Otherwise
it writes the run's row first, with a new reference and state `starting`, since a webhook can come
before it returns; starts the run with that reference as the idempotency key and
`QUBE_WEBHOOK_URL/runs/<run id>` as its webhook URL; keeps QuBe Sync's `qubeRunId`, `state`,
`runUrl` (the answer's `links.self`) and `cancelUrl` (cleared once the run ends); and resolves to
the `Run`. The row keeps the input it sent. A connection known to be standard throws
`RealtimeRequired` before any of it, and a record whose QuickBooks link is being checked after a
company file change throws `LinkBeingChecked` or `LinkNeedsReview`
([A different company file](#a-different-company-file)).

- **Refused** (QuBe Sync answered 4xx) or an input that threw: nothing was started. The row is
  `failed`, with why in its `error` (`{ code: "refused", message, detail }`: a sentence from the
  answer's body, and its status), and the error thrown; start again. Not a 409, the reference in use by a call still in
  flight (the other click of a double click): that start may land, so the run stays `starting`.
  A start refused because the connection is standard (422 `realtime_required`) throws
  `RealtimeRequired`, whose message is QuBe Sync's, saying how to upgrade it, and keeps the run as
  `realtime_required` (not ended, with `error` `{ code, detail }`), rather than failing it: once
  the connection is upgraded, `run.retryStart()`, "Try sending again" or starting again sends it
  with the same Idempotency-Key, since QuBe Sync stored nothing for that refusal.
- **No answer** (a timeout, a 5xx, a dropped connection): the run may have started. The row stays
  `starting`, with its reference and input, and the error is thrown. Send it again with
  `await run.retryStart()` (or `CreateInvoice.retryStart(run)`), never with a new `start`: a new
  reference would start a second run, and a second invoice.

A sync's next `since`: `await this.lastSyncedAt()` in an operation (or
`connection.lastSyncedAt(workflow)`) is when this connection's last completed run of the
operation's workflow started, or `null` before one. Every `workflow_run.completed` the kit applies
moves it to that run's `createdAt`, never back, in `qube_sync_marks`, so it outlives pruned runs.

`retryStart` resends the same reference as the `Idempotency-Key`, with the same workflow, input
and webhook URL: QuBe Sync answers a repeat of a start it took with the run that start made, and
starts nothing. It returns a run that already has its `qubeRunId` as it is, sends a
`realtime_required` one again (throwing `RealtimeRequired` first while the connection is known to
be standard), and refuses one that `failed`. A refusal marks the run `failed` as `start`'s does,
and one for a standard connection keeps it `realtime_required` and throws `RealtimeRequired`.

Each event is applied under the run row's lock (`withRunLock`): one whose reference isn't the
run's, or whose `connection_id` isn't its connection's, is skipped and logged; a notification is
taken once (`once`, in the same transaction); anything else only when its revision is newer than
the last applied. Handlers see `this.record`, `this.run` and `this.connection`, and `this.store`,
the lock's transaction: what a handler writes through it (a `link`, say) is saved with the revision
or not at all. A handler you don't write logs.

### Plain requests

A workflow is the default: it finds or makes the records an invoice names, checks QuickBooks before
resending after a lost answer, and asks your user when something needs a choice. Use a plain
request (one v2 operation, `Client#queue`) for a one-off query, or a write your app settles itself:
you handle each answer, error and lost answer.

```js
// quickbooks-desktop/find-customer.js
const { PlainRequest } = require("qubesync/kit");

class FindCustomer extends PlainRequest {
  static operation = "customer.query"; // a v2 operation id
  static slug = "find_customer";

  params() {
    return { full_name: this.record.name };
  }

  // Each answered page: event.responseJson.data, event.page.
  async answered(event) {
    const [found] = [].concat((event.responseJson && event.responseJson.data) || []);
    if (found) await this.connection.link(this.record, { qbKind: "customer", qbId: found.list_id, name: found.full_name });
  }

  // Every page 1..N is in. Optional.
  async done() {}

  // error or discarded: show event.error.user_message. Never one QuickBooks may have applied.
  async failed(event) {}

  // QuBe Sync keeps trying (QuickBooks closed, a dialog open). Never resend. Default: logs.
  async retrying(event) {}

  // QuickBooks may have applied it (event.perhapsApplied): timed_out, or an error whose
  // errorType is outcome_unknown or response_too_large. Default: failed(event). Check
  // QuickBooks before sending a write again; a query can be queued again (page a too-large one).
  async timedOut(event) {}
}
```

List it in `operations` with your operations (`find_customer: FindCustomer`), and queue it:

```js
const row = await FindCustomer.queue(customer, connection); // a QueuedRequest
```

`queue` works as `start` does: under the connection row's lock, a request for the same record, slug
and connection that hasn't ended is returned (`row.reused`) rather than queued again, sent again
first, with the same params and `Idempotency-Key`, when QuBe Sync never confirmed it (no `qubeId`).
A new request, with a new key, is made only once the last has ended. The key is the row's
`reference`, saved before the call. A refusal (a 4xx but 409) marks the row `failed` and throws; a
timeout, a 5xx or a 409 leaves it `queued` and throws: queue again, or call `row.retryQueue()`.
`params` that throw mark the row `failed` before anything is sent. `findRecord` works as an
operation's. An operation id this version doesn't know needs `static method` and `static path`.

The request's webhook URL is `QUBE_WEBHOOK_URL/requests/<row id>`. Each delivery is taken once, by
`page_request_id` and `state` (`takeRequestDelivery`, in the handler's transaction), under the row's
lock. An event whose `id` isn't the row's `qubeId` is skipped and logged (request webhooks carry no
connection id; before the queue's answer is saved, the first event's `id` is kept). Pages can come in
any order: `done` is called once, when every page from 1 to the one whose `iteration_state` is
`done` is in (`not_applicable` is one page). A `retryable` isn't final, and one that arrives after
its page's answer is skipped.

`timedOut(event)` gets every final event QuickBooks may have applied though no answer says so
(`event.perhapsApplied`): state `timed_out`, or state `error` with `errorType` `outcome_unknown`
(the Web Connector reported an error mid-write) or `response_too_large` (QuickBooks ran it, but its
answer was too big to keep). The row's `state` stays what QuBe Sync sent (`timed_out` or `error`).
Look in QuickBooks before sending a write again. A query is safe to queue again; page a
`response_too_large` one (`iterator` and a smaller `max_returned`), or narrow it. `failed(event)`
gets the rest: other errors and `discarded`.

A `QueuedRequest` keeps `operation` (the slug), `recordType`, `recordId`, `connectionId`,
`reference`, `qubeId`, `params`, `state` (`queued`, `retryable`, `response_received`, `error`,
`timed_out`, `discarded`, or `failed` for a refused queue), `error` (the webhook's),
`pagesAnswered`, `lastPage` and `endedAt` (`ended()`, `done()`). It never keeps a response body:
your handler stores what it needs. A delivery whose handler throws rolls back with it, so the job's
retry runs it again.

### Run status and questions

The kit keeps every ending on the run row before your handler runs: `state`, `outcome`, a
failure's `error` (QuBe Sync's `{ code, type, message, quickbooks_message, hint }`, as the event
carried it; an older sentence still reads), a cancel's `cancelReason`, `endedAt`, and each event's
`headline` (one sentence for a person, shown under an ended run's status when its reason doesn't
already say it). `run.ended()`, `run.failed()` and `run.cancelled()` say which, and `run.summaryText()`
says it in a few words for your user: "Added to QuickBooks", "Done", "Couldn't sync", "Cancelled",
"Needs your answer", "Sending to QuickBooks", "Still waiting for QuickBooks" (a start unconfirmed
for a minute) or "Syncing with QuickBooks"; an outcome with errors (`push_records`'
`pushed_with_errors`, `run.withErrors()`) reads "Done, but some didn't go through", with
`qube-run-with-errors` on the status. `run.reasonText()` says why it failed or was cancelled,
as a sentence (the error's message, or the reason your app gave), and `null` otherwise.
`run.errorMessage()` and `run.errorDetail()` (its hint) give the error's parts. The words are the `messages`
setting's ([Wording and translations](#wording-and-translations)).

Show the record's [sync status](#sync-status) and its run's question on the record's page, with the
behaviour script (and, if you like, the stylesheet) in your layout's `<head>`:

```js
const { renderAssets, renderQuestion, renderRunStatus } = require("qubesync/kit");
const { takeError } = require("qubesync/express");

// in your layout's <head>
renderAssets({ stylesheet: true, nonce: res.locals.cspNonce });

app.get("/invoices/:id", async (req, res) => {
  const invoice = await Invoice.findByPk(req.params.id);
  const connection = await currentConnection(req); // the company file the page is about
  const status = await connection.syncStatus(invoice, "create_invoice");
  const html =
    renderRunStatus(status, { csrfToken: req.csrfToken(), error: takeError(req, res), connection }) +
    renderQuestion(status, { csrfToken: req.csrfToken() });
  // ...
});
```

`renderRunStatus(status, { mount, csrfToken, csrfField = "_csrf", error, connection })` shows the
pill's few words (`.qube-run-summary`, inside `.qube-run-status.qube-sync-<status>.qube-run-<state>`,
with `data-qube-sync-status`), why it failed or was cancelled (`.qube-run-reason`) and a failure's
detail, what to do (`.qube-run-error-detail`), or nothing before the record is sent. It takes a
`SyncStatus` (or a bare `Run`, read without its link). `connection` is the one the page is about
(else the latest run's): while it's stalled, a status that's sending reads "Waiting for QuickBooks",
says why (`.qube-run-stall`: QuickBooks isn't checking in, or is closed) and offers no redelivery,
since the cause is known; the element gets `qube-connection-stalled` and `data-qube-stall`. Two
buttons post back through `questions()`:

- a start unconfirmed for a minute (`status.unconfirmed`), or one QuBe Sync refused because the
  connection is standard (state `realtime_required`, which reads as `failed` and says why), gets
  "Try sending again" (`.qube-retry-start`), posting to `qube/runs/:id/retry_start`, which resends
  it with the same reference once the connection is upgraded;
- a run that looks stuck (`run.looksStuck()`: QuBe Sync confirmed it, it hasn't ended, nothing has
  been heard for 10 minutes (`Run.QUIET_AFTER_SECONDS`), and it's running or waiting on a question
  this app never received) says "No update from QuickBooks for a while." (`.qube-run-quiet`) and
  gets "Check for updates" (`.qube-redeliver`), posting to `qube/runs/:id/redeliver`. That asks
  QuBe Sync to send the run's latest event again; it comes back through the webhook route as
  usual, and one this app already applied is skipped by its revision. Its webhook may have been
  lost while the app was down longer than QuBe Sync's retries.

`renderQuestion(status, { mount, csrfToken, csrfField, error })` shows the run's open question and
a form per choice posting to `qube/questions/runs/:id`, a record field's box searching through your
app, so the API key never reaches the browser. It takes a `SyncStatus` or a `Run`. Both return `""`
when there's nothing to show, escape every value, and use `qube-` classes; `mount` is where
`questions()` is mounted. Neither writes an inline script: the search boxes and rows fields need the
behaviour script (`renderAssets`). A fixed list (a field's `enum`) shows as a select.

Choices show by the `role` QuBe Sync sends with each (`pick`, `search`, `decline`, `cancel`,
`answer`; one the kit doesn't know reads as `answer`), as qube_rails 0.3.0 shows them:

- **Offered records** (`pick`) are option rows with no heading (the question's message says what
  they are). Each ends in its own "Use this one" (or the choice's `action`) button, the row's only
  click target, described by the record's name (`aria-describedby`). Without a decline the first is
  the screen's primary action; beside a decline every record and the decline weigh the same.
- **A decline** that says what it is as a row (a choice's `title`, `action`, `lines` and `facts`,
  in place of `detail`: resolve's "Riverbend · new customer in QuickBooks · Add as new") is a row
  among the records; any other ("None of these") is a button just under them
  (`.qube-choice-alongside`).
- **A search beside offered records** is its box alone under them (`.qube-search-inline`, "Search
  QuickBooks…", never required), hidden until the behaviour script runs. Picking a match answers
  nothing: the match shows as a row like the offered ones (a hidden slot the script fills,
  `PickedView`), and the box empties for another search. A search that finds nothing makes the
  decline the main action. With nothing offered, a search is a section of its own whose submit
  waits for a pick.
- **A name clash** leads with the existing record's row (QuickBooks' name, its lines, and facts such
  as Company, Balance, Added) and "Use existing" as the main action; adding it under another name
  waits behind "or add it under another name…" (a `<details>`, `.qube-choice-disclosure`), whose
  submit is the main action once opened. A refusal of its answer opens it.
- **Forms** (choices with fields) are a section each, "or" between. Each ends in one button row
  (`.qube-choice-actions`): cancel at the start as a ghost, the submit at the end. When a question
  has one form, no picks and no exit with a description, its exits join that row and submit their
  own hidden forms through the `form` attribute, so it works without the script. Otherwise the exits
  have a footer row: cancel at the start, the rest at the end.
- A question with neither picks nor forms keeps its choices in one row, the first primary. Without
  roles (an older QuBe Sync), choices show by their shape: an id ending `:<n>` is a pick, one with
  fields a form, the rest exits.

A field that isn't required says "(optional)" after its label (a checkbox doesn't); a select starts
on "Choose…". No submit is disabled: the browser's own validation says what's missing.

A rows field (`add_transaction`'s one question for every record QuickBooks doesn't have) shows as a
block per record, never a table: the record's name, its choice (an enum column of up to three
options, such as create or use, as a segmented control), then only the fields its answers so far
call for (each column shown while its `when` holds), a search per record column sent with the row
(`search(url, { field: "records.list_id", q, row })`). A column's `default` starts chosen. With two
records or more the script asks one at a time: "1 of 3", Back and Next in the form's button row,
the submit on the last record only, every record still in the one form. "Set all to:" sets that
choice on every record, and "Use for the other record too" / "Use for the other N records too"
under a filled search or select copies it to the other records that ask it and are still empty,
then says so. A rows field needs the script: it and its submit are hidden until it runs, with a
`<noscript>` line saying so. Its inputs are named `data[<field>][<row key>][<column>]`, and its
answer is `{ records: { <row key>: { <column>: value } } }`, a checkbox column `true` or `false`.

A search box focused empty lists the first records of its list (QuBe Sync's search with `q` empty);
one letter asks nothing.

When an answer, a retry or a redelivery can't go through, the route redirects back with a message.
`takeError(req, res)` (`qubesync/express`) reads it once: from `req.flash` when your app has
connect-flash, else the session when it has one, else a short-lived `qube_error` cookie (HttpOnly,
SameSite=Lax, a minute). Pass it as `error` to one of `renderRunStatus` or `renderQuestion`; the run
status shows it under its summary, as `<p class="qube-error" role="alert">`. Without Express, the
kit's functions resolve to `{ status: 303, error }` for these; keep the message your own way and show
it once.

A refused answer (QuBe Sync's 422) goes back to its question with what was typed: `answerQuestion`
resolves to `{ status: 303, error, refusal }`, `refusal` being `{ token, choice, message, values }`
(the choice's text, number, checkbox and select fields; none kept over 1,000 characters in all).
Its message is kept as any error is, so a page that only calls `takeError` still shows it.
`takeRefusal(req, res)` is how a page also keeps what was typed: it reads the refusal once, from the
same places as `takeError` (a `qube_refusal` cookie, which leaves out what was typed when it would
pass 4 KB), and ignores anything that isn't a refusal's shape. Call it before `takeError`, which then
leaves out the message, and pass it as `renderQuestion(status, { refusal })`: the question shows its
message, and the refused choice's fields come back filled, `aria-invalid` and described by it. A
refusal for another question is ignored.

An answer QuBe Sync takes puts the run back to `running` at once (`operation.answered(token, {
taken: true })`), so its status reads `sending`, not `needs_answer`, until the run's next webhook,
which waits on the Web Connector's next poll. A cancel reads "Cancelling…" (state `cancelling`, the
kit's own) until then. When QuBe Sync says the question was already answered or asked again (a 409,
or a 400 such as `not_awaiting_input`), the run reads as running too, and the page says so
(`MOVED_ON`): "If QuickBooks needs anything else, it will ask here."

The page doesn't update itself when the run's next event comes, or when its connection stalls or
resumes: Node has no standard push to the page (qube_rails uses Turbo's page refreshes), so the user
reloads to see the next question or the ending. A page of your own can poll a route that renders the
status, or push it over your app's WebSocket from your handlers.

### Styling

The screens are plain, semantic HTML with `qube-` classes. Make them match your app three ways,
from least to most work; [the storyboard](#the-storyboard) shows every screen at once while you do.

#### 1. The stylesheet and its variables

`renderAssets({ mount, stylesheet: true, nonce })` writes the behaviour script's tag
(`<mount>/qube/assets/question.js`, deferred, with your CSP nonce when you pass one) and, with
`stylesheet: true`, the opt-in stylesheet's (`<mount>/qube/assets/qubesync.css`). `questions()`
serves both, so `mount` is where it's mounted. To serve them your own way (a bundler, a CDN), they're
the package's files `qubesync/kit/question.js` and `qubesync/kit/qubesync.css`
(`require.resolve(...)`, or `QUESTION_SCRIPT_PATH` and `STYLESHEET_PATH`). Without the stylesheet
nothing of ours styles your page. The script is a file, not an inline script, so it needs no nonce
under a `script-src 'self'` policy; pass one if your policy keys on nonces.

Every rule in `qubesync.css` is inside `:where()`, so it has no specificity, and the whole sheet
sits in the `components` cascade layer (after declaring `@layer theme, base, components,
utilities;`), so Tailwind v4's utilities and any unlayered CSS of yours win, while Tailwind v4's
preflight (`@layer base`) doesn't strip its look. Tailwind v3's preflight is unlayered and does
reset borders, button backgrounds and paddings: give those pieces classes, or use v4. It has no reset and no global styles. Theme it with CSS variables on `:root` or any element
around the screens:

```css
:root {
  --qube-accent: #4f46e5;      /* the primary button, focus rings, highlights; default: a calm blue */
  --qube-accent-text: #fff;    /* text on the accent */
  --qube-border: #e5e7eb;      /* hairlines; default: the text colour, faded */
  --qube-control-border: #d1d5db; /* inputs and secondary buttons */
  --qube-radius: 8px;          /* cards; controls take 2px less */
  --qube-gap: 16px;
  --qube-font: inherit;        /* default: the system font stack */
  --qube-font-size: 0.875rem;
  --qube-muted: #6b7280;
  --qube-error: #c2410c;
  --qube-success: #15803d;     /* the status dot once it's in QuickBooks */
  --qube-warning: #d97706;     /* the status dot while it needs an answer or waits on a stalled connection */
  --qube-surface: #fff;        /* cards, inputs, the matches; default: Canvas */
  --qube-max-width: 52rem;     /* the question card */
}
```

Light and dark follow your page's `color-scheme`: with `color-scheme: light dark` (or `dark`) on your
page, the accent and status colours take their dark-mode shades and the surfaces follow `Canvas`.
Motion is short (transform and opacity only), and with `prefers-reduced-motion: reduce` the
movement goes. It's the same stylesheet as qube_rails', so the screens look the same in both.

#### 2. Class hooks

The `uiClasses` setting (or a render's `uiClasses` option, over it) adds your CSS framework's
classes beside the `qube-` ones, by piece:

```js
// Bootstrap
configure({
  uiClasses: {
    button: "btn btn-primary", button_secondary: "btn btn-outline-secondary", input: "form-control",
    select: "form-select", checkbox: "form-check-input", label: "form-label",
    error: "alert alert-danger", status: "alert alert-light", search_result: "list-group-item list-group-item-action",
  },
});
// Tailwind
configure({ uiClasses: { button: "rounded bg-indigo-600 px-3 py-1.5 text-white", input: "rounded border-gray-300" } });
```

| Piece | Where |
| --- | --- |
| `question` | the question's `<section>` |
| `message`, `details` | its sentence, its label/value table |
| `choice` | each choice's `<form>` |
| `button`, `button_secondary`, `button_ghost` | the one primary button (the first offered record's or a form's submit, or a plain question's first choice; the retry button), the secondary ones (other records, exits, later forms, redeliver, "Set all to" options), and cancel and the disclosure's summary (`button_ghost`; without it, no host class: the kit's quiet look) |
| `picks`, `pick`, `pick_detail`, `pick_action` | the picks' list, each pick's row (a `div` with its own button for an offered record, else a button whole), its detail and lines, its "Use this one" (an offered record's takes its `button`/`button_secondary` piece instead) |
| `choice_actions`, `choice_footer`, `choice_divider` | a form's button row; the exits' row; the "or" between forms |
| `choice_detail`, `choice_description` | a choice's detail (in its button) and description |
| `field`, `label` | a field's wrapper and its label (and the rows field's) |
| `input`, `select`, `checkbox` | text, number and search inputs; selects; checkboxes |
| `search`, `search_results`, `search_result` | a search box's wrapper, its matches' container, each match (made by the script) |
| `rows`, `row`, `row_header`, `row_fields` | a rows field's list of records, each record, its name, its fields' grid |
| `segmented`, `segment` | a record's choice as a segmented control, each option |
| `use_for_all` | the "Use for the other records too" button under a field |
| `status`, `summary`, `reason`, `detail` | the run status, its few words, why, what to do |
| `stall` | why it waits on a stalled connection |
| `error` | a one-shot error |

Values are a string or an array of them (`UI_PIECES` lists the pieces). An unknown piece throws,
naming them.

#### 3. Replacing a piece

Each screen is made of small pieces, each a function `(view, ctx) → HTML` from its view-model. The
`pieces` setting (or a render's `pieces` option, over it) replaces any of them by name; the rest stay
the kit's. `renderQuestion` and `renderRunStatus` don't change.

```js
configure({
  pieces: {
    "fields/boolean": (field, ctx) =>
      `<div class="form-check form-switch">
         <input class="form-check-input" type="checkbox" role="switch" id="${ctx.escape(field.domId)}"
                name="${ctx.escape(field.inputName)}" value="true">
         <label class="form-check-label" for="${ctx.escape(field.domId)}">${ctx.escape(field.label)}</label>
       </div>`,
  },
});
```

| Piece | View-model (and `ctx` locals) | Renders |
| --- | --- | --- |
| `question` | `QuestionView` | the section: error, message, details, choices |
| `message`, `details` | `QuestionView` | the sentence; the label/value rows |
| `picks`, `pick` | `QuestionView`; `ChoiceView` (`ctx.question`) | the picks' list; one pick, a form posting `choice` |
| `choice` | `ChoiceView` (`ctx.question`, `ctx.exits`, `ctx.detached`) | a form or exit choice: a form posting `choice` and `data[...]` with your CSRF token (`ctx.csrf`), ending in its button row with `ctx.exits`' buttons; `ctx.detached`, the hidden form alone |
| `submit`, `exit_button` | `ChoiceView` | a choice's own submit; an exit's button in a form's row (`form=` its own form) |
| `disclosure` | `ChoiceView` (`ctx.question`) | a form behind "or <its label>…" (a name clash's rename) |
| `inline_search` | `ChoiceView` (`ctx.question`) | a search's box alone under offered records |
| `footer` | `QuestionView` | the exits' row: cancel at the start, the rest at the end |
| `field` | `FieldView` (`ctx.control`, the control's HTML) | a field's wrapper and label around its control |
| `fields/text`, `fields/number`, `fields/boolean`, `fields/select`, `fields/search`, `fields/rows` | `FieldView` | one field, by `field.type` (`field.piece`) |
| `rows/row` | `RowView` (`ctx.rows`, its `RowsView`) | one record: its name, its choice, its fields |
| `rows/cell` | `CellView` | one field of a record (shown while its `when` holds), or what it already has |
| `rows/segmented` | `FieldView` | a short enum as a segmented control (radios posted as `field.inputName`) |
| `run_status/status` | `RunStatusView` | the status: summary, the error, headline, reason and detail, stall, buttons (only the error before it's sent) |
| `run_status/summary`, `run_status/detail`, `run_status/stall`, `run_status/retry`, `run_status/redeliver` | `RunStatusView` | each part (`run_status/stall` while its connection is stalled) |
| `error` | the message (a string, or `null` for nothing; `ctx.id`, its id) | a one-shot error |

`ctx` has `render(name, view, locals)` (another piece, yours where you've replaced it), `classes(piece,
...base)` (the base classes, then your `uiClasses`' for that piece), `t(key, vars)` (the words for a
message key), `escape`, `attrs(object)` (attributes, escaped), and `csrf` (your token's hidden input,
or `""`). Escape every value you write. The kit's own pieces are `PIECES` (`PIECE_NAMES` lists them),
so yours can wrap one:

```js
const { PIECES } = require("qubesync/kit");
configure({ pieces: { message: (view, ctx) => `<div class="card-header">${PIECES.message(view, ctx)}</div>` } });
```

The view-models are plain objects (`kit/views.js`); their fields are the contract, kept stable across
versions, and named as qube_rails' in camelCase:

- `QuestionView`: `picks`, `searches`, `alongside`, `forms`, `disclosed`, `exits`, `plain`,
  `joinedForm` (see the choices above), `offeredCount`, `roles`, `matches`, `message`, `details` (each
  `label`, `value`), `choices`, `token`, `actionUrl`, `searchUrl`, `error` (a message, or the
  refusal's), `refusedChoice`, `refusedValues`, `errorId`, `prompt` (as QuBe Sync sent it),
  `divided(choice, n)`, `midSentence(label)`, `uiText(key, vars)`.
  `QuestionView.fromRun(run, { urls, error, refusal })`.
- `ChoiceView`: `id`, `role`, `label`, `title`, `action`, `lines`, `facts` (each `label`, `value`),
  `detail`, `detailParts(text)`, `description`, `fields`, `index`, `actionUrl`, `cancel` (and
  `secondary`, the same), `kind` (`"pick"`, `"form"` or `"exit"`), `style` (its button's:
  `"primary"`, `"secondary"`, `"ghost"`, or null for a pick without a button of its own),
  `buttonPiece` (its `uiClasses` piece), `formId`, `labelId`, `hasRows`, `waitsForPick`, `row`,
  `refused`, `data` and `slot`. A `PickedView` (a search box's picked match's slot) is one.
- `FieldView`: `name`, `inputName` (post your value under it), `domId`, `type` (`text`, `number`,
  `boolean`, `select`, `search` or `rows`), `label`, `required`, `options` (a select's, each `value` and
  `label`), `kind` (a search's record kind), `searchUrl`, `searchField`, `rowKey`, `when`, `rows` (a
  `RowsView`), `context` (`"choice"` or `"cell"`), `disabled`, `value` (a column's default, or what a
  refused answer had), `errorId`, `invalid`, `ariaInvalid`, `inline`, `placeholder`, `optional`,
  `piece`, `labelled`, `cell` (a rows field's), `data` (its `data-*` attributes) and `segmented` (a
  cell's enum of up to three options).
- `RowsView`: `name`, `label`, `inputName`, `searchUrl`, `columns` (FieldViews), `rows`, `setAll`
  (the column "Set all to:" sets, or null), `uiText(key, vars)`. `RowView`: `key`, `label`, `detail`,
  `values`, `defaults`, `valuesJson`, `index`, `cells` (the columns it asks or already has a value for), `segmentedCells`,
  `fieldCells`. `CellView`: `column`, `label`, `field` (null for a value the row already has),
  `preset` (that value, read-only), `when`, `whenJson`, `shown`, `hidden`, `required` (the column's;
  a hidden field isn't required until shown), `segmented`.
- `RunStatusView`: `status` (`"not_sent"`, `"sending"`, `"needs_answer"`, `"in_quickbooks"`, `"done"`,
  `"failed"`, `"cancelled"`), `state` (the run's), `summary` (a few words, for the pill), `reason` (why
  it failed or was cancelled, a sentence), `detail`, `quietText`, `retryUrl` and `redeliverUrl` (null
  when the button doesn't apply; post to them), `error`, `stall` (the stalled connection's reason, such
  as `"not_checking_in"` or `"quickbooks_unavailable"`, while a sending status waits on it; else null),
  `stallText`, `headline`, `withErrors`, `visible`, `cssClass`. `RunStatusView.fromSync(sync, { urls, error, connection, now })`.

A piece of yours posts its value as `field.inputName`, so the route reads it as it reads ours: a
checkbox `"true"`, a number as typed, a rows cell `data[<field>][<row key>][<column>]`.

#### The behaviour script

`question.js` has one set of listeners on `document`, keyed only on `data-qube-*` attributes, so it
works on your own pieces' markup when it carries them. Include it once per page (`renderAssets`); it
loads once however often it's included, needs no build, and is the same file as qube_rails'.

- A search: an element with `data-qube-search="<search URL>"`, `data-qube-field="<field>"` and, in a
  rows field, `data-qube-row="<row key>"`, holding a text input `data-qube-search-input`, a hidden
  input `data-qube-search-value` (the one with the name, which gets the picked `value`) and a
  container `data-qube-search-results`. Typing two characters or more asks the search URL; each
  match is a button (classes from `data-qube-result-class`, `role="option"`), the match's detail
  under its name; picking one (a click, or the arrow keys and Enter) fills the hidden input and fires
  `change` on it and `qube:picked` on the box. Until a match is picked, the text input is invalid,
  so the form isn't sent. Its words come from the box's `data-qube-text-no-matches`, `-searching`,
  `-search-failed` and `-pick-a-match`.
- A rows field: `data-qube-rows` around it; each record `data-qube-row` with `data-qube-values` (JSON);
  each field `data-qube-col="<column>"` with `data-qube-when` (JSON) and, for a required column,
  `data-qube-required`; each input `data-qube-rows-input`. A field whose `when` doesn't hold is
  `hidden` (and `data-qube-hidden`), its inputs disabled and not required, so it's neither sent nor
  asked for. Optional: `data-qube-rows-set-all="<column>"` holding buttons `data-qube-set-all="<value>"`,
  and a button `data-qube-use-for-all` in a field (with the field's `data-qube-text-use-for-all`,
  "Use for all %{count}").
- A form choice (`data-qube-choice-kind="form"`) whose required fields are all searches: its submit
  is disabled until each has a pick (by the script only, so it still posts without it).
- The storyboard: a button `data-qube-copy="<text>"` copies its text.

Your own combobox can skip the script: it needs only the search route,
`GET <question action>/search?field=<field>&q=<2 to 100 characters>[&row=<row key>]` →
`[{ "value", "label", "detail" }]` (at most 20; `field.searchUrl` is the whole URL), and a hidden input
named `field.inputName` holding the picked `value`.

### Wording and translations

Everything the screens and the routes' messages say to your users has a key, with English in
`MESSAGES` (`MESSAGE_KEYS` lists them). Nothing names QuBe Sync: to your users it's QuickBooks.
The `messages` setting rewords any of them, nested or dotted; a render's `messages` option does the
same for one render, over the setting. An unknown key throws, listing them. To translate, set them
all from your own locale files (the setting is per process, so for per-request languages pass
`messages` to each render).

```js
configure({
  messages: {
    status: { running: "Syncing with your accounts" },
    "errors.unreachable": "Couldn't reach the accounting sync just now. Try again in a minute.",
  },
});
```

| Key | English | Where |
| --- | --- | --- |
| `status.in_quickbooks` | In QuickBooks | the status, linked |
| `status.added` | Added to QuickBooks | the status, an add that completed |
| `status.done`, `status.done_with` | Done; Done: %{outcome} | the status, completed |
| `status.done_with_errors` | Done, but some didn't go through | the status, completed on an outcome with errors |
| `status.realtime_required` | This company file's connection needs an upgrade to realtime before this can sync. | `RealtimeRequired`'s message for a start on a standard connection |
| `status.failed` | Couldn't sync | the status, failed (why is `reasonText`, below it) |
| `status.not_started` | it couldn't be sent | a failure's message for a start that never went out |
| `status.cancelled` | Cancelled | the status, cancelled (the reason, if any, below it) |
| `status.cancel_reason` | it was stopped before it finished | `run.cancelReasonText()` with no reason |
| `status.needs_answer` | Needs your answer | the status, asking a question |
| `status.starting` | Sending to QuickBooks | the status, just started |
| `status.unconfirmed` | Still waiting for QuickBooks | the status, a start unconfirmed for a minute |
| `status.running` | Syncing with QuickBooks | the status, running |
| `status.cancelling` | Cancelling… | the status after a cancel is taken, until the run's next event |
| `status.quiet` | No update from QuickBooks for a while. | above the redeliver button |
| `status.check_for_updates` | Check for updates | the redeliver button |
| `status.try_again` | Try sending again | the retry button |
| `status.waiting_for_quickbooks` | Waiting for QuickBooks | the status while its connection is stalled |
| `status.stalled.not_checking_in` | QuickBooks hasn't checked in for a while, so this is waiting. Make sure the computer with QuickBooks is on and the Web Connector is running. | why, when the Web Connector isn't calling in |
| `status.stalled.quickbooks_unavailable` | The Web Connector is checking in but can't open QuickBooks. Open the company file in QuickBooks on that computer. | why, when QuickBooks is closed |
| `status.stalled.other` | Syncing with QuickBooks has stopped for now. Check the computer with QuickBooks and its Web Connector. | any other stall reason |
| `connection.set_up_again` | Set up QuickBooks again | `renderManageConnection` |
| `connection.use_different_company_file` | Use a different company file | `renderManageConnection` |
| `connection.review_links.intro`, `.renamed`, `.same`, `.not_same` | This company file has these records under other names. …; %{record} “%{old_name}” is “%{new_name}” in QuickBooks now.; Same record; Not the same | `renderReviewLinks` |
| `status.company_file_changed` | its connection was switched to another company file | an old file's run's cancel reason |
| `errors.not_starting` | This was already sent, so there's nothing to try again. | a retry of a start that isn't waiting (`NOT_STARTING`) |
| `errors.not_quiet` | This was updated recently. Check again in a few minutes. | a redeliver of a run that isn't quiet (`NOT_QUIET`) |
| `errors.no_update_yet` | There's no update yet. Check again in a few minutes. | a redeliver with nothing to send (`REDELIVERY_REFUSED[409]`) |
| `errors.checked_just_now` | That was checked a moment ago. Try again in a minute. | a redeliver asked too soon (`REDELIVERY_REFUSED[429]`) |
| `errors.unreachable` | Couldn't reach QuickBooks' sync service just now. Try again in a minute. | a redeliver QuBe Sync didn't answer (`NO_ANSWER`) |
| `errors.disconnect_unreachable` | Couldn't reach QuickBooks' sync service just now. Try disconnecting again in a minute. | a disconnect QuBe Sync didn't answer (`DISCONNECT_NO_ANSWER`) |
| `errors.still_syncing` | Something is still syncing with this company file. Let it finish, or answer its question, then disconnect. | a disconnect while work is going (`RUNS_GOING`) |
| `errors.question_changed` | This question changed after the page loaded, so your answer wasn't sent. The page now shows the latest. | an answer to a changed question (`QUESTION_CHANGED`) |
| `errors.question_moved_on` | This question was already answered or has changed, so your answer wasn't sent. If QuickBooks needs anything else, it will ask here. | an answer QuBe Sync says came too late (409 or 400, `MOVED_ON`) |
| `errors.answer_refused`, `errors.answer_refused_with` | That answer couldn't be used. Check it and try again.; That answer couldn't be used: %{detail} | an answer QuBe Sync refused (422) |
| `question.set_all` | Set all to: | before a rows field's buttons that set every record's choice |
| `question.use_for_all.one`, `.other` | Use for the other record too; Use for the other %{count} records too | under a filled field other records ask too (a plain string for `question.use_for_all` serves both) |
| `question.used_for_all.one`, `.other` | Also filled in on the other record.; Also filled in on the other %{count} records. | after it's pressed |
| `question.choose` | Choose… | a select's first option |
| `question.optional` | (optional) | after the label of a field that isn't required |
| `question.needs_script` | Answering this needs JavaScript. … | a rows field's `<noscript>` line |
| `question.search_changed` | This question has changed. Reload the page to see the latest. | a search answered 409 |
| `question.step`, `question.back`, `question.next` | %{position} of %{count}; Back; Next | a rows field asked one record at a time |
| `question.disclose_choice` | or %{label}… | a name clash's rename, behind a disclosure |
| `question.search_quickbooks` | Search QuickBooks… | a search box under offered records |
| `question.or` | or | between forms |
| `question.use_pick` | Use this one | at the end of each pick's row |
| `question.pick_a_match` | Pick one of the matches. | a search box with text but no pick, on submit |
| `question.no_matches`, `question.searching`, `question.search_failed` | No matches; Searching…; Search isn't available right now. Try again in a moment. | the search box's matches |

`t(key, vars)` looks one up as the kit does. A question's own words (its message, details, choices
and field labels) are QuBe Sync's prompt, in English.

### The storyboard

`storyboard()` (`qubesync/express`) serves `GET /qube/storyboard`: every screen your users can meet,
from sample data, inside your own layout, so your CSS, `uiClasses`, `pieces` and `messages` apply:
the run status (not sent, starting, an unconfirmed start with its retry button, running, waiting on a
stalled connection (QuickBooks not checking in, or closed), waiting for an answer, looking stuck with
its redeliver button, in QuickBooks, done, failed with its reason and detail, cancelled), the one-shot
error, and a question of each kind (a near match, a record search, a pick from a list, a fixed list,
number and yes/no fields, a name clash, a lost answer, a missing customer, records not in QuickBooks
yet, and a refused answer). Each screen is a section with a note and its "Pieces to replace" (each
with a Copy button); the canvas can be shown as your page is, light or dark. `GET
/qube/storyboard/<screen>` shows one.

```js
app.use(requireSignIn);
app.use(qube.questions(config));
app.use(
  qube.storyboard({
    layout: (body, { title, assets }) => renderLayout({ title, head: assets, body }), // your page
    csrfToken: (req) => req.csrfToken(),
  })
);
```

`layout(body, { title, req, assets })` returns the page (`assets` is
`renderAssets({ mount, stylesheet: true })` for its `<head>`); without one it's a bare page with the
stylesheet. It's on while the `storyboard` setting is true (by default, when `NODE_ENV` is
`"development"`; 404 otherwise); mount it behind your sign-in. It calls nothing: its searches answer
from the samples (`kit/storyboard/*.json`, prompts shaped as QuBe Sync sends them), its forms post to
a no-op that comes back with "Storyboard: nothing was sent.", and no row is written. Without Express,
`kit.storyboard` has the screens (`screens()`, `findScreen`, `matches`) and `render({ mount, list,
notice })`, the body.

### Sync status

Where one of your records stands with QuickBooks on one connection, for one operation, worked out
from the kit's rows: its runs and its QuickBooks link. Nothing is stored for it, so it can't go
stale, and your tables need no status column. Per connection: an invoice can be in one company file
and not another.

```js
const status = await connection.syncStatus(invoice, "create_invoice");
status.status;       // "not_sent", "sending", "needs_answer", "in_quickbooks", "done", "failed" or "cancelled"
status.qbId;         // its QuickBooks id on this connection, when it's linked
status.error;        // a failed run's error, else null
status.retry;        // whether starting it again makes sense
status.offerStart;   // whether the record's page offers its start button
status.unconfirmed;  // a start QuBe Sync hasn't confirmed for a minute
status.summaryText;  // "In QuickBooks", or the run's summaryText; null when not sent
status.run;          // the latest run (a Run), or null

const latest = await SyncStatus.latest(invoice, "create_invoice"); // on the latest run's connection
```

The run and the link can disagree (a record linked earlier, with a new run since), so the newest
word wins, in this order:

1. the latest run hasn't ended: `sending` (starting or running, an unconfirmed start too) or
   `needs_answer` (awaiting input), whatever the link says;
2. the latest run failed or was cancelled after the link was made (or there's no link): `failed`
   or `cancelled`;
3. the record is linked: `in_quickbooks`, always with its `qbId`;
4. the latest run completed and linked nothing (an operation that doesn't link its record): `done`,
   which a start may follow;
5. neither: `not_sent`.

`retry` is true after a failure or a cancellation, unless the record is in QuickBooks on this
connection anyway (an add sent again would add it twice). While a run is going, a start returns
that run.

`offerStart` says whether the record's page shows its start button: after `not_sent` or `done`, and
when `retry` is true, except after a start refused as `realtime_required` (`renderRunStatus` shows
its own "Try sending again" then). Never while `sending`, `needs_answer` or `in_quickbooks`:

```js
const csrfToken = req.csrfToken();
if (status.offerStart) {
  html += `<form method="post" action="/invoices/${invoice.id}/send">` +
    `<input type="hidden" name="_csrf" value="${escapeHtml(csrfToken)}">` +
    `<button>Send to QuickBooks</button></form>`;
}
html += renderRunStatus(status, { csrfToken });
```

For list pages and filters, a connection writes the SQL condition, one `EXISTS` on the kit's tables
(by its indexes) per row of your table, comparing your primary key as text:

```js
const sql = `SELECT * FROM invoices WHERE account_id = $1 AND ${connection.notInQuickbooksSql("invoices", { recordType: "Invoice" })}`;
```

| Method | Your rows |
| --- | --- |
| `inQuickbooksSql(table, options)` | with a QuickBooks link on this connection |
| `notInQuickbooksSql(table, options)` | without one |
| `needingAnswerSql(table, { operation, ... })` | whose run of the operation here is waiting for your user's answer |
| `sendingSql(table, { operation, ... })` | whose run of the operation here is starting or running |

`options`: `recordType` (the type the kit keeps for those records: the `recordType` setting's, by
default the class name), `primaryKey` (default `"id"`), `dialect` (`"postgres"`, the default,
`"mysql"` or `"sqlite"`) and, on MySQL, `collation`: the `record_id` column's, when the
connection's differs ("illegal mix of collations"). `table` may be an alias. The values are checked
(plain names; `recordType` and `operation` of letters, digits and `_ . : - /`) and inlined, so the
condition goes into any query builder's raw SQL (`whereRaw`, `Sequelize.literal`). It reads the
tables `schema.sql` makes, so a store on other tables can't use it.

### Background work

QuBe Sync's webhooks are handled in the background. The endpoint verifies a delivery, answers 200
at once, and hands it to `enqueue`. The default runs `job(delivery)` in your web process after the
response: a restart loses the deliveries it hasn't run, so point `enqueue` at a queue before
production, and have its worker call `run(delivery)`:

```js
const { Queue, Worker } = require("bullmq");
const { run } = require("qubesync/kit");

const queue = new Queue("qube-webhooks", { connection });
// in config: enqueue: (delivery) => queue.add("webhook", delivery, { attempts: 10, backoff: { type: "exponential", delay: 3000 } }),
new Worker("qube-webhooks", (task) => run(task.data), { connection }); // require the config file here too
```

Retries are your queue's: QuBe Sync stops sending a delivery once your endpoint has answered 200.
`run` throws when it can't do the work (a handler threw, the store is down, the run's operation was
taken out of `operations`, or a connection's event came before its `qubeId`: `NotReady`). `job`,
the default's, tries `jobAttempts` times with a growing wait (3 s, 18 s, 83 s...), then logs an
error ("QuBe Sync: gave up on a webhook ...") and throws. A delivery whose run, connection or record
has been deleted since isn't retried: `run` logs a warning ("QuBe Sync: dropped ...") and returns.

Without Express, `qubesync/kit` has the routes' work as plain functions: `receiveWebhook`,
`connectQuickbooks`, `resendOnboarding`, `disconnectQuickbooks`, `answerQuestion`,
`searchQuestion`, `retryStart` and `redeliver`, each resolving to the status (and body, location or `error` to go back with) to answer
with.

### Storage

Rows go with their run: deleting a run deletes its notifications (`ON DELETE CASCADE`), and
deleting a plain request its deliveries. Disconnecting a connection deletes its runs and requests.
Runs are kept until you say otherwise. To prune ended ones, set `pruneRunsAfter` and schedule
`pruneRuns()` (once a day, say):

```js
// in config: pruneRunsAfter: 90 * DAY_MS,
const { pruneRuns } = require("qubesync/kit");
cron.schedule("0 4 * * *", () => pruneRuns()); // resolves to { runs, requests }: how many it deleted
```

It deletes only ended runs (`completed`, `failed` or `cancelled`, by `COALESCE(ended_at,
updated_at)`: a run that failed before it started has no `ended_at`) and ended plain requests, with
their notifications and deliveries, 500 at a time, never within a day of their end: a webhook for
a deleted row answers 404, which QuBe Sync retries for hours. What a record's page shows stays
right: `in_quickbooks` comes from `qube_quickbooks_records`, which are never pruned, and a sync's
next `since` from `qube_sync_marks` (`lastSyncedAt`), which a completed run moves forward. A pruned
run's record whose run had failed, or completed without a link, shows `not_sent` again.

## Development

```sh
npm ci              # the dev dependencies: Express 4, TypeScript and Express's types
npm test            # node:test: the client, webhooks, the kit, the store checks on memoryStore() and the Express adapter
npm run test:types  # tsc --strict against test/types.ts and test/kit-types.ts
node scripts/generate-operations.js          # regenerate operations/ from test/fixtures/operations.json
node scripts/generate-operations.js --check  # fail when operations/ is stale
UPDATE_GOLDEN=1 node --test test/workflow-types.test.js  # rewrite test/fixtures/workflow_types/qube-workflows.*
```

`test/fixtures/test_vectors.json` comes from the QuBe Sync server (`mix webhook_vectors.gen`), and
`test/fixtures/operations.json` from https://qubesync.com/libraries/operations.json
(`mix library_operations.gen`). `test/fixtures/workflow_types/document.json` is the hand-written
sample the Ruby gem's specs render too, and `served.json` a real `GET /api/v2/workflows/types`
document for the shipped templates. Copy a new version in, then regenerate; don't edit either, or
anything in `operations/`.

## License

MIT
