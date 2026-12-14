// Type definitions for qubesync/kit: QuBe Sync's integration kit without a framework.

import type { APIError, Client, ConnectionEvent, NotificationEvent, RequestEvent, WebhookEvent, WorkflowRunEvent } from "../index";

export type { ConnectionEvent, NotificationEvent, RequestEvent, WebhookEvent, WorkflowRunEvent };
export { APIError } from "../index";

/** A webhook, as qubesync parses it. */
export type QubeEvent = WebhookEvent;

type Awaitable<T> = T | Promise<T>;
/** An id as a store keeps it: a number, or a string (a bigint from pg, a UUID). From a URL, always a string. */
export type RowId = string | number;

// ---------------------------------------------------------------------------
// Questions

/** Where a question is answered, and where its record field searches (while it has one). */
export interface QubeLinks {
  decisions: string | null;
  search?: string | null;
}

/** One choice: picked as it is, or once its fields are filled in. A record field's value comes from a search. */
export interface QubeChoice {
  id: string;
  label: string;
  description?: string | null;
  detail?: string | null;
  fields?: QubeField[];
}

export interface QubeField {
  name: string;
  /** string, number, boolean, record or rows */
  type: string;
  label?: string | null;
  required?: boolean;
  kind?: string | null;
  /** A fixed list: shown as a select. */
  enum?: QubeEnumOption[] | null;
  /** A rows field's columns. */
  columns?: QubeRowsColumn[];
  /** A rows field's rows: answered as { row key: { column: value } }. */
  rows?: QubeRow[];
}

export interface QubeEnumOption {
  value: string;
  label?: string | null;
}

/** A rows field's column. */
export interface QubeRowsColumn {
  name: string;
  /** string, number or record */
  type: string;
  label?: string | null;
  required?: boolean;
  /** A record column's search kind, or null when it depends on the row. */
  kind?: string | null;
  /** Applies only while each listed column's value is one of these. */
  when?: Record<string, string[]> | null;
  enum?: QubeEnumOption[] | null;
}

/** One row of a rows field: the columns it asks, and preset values for the others. */
export interface QubeRow {
  key: string;
  label: string;
  detail?: string | null;
  columns: string[];
  values?: Record<string, unknown>;
  kinds?: Record<string, string>;
}

/** A question a run asks (event.prompt), as Operation's question keeps it on the run. */
export interface QubePrompt {
  id: string;
  token: string;
  kind: string;
  message?: string;
  details?: { label: string; value: string }[];
  choices?: QubeChoice[];
  data?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// The store

/** A qube_connections row. */
export interface ConnectionRow {
  id: RowId;
  ownerType: string;
  ownerId: string;
  qubeId: string | null;
  name: string | null;
  /** pending, connected, setup_cancelled or stalled */
  status: string;
  /** not_checking_in or quickbooks_unavailable, while stalled */
  stallReason: string | null;
  revision: number | null;
  /** realtime (the default), standard or simulated */
  connectionType: string;
  /** When the customer last switched it to another company file (connection.company_file_changed). */
  companyFileChangedAt: Date | null;
  /** That event's revision. */
  companyFileRevision: number | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A qube_runs row. input, error, question and links are JSON (kept as text). */
export interface RunRow {
  id: RowId;
  connectionId: RowId;
  operation: string;
  recordType: string;
  recordId: string;
  reference: string;
  qubeRunId: string | null;
  input: unknown;
  revision: number;
  /** starting, running, awaiting_input, completed, failed or cancelled; the kit's own realtime_required (a start refused for a standard connection) and cancelling (a cancel taken, until the next event) */
  state: string;
  outcome: string | null;
  /** A sentence, or { code, message, detail }, as the failed event carried it. */
  error: unknown;
  cancelReason: string | null;
  endedAt: Date | null;
  question: QubePrompt | null;
  links: QubeLinks | null;
  runUrl: string | null;
  /** Cleared once the run ends. */
  cancelUrl: string | null;
  /** The last event's sentence for a person: shown, never parsed. */
  headline: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A qube_sync_marks row: when the connection's last completed run of the workflow started. */
export interface SyncMarkRow {
  id: RowId;
  connectionId: RowId;
  workflow: string;
  startedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/** A qube_requests row: one plain v2 request. params and error are JSON. */
export interface QueuedRequestRow {
  id: RowId;
  connectionId: RowId;
  /** The PlainRequest's slug. */
  operation: string;
  recordType: string;
  recordId: string;
  /** The Idempotency-Key. */
  reference: string;
  qubeId: string | null;
  /** queued, retryable, response_received, error, timed_out, discarded, or failed (refused, or params threw). */
  state: string;
  params: unknown;
  error: unknown;
  pagesAnswered: number;
  lastPage: number | null;
  endedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A qube_request_deliveries row: a request webhook taken, by page_request_id:state. */
export interface RequestDeliveryRow {
  id: RowId;
  requestId: RowId;
  dedupeKey: string;
  page: number | null;
  state: string;
  createdAt: Date;
}

export interface NewQueuedRequest {
  connectionId: RowId;
  operation: string;
  recordType: string;
  recordId: string;
  reference: string;
  /** Default "queued". */
  state?: string;
  [field: string]: unknown;
}

/** A qube_quickbooks_records row. list is the kind's family (familyFor). */
export interface QuickbooksRecordRow {
  id: RowId;
  connectionId: RowId;
  qbKind: string;
  list: string;
  qbId: string;
  editSequence: string | null;
  name: string | null;
  recordType: string | null;
  recordId: string | null;
  /** Set: the old company file's, until LinkCheck checks it on the new one. Unused. */
  staleSince: Date | null;
  /** Set: the company file it opens now doesn't have it. Unused. */
  missingSince: Date | null;
  /** Set: the new file has it under another name (reviewName). Unused until confirmLink or rejectLink. */
  reviewSince: Date | null;
  reviewName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** A link's state: current (the only links the kit reads), stale, missing or review. */
export type LinkState = "current" | "stale" | "missing" | "review";
export declare const LINK_STATES: readonly LinkState[];

export interface NewConnection {
  ownerType: string;
  ownerId: string;
  qubeId?: string | null;
  name?: string | null;
  /** Default "pending". */
  status?: string;
  stallReason?: string | null;
  revision?: number | null;
  connectionType?: string | null;
  companyFileChangedAt?: Date | null;
  companyFileRevision?: number | null;
}

export interface NewRun {
  connectionId: RowId;
  operation: string;
  recordType: string;
  recordId: string;
  reference: string;
  /** Default "starting". */
  state?: string;
  /** Default 0. */
  revision?: number;
  [field: string]: unknown;
}

export interface NewQuickbooksRecord {
  connectionId: RowId;
  qbKind: string;
  list: string;
  qbId: string;
  editSequence?: string | null;
  name?: string | null;
  recordType?: string | null;
  recordId?: string | null;
  staleSince?: Date | null;
  missingSince?: Date | null;
  reviewSince?: Date | null;
  reviewName?: string | null;
}

/** Which QuickBooks records: connectionId and any of the others, each matched exactly (null matches null). */
export interface QuickbooksRecordWhere {
  connectionId: RowId;
  qbKind?: string;
  list?: string;
  qbId?: string;
  recordType?: string | null;
  recordId?: string | null;
  /** One row, by its id. */
  id?: RowId;
  /** Only links in this state: current is staleSince, missingSince and reviewSince all null; the others, that one set. */
  state?: LinkState;
}

export interface FindOptions {
  /** At most this many rows. */
  limit?: number;
  /** Lock the rows found for the rest of the transaction (SELECT ... FOR UPDATE). */
  lock?: boolean;
}

/**
 * Where the kit keeps connections, runs, notifications and QuickBooks ids: plain reads and writes,
 * each async. Rows come back as written, with the JSON columns parsed and the times as Dates. A
 * write that breaks a unique key (schema.sql's) throws StoreConflict. An id from a URL that isn't
 * a valid id finds nothing (null). qubesync/kit/store-tests checks a store does its part;
 * memoryStore() is one.
 */
export interface Store {
  /** fn in a transaction (a savepoint when called on a transaction's store), with the store bound to it; rolled back when fn throws. */
  transaction<T>(fn: (tx: Store) => Promise<T>): Promise<T>;

  createConnection(fields: NewConnection): Promise<ConnectionRow>;
  getConnection(id: RowId): Promise<ConnectionRow | null>;
  /** The row as written, or null when there's none. */
  updateConnection(id: RowId, changes: Partial<ConnectionRow>): Promise<ConnectionRow | null>;
  /** An owner's connections, newest first (createdAt, then id, descending). */
  ownedBy(ownerType: string, ownerId: string): Promise<ConnectionRow[]>;
  /** fn in a transaction holding the connection row's lock, with the row as it is now (null when there's none). Re-entrant within its transaction. */
  withConnectionLock<T>(id: RowId, fn: (tx: Store, row: ConnectionRow | null) => Promise<T>): Promise<T>;

  createRun(fields: NewRun): Promise<RunRow>;
  getRun(id: RowId): Promise<RunRow | null>;
  /** Writes the updatedAt it's given (each start stamps one), else now. */
  updateRun(id: RowId, changes: Partial<RunRow>): Promise<RunRow | null>;
  /** A record's newest run of an operation (createdAt, then id, descending), or null; with connectionId, on that connection only. */
  latestRun(recordType: string, recordId: string, operation: string, options?: { connectionId?: RowId }): Promise<RunRow | null>;
  /** fn in a transaction holding the run row's lock, with the row as it is now (null when there's none). Re-entrant within its transaction. */
  withRunLock<T>(id: RowId, fn: (tx: Store, row: RunRow | null) => Promise<T>): Promise<T>;

  /**
   * Runs fn unless the run has taken deliveryId already (qube_notifications), and resolves to whether
   * it ran. The row is written in the same transaction as fn: when fn throws, nothing is taken.
   */
  once(runId: RowId, deliveryId: string, fn: () => Promise<unknown>): Promise<boolean>;

  /** In id order. */
  findQuickbooksRecords(where: QuickbooksRecordWhere, options?: FindOptions): Promise<QuickbooksRecordRow[]>;
  createQuickbooksRecord(fields: NewQuickbooksRecord): Promise<QuickbooksRecordRow>;
  updateQuickbooksRecord(id: RowId, changes: Partial<QuickbooksRecordRow>): Promise<QuickbooksRecordRow | null>;
  deleteQuickbooksRecord(id: RowId): Promise<void>;
  /** How many rows where matches. */
  countQuickbooksRecords(where: QuickbooksRecordWhere): Promise<number>;
  /** The distinct kinds of the rows where matches. */
  quickbooksRecordKinds(where: QuickbooksRecordWhere): Promise<readonly string[]>;
  /** Writes changes to every row matching where (a company file change marks a connection's links stale); resolves to how many. */
  updateQuickbooksRecords(where: QuickbooksRecordWhere, changes: Partial<QuickbooksRecordRow>): Promise<number>;

  /** Deletes the connection with its runs (and their notifications), requests (and their deliveries), QuickBooks ids and sync marks. Called inside a transaction. */
  deleteConnection(id: RowId): Promise<unknown>;
  /** Whether the connection has a run whose state isn't one of endedStates, or a request with no endedAt. */
  hasWorkGoing(connectionId: RowId, options: { endedStates: readonly string[]; ignoringOperationPrefix?: string | null }): Promise<boolean>;
  /** A connection's requests of operation made at or after since (when given), newest first (id descending), at most limit. */
  recentRequests(where: { connectionId: RowId; operation: string; since?: Date | null; limit: number }): Promise<QueuedRequestRow[]>;

  getSyncMark(connectionId: RowId, workflow: string): Promise<SyncMarkRow | null>;
  /** Writes the mark, or moves it to startedAt when that's later: never back. */
  advanceSyncMark(connectionId: RowId, workflow: string, startedAt: Date): Promise<unknown>;
  /** Deletes every mark of the connection (a company file change). */
  deleteSyncMarks(connectionId: RowId): Promise<unknown>;

  /** Deletes up to limit runs in states whose COALESCE(endedAt, updatedAt) is before `before` (their notifications with them); resolves to how many. */
  pruneRuns(options: { states: readonly string[]; before: Date; limit: number }): Promise<number>;
  /** Deletes up to limit requests whose endedAt is before `before` (their deliveries with them); resolves to how many. */
  pruneRequests(options: { before: Date; limit: number }): Promise<number>;

  createRequest(fields: NewQueuedRequest): Promise<QueuedRequestRow>;
  getRequest(id: RowId): Promise<QueuedRequestRow | null>;
  /** Writes the updatedAt it's given (each queue stamps one; a link check's touch), else now. */
  updateRequest(id: RowId, changes: Partial<QueuedRequestRow>): Promise<QueuedRequestRow | null>;
  /** A record's newest request of a slug (createdAt, then id, descending), or null; with connectionId, on that connection only. */
  latestRequest(recordType: string, recordId: string, operation: string, options?: { connectionId?: RowId }): Promise<QueuedRequestRow | null>;
  /** fn in a transaction holding the request row's lock, with the row as it is now (null when there's none). Re-entrant within its transaction. */
  withRequestLock<T>(id: RowId, fn: (tx: Store, row: QueuedRequestRow | null) => Promise<T>): Promise<T>;
  /** Inserts the delivery unless (requestId, dedupeKey) is taken; resolves to whether it did. In the caller's transaction. */
  takeRequestDelivery(requestId: RowId, dedupeKey: string, fields: { page: number | null; state: string }): Promise<boolean>;
  /** A request's deliveries, in id order. */
  findRequestDeliveries(requestId: RowId): Promise<RequestDeliveryRow[]>;
}

/** A store kept in this process's memory: for tests and trying the kit out, never production. */
export declare function memoryStore(): Store;
/** Every method a store has. */
export declare const STORE_METHODS: readonly string[];
/** Each table's columns, by the field a row has in JavaScript: the tables schema.sql makes. */
export declare const STORE_COLUMNS: Readonly<
  Record<
    "qube_connections" | "qube_runs" | "qube_notifications" | "qube_quickbooks_records" | "qube_sync_marks" | "qube_requests" | "qube_request_deliveries",
    Readonly<Record<string, string>>
  >
>;
/** Where schema.sql is (also qubesync/kit/schema.sql). */
export declare const SCHEMA_PATH: string;
/** The list family a kind's ids are unique within: "name", "item", or the kind itself. */
export declare function familyFor(qbKind: string | null | undefined): string;

// ---------------------------------------------------------------------------
// Errors

/** A setting your app hasn't written, thrown the first time it's needed. */
export declare class NotConfigured extends Error {}
/** A run or request whose slug none of the operations setting has any more. */
export declare class UnknownOperation extends Error {}
/** A connection's event came before its qubeId was saved: the job throws it so the queue retries. */
export declare class NotReady extends Error {}
/** Operation.start or PlainRequest.queue for a record whose link waits for its check after a company file change. */
export declare class LinkBeingChecked extends NotReady {}
/** The same for a record whose link the new company file has under another name: confirmLink or rejectLink it. */
export declare class LinkNeedsReview extends NotReady {}
/** A start or queue (or a retry) for a record whose last run or request, from before a company file change, may still be going at QuBe Sync. */
export declare class OldFileWorkPending extends NotReady {}

/** A record's last run or request from before its connection's company file change, settled with QuBe Sync before the record is sent again. */
export declare const OldFileWork: {
  readonly UNCONFIRMED_AFTER_MS: number;
  readonly DELIVERY_WINDOW_MS: number;
  readonly REASON: string;
  old(row: RunRow | QueuedRequestRow | null | undefined, connection: Connection, kind: "run" | "request"): boolean;
  /** Ends the run here once QuBe Sync confirms it's over, or throws OldFileWorkPending. */
  settleRun(run: Run | RunRow | null | undefined, connection: Connection): Promise<void | null>;
  /** Ends the request here once QuBe Sync confirms it's over (or discards it), or throws OldFileWorkPending. */
  settleRequest(row: QueuedRequest | QueuedRequestRow | null | undefined, connection: Connection): Promise<void | null>;
  checkHeldLinks(connection: Connection): Promise<void>;
  lastSent(row: { createdAt: Date | null; updatedAt: Date | null }): number;
  /** Throws OldFileWorkPending for row, saying why. */
  pending(row: RunRow | QueuedRequestRow, why: string): never;
};
/** Operation.start was given a connection QuBe Sync hasn't made yet (no qubeId). */
export declare class NotConnected extends TypeError {}
/** An input's reference QuickBooks requires has no link and no name: thrown from input, so the start fails before anything is sent. */
export declare class MissingReference extends TypeError {}
/** A store's write broke a unique key. */
export declare class StoreConflict extends Error {}
/** A start QuBe Sync refused (422 realtime_required): the connection is standard. The message says how to upgrade it. */
export declare class RealtimeRequired extends Error {}

// ---------------------------------------------------------------------------
// Settings

/** A verified delivery, as enqueue is given it and run takes it. body is the raw body, as text. */
export interface QubeDelivery {
  kind: "run" | "connection" | "request";
  id: string;
  body: string;
}

/** A record of your app's: anything with an id. */
export interface QubeRecord {
  id: string | number;
  [field: string]: any;
}

/** An Operation subclass: what the operations setting lists. */
export type OperationClass = (new (record: any, run: Run) => Operation) & {
  readonly slug: string;
  readonly workflow: string;
  findRecord(id: string): Promise<any>;
  recordFor(run: Run): Promise<any>;
  retryStart(run: Run): Promise<Run>;
};

/** A PlainRequest subclass: the operations setting lists these too. */
export type PlainRequestClass = (new (record: any, queuedRequest: QueuedRequest) => PlainRequest) & {
  readonly slug: string;
  /** The v2 operation id, such as "customer.query". */
  readonly operation: string;
  findRecord(id: string): Promise<any>;
  recordFor(queuedRequest: QueuedRequest): Promise<any>;
  retryQueue(queuedRequest: QueuedRequest): Promise<QueuedRequest>;
};

/** A ConnectionEvents subclass: the connectionEvents setting. */
export type ConnectionEventsClass = new (connection: Connection) => ConnectionEvents;

/** What configure takes. A key left out keeps what was set before; null or undefined unsets it. */
export interface SettingsOptions<Request = any> {
  /** Where connections, runs, notifications and QuickBooks ids are kept. Required. */
  store?: Store | null;
  /** slug → Operation or PlainRequest class. Each class's static slug must be its key. */
  operations?: { [slug: string]: OperationClass | PlainRequestClass } | Map<string, OperationClass | PlainRequestClass> | null;
  /** Your class for a connection's events (extends ConnectionEvents). */
  connectionEvents?: ConnectionEventsClass | null;
  /** The signed-in customer's account, from the request: it owns the connections onboarding makes. null answers 401. */
  currentAccount?: ((request: Request) => Awaitable<QubeRecord | null | undefined>) | null;
  /**
   * True when the signed-in user may answer or search `run`'s question (or retry its start). Only
   * `true` allows: anything else is a 404. Default: currentAccount owns the run's connection,
   * compared by type and id, so a null account never matches; it throws NotConfigured while currentAccount is unset.
   */
  authorizeQuestion?: ((request: Request, record: any, run: Run) => Awaitable<unknown>) | null;
  /** The type a record's rows keep. Default: its class's name. */
  recordType?: ((record: any) => string) | null;
  /** Your record of that type and id, or null: for an operation with no findRecord, findLinked and owner(). */
  findRecord?: ((type: string, id: string) => Awaitable<any>) | null;
  /** Hands a verified delivery to your queue, whose worker calls run(delivery). false or a throw answers 503. Default: job() in this process. */
  enqueue?: ((delivery: QubeDelivery) => unknown) | null;
  /** How many times job() runs a delivery before it gives up. Default 10. */
  jobAttempts?: number | null;
  /** Milliseconds ended runs and requests are kept before pruneRuns() deletes them: at least DAY_MS. Default null: never. */
  pruneRunsAfter?: number | null;
  /** The type onboarding creates connections as. Workflows run only on realtime ones. Default "realtime". */
  connectionType?: "realtime" | "standard" | null;
  /** Your words for the screens and routes, by key (MESSAGE_KEYS), nested or dotted. An unknown key throws. */
  messages?: Messages | null;
  /** Your CSS framework's classes by piece (UI_PIECES), beside the qube- ones. An unknown piece throws. */
  uiClasses?: UiClasses | null;
  /** Your own pieces by name (PIECE_NAMES), in place of the kit's. */
  pieces?: Pieces | null;
  /** Whether the storyboard router shows its screens. Default: NODE_ENV is "development". */
  storyboard?: boolean | null;
  /** Default: QUBE_API_KEY. Never logged or shown. */
  apiKey?: string | null;
  /** Default: QUBE_URL, else https://qubesync.com. */
  baseUrl?: string | null;
  /** Default: QUBE_WEBHOOK_SECRET. A list while one rotates. Never logged or shown. */
  webhookSecret?: string | readonly string[] | null;
  /** Default: QUBE_WEBHOOK_URL: your app's /webhooks/qube, the base of every webhook URL. */
  webhookUrl?: string | null;
}

/** The settings as read: each getter throws NotConfigured, naming your config file, when it's needed and unset. */
export declare class Settings {
  readonly store: Store;
  readonly operations: Map<string, OperationClass | PlainRequestClass>;
  readonly connectionEvents: ConnectionEventsClass;
  readonly currentAccount: (request: any) => Awaitable<QubeRecord | null | undefined>;
  readonly authorizeQuestion: (request: any, record: any, run: Run) => Awaitable<unknown>;
  readonly recordType: (record: any) => string;
  readonly findRecord: (type: string, id: string) => Awaitable<any>;
  readonly enqueue: (delivery: QubeDelivery) => unknown;
  readonly jobAttempts: number;
  readonly pruneRunsAfter: number | null;
  readonly connectionType: "realtime" | "standard";
  /** Flat, by dotted key. */
  readonly messages: Readonly<Record<string, string>>;
  readonly uiClasses: Readonly<Partial<Record<UiPiece, string>>>;
  readonly pieces: Readonly<Pieces>;
  readonly storyboard: boolean;
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly webhookSecret: string | readonly string[];
  /** Without a trailing slash. */
  readonly webhookUrl: string;
  /** Whether your app set key, rather than leaving it to a default or the environment. */
  isSet(key: string): boolean;
  /** The Operation class for a slug, or null. */
  operationClass(slug: string): OperationClass | null;
  /** The PlainRequest class for a slug, or null. */
  requestClass(slug: string): PlainRequestClass | null;
  /** What's set, with the secrets hidden. */
  describe(): Record<string, unknown>;
  toJSON(): Record<string, unknown>;
}

export declare const SETTINGS: readonly string[];
export declare const CONFIG_FILE: string;
export declare const DEFAULT_JOB_ATTEMPTS: number;
/** A day in milliseconds: pruneRunsAfter's least. */
export declare const DAY_MS: number;

/** Sets the kit's settings, once, in your app's quickbooks-desktop/config. Returns them. */
export declare function configure<Request = any>(options: SettingsOptions<Request>): Settings;
export declare function configure(options: Settings): Settings;
export declare function settings(): Settings;
/** Forgets every setting (for tests). */
export declare function resetSettings(): void;

/** The configured Client (apiKey, baseUrl), made once, with the retry log. */
export declare function client(): Client;
/** True for a request QuBe Sync never answered (a network error or timeout), not a refusal. */
export declare function isNoAnswer(err: unknown): boolean;

/** [type, id] as a row keeps a record: the recordType setting's type, and the id as a string. */
export declare function recordKey(record: QubeRecord): [string, string];

// ---------------------------------------------------------------------------
// Rows

export interface LinkOptions {
  /** customer, vendor, item_service, invoice... */
  qbKind: string;
  /** The ListID or TxnID. */
  qbId: string | number | null | undefined;
  editSequence?: string | number | null;
  /** FullName, or RefNumber. */
  name?: string | null;
}

/** The SQL a list page's condition is written for. */
export type SqlDialect = "postgres" | "mysql" | "sqlite";

/** Which of your tables a sync status SQL condition is about. */
export interface SyncSqlOptions {
  /** The type the kit keeps for its records (the recordType setting's: by default the class name). */
  recordType: string;
  /** Its primary key column. Default "id". */
  primaryKey?: string;
  /** Default "postgres". */
  dialect?: SqlDialect;
  /** MySQL: the record_id column's collation, when the connection's differs. */
  collation?: string | null;
}

export interface SyncRunSqlOptions extends SyncSqlOptions {
  /** The operation's slug. */
  operation: string;
}

/** One QuickBooks Desktop connection (a company file): a qube_connections row with what it means. */
export declare class Connection implements ConnectionRow {
  /** Clock difference allowed between this app and QuBe Sync, for adoption. */
  static CLOCK_SKEW_SECONDS: number;
  /** The connection with that id, or null. */
  static get(id: RowId, store?: Store): Promise<Connection | null>;
  /** An owner's connections, newest first. */
  static ownedBy(owner: QubeRecord, store?: Store): Promise<Connection[]>;
  /** A new "pending" row for owner, with no qubeId. */
  static create(owner: QubeRecord, options?: { name?: string | null; connectionType?: string | null }, store?: Store): Promise<Connection>;
  static TYPES: readonly ["realtime", "standard", "simulated"];

  constructor(row: ConnectionRow, store?: Store);
  readonly store: Store;

  id: RowId;
  ownerType: string;
  ownerId: string;
  qubeId: string | null;
  name: string | null;
  status: string;
  stallReason: string | null;
  revision: number | null;
  connectionType: string;
  companyFileChangedAt: Date | null;
  companyFileRevision: number | null;
  createdAt: Date;
  updatedAt: Date;

  /** QUBE_WEBHOOK_URL/connections/<id>. */
  webhookUrl(): string;
  connected(): boolean;
  /** Stalled because the Web Connector isn't checking in. */
  notCheckingIn(): boolean;
  /** Set up, and not being set up again: connected, or stalled since. */
  setUp(): boolean;
  simulated(): boolean;
  /** Workflows don't run on it: Operation.start throws RealtimeRequired. */
  standard(): boolean;
  /** Whether to offer "Use a different company file": set up, and not simulated. */
  companyFileSwitchable(): boolean;
  /** Reads its type from QuBe Sync (after an upgrade) and saves it; NotConnected for a row with no qubeId. */
  refreshType(options?: { using?: Client; remember?: boolean }): Promise<string | null>;
  /** Its links still to be checked against the company file it opens now. */
  staleLinks(where?: Partial<QuickbooksRecordWhere>, options?: { limit?: number }): Promise<QuickbooksRecordRow[]>;
  hasStaleLinks(where?: Partial<QuickbooksRecordWhere>): Promise<boolean>;
  countStaleLinks(where?: Partial<QuickbooksRecordWhere>): Promise<number>;
  /** The kinds its stale links have, sorted. */
  staleKinds(): Promise<string[]>;
  /** Its links the company file it opens now doesn't have: unused. */
  missingLinks(where?: Partial<QuickbooksRecordWhere>, options?: { limit?: number }): Promise<QuickbooksRecordRow[]>;
  /** Its links the new company file has under another name: unused until confirmLink or rejectLink. */
  reviewLinks(where?: Partial<QuickbooksRecordWhere>, options?: { limit?: number }): Promise<QuickbooksRecordRow[]>;
  /** Whether record's link here waits for its check (nothing is sent for it meanwhile). */
  checkingLink(record: QubeRecord): Promise<boolean>;
  /** Whether record's link here waits for your review. */
  linkUnderReview(record: QubeRecord): Promise<boolean>;
  /** Throws LinkBeingChecked (queuing its check again when it's gone quiet) or LinkNeedsReview for record. */
  waitForLinkCheck(record: QubeRecord, what?: string): Promise<void>;
  /** A link under review is the same record: current again, with QuickBooks' name. Throws a TypeError for one that isn't under review. */
  confirmLink(link: QuickbooksRecordRow | RowId): Promise<QuickbooksRecordRow | null>;
  /** A link under review isn't the same record: kept as missing. */
  rejectLink(link: QuickbooksRecordRow | RowId): Promise<QuickbooksRecordRow | null>;
  /** Queues the checks of its stale links (LinkCheck.start), when it's connected. */
  checkStaleLinks(): Promise<QueuedRequest[]>;
  /** The account that connected it, through the findRecord setting. */
  owner<A = any>(): Promise<A>;
  /** Writes changes to its row, and takes the row as written. */
  update(changes: Partial<ConnectionRow>): Promise<this>;
  /** record's newest run of operation on this connection, or null. */
  latestRun(record: QubeRecord, operation: string): Promise<Run | null>;
  /** When its last completed run of workflow started, or null before one: a sync's next since. */
  lastSyncedAt(workflow: string): Promise<Date | null>;
  /** Deletes the row with its runs, requests, QuickBooks ids and sync marks, after your connectionEvents class's disconnected(), in one transaction. */
  disconnect(): Promise<void>;
  /** Where record stands with QuickBooks here for operation, worked out from its runs and its link. Throws for a slug the operations setting doesn't have. */
  syncStatus(record: QubeRecord, operation: string, options?: { now?: Date }): Promise<SyncStatus>;
  /** `EXISTS (...)`: table's rows with a QuickBooks link on this connection. For a WHERE clause; values are inlined, checked. */
  inQuickbooksSql(table: string, options: SyncSqlOptions): string;
  /** `NOT EXISTS (...)`: table's rows with no link on this connection. */
  notInQuickbooksSql(table: string, options: SyncSqlOptions): string;
  /** table's rows whose run of options.operation here is waiting for an answer. */
  needingAnswerSql(table: string, options: SyncRunSqlOptions): string;
  /** table's rows whose run of options.operation here is starting or running. */
  sendingSql(table: string, options: SyncRunSqlOptions): string;
  /** For a row without a qubeId: QuBe Sync's connection made for it, adopted and saved, or null. */
  adoptQubeConnection(): Promise<string | null>;
  /** Keeps record's QuickBooks id for kind; an id linked to another record moves (logged). */
  /** Inside holdingLinks the row is written stale; null when a current link stands (nothing written). */
  link(record: QubeRecord, options: LinkOptions): Promise<QuickbooksRecordRow | null>;
  /** Runs fn with link writing stale on this connection (reason logged), whichever Connection reaches it: for the old company file's answers. */
  holdingLinks<T>(reason: string, fn: () => Promise<T> | T): Promise<T>;
  /** Why link writes stale here now (inside holdingLinks for this connection), or null. */
  linksHeldReason(): string | null;
  /** Made before the customer last switched it to another company file: the old file's. */
  beforeCompanyFileChange(row: { createdAt: Date | string | null }): boolean;
  /** QuBe Sync has made it, set up or not: offer "Set up QuickBooks again". */
  setUpAgain(): boolean;
  /** record's QuickBooks id for kind, else its one link in the kind's family (never across the name family), or null. */
  qbIdFor(record: QubeRecord, options: { qbKind: string }): Promise<string | null>;
  /** Your record linked to that QuickBooks id (through findRecord), or null; without a kind, throws when the id is in two families. */
  findLinked<R = any>(qbId: string, options?: { qbKind?: string | null }): Promise<R | null>;
  /** The row for that QuickBooks id, or null; without a kind, throws when the id is in two families. */
  quickbooksRecord(qbId: string, options?: { qbKind?: string | null }): Promise<QuickbooksRecordRow | null>;
}

/** One workflow run: a qube_runs row with what it means, and its connection. */
export declare class Run implements RunRow {
  static ENDED_STATES: readonly string[];
  static UNCONFIRMED_AFTER_SECONDS: number;
  /** How long a confirmed run may go quiet before looksStuck: 600. */
  static QUIET_AFTER_SECONDS: number;
  /** The run with that id, with its connection, or null. */
  static get(id: RowId, store?: Store): Promise<Run | null>;
  /** A row from the store, with its connection. */
  static load(row: RunRow, store?: Store): Promise<Run>;
  /** record's newest run of operation, or null. Throws for a slug the operations setting doesn't have. */
  static latestFor(record: QubeRecord, operation: string, store?: Store): Promise<Run | null>;

  constructor(row: RunRow, store?: Store, connection?: Connection | null);
  readonly store: Store;
  readonly connection: Connection;
  /** True when Operation.start returned this run, one that hadn't ended, rather than starting another. */
  reused: boolean;

  id: RowId;
  connectionId: RowId;
  operation: string;
  recordType: string;
  recordId: string;
  reference: string;
  qubeRunId: string | null;
  input: unknown;
  revision: number;
  state: string;
  outcome: string | null;
  error: unknown;
  cancelReason: string | null;
  endedAt: Date | null;
  question: QubePrompt | null;
  links: QubeLinks | null;
  runUrl: string | null;
  cancelUrl: string | null;
  headline: string | null;
  createdAt: Date;
  updatedAt: Date;

  update(changes: Partial<RunRow>): Promise<this>;
  /** Completed on an outcome with errors (push_records' pushed_with_errors): "Done, but some didn't go through". */
  withErrors(): boolean;
  /** Sends a start that got no answer again, with the same reference (the Idempotency-Key). */
  retryStart(): Promise<Run>;
  /** QUBE_WEBHOOK_URL/runs/<id>. */
  webhookUrl(): string;
  ended(): boolean;
  failed(): boolean;
  /** A start QuBe Sync refused because the connection is standard: not ended; retryStart sends it once upgraded. */
  realtimeRequired(): boolean;
  /** Cancelled, or completed on a "cancelled" outcome. */
  cancelled(): boolean;
  /** Still "starting" a minute after it was written. */
  unconfirmed(now?: Date): boolean;
  /** Confirmed, not ended, quiet for 10 minutes, and running or awaiting a question this app never received. */
  looksStuck(now?: Date): boolean;
  /** "Added to QuickBooks", "Done", "Couldn't sync", "Cancelled", "Needs your answer", "Sending to QuickBooks", "Still waiting for QuickBooks" or "Syncing with QuickBooks" (the messages setting's words, then messages'). */
  summaryText(now?: Date, messages?: Readonly<Record<string, string>>): string;
  /** Why it failed or was cancelled, as a sentence, or null. */
  reasonText(messages?: Readonly<Record<string, string>>): string | null;
  cancelReasonText(messages?: Readonly<Record<string, string>>): string;
  errorMessage(messages?: Readonly<Record<string, string>>): string | null;
  /** What to do about the error: its hint (or an older error's detail), when it says more than its message. */
  errorDetail(): string | null;
  openQuestion(): QubePrompt | null;
}

/** not_sent, sending, needs_answer, in_quickbooks, done, failed or cancelled. */
export type SyncStatusName = "not_sent" | "sending" | "needs_answer" | "in_quickbooks" | "done" | "failed" | "cancelled";

/** Where a record stands with QuickBooks on one connection for one operation: derived from its runs and its link, never stored. */
export declare class SyncStatus {
  static readonly STATUSES: readonly SyncStatusName[];
  /** record's status on connection for operation (a slug). */
  static for(connection: Connection, record: QubeRecord, operation: string, options?: { now?: Date }): Promise<SyncStatus>;
  /** record's status on the connection its latest run of operation went out on; not_sent with no run. */
  static latest(record: QubeRecord, operation: string, options?: { now?: Date; store?: Store }): Promise<SyncStatus>;
  /** A run's status with no link looked up. */
  static fromRun(run: Run | null | undefined, options?: { now?: Date }): SyncStatus;

  constructor(status: SyncStatusName, run: Run | null, link: QuickbooksRecordRow | null, now?: Date);
  readonly status: SyncStatusName;
  /** The latest run, or null. */
  readonly run: Run | null;
  /** The record's newest link on the connection, or null. */
  readonly link: QuickbooksRecordRow | null;
  /** The record's QuickBooks id here when it's linked (always, for in_quickbooks). */
  readonly qbId: string | null;
  /** A failed run's error, as its event carried it. */
  readonly error: unknown;
  /** Failed or cancelled, and not linked: starting again makes sense. */
  readonly retry: boolean;
  /** Whether the record's page offers its start button: not_sent, done, or retry unless the start was refused as realtime_required. */
  readonly offerStart: boolean;
  /** Sending, with a start QuBe Sync hasn't confirmed for a minute. */
  readonly unconfirmed: boolean;
  /** In a sentence for a person ("In QuickBooks", or the run's summaryText), or null when not_sent. */
  readonly summaryText: string | null;
  toString(): SyncStatusName;
  toJSON(): { status: SyncStatusName; qbId: string | null; error: unknown; retry: boolean; offerStart: boolean; unconfirmed: boolean; summaryText: string | null };
}

// ---------------------------------------------------------------------------
// Bases

export interface QuickbooksRefOptions {
  qbKind: string;
  name?: string | null;
}

/** A QuickBooks record an ending carries, keyed by the input's path in output.references. */
export interface QubeReference {
  kind?: string;
  outcome?: string;
  record?: { type?: string; list_id?: string; edit_sequence?: string; full_name?: string; [key: string]: any } | null;
  [key: string]: any;
}

/**
 * One way your app starts a workflow, and what it does with that run's webhooks. Subclass it per
 * operation, with a static workflow and slug, input, and the handlers your app needs.
 */
export declare class Operation<R extends QubeRecord = QubeRecord> {
  /** The workflow the operation starts. */
  static workflow: string;
  /** Its key in the operations setting, kept on each run. */
  static slug: string;
  /**
   * Writes the run ("starting"), starts it on the connection, keeps QuBe Sync's answer; resolves to the run. While the
   * record's last run of the operation on that connection hasn't ended, resolves to that run instead (run.reused).
   */
  static start<R extends QubeRecord>(this: new (record: R, run: Run) => Operation<R>, record: R, connection: Connection | ConnectionRow): Promise<Run>;
  /** Sends a start that got no answer again, with the same reference; a run already answered is returned as it is. */
  /** A start that got no answer, or one refused as realtime_required, sent again with the same reference. */
  static retryStart(run: Run): Promise<Run>;
  /** "starting" and "realtime_required". */
  static RETRYABLE_STATES: readonly string[];
  /** Your record, by the id its run keeps. Leave it out to use the findRecord setting. */
  static findRecord(id: string): Promise<any>;
  /** The run's record: findRecord when written, else the findRecord setting's. */
  static recordFor(run: Run): Promise<any>;

  constructor(record: R, run: Run | null);
  record: R;
  run: Run;
  /** The run's connection: link and qbIdFor go through it. */
  readonly connection: Connection;
  /** The run's store: inside a handler, the run lock's transaction. */
  readonly store: Store;

  /**
   * The run's input, from the record. It may return what the module `npx qubesync workflows` writes
   * builds for the workflow, typed as `<Workflow><Branch>Input`: `input(): AddTransactionInvoiceInput`
   * returning `addTransaction.invoiceInput(params, { adds })`, imported from `../qube-workflows`.
   */
  input(): unknown;
  /** Checks the reference and connection, takes a notification once, applies a run event when it's newer, under the run's lock. */
  handle(event: QubeEvent): Promise<void>;
  question(event: WorkflowRunEvent): Promise<void>;
  notification(event: NotificationEvent): Promise<void>;
  ended(event: WorkflowRunEvent): Promise<void>;
  failed(event: WorkflowRunEvent): Promise<void>;
  /** { list_id } when linked on the run's connection, else { full_name }, or null. */
  quickbooksRef(appRecord: QubeRecord | null | undefined, options: QuickbooksRefOptions): Promise<{ list_id: string } | { full_name: string } | null>;
  /** Links each reference an ending carries to the record your function returns for it (null skips it). */
  linkReferences(event: WorkflowRunEvent | { output?: unknown }, recordFor: (path: string, entry: QubeReference) => Awaitable<QubeRecord | null | undefined>): Promise<QuickbooksRecordRow[]>;
  /** Forgets the question once answered, unless the run has asked another since; taken: QuBe Sync took the answer, so the run is running again. */
  /** taken: QuBe Sync has the answer, so the run reads as running ("cancelling" with cancelling, for a cancel) until its next event. */
  answered(token: string, options?: { taken?: boolean; cancelling?: boolean }): Promise<void>;
  /** When this connection's last completed run of the operation's workflow started, or null: a sync's since. */
  lastSyncedAt(): Promise<Date | null>;
  /** The value without its null and undefined values, at every depth: typed as WithoutNils<T>. */
  withoutNils<T>(value: T): WithoutNils<T>;
  logEvent(event: QubeEvent): void;
}

/** What ConnectionEvents#linksChecked gets after each batch of a link check. */
export interface LinksChecked {
  qbKind: string;
  /** relinked + review. */
  found: number;
  /** Found with the same name (or kept without one): current again. */
  relinked: QuickbooksRecordRow[];
  /** Found under another name: ask the customer, then confirmLink or rejectLink each link. */
  review: Array<{ link: QuickbooksRecordRow; record: any; oldName: string | null; newName: string }>;
  /** Not found: kept unused. Review a missing transaction before it's sent again. */
  missing: QuickbooksRecordRow[];
  /** The connection's links still stale, any kind: 0 once every check is done. */
  staleLeft: number;
}

/** A connection's own events. Your connectionEvents class extends it. */
export declare class ConnectionEvents {
  static STATUS: Readonly<Record<string, string>>;
  constructor(connection: Connection | ConnectionRow);
  connection: Connection;
  /** The connection's store: inside a handler, the connection lock's transaction. */
  readonly store: Store;
  /** The account that connected it, through the findRecord setting. */
  owner<A = any>(): Promise<A>;
  /** Adopts or waits for a qubeId (NotReady), checks the connection id, applies an event when it's newer, under the connection's lock. */
  handle(event: QubeEvent): Promise<void>;
  connected(event: ConnectionEvent): Promise<void>;
  setupCancelled(event: ConnectionEvent): Promise<void>;
  stalled(event: ConnectionEvent): Promise<void>;
  resumed(event: ConnectionEvent): Promise<void>;
  /** They chose "Use a different company file": its links are stale (unused) until checked on connected. */
  companyFileChanged(event: ConnectionEvent): Promise<void>;
  /** A batch of its stale links of kind was looked up on the new file. Logs by default. */
  linksChecked(result: LinksChecked): Promise<void>;
  /** The account disconnected it: delete your rows that point at it, through this.store. In the transaction that deletes it. */
  disconnected(): Promise<void>;
  logEvent(event: QubeEvent): void;
}

/** One plain v2 request: a qube_requests row with what it means, and its connection. */
export declare class QueuedRequest implements QueuedRequestRow {
  static get(id: RowId, store?: Store): Promise<QueuedRequest | null>;
  static load(row: QueuedRequestRow, store?: Store): Promise<QueuedRequest>;
  constructor(row: QueuedRequestRow, store?: Store, connection?: Connection | null);
  readonly store: Store;
  readonly connection: Connection | null;
  /** Set by PlainRequest.queue when it returned this row rather than queueing another. Not saved. */
  reused: boolean;

  id: RowId;
  connectionId: RowId;
  operation: string;
  recordType: string;
  recordId: string;
  reference: string;
  qubeId: string | null;
  state: string;
  params: unknown;
  error: unknown;
  pagesAnswered: number;
  lastPage: number | null;
  endedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;

  update(changes: Partial<QueuedRequestRow>): Promise<this>;
  /** QUBE_WEBHOOK_URL/requests/<id>. */
  webhookUrl(): string;
  ended(): boolean;
  /** Every page answered. */
  done(): boolean;
  /** A queue QuBe Sync never confirmed, sent again with the same params and Idempotency-Key. */
  retryQueue(): Promise<QueuedRequest>;
}

/** One v2 operation your app queues itself, with no workflow, and what it does with its webhooks. */
export declare class PlainRequest<R extends QubeRecord = QubeRecord> {
  /** The slug its rows keep: its key in the operations setting. */
  static slug: string;
  /** The v2 operation id, such as "customer.query". */
  static operation: string;
  /** For an operation id this version doesn't know: its method and path (relative to the connection). */
  static method?: string;
  static path?: string;
  /** record's request on connection: the one that hasn't ended (reused), else a new one queued. */
  static queue<R extends QubeRecord>(this: new (record: R, queuedRequest: QueuedRequest) => PlainRequest<R>, record: R, connection: Connection | ConnectionRow): Promise<QueuedRequest>;
  static retryQueue(queuedRequest: QueuedRequest): Promise<QueuedRequest>;
  static findRecord(id: string): Promise<any>;
  static recordFor(queuedRequest: QueuedRequest): Promise<any>;

  constructor(record: R, queuedRequest: QueuedRequest | null);
  record: R;
  queuedRequest: QueuedRequest | null;
  readonly connection: Connection | null;
  /** Inside a handler, the request lock's transaction. */
  readonly store: Store;

  /** The operation's params, from the record. */
  params(): unknown;
  /** One answered page: event.responseJson, event.page. */
  answered(event: RequestEvent): Promise<void>;
  /** Every page 1..N answered. Called once. */
  done(): Promise<void>;
  /** error or discarded. Never one QuickBooks may have applied (event.perhapsApplied). */
  failed(event: RequestEvent): Promise<void>;
  /** QuBe Sync keeps trying. Never resend. */
  retrying(event: RequestEvent): Promise<void>;
  /** QuickBooks may have applied it (event.perhapsApplied). Check a write before resending it. Default: failed(event). */
  timedOut(event: RequestEvent): Promise<void>;
  /** Takes a delivery once by page_request_id:state, under the request's lock. */
  handle(event: QubeEvent): Promise<void>;
  logEvent(event: RequestEvent): void;
}

/**
 * Checks a connection's stale links on the company file it opens now: a plain request per kind, by up to BATCH ListIDs or
 * TxnIDs. Found with the same name: kept; under another name: held for review; not found: kept as missing. The kit runs it on
 * connection.connected; Connection#checkStaleLinks starts it by hand.
 */
export declare class LinkCheck extends PlainRequest<Connection> {
  static SLUG_PREFIX: string;
  static BATCH: number;
  /** How long after a check ended (or a queue got no answer) a held record queues it again. */
  static RETRY_AFTER_MS: number;
  /** How long a check QuBe Sync took may go unanswered before a held record counts it failed. */
  static NO_ANSWER_AFTER_MS: number;
  /** Failed checks of a kind since the last company file change before its links are kept as missing. */
  static MAX_ATTEMPTS: number;
  static FAILED_STATES: readonly string[];
  static giveUpIfExhausted(connection: Connection, qbKind: string): Promise<boolean>;
  static keepMissing(connection: Connection, qbKind: string): Promise<void>;
  static qbKind: string;
  /** "list_id" or "txn_id": what kind's query looks records up by (the operations index's idParam), or null. */
  static idParam(qbKind: string): "list_id" | "txn_id" | null;
  /** Refusals QuBe Sync will give again for a check: 400, 404 and 422. */
  static LASTING_REFUSALS: readonly number[];
  static start(connection: Connection): Promise<QueuedRequest[]>;
  static revive(connection: Connection, qbKinds: readonly string[]): Promise<void>;
  /** The check class for one kind. */
  static for(qbKind: string): typeof LinkCheck;
  static forSlug(slug: string): typeof LinkCheck | null;
}

/** Deletes ended runs and requests older than the pruneRunsAfter setting (never within a day). Does nothing until it's set. */
export declare function pruneRuns(options?: { now?: Date }): Promise<{ runs: number; requests: number }>;

// ---------------------------------------------------------------------------
// The routes' work

export interface ReceiveWebhookInput {
  kind: "run" | "connection" | "request";
  id: RowId;
  /** The raw body, exactly as received. */
  body: string | Uint8Array | null | undefined;
  /** The X-QUBE-Signature header. */
  signature: string | readonly string[] | null | undefined;
  /** The request's path, for the log line of a refused signature. */
  path?: string | null;
}

/** What a refused signature's log line says to check, by reason. */
export declare const SIGNATURE_HINTS: Readonly<Record<"missing" | "malformed" | "stale" | "mismatch", string>>;

/** The largest webhook body taken: 5 MB. */
export declare const MAX_BODY_BYTES: number;
/** Verifies, finds the row, enqueues: resolves to the status to answer with. */
export declare function receiveWebhook(input: ReceiveWebhookInput): Promise<{ status: 200 | 400 | 401 | 404 | 413 | 503 }>;
/** Runs one delivery once: the run's operation, or your connectionEvents class, handles it. Throws for the queue to retry. */
export declare function run(delivery: QubeDelivery): Promise<void | null>;
/** run(delivery), tried again with a growing wait, jobAttempts times in all; logs and throws when they run out. */
export declare function job(delivery: QubeDelivery, options?: { sleep?: (ms: number) => Promise<unknown> }): Promise<void | null>;
/** The wait before attempt n + 1, in ms: (n^4 + 2) seconds. */
export declare function retryWait(attempt: number): number;

export interface Redirect {
  status: 303;
  location: string;
}

/** Back to the page the request came from, with a message for it to show once when error is set. */
export interface BackToPage {
  status: 303;
  error?: string;
  /** A refused answer (answerQuestion's 422), for renderQuestion's refusal option. */
  refusal?: QuestionRefusal;
}

/**
 * POST quickbooks/connections: the account's never-connected connection back through setup, or a new one (another:
 * true). simulated: true, outside production (NODE_ENV), connects a simulated company file and goes back to the page;
 * in production, 404.
 */
export declare function connectQuickbooks(input: {
  request: any;
  name?: string | null;
  another?: boolean;
  simulated?: boolean;
  /** "realtime" or "standard"; default the connectionType setting. Any other answers 422. */
  type?: string | null;
}): Promise<Redirect | { status: 303 } | { status: 401 | 404 | 422 }>;
/** POST quickbooks/connections/:id/company_file: to QuBe Sync's page for switching it to another company file. 404 for a simulated one. */
export declare function switchCompanyFile(input: { request: any; id: RowId }): Promise<Redirect | { status: 401 | 404 }>;
/** POST quickbooks/connections/:id/links/:linkId/confirm or /reject: a link under review settled, back to the page. */
export declare function settleLink(input: { request: any; id: RowId; linkId: RowId; how: "confirm" | "reject" }): Promise<BackToPage | { status: 401 | 404 }>;
/** POST quickbooks/connections/:id/onboarding: one of the account's connections back through setup. */
export declare function resendOnboarding(input: { request: any; id: RowId }): Promise<Redirect | { status: 401 | 404 }>;
/** DELETE quickbooks/connections/:id: QuBe Sync's connection, then the row with everything kept against it. */
export declare function disconnectQuickbooks(input: { request: any; id: RowId }): Promise<BackToPage | { status: 401 | 404 }>;
// The routes' messages, as message keys: t(KEY) is the words a result's error carries.
/** disconnectQuickbooks's message key while a run or request hasn't ended. */
export declare const RUNS_GOING: string;
/** disconnectQuickbooks's message key when QuBe Sync didn't answer. */
export declare const DISCONNECT_NO_ANSWER: string;

export declare const QUESTION_CHANGED: string;
/** QuBe Sync said the question was answered or asked again since (a 409 or 400): the run reads as running. */
export declare const MOVED_ON: string;
export declare const NOT_STARTING: string;
/** redeliver's message key for a run that doesn't look stuck. */
export declare const NOT_QUIET: string;
/** redeliver's message keys for QuBe Sync's 409 (nothing to send yet) and 429 (asked too soon). */
export declare const REDELIVERY_REFUSED: Readonly<{ 409: string; 429: string }>;
/** redeliver's message key when QuBe Sync didn't answer. */
export declare const NO_ANSWER: string;
export declare const SEARCH_LIMITS: { readonly minQuery: number; readonly maxQuery: number; readonly maxField: number; readonly maxRow: number };

export interface SearchMatch {
  value: string;
  label: string;
  detail?: string | null;
  [key: string]: any;
}

/** Not there, or authorizeQuestion said no. */
export interface NotFound {
  status: 404;
  message: string;
}

/** { status: 303 } once answered; { status: 303, error } when the question changed or a field was refused; or 404. */
export declare function answerQuestion(input: { runId: RowId; form: Record<string, unknown>; request: any }): Promise<BackToPage | NotFound>;
/** { status, json }: 200 with the matches ([] outside the bounds), 404 [], 409 [] no longer searching, QuBe Sync's 4xx with []. */
export declare function searchQuestion(input: { runId: RowId; field: unknown; q: unknown; row?: unknown; request: any }): Promise<{ status: number; json: SearchMatch[] }>;
/** { status: 303 } once sent (or refused, or unanswered again); { status: 303, error: NOT_STARTING }; or 404. */
export declare function retryStart(input: { runId: RowId; request: any }): Promise<BackToPage | NotFound>;
/** A stuck run's latest event sent again (Client#redeliverRun): { status: 303 }, { status: 303, error }, or 404. */
export declare function redeliver(input: { runId: RowId; request: any }): Promise<BackToPage | NotFound>;
/** The choice's fields from the form, each as its type. */
export declare function answerData(choice: QubeChoice, form: Record<string, unknown>): Record<string, unknown>;
/** What QuBe Sync said was wrong with an answer (its errors.detail). */
export declare function refusalMessage(err: APIError): string;

// ---------------------------------------------------------------------------
// HTML

/** Words by key: nested ({ status: { running: "..." } }) or dotted ({ "status.running": "..." }). */
export interface Messages {
  [key: string]: string | Messages;
}

export type UiPiece =
  | "question" | "message" | "details" | "choice" | "choice_detail" | "choice_description" | "field" | "label" | "input" | "select" | "checkbox"
  | "button" | "button_secondary" | "search" | "search_results" | "search_result" | "status" | "summary" | "detail" | "error"
  | "rows" | "row" | "row_header" | "segmented" | "segment" | "row_fields" | "use_for_all" | "stall"
  | "picks" | "pick" | "pick_detail" | "pick_action" | "reason" | "button_ghost" | "choice_footer" | "choice_divider" | "choice_actions";

export type UiClasses = Partial<Record<UiPiece, string | readonly string[]>>;

export type PieceName =
  | "question" | "message" | "details" | "picks" | "pick" | "choice" | "submit" | "exit_button" | "footer" | "disclosure" | "inline_search" | "field"
  | "fields/text" | "fields/number" | "fields/boolean" | "fields/select" | "fields/search" | "fields/rows"
  | "rows/row" | "rows/cell" | "rows/segmented"
  | "run_status/status" | "run_status/summary" | "run_status/detail" | "run_status/stall" | "run_status/retry" | "run_status/redeliver"
  | "error";

/** What a piece is given beside its view-model. */
export interface PieceContext {
  /** Another piece (yours where you've replaced it), with locals for it. */
  render(name: PieceName, view: any, locals?: Record<string, unknown>): string;
  /** The base classes, then your uiClasses' for piece. */
  classes(piece: UiPiece, ...base: Array<string | null | undefined>): string;
  /** The words for a message key. */
  t(key: string, vars?: Record<string, unknown>): string;
  escape(value: unknown): string;
  /** Attributes from an object: null, undefined and false left out, true bare. */
  attrs(map: Record<string, unknown>): string;
  /** Your CSRF token's hidden input, or "". */
  csrf: string;
  messages: Readonly<Record<string, string>>;
  /** pick, choice and footer: the question. */
  question?: QuestionView;
  /** rows/row: its RowsView. */
  rows?: RowsView;
  /** field: the control's HTML. */
  control?: string;
  /** choice: the exits whose buttons join its button row. */
  exits?: ChoiceView[];
  /** choice: the hidden form alone, for a button elsewhere to submit. */
  detached?: boolean;
  /** error: its id (a refusal's, which refused fields point at). */
  id?: string | null;
  [local: string]: unknown;
}

export type Piece = (view: any, ctx: PieceContext) => string;
export type Pieces = Partial<Record<PieceName, Piece>>;

export declare const PIECES: Readonly<Record<PieceName, Piece>>;
export declare const PIECE_NAMES: readonly PieceName[];
export declare const UI_PIECES: readonly UiPiece[];
/** The English words, nested by key. */
export declare const MESSAGES: Readonly<Messages>;
/** Every message key, dotted. */
export declare const MESSAGE_KEYS: readonly string[];
/** The words for key: extra's (flat), the messages setting's, else English; %{name} from vars. */
export declare function t(key: string, vars?: Record<string, unknown> | null, extra?: Readonly<Record<string, string>>): string;
/** A renderer with a render's own pieces, uiClasses and messages over the settings'. */
export declare function renderer(options?: { pieces?: Pieces; uiClasses?: UiClasses; messages?: Messages; csrfToken?: string | null; csrfField?: string }): {
  render(name: PieceName, view: any, locals?: Record<string, unknown>): string;
  ctx: PieceContext;
};

export interface Urls {
  question(run: Run): string;
  retryStart(run: Run): string;
  redeliver(run: Run): string;
}
/** The kit's routes under mount (where the questions router is mounted). */
export declare function routes(mount?: string): Urls;

export interface DetailView {
  label: unknown;
  value: unknown;
}
export interface OptionView {
  value: unknown;
  label: string;
}

/** A refused answer kept for the page (takeRefusal): shown in its question, with what was typed. */
export interface QuestionRefusal {
  token: string;
  choice: string;
  message: string;
  /** What was typed in the choice's text, number, boolean and select fields, by name (none over 1,000 characters in all). */
  values: Record<string, string>;
}

export type ChoiceRole = "pick" | "search" | "decline" | "cancel" | "answer";

export declare class QuestionView {
  static fromRun(
    run: Run | null | undefined,
    options?: { urls?: Urls; error?: string | null; refusal?: QuestionRefusal | null; messages?: Readonly<Record<string, string>> }
  ): QuestionView | null;
  constructor(
    prompt: QubePrompt,
    options: { actionUrl: string; searchUrl: string; error?: string | null; refusal?: QuestionRefusal | null; messages?: Readonly<Record<string, string>> }
  );
  readonly prompt: QubePrompt;
  readonly message: string;
  readonly token: string;
  readonly details: DetailView[];
  readonly choices: ChoiceView[];
  readonly actionUrl: string;
  readonly searchUrl: string;
  /** A refusal to show above it (the refusal's message when it's this question's), or null. */
  readonly error: string | null;
  /** The refused choice's id, when the refusal is this question's. */
  readonly refusedChoice: string | null;
  readonly refusedValues: Record<string, string>;
  /** The offered records, a slot per search box (PickedView), then the rest. */
  readonly picks: ChoiceView[];
  readonly forms: ChoiceView[];
  /** A search beside offered records: its box under them. */
  readonly searches: ChoiceView[];
  /** A decline beside offered records with no row of its own: a button just under them. */
  readonly alongside: ChoiceView[];
  /** The forms after a promoted row (a name clash's rename), behind "or <its label>…". */
  readonly disclosed: ChoiceView[];
  /** Cancel last. */
  readonly exits: ChoiceView[];
  /** Neither picks nor forms: one row, the first choice primary. */
  readonly plain: boolean;
  /** The one form whose button row also holds the exits, or null. */
  readonly joinedForm: ChoiceView | null;
  readonly offeredCount: number;
  /** Whether QuBe Sync said each choice's role. */
  readonly roles: boolean;
  readonly matches: boolean;
  /** The refusal message's id, which a refused choice's fields point at. */
  readonly errorId: string;
  divided(choice: ChoiceView, n: number): boolean;
  midSentence(label: string): string;
  /** One of the kit's words for this question (question.<key>). */
  uiText(key: string, vars?: Record<string, unknown>): string;
}

export interface FactView {
  label: string;
  value: string;
}

export declare class ChoiceView {
  readonly id: string;
  /** QuBe Sync's role for it, or null when the prompt has none. */
  readonly role: ChoiceRole | null;
  readonly label: string;
  /** A choice about one record: its name, button, lines and facts. */
  readonly title: string | null;
  readonly action: string | null;
  readonly lines: string[];
  readonly facts: FactView[];
  readonly detail: string | null;
  readonly description: string | null;
  readonly index: number;
  readonly actionUrl: string;
  readonly token: string;
  readonly fields: FieldView[];
  readonly kind: "pick" | "form" | "exit";
  readonly style: "primary" | "secondary" | "ghost" | null;
  /** Its answer was just refused: its fields are marked invalid. */
  readonly refused: boolean;
  readonly cancel: boolean;
  /** cancel. */
  readonly secondary: boolean;
  readonly buttonPiece: "button" | "button_secondary" | "button_ghost";
  readonly formId: string;
  readonly labelId: string;
  /** A rows field among its fields (it needs the behaviour script). */
  readonly hasRows: boolean;
  /** A search's submit, hidden until a match is picked. */
  readonly waitsForPick: boolean;
  /** It says what it is as a row (title, action, lines or facts). */
  readonly row: boolean;
  /** The hidden data[...] inputs its pick posts. */
  readonly data: Record<string, string>;
  /** A slot the script fills (a search box's picked match). */
  readonly slot: boolean;
  /** A text's parts, split on " · ", each but the last ending in " ·". */
  detailParts(text?: string | null): string[];
  arrange(kind: "pick" | "form" | "exit", style: "primary" | "secondary" | "ghost" | null): void;
}

/** The row a search box under offered records shows its picked match in. */
export declare class PickedView extends ChoiceView {
  constructor(search: ChoiceView);
  readonly search: ChoiceView;
}

export declare class FieldView {
  readonly name: string;
  /** Post your value under it. */
  readonly inputName: string | null;
  readonly domId: string | null;
  readonly type: "text" | "number" | "boolean" | "select" | "search" | "rows";
  readonly label: string;
  /** False for a search box under offered records. */
  readonly required: boolean;
  readonly options: OptionView[];
  /** A search's record kind. */
  readonly kind: string | null;
  readonly searchUrl: string | null;
  readonly searchField: string | null;
  readonly rowKey: string | null;
  readonly when: Record<string, unknown[]>;
  readonly rows: RowsView | null;
  readonly context: "choice" | "cell";
  readonly disabled: boolean;
  /** What it starts with: a column's default, or what a refused answer had. */
  readonly value: unknown;
  /** The refusal's id, when it's in a refused answer. */
  readonly errorId: string | null;
  /** A search box under offered records. */
  readonly inline: boolean;
  /** "Search QuickBooks…" for an inline search box, else null. */
  readonly placeholder: string | null;
  /** Its label says "(optional)": not required, not a checkbox or a rows field. */
  readonly optional: boolean;
  readonly invalid: boolean;
  readonly ariaInvalid: Record<string, string>;
  /** "fields/<type>". */
  readonly piece: PieceName;
  readonly cell: boolean;
  readonly labelled: boolean;
  readonly data: Record<string, string>;
  readonly segmented: boolean;
  markInline(): void;
}

export declare class RowsView {
  readonly name: string;
  readonly label: string;
  readonly inputName: string;
  readonly searchUrl: string;
  readonly columns: FieldView[];
  readonly rows: RowView[];
  /** The column "Set all to:" sets, or null. */
  readonly setAll: FieldView | null;
  uiText(key: string, vars?: Record<string, unknown>): string;
}

export declare class RowView {
  readonly key: string;
  readonly label: string;
  readonly detail: string | null;
  readonly values: Record<string, unknown>;
  readonly valuesJson: string;
  /** Its columns' defaults (one of each enum's values), which start chosen. */
  readonly defaults: Record<string, unknown>;
  readonly index: number;
  readonly cells: CellView[];
  readonly segmentedCells: CellView[];
  readonly fieldCells: CellView[];
}

export declare class CellView {
  readonly column: string;
  readonly label: string;
  /** null for a value the row already has. */
  readonly field: FieldView | null;
  readonly preset: string | null;
  readonly when: Record<string, unknown[]>;
  readonly whenJson: string;
  readonly shown: boolean;
  readonly hidden: boolean;
  readonly required: boolean;
  readonly segmented: boolean;
}

export declare class RunStatusView {
  static fromSync(sync: SyncStatus, options?: { urls?: Urls; error?: string | null; connection?: Connection | null; now?: Date; messages?: Readonly<Record<string, string>> }): RunStatusView;
  static stallOf(connection: Connection | null | undefined): string | null;
  readonly status: SyncStatusName;
  readonly state: string | null;
  /** A few words, for the pill. */
  readonly summary: string | null;
  /** Why it failed or was cancelled, as a sentence. */
  readonly reason: string | null;
  readonly detail: string | null;
  readonly quietText: string | null;
  readonly retryUrl: string | null;
  readonly redeliverUrl: string | null;
  readonly error: string | null;
  /** The stalled connection's reason ("not_checking_in", "quickbooks_unavailable", ...) while a sending status waits on it. */
  readonly stall: string | null;
  readonly stallText: string | null;
  /** An ended run's sentence (QuBe Sync's headline), when reason doesn't already say why. */
  readonly headline: string | null;
  /** Completed with errors: cssClass has qube-run-with-errors. */
  readonly withErrors: boolean;
  readonly visible: boolean;
  readonly cssClass: string;
}

export interface RenderOptions {
  /** Where the questions router is mounted. Default "". */
  mount?: string;
  /** Your CSRF protection's token, put in each form. */
  csrfToken?: string | null;
  /** The token's form field. Default "_csrf". */
  csrfField?: string;
  /** A message to show once, above it (takeError's, from qubesync/express). */
  error?: string | null;
  /** Your pieces for this render, over the pieces setting's. */
  pieces?: Pieces;
  /** Your classes for this render, over the uiClasses setting's. */
  uiClasses?: UiClasses;
  /** Your words for this render, over the messages setting's. */
  messages?: Messages;
}

export interface RenderQuestionOptions extends RenderOptions {
  /** A refused answer (takeRefusal's): shown in its question, the choice's fields filled and marked invalid. */
  refusal?: QuestionRefusal | null;
  /** Unused: the question has no inline script now (renderAssets has the script's tag). */
  nonce?: string | null;
}

export interface RenderRunStatusOptions extends RenderOptions {
  /** For tests: the time unconfirmed() is judged at. */
  now?: Date;
  /** The connection the page is about (else the latest run's): while it's stalled, the status says why. */
  connection?: Connection | null;
}

/** The run's open question as HTML (every value escaped): picks, forms and exits; the error alone when it isn't asking. */
export declare function renderQuestion(run: Run | SyncStatus | null | undefined, options?: RenderQuestionOptions): string;
/**
 * The record's sync status: the pill's few words, why, a stall, and buttons for a stuck run ("Check for updates") and an
 * unconfirmed start ("Try sending again"); "" when not sent. A bare Run is read without its link.
 */
export declare function renderRunStatus(status: SyncStatus | Run | null | undefined, options?: RenderRunStatusOptions): string;
/** A set-up connection's "Set up QuickBooks again" and (unless simulated) "Use a different company file" forms; "" while it isn't set up. mount: where connect() is mounted. */
export declare function renderManageConnection(connection: Connection | null | undefined, options?: RenderOptions): string;
/** A connection's links under review (the oldest REVIEW_LINKS_SHOWN), each with "Same record" and "Not the same"; "" with none. */
export declare function renderReviewLinks(connection: Connection | null | undefined, options?: RenderOptions & { label?: (record: any) => string }): Promise<string>;
export declare const REVIEW_LINKS_SHOWN: number;
/** The behaviour script's tag (deferred), and with stylesheet: true the stylesheet's, served under mount by questions(). */
export declare function renderAssets(options?: { mount?: string; stylesheet?: boolean; nonce?: string | null }): string;
export declare function escapeHtml(value: unknown): string;
/** The behaviour script's file (qubesync/kit/question.js). */
export declare const QUESTION_SCRIPT_PATH: string;
/** The opt-in stylesheet's file (qubesync/kit/qubesync.css). */
export declare const STYLESHEET_PATH: string;
export declare const ASSET_ROUTES: Readonly<{ script: string; stylesheet: string }>;

export interface StoryboardScreen {
  key: string;
  group: string;
  title: string;
  note: string;
  /** The pieces it shows, to replace. */
  pieces: PieceName[];
  kind: "run_status" | "error" | "question";
  sample: any;
}

export declare const storyboard: {
  readonly QUESTIONS: readonly string[];
  readonly NOTHING_SENT: string;
  screens(): readonly StoryboardScreen[];
  findScreen(key: string): StoryboardScreen | null;
  matches(screen: StoryboardScreen | null, field: unknown, q: unknown): SearchMatch[];
  /** The storyboard's body (no layout). */
  render(options?: { mount?: string; list?: readonly StoryboardScreen[]; notice?: string | null; csrfToken?: string | null; csrfField?: string; pieces?: Pieces; uiClasses?: UiClasses; messages?: Messages }): string;
};

// ---------------------------------------------------------------------------
// Mapping helpers

export declare function get(value: any, ...names: string[]): any;
export declare function rows(value: any): any[];
export declare function dig(data: any, ...keys: string[]): any;
export declare function asString(value: any): string | undefined;
export declare function asNumber(value: any): number | undefined;
export declare function asInteger(value: any): number | undefined;
export declare function asDate(value: any): string | undefined;
/**
 * What withoutNils returns for a T: at every depth, a property whose type includes null or undefined
 * becomes optional without them (withoutNils leaves it out when it is one), an array's elements
 * lose null and undefined (they're dropped), and anything else (a Date, a string) is as it was.
 */
export type WithoutNils<T> = 0 extends 1 & T
  ? any
  : T extends readonly (infer E)[]
    ? WithoutNils<Exclude<E, null | undefined>>[]
    : T extends Date | ((...args: any[]) => any)
      ? T
      : T extends object
        ? Flat<
            { [K in keyof T as MaybeNil<T[K]> extends true ? never : K]: WithoutNils<T[K]> } & {
              [K in keyof T as MaybeNil<T[K]> extends true ? K : never]?: WithoutNils<Exclude<T[K], null | undefined>>;
            }
          >
        : T;
/** true when T's type includes null or undefined (any included). */
type MaybeNil<T> = null extends T ? true : undefined extends T ? true : false;
type Flat<T> = { [K in keyof T]: T[K] };
/** The value without its null and undefined values, at every depth: what a mapped input sends. */
export declare function withoutNils<T>(value: T): WithoutNils<T>;
