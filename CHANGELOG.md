# Changelog

## [Unreleased]

## [0.5.1] - 2026-12-14

### Added

- `SyncStatus#offerStart` (and in its `toJSON`): whether a record's page offers its start button.
  True for `not_sent` and `done`, and for `failed` / `cancelled` with no link unless the start was
  refused as `realtime_required`; never while `sending`, `needs_answer` or `in_quickbooks`. Tested
  against the shared `test/fixtures/start_offer_vectors.json`.

## [0.5.0] - 2026-12-09

### Changed

- A QuickBooks record kind is `qbKind` in every kit API, and `qb_kind` in the store, as in
  qube_rails. No alias for the old name:
  - options: `connection.link(record, { qbKind, qbId, ... })`, `qbIdFor(record, { qbKind })`,
    `findLinked(qbId, { qbKind })`, `quickbooksRecord(qbId, { qbKind })`,
    `operation.quickbooksRef(record, { qbKind, name })`, and the `where` of `staleLinks`,
    `missingLinks`, `reviewLinks`, `hasStaleLinks` and `countStaleLinks`;
  - a link row's `qbKind`, and `NewQuickbooksRecord` / `QuickbooksRecordWhere`'s `qbKind` (a store
    reads and writes it);
  - `ConnectionEvents#linksChecked({ qbKind, found, relinked, review, missing, staleLeft })`;
  - `LinkCheck.qbKind` (a check class's kind).

  Keys QuBe Sync sends stay `kind`: a `records` notification's entries, an ending's references, a
  question's fields, columns and choices. **Before this version serves traffic**, rename the column
  (PostgreSQL, MySQL 8.0+, SQLite 3.25+; the rename keeps the rows and the unique index on them) and
  map `qbKind` to it in your store (`STORE_COLUMNS` has it), then run `qubesync/kit/store-tests`:

  ```sql
  ALTER TABLE qube_quickbooks_records RENAME COLUMN kind TO qb_kind;
  ```

## [0.4.0] - 2026-11-28

For QuBe Sync's new workflow webhook shape, request webhooks that may have been applied or come
without their qbXML, and connections switched to another company file. One read changes:
`WorkflowRunEvent#error` returns a `WorkflowRunError` instead of the body's raw value. It's a
minor version because, before 1.0, a change to what a reader returns goes in the minor number; the
kit's store contract grows too (below).

**Before 0.4.0 serves any traffic**, an app on `qubesync/kit` adds these columns (README, "The
store"; `schema.sql` has them) and gives its store `updateQuickbooksRecords(where, changes)`,
`countQuickbooksRecords(where)`, `quickbooksRecordKinds(where)`, `recentRequests(where)`,
`deleteSyncMarks(connectionId)`, `hasWorkGoing`'s `ignoringOperationPrefix`,
and `findQuickbooksRecords`' `where.state` and `where.id` (an id that isn't one finds nothing);
`updateRun` and `updateRequest` must write the `updatedAt` they're given (each start and queue
stamps one; the old-file and link-check windows read it); and every callback a store takes
(`transaction`, `once`, the locks) must run in the caller's async context, as plain promises do (the
old-file link hold is an `AsyncLocalStorage`). `connection.link` can now resolve to `null` (inside
an old company file's handler, when a current link stands): code that reads its result checks for
it. Every link read filters on the new
columns, so without them every sync fails, and `configure` refuses a store without the five new
methods. Run `qubesync/kit/store-tests` against your store.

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

### Changed

- `WorkflowRunEvent#error` returns a `WorkflowRunError` (`code`, `type`, `message`,
  `quickbooksMessage`, `hint`), null when there's none. QuBe Sync now sends `error` as an object;
  a string from an older server reads as one with only `message`, without throwing.
  `String(event.error)` and template literals give the message, and `event.body.error` is the raw
  value. `JSON.stringify(event.error)` keeps every field with the wire's keys
  (`quickbooks_message`), so it can be stored as it is. What stops working is treating it as a
  string: `event.error === "text"`, `typeof event.error === "string"`, and string methods such as
  `event.error.includes(...)`; use `event.error.message`.
- The kit still stores a failed run's `error` as the body carried it.
- `operation.linkReferences(event, fn)` reads add_transaction's current shapes: a `records`
  notification (`data.records`, each with `paths`, `action`, `kind`, `sent` and `record`, linked
  with the record's name and EditSequence) and an ending's `output.refs` (`{ path: { list_id, type
  } }`). `output.references` is no longer read: QuBe Sync doesn't send it, so 0.3.0 linked nothing.
  Call it from `notification` too (README's operation example).
- A start QuBe Sync refuses with a 4xx keeps why on the failed run: `error` is `{ code: "refused",
  message, detail }`, the message a sentence from the answer's body and the detail its status. The
  run status shows it in place of "it couldn't be sent".
- `run.errorDetail()` is the error's `hint` (an older error's `detail` still reads).
- Disconnect lets a connection go whose only unended runs are starts refused as
  `realtime_required`, as qube_rails does.
- A rows answer from `express.urlencoded({ extended: true })`, which makes an array for row keys
  0, 1, 2..., is read as it was posted rather than emptied.
- A start QuBe Sync refuses with 422 `realtime_required` keeps its run, as state
  `realtime_required` with `error` `{ code, detail }`, rather than failing it (0.3.0 marked it
  `failed`). It isn't ended; the sync status reads `failed` with `retry`, and the run status shows
  the detail and "Try sending again". `run.retryStart()`, the retry route or starting again sends it
  with the same Idempotency-Key once the connection is upgraded (QuBe Sync stores nothing for that
  refusal); `run.realtimeRequired()`, `Operation.RETRYABLE_STATES`.
- An answer QuBe Sync says came too late (a 409, or a 400 such as `not_awaiting_input`) puts the run
  back to running, as one it took does, and the page says `MOVED_ON` (`errors.question_moved_on`)
  in place of `QUESTION_CHANGED`. A newer question already on the run is left alone.
- The question screen is qube_rails 0.3.0's (below, "The question screen"). An app that replaced
  the `question`, `pick`, `choice` or `footer` piece, or styled `button.qube-pick` for an offered
  record, needs to look again: an offered record's row is a `div` with its own button, a form ends in
  `.qube-choice-actions`, and the footer has a start and an end. `button_ghost` with no classes of
  its own no longer takes `button_secondary`'s. The run status shows a one-shot error under its
  summary, inside the status block. The rows field's `data-qube-text-use-for-all` became
  `-one`/`-other` (and `used-for-all`), and the message key `question.use_for_all` is plural
  (`.one`, `.other`; a plain string still works).
- A plain request QuickBooks may have applied reaches the kit's `timedOut(event)`, not
  `failed(event)`: routing follows `event.perhapsApplied`, so an `error` whose `errorType` is
  `outcome_unknown` or `response_too_large` goes there as a `timed_out` does. Check QuickBooks
  before sending a write again; a query can be queued again (page a too-large one). `failed`
  never gets one of those. The hook keeps its name, and its default still calls `failed`.

### Added

**A connection switched to another company file**
- `ConnectionEvent#companyFileChanged` for QuBe Sync's `connection.company_file_changed`: the
  customer switched the connection to another company file. Every ListID and TxnID stored for the
  connection belongs to the old file: set them aside, check them on the new file once it's
  connected (a renamed or copied file keeps most), keep those found under the same name and ask
  your customer about those found under another; the connection isn't connected until
  `connection.connected` arrives again. A v2 connection's `links.company_file` is the page to
  switch from (null for a simulated connection); `regenerateOnboarding` renews it with
  `links.onboarding`. Also `connected`, `setupCancelled`, `stalled` and `resumed`, which Ruby's
  `ConnectionEvent` had.
- The operations index (`qubesync/operations/index`'s `OPERATIONS`) entries carry `idParam`: the id
  list a query looks records up by (`"list_id"` or `"txn_id"`), null for a query with neither
  (company, preferences, reports) and for every other action. Generated from each query's params;
  `operations/index.d.ts` types the index.
- The vendored webhook test vectors have `connection.company_file_changed`, and the workflow
  vectors' bodies as QuBe Sync now sends them (each prompt choice has a `role`).
- In the kit, `connection.company_file_changed` sets the connection back to `pending`, clears
  `stallReason`, marks its `qube_quickbooks_records` rows stale (`staleSince`, ids kept), deletes
  its sync marks, sets `companyFileChangedAt` and `companyFileRevision`, and calls your
  `ConnectionEvents#companyFileChanged(event)` (it logs by default). One that comes after a later
  event (a retry landing after `connected`) still forgets the file when it's newer than
  `companyFileRevision` and runs the hook, leaving `status` and `revision` alone; a redelivery
  does nothing.
- A stale link is never used: `qbIdFor`, `findLinked`, `quickbooksRecord`, the sync status and
  `inQuickbooksSql` / `notInQuickbooksSql` read current links only (`LINK_STATES`;
  `connection.staleLinks()`, `missingLinks()`, `reviewLinks()`). `link` makes the row it writes
  current. A run made before `companyFileChangedAt` no longer counts: the record reads `not_sent`
  until its link is checked.
- `LinkCheck`: on the next `connection.connected` it queues a plain request per kind with stale
  links (`<kind>.query` by up to 50 ListIDs or TxnIDs, as the operations index's `idParam` says;
  a kind with neither is kept as missing when the check starts, and reported). An id found with
  the same name (case and spacing ignored), or kept without a name, is current again with the
  answer's EditSequence. One found under another name is held for review (`reviewSince`,
  `reviewName`, unused): ids carry their record's creation time, so a shared id means a copied
  file, and a rename may be a repurposed record. `connection.confirmLink(link)` makes it current
  with QuickBooks' name, `connection.rejectLink(link)` makes it missing. One not found is kept as
  missing (`missingSince`, unused); the next company file change makes all of them stale again. An
  id the answer leaves out is missing (QuickBooks' 500 warning still returns every id it has); an
  answer with rows it didn't ask for or an odd shape, or to a check queued before the last company
  file change, settles nothing. After each batch your
  `ConnectionEvents#linksChecked({ kind, found, relinked, review, missing, staleLeft })` runs (it
  logs by default). `connection.checkStaleLinks()` starts the checks again by hand.
- `Operation.start` and `PlainRequest.queue` throw `LinkBeingChecked` for a record whose link is
  still stale on the connection (`connection.checkingLink(record)`), first queuing its kind's
  check again when the last one ended (or never got an answer) over `LinkCheck.RETRY_AFTER_MS`
  (5 minutes) ago, and `LinkNeedsReview` for one under review (`linkUnderReview`); both are
  `NotReady`.
- `POST quickbooks/connections/:id/company_file` (`switchCompanyFile`, and `connect()`'s route):
  renews the connection's links and redirects to its `links.company_file`, else its onboarding.
  404 for a simulated connection.
- `renderManageConnection(connection, { mount, csrfToken })`: "Set up QuickBooks again" and, unless
  it's simulated, "Use a different company file", while the connection is connected or stalled.
  New message keys `connection.set_up_again` and `connection.use_different_company_file`;
  `connection.setUp()`, `simulated()` and `companyFileSwitchable()`.

**Connections keep their type**
- `qube_connections.connection_type` (`realtime`, `standard` or `simulated`), set when Connect makes
  the connection and kept up to date by its events; `connection.standard()` and
  `connection.refreshType()` (reads it from QuBe Sync after an upgrade in the dashboard). Rows from
  before 0.4.0 take `realtime` (the column's default, as in qube_rails); `refreshType()` throws
  `NotConnected` for a row QuBe Sync never made; an adopted connection keeps its type.
- Connect takes `type=realtime` or `type=standard`, else the `connectionType` setting; any other
  answers 422. It sends back through setup only a never-connected connection of that type.
- `Operation.start` on a known standard connection throws `RealtimeRequired`
  (`status.realtime_required`) before writing a run or calling QuBe Sync.

**Run status**
- `run.headline`, each event's sentence for a person (`qube_runs.headline`), shown for an ended run
  whose reason doesn't already say it (`.qube-run-headline`).
- `run.withErrors()`: an outcome such as `push_records`' `pushed_with_errors` reads "Done, but some
  didn't go through" (`status.done_with_errors`) and adds `.qube-run-with-errors`.
- A start keeps the run's `runUrl` from the answer's `links.self` (a `WorkflowRun`'s), falling back
  to `links.run`; 0.3.0 read only `run`, so it stayed null. A run's `cancelUrl` is cleared when it
  ends.

**The question screen** (qube_rails 0.2.1 and 0.3.0, with the same classes, so its stylesheet fits)
- Choices are weighed by the `role` QuBe Sync sends with each (`pick`, `search`, `decline`, `cancel`,
  `answer`; `ChoiceView#role`, `#cancel`, `QuestionView#roles`, `#matches`, `#offeredCount`). Without
  roles (an older QuBe Sync) choices show by their shape, as before.
- Offered records, a decline and a search show at once. Without a decline the first record is the
  main action; beside one, every record and the decline weigh the same. A decline that says what it
  is as a row (a choice's new `title`, `action`, `lines` and `facts`: `ChoiceView#title`, `#action`,
  `#lines`, `#facts`, `#row`, `#detailParts`) is a row among the records; any other is a button just
  under them (`QuestionView#alongside`, `.qube-choice-alongside`). Cancel is alone in the footer.
- A search beside offered records is its box alone under them (`QuestionView#searches`, piece
  `inline_search`, `.qube-search-inline`, "Search QuickBooks…", `FieldView#inline`, `#placeholder`),
  hidden until the script runs. A picked match shows as a row like the offered ones (a hidden slot,
  `PickedView`, `ChoiceView#slot`, `#data`), posting the search's choice with the match; a search that
  finds nothing makes the decline the main action. With nothing offered, a search's submit waits
  for a pick (`ChoiceView#waitsForPick`).
- An offered record's "Use this one" is its row's only target, described by the record's name
  (`aria-describedby`, `ChoiceView#labelId`); a row without its own button is a button whole.
- A name clash leads with the existing record's row (QuickBooks' name, its lines, Company, Balance,
  Added) and "Use existing" as the main action; adding it under another name waits behind "or add it
  under another name…" (`QuestionView#disclosed`, `#midSentence`, piece `disclosure`,
  `.qube-choice-disclosure`), whose submit is the main action once opened. A refusal of its answer
  opens it.
- One button row per form (`.qube-choice-actions`, new `uiClasses` piece `choice_actions`): cancel at
  the start as a ghost, the submit at the end. A question with one form, no picks and no exit with a
  description puts its exits in that row, each submitting its own hidden form through `form=` (pieces
  `submit` and `exit_button`, `QuestionView#joinedForm`, `ChoiceView#formId`); otherwise the footer
  has cancel at the start and the rest at the end. `exits` lists cancel last.
- A rows field of two records or more asks one at a time with the script: "1 of 3"
  (`question.step`), Back and Next (`question.back`, `question.next`) in the form's button row, the
  submit on the last record only. It needs the script: it and its submit are hidden until it runs,
  with a `<noscript>` line (`question.needs_script`). "Use for the other record too" / "Use for the
  other N records too" (`question.use_for_all`, plural) and, once pressed, "Also filled in on the
  other record." (`question.used_for_all`). A column's `default` starts chosen (`RowView#defaults`,
  `FieldView#value`) and counts for the other columns' `when`; a blank rows label shows no heading.
  A boolean column answers `true` or `false`, not the text `"true"`.
- A field that isn't required says "(optional)" after its label (`question.optional`,
  `FieldView#optional`); a checkbox doesn't. A select starts on "Choose…" (`question.choose`).
- A refused answer (422) keeps what was typed: `answerQuestion` resolves to `{ status: 303, error,
  refusal }` (`{ token, choice, message, values }`, the choice's text, number, checkbox and select
  values, none kept over 1,000 characters, and none in a cookie that would pass 4 KB),
  `qubesync/express` keeps its message as any error (so `takeError` alone still shows it, as in
  0.3.0) and the refusal beside it (a `qube_refusal` cookie, the session or `req.flash`);
  `takeRefusal(req, res)`, called before `takeError`, reads it once (anything but its shape is
  ignored) and takes the message off `takeError`, and
  `renderQuestion(status, { refusal })` shows the message inside the question with the refused
  choice's fields filled, `aria-invalid` and described by it (`QuestionView#errorId`,
  `FieldView#errorId`, `#invalid`, `#ariaInvalid`). A refusal for another question is ignored.
- After a cancel is taken the run reads "Cancelling…" (`status.cancelling`, state `cancelling`, the
  kit's own; `operation.answered(token, { taken, cancelling })`) until its next event; a quiet one
  offers redelivery as a running one does.
- A search box focused empty lists the first records of its list (QuBe Sync's search with `q`
  empty); one letter still asks nothing. A search answered 409 says the question changed
  (`question.search_changed`).
- The behaviour script and stylesheet are qube_rails 0.3.0's: the stylesheet sits in the
  `components` cascade layer, so Tailwind v4 utilities and any unlayered app CSS win.
- The storyboard's samples are QuBe Sync's current prompts (with roles and its wording), its
  refusal screen keeps what was typed, its search in a rows field returns only the row's kind, and
  its "nothing was sent" notice shows under the question.

**qube_rails 0.3.1's company file follow-ups** (README, "The rules, in one place")
- Work from before a company file change is the old file's (`connection.beforeCompanyFileChange(row)`):
  a late event for such a run or request is still applied and your handlers still run, but no sync
  mark advances, and `connection.link` (so `linkReferences`) writes its row stale, to be checked on
  the open file, whichever Connection object the handler reaches (`connection.holdingLinks`); a held
  link never displaces a current one (then `link` resolves to `null`; it's typed
  `Promise<QuickbooksRecordRow | null>`). Once connected, the stale links are checked. Before, a run
  that completed on the old file just before the switch, processed after it, recreated the deleted
  sync mark and made old-file ids current again.
- Before a start, queue or retry sends a record whose last run or request is the old file's and
  hasn't ended here, it's settled with QuBe Sync first (`OldFileWork`): a run cancelled there (or
  found by its reference), ended here once QuBe Sync says it failed or was cancelled; one QuBe Sync
  completed waits for its ending (redelivered), then after a day its run resource is applied as the
  ending; a request discarded there, or waiting a day for an answered webhook; one QuBe Sync never
  acknowledged ended once 5 minutes have passed since its last send. Anything still going throws
  `OldFileWorkPending` (a `NotReady`) and sends nothing. A run ended here this way is `cancelled`
  with `cancelReason` the new key `status.company_file_changed`; a request is `failed` with `error`
  `{ error_type: "company_file_changed" }`. The kit's own link check from before the change ends at
  once. `run.retryStart()` and `retryQueue()` settle such a row and start or queue the record afresh.
  Each start, queue and retry stamps `updatedAt`.
- The sync status reads `sending` for an old run not ended here, and counts an old completed run
  once the record's link is current.
- Link checks that keep failing or never answer: one QuBe Sync took but never answered for an hour
  of connected time (`LinkCheck.NO_ANSWER_AFTER_MS`) is failed (`error_type` `no_answer`) and
  queued again when a held record is sent; a late answer to it still settles and reports. An answer
  a check can't trust fails it. A refused queue keeps `{ error_type: "refused", status }`. After
  `LinkCheck.MAX_ATTEMPTS` (3) failed checks, or 3 queues refused 400/404/422
  (`LinkCheck.LASTING_REFUSALS`), since the change and the kind's last check that answered, its
  stale links are kept as missing and reported; a later answer from the new file still finds them.
  `linksChecked` runs inside the answer's row lock. A store gives `recentRequests({ connectionId,
  operation, since, limit })`.
- `confirmLink` and `rejectLink` lock the link; confirming clears `missingSince` too.
- Disconnect isn't held up by the kit's own link checks (`hasWorkGoing`'s new
  `ignoringOperationPrefix`).
- "Set up QuickBooks again" shows for any connection QuBe Sync has made (`connection.setUpAgain()`),
  `pending` after a switch and `setup_cancelled` included; "Use a different company file" still only
  for a set-up, switchable one.
- `renderReviewLinks(connection, { mount, csrfToken, label })` lists the links under review (the
  oldest `REVIEW_LINKS_SHOWN`, 100) with "Same record" / "Not the same", posting to the new
  `POST quickbooks/connections/:id/links/:linkId/confirm` and `/reject` (`settleLink`): another
  account's connection or a link not on it is 404; a link settled already (a second click) or a
  current one goes back as it is. New keys `connection.review_links.intro`, `.renamed`, `.same`,
  `.not_same`.
- Connect after upgrading: a pending row from before the type was kept takes `realtime`, so with
  `connectionType: "standard"` Connect asks QuBe Sync the type of up to three never-connected rows
  no event has typed (`revision` null), with a quick client (short timeouts, no retries), and
  reuses one whose type matches. A row asked about gets `revision` 0, so it isn't asked again; a
  refusal is logged and skipped, and the first lookup with no answer ends them.
  `refreshType({ using, remember })`.
- The retry route takes a `NotReady` (a pending old run) as it takes a refusal: back to the page.

**The rest**
- `WorkflowRunEvent#headline` and `NotificationEvent#headline`: one plain sentence saying what
  happened, for a person. Never parse it.
- `WorkflowRunEvent#workflowId`.
- `WorkflowRunError`, exported with its types (`WorkflowRunErrorFields`, `WorkflowRunErrorJson`).
- The vendored webhook test vectors are QuBe Sync's new ones: `error` an object, `headline` on
  every workflow event, `summary.changes` in place of `summary.side_effects`, `links` only while
  they work, and no `prompt.options`. The library passes `output`, `summary` and `prompt` through
  as they come, so `push_records`' `pushed` / `pushed_with_errors` outcomes and their `items` and
  `counts` need no change here; `output.outcome` is gone, so read `event.outcome`.
- `RequestEvent#perhapsApplied`: true for a `timed_out` request and for an `error` with `errorType`
  `outcome_unknown` (QuBe Sync's type for a write the Web Connector reported an error on
  mid-request) or `response_too_large` (QuickBooks ran it, but its answer was too big to keep).
  QuickBooks may have applied any of them, so look before sending a write again. A query is safe
  to resend; page a `response_too_large` one (`iterator`, a smaller `max_returned`) or narrow it.
  `errorType` reads `error.error_type`.
- A request webhook whose body would be over 1 MB comes with `responseXml` null,
  `responseXmlOmitted` true and `links.self` (a v1 or v2 URL, as the request was queued).
  `RequestEvent#responseXml`, `#responseXmlOmitted`, `#links` and `#selfLink` read them; `client.responseXmlFor(event)` returns the event's
  `responseXml`, fetching it from `links.self` when it was omitted.
- `client.getRequest(url)` takes a request's URL (such as `links.self`), as `getRun` does.
  `getRequest(connectionId, id)` works as before.

## 0.3.0 (2026-10-27)

Adds the integration kit (`qubesync/kit` and `qubesync/express`), typed workflow starts,
simulated connections and resending a run's latest event. Nothing existing changes: the 0.2.0
client and webhook functions work as they did.

### Added

**Client**
- **Typed workflow starts.** `npx qubesync workflows [--drafts] [--check] [--output PATH]` (the
  package's `bin`) fetches your app's workflow input types and writes `qube-workflows.js` and
  `qube-workflows.d.ts`: an export per workflow (`addTransaction`), a start method and an input
  builder per branch of its input (`addTransaction.invoice(connection, params, { adds, reference,
  webhookUrl })`, `invoiceInput`), or `start` and `input`, and `start(connection, input, options)`
  for any branch; `setClient`, `client`, `connectionId`. Each branch's input
  (`AddTransactionInvoiceInput`) and each workflow's (`AddTransactionInput`) is typed, every
  operation body as `qubesync/operations/<entity>`'s params, with fields the workflow sets
  itself optional (`RecordPaymentPaymentBody`). `--check` exits 1 when the file is out of date or
  the key is refused, and warns and exits 0 when QuBe Sync can't be reached.
  `qubesync/workflow-types` (`render`, `check`, `header`, `changes`, `cli`) does the work from code.
- **`client.workflowTypes({ includeDrafts, etag })`**: `GET /workflows/types`, resolving to
  `NOT_MODIFIED` on a 304.
- **`client.createConnection({ webhookUrl, name, type })`**: `type: "simulated"` makes a
  connection to a simulated QuickBooks company file, connected as soon as it's made, for trying
  an integration without QuickBooks Desktop.
- **`client.redeliverRun(connectionId, runId)`**: `POST .../workflow-runs/{id}/redeliver` has QuBe
  Sync send the run's latest event to your webhook again, for when your endpoint was down longer
  than QuBe Sync's retries. It resolves to `{ run_id, event, revision, webhook_url }`, and rejects
  with a 409 when there's nothing to send yet or a 429 when asked too soon.
- **`client.search(url, { field, q, row })`**: `row` names the row of a question's rows field, for
  a search whose kind depends on that row (the missing-records question's per-record search).
- **`DIGEST`** (`qubesync/operations/index`): the sha256 of the QuickBooks operations manifest
  this version was generated from, compared with the served `operations_digest`.

**Integration kit (`qubesync/kit`)**

The code QuBe Sync's integration kit used to generate into every Node app, the same design as
the qube_rails engine, so your app keeps only its own code (a config, a store, operation classes,
a connection events class) and gets fixes with `npm update`. Connections are records (an account
can have several), runs and QuickBooks ids live in the kit's own tables, and your tables need no
QuBe Sync columns.

- **The store**: an async interface (`transaction`; `createConnection`, `getConnection`,
  `updateConnection`, `ownedBy`, `withConnectionLock`; `createRun`, `getRun`, `updateRun`,
  `latestRun`, `withRunLock`; `once`; `findQuickbooksRecords`, `createQuickbooksRecord`,
  `updateQuickbooksRecord`, `deleteQuickbooksRecord`; `deleteConnection`, `hasWorkGoing`; sync
  marks, requests and pruning), with `memoryStore()` for tests,
  `qubesync/kit/schema.sql` (`qube_connections`, `qube_runs`, `qube_notifications`,
  `qube_quickbooks_records`, `qube_sync_marks`, `qube_requests`, `qube_request_deliveries`, with their keys and indexes; PostgreSQL, with notes for MySQL and
  SQLite), `STORE_COLUMNS`, and a conformance suite for your own store,
  `qubesync/kit/store-tests`. A unique-key clash throws `StoreConflict`.
- **`Connection`** (`get`, `ownedBy`, `create`, `webhookUrl`, `connected`, `notCheckingIn`,
  `owner`, `update`, `adoptQubeConnection`, `latestRun`) and its QuickBooks ids (`link`,
  `qbIdFor`, `findLinked`, `quickbooksRecord`), kept per connection and list family
  (`familyFor`).
- **`Run`** (`get`, `load`, `latestFor`, `retryStart`, `looksStuck`, `ended`, `failed`,
  `cancelled`, `unconfirmed`, `summaryText`, `cancelReasonText`, `errorMessage`, `errorDetail`,
  `openQuestion`), with every ending kept on the row before your handler runs.
- **`Operation`**: `start(record, connection)` writes the run first, refuses a connection with
  no `qubeId` (`NotConnected`), and returns the record's run that hasn't ended on that connection
  (`run.reused`) rather than starting another, so a double click can't add an invoice twice; an
  unconfirmed one is sent again with the same reference (the Idempotency-Key) and input. A start
  with no answer stays "starting" for `retryStart`; only a 4xx or a throwing input marks it
  failed. `handle` checks each event against the run, takes a notification once, and applies
  anything else only when it's newer, under the run's lock. `quickbooksRef`, `linkReferences`,
  `answered`, `withoutNils` (typed as what it returns, `WithoutNils<T>`) and `logEvent`; `input`
  may return a generated workflow input builder's result.
- **Realtime connections**: onboarding creates connections with the `connectionType` setting's
  type, `"realtime"` (the default) or `"standard"`, since workflows run only on realtime
  connections. A start refused as `realtime_required` marks the run failed and throws
  `RealtimeRequired`, whose message says how to upgrade.
- **An answer QuBe Sync took** puts the run back to `running` at once (`operation.answered(token,
  { taken: true })`), rather than waiting for the Web Connector's next poll.
- **`MissingReference`**, thrown from `input` when a reference QuickBooks requires has no link
  and no name, so the start fails before anything is sent.
- **`ConnectionEvents`** (`connected`, `setupCancelled`, `stalled`, `resumed`; `connection`,
  `owner()`): a row with no `qubeId` yet adopts the QuBe Sync connection made for it or throws
  `NotReady` for a retry.
- **Disconnect**: `DELETE quickbooks/connections/:id`, and `POST .../:id/disconnect` for an HTML
  form (`disconnectQuickbooks`). QuBe Sync deletes its connection first, then, in one
  transaction, `ConnectionEvents#disconnected()` (delete your own rows that point at it) and
  `connection.disconnect()` delete the row with its runs, requests, QuickBooks ids and sync marks.
  It's refused while a run or request hasn't ended.
- **Plain v2 requests**: `PlainRequest` (static `operation` and `slug`, `params()`, and the
  handlers `answered`, `done`, `failed`, `retrying`, `timedOut`). `PlainRequest.queue(record,
  connection)` resolves to a `QueuedRequest` (one at a time per record, slug and connection; its
  `reference` is the Idempotency-Key; `retryQueue()`), and their webhooks arrive at
  `POST webhooks/qube/requests/:id`. Each delivery is taken once by `page_request_id:state`, and
  `done` fires once every page is in.
- **Opt-in pruning and sync marks**: the `pruneRunsAfter` setting (at least a day) and
  `pruneRuns()`, which your app schedules, delete ended runs and requests, never within a day of
  their end; links stay. `connection.lastSyncedAt(workflow)` and `operation.lastSyncedAt()` read
  when each connection's last completed run of a workflow started, so a sync's next `since`
  outlives pruned runs.
- **Settings**: `store`, `operations`, `connectionEvents`, `currentAccount`, `authorizeQuestion`
  (default: the signed-in account owns the run's connection), `recordType`, `findRecord`,
  `enqueue` (default: `job()` in this process), `jobAttempts` (10), `apiKey`, `baseUrl`,
  `webhookSecret`, `webhookUrl`. An unset one throws `NotConfigured` naming the config file; the
  secrets never show.
- **Sync status**, derived from the runs and links and never stored:
  `connection.syncStatus(record, operation)` and `SyncStatus.latest(record, operation)`:
  `not_sent`, `sending`, `needs_answer`, `in_quickbooks` (with `qbId`), `done`, `failed` or
  `cancelled`, with `error`, `retry`, `unconfirmed` and `summaryText`. `inQuickbooksSql`,
  `notInQuickbooksSql`, `needingAnswerSql` and `sendingSql` write an `EXISTS` condition for list
  pages (PostgreSQL, MySQL, SQLite), using indexes in `schema.sql`.
- **The routes' work**, framework-free: `receiveWebhook` (200, 400, 401, 404, 413, 503), `run`,
  `job` (retries with a growing wait), `connectQuickbooks`, `resendOnboarding`, `answerQuestion`,
  `searchQuestion`, `retryStart`, `redeliver`; `renderQuestion` and `renderRunStatus` with
  `escapeHtml`; the mapping helpers; `client()`; `isNoAnswer(err)` for your own routes.
- **The screens**: the run status is a few words for a pill ("Sending to QuickBooks", "Needs your
  answer", "Couldn't sync"...) with why below it (`run.reasonText()`), "Try sending again" for an
  unconfirmed start, "Check for updates" for a run that looks stuck, and "Waiting for
  QuickBooks", with why and what to do, while the connection is stalled
  (`renderRunStatus(..., { connection })`). A question's choices show by kind: suggested records
  as option rows ending "Use this one", a form per section with the one filled button, and the
  exits in a footer. A rows field (the missing-records question) is a block per record: its
  choice as a segmented control, only the fields that choice needs, and "Set all to" and "Use for
  all N"; it never scrolls sideways. A fixed list shows as a select.
- **Styling**: both renders are made of pieces from view-models (`QuestionView`, `ChoiceView`,
  `FieldView`, `RowsView`, `RowView`, `CellView`, `RunStatusView`), and the `pieces` setting
  replaces any of them. The `uiClasses` setting adds your CSS framework's classes by piece. The
  behaviour script and the opt-in stylesheet (`qubesync/kit/question.js`,
  `qubesync/kit/qubesync.css`, themed by `--qube-*` variables) are files, which `questions()`
  serves and `renderAssets({ mount, stylesheet, nonce })` writes tags for; no inline script.
- **Wording**: every word the screens and routes say has a key (`MESSAGES`, `t`), reworded by the
  `messages` setting, and none names QuBe Sync.
- **The storyboard**: `storyboard({ layout, csrfToken })` (`qubesync/express`) serves
  `GET qube/storyboard` and `qube/storyboard/:screen`, every screen from sample data in your
  layout, while the `storyboard` setting is true (by default when `NODE_ENV` is
  `"development"`). Nothing is sent.
- An answer, retry or redelivery that can't go through resolves to `{ status: 303, error }`, and
  the templates show the message (`.qube-error`). An answer to a question that changed since the
  page showed it isn't sent, and the page says where it stands now.
- Connect with `simulated: true` (`simulated=1`), outside production (`NODE_ENV`), makes a
  connection to a simulated QuickBooks company file and goes back to the page; in production it
  answers 404.
- A refused webhook's log line names the reason, the path and what to check (`SIGNATURE_HINTS`:
  the webhook secret, the clock, or a sender that isn't QuBe Sync).

**`qubesync/express`**, for Express 4 and 5 (an optional peer dependency)
- `webhooks()` (`POST webhooks/qube/runs/:id`, `POST webhooks/qube/connections/:id`), `connect()`
  (`POST quickbooks/connections`, `POST quickbooks/connections/:id/onboarding`) and `questions()`
  (`POST qube/questions/runs/:id`, `GET qube/questions/runs/:id/search`,
  `POST qube/runs/:id/retry_start`, `POST qube/runs/:id/redeliver`).
- An error goes back to the page and is kept (`req.flash`, the session, or a `qube_error`
  cookie) for `takeError(req, res)`; `redirectBack(req, res, error)` does the same for your own
  routes, such as a start button's.

### Changed
- The operation docs now say a QuickBooks `list_id` is unique within a list family, not across
  the company file: customers, vendors, employees and other names share one sequence, every item
  type shares another, and each other list has its own. Key stored ids by connection and record
  kind, never by `list_id` alone.

## 0.2.0 (2026-10-25)

The v2 API client.

- `new Client({ apiKey, baseUrl = "https://qubesync.com", connectTimeout = 5000, timeout = 30000, maxRetries = 2 })`:
  Basic auth with the key passed in (the environment is never read), and the key never in
  `util.inspect`, `JSON.stringify` or an error.
- Connections: `createConnection`, `getConnection`, `listConnections`, `updateConnection`,
  `deleteConnection`, `regenerateOnboarding`, `setPassword`, `getQwc`.
- Runs: `startRun` (the `reference` is the Idempotency-Key), `getRun` by link or ids, `listRuns`,
  `cancelRun`, `runEvents`. Questions: `answer`, `search`.
- Every QuickBooks operation as a method, entity then action: `qube.customer.create(connectionId,
  params, { webhookUrl, idempotencyKey })`, `qube.customerMsg.query(...)`, `qube.txnVoid.execute(...)`
  (261 operations on 124 entities). Each entity's module loads on first use, and can be imported
  alone (`qubesync/operations/<entity>`). Generated from the QuBe Sync operations manifest
  (`test/fixtures/operations.json`, served at https://qubesync.com/libraries/operations.json) by
  `node scripts/generate-operations.js`, with full nested param types and every field's description
  in `operations/*.d.ts`; CI fails when the generated files or the vendored manifest drift.
- Query params: nested objects go bracketed (`name_range[from]=A`), arrays of scalars as a repeated key.
- `queue(operationId, connectionId, params, { webhookUrl, idempotencyKey, method, path })` queues by
  operation id; an id this version doesn't know needs `method` and `path`.
- Requests: `queueQbxml`, `getRequest`, `requestPages`, `listRequests`, `eachRequest` (an async
  iterator over every page), `discardRequest`; `request` for anything else.
- Links are refused unless they're on the client's own origin.
- Retries for retry-safe requests on a failed connection, a timeout, 429, 502, 503 and 504, with
  `Retry-After` honoured up to 30 s. `answer` is retried when its link has a `prompt_token`.
- `totalTimeout` (60000 ms): a call returns or rejects within it, retries and waits included; each
  attempt's timeouts are cut to the time left, and a retry that would leave under 1 s isn't made.
- `onRetry({ attempt, maxRetries, delayMs, elapsedMs, method, url, status, error })` before each
  retry's wait; the URL without its query, never the key; a throw stops the call.
- A retried DELETE that gets a 404 after an earlier attempt's answer was lost (a read timeout, a
  reset after connecting, a 502 or 504) resolves to `null`, as a 204 would.
- `APIError` with `status`, `code`, `message`, `errors`, `body` and `requestId`.
- Releases publish through npm trusted publishing, from `release.yml`'s OIDC token; no npm
  token is stored.

## 0.1.0 (2026-10-24)

First version: webhooks only.

- `verify(rawBody, header, { secrets, tolerance = 300, now })` checks the `X-QUBE-Signature`
  header (HMAC-SHA256 of `"<t>." + raw body`, constant-time compare, one or more secrets while
  one rotates) and returns a typed event, or throws `SignatureError` with `reason` `missing`,
  `malformed`, `stale` or `mismatch`.
- `parse(rawBody)` builds the typed event without verifying.
- Events: `RequestEvent`, `WorkflowRunEvent`, `NotificationEvent`, `ConnectionEvent`,
  `NameIndexEvent` and `UnknownEvent`, each with `type`, `event`, `timestamp`, `appId`,
  `sandbox`, `body`, `revision`, `reference` and `dedupeKey`; `newerThan(storedRevision)` on
  workflow runs and connections.
- CommonJS and ESM entry points, TypeScript declarations, zero dependencies, Node 16.17 and later.
- Tested against the server's own test vectors (`test/fixtures/test_vectors.json`), and CI checks
  that copy against https://qubesync.com/webhooks/test_vectors.json.
- A `v*` tag publishes to npm (`release.yml`).
