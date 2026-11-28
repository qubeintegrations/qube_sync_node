"use strict";

// qubesync/kit: QuBe Sync's integration kit without a framework. Everything here is the same for
// every app: your app's code (its config, its store, its operation classes, its connection events
// class) extends and configures it, and a framework adapter (qubesync/express) mounts its routes.
// Update it with `npm update qubesync`; don't copy it into your app.

const path = require("path");

const { APIError } = require("../client");
const settingsModule = require("./settings");
const errors = require("./errors");
const store = require("./store");
const { memoryStore } = require("./memory-store");
const { client, isNoAnswer } = require("./client");
const { Connection, Run, QueuedRequest, recordKey } = require("./records");
const { SyncStatus } = require("./sync-status");
const { Operation } = require("./operation");
const { ConnectionEvents } = require("./connection-events");
const { PlainRequest } = require("./request");
const { LinkCheck } = require("./link-check");
const { OldFileWork } = require("./old-file-work");
const { pruneRuns } = require("./prune");
const job = require("./job");
const onboarding = require("./onboarding");
const questions = require("./questions");
const render = require("./render");
const views = require("./views");
const pieces = require("./pieces");
const messages = require("./messages");
const storyboard = require("./storyboard");
const mapping = require("./mapping");

module.exports = {
  // Settings
  configure: settingsModule.configure,
  settings: settingsModule.settings,
  resetSettings: settingsModule.resetSettings,
  Settings: settingsModule.Settings,
  SETTINGS: settingsModule.SETTINGS,
  CONFIG_FILE: settingsModule.CONFIG_FILE,
  DEFAULT_JOB_ATTEMPTS: settingsModule.DEFAULT_JOB_ATTEMPTS,
  DAY_MS: settingsModule.DAY_MS,
  // Errors
  NotConfigured: errors.NotConfigured,
  UnknownOperation: errors.UnknownOperation,
  NotReady: errors.NotReady,
  LinkBeingChecked: errors.LinkBeingChecked,
  LinkNeedsReview: errors.LinkNeedsReview,
  OldFileWorkPending: errors.OldFileWorkPending,
  NotConnected: errors.NotConnected,
  MissingReference: errors.MissingReference,
  StoreConflict: errors.StoreConflict,
  RealtimeRequired: errors.RealtimeRequired,
  APIError,
  // The store
  memoryStore,
  STORE_METHODS: store.STORE_METHODS,
  STORE_COLUMNS: store.STORE_COLUMNS,
  LINK_STATES: store.LINK_STATES,
  SCHEMA_PATH: path.join(__dirname, "schema.sql"),
  familyFor: store.familyFor,
  // The API
  client,
  isNoAnswer,
  // Rows
  Connection,
  Run,
  QueuedRequest,
  recordKey,
  SyncStatus,
  // Bases
  Operation,
  ConnectionEvents,
  PlainRequest,
  LinkCheck,
  OldFileWork,
  // Pruning
  pruneRuns,
  // The webhook endpoint and the job
  receiveWebhook: job.receiveWebhook,
  run: job.run,
  job: job.job,
  retryWait: job.retryWait,
  MAX_BODY_BYTES: job.MAX_BODY_BYTES,
  SIGNATURE_HINTS: job.SIGNATURE_HINTS,
  // Onboarding
  connectQuickbooks: onboarding.connectQuickbooks,
  resendOnboarding: onboarding.resendOnboarding,
  switchCompanyFile: onboarding.switchCompanyFile,
  settleLink: onboarding.settleLink,
  disconnectQuickbooks: onboarding.disconnectQuickbooks,
  RUNS_GOING: onboarding.RUNS_GOING,
  DISCONNECT_NO_ANSWER: onboarding.DISCONNECT_NO_ANSWER,
  // Questions, the start retry and the redelivery
  QUESTION_CHANGED: questions.QUESTION_CHANGED,
  MOVED_ON: questions.MOVED_ON,
  NOT_STARTING: questions.NOT_STARTING,
  NOT_QUIET: questions.NOT_QUIET,
  REDELIVERY_REFUSED: questions.REDELIVERY_REFUSED,
  NO_ANSWER: questions.NO_ANSWER,
  SEARCH_LIMITS: questions.SEARCH_LIMITS,
  answerQuestion: questions.answerQuestion,
  searchQuestion: questions.searchQuestion,
  retryStart: questions.retryStart,
  redeliver: questions.redeliver,
  answerData: questions.answerData,
  refusalMessage: questions.refusalMessage,
  // HTML
  renderQuestion: render.renderQuestion,
  renderRunStatus: render.renderRunStatus,
  renderManageConnection: render.renderManageConnection,
  renderReviewLinks: render.renderReviewLinks,
  REVIEW_LINKS_SHOWN: render.REVIEW_LINKS_SHOWN,
  renderAssets: render.renderAssets,
  escapeHtml: render.escapeHtml,
  QUESTION_SCRIPT_PATH: render.QUESTION_SCRIPT_PATH,
  STYLESHEET_PATH: render.STYLESHEET_PATH,
  ASSET_ROUTES: render.ASSET_ROUTES,
  // The view-models (the pieces' contract) and the pieces
  QuestionView: views.QuestionView,
  ChoiceView: views.ChoiceView,
  PickedView: views.PickedView,
  FieldView: views.FieldView,
  RowsView: views.RowsView,
  RowView: views.RowView,
  CellView: views.CellView,
  RunStatusView: views.RunStatusView,
  routes: views.routes,
  PIECES: pieces.PIECES,
  PIECE_NAMES: pieces.PIECE_NAMES,
  UI_PIECES: pieces.UI_PIECES,
  renderer: pieces.renderer,
  // Wording
  MESSAGES: messages.MESSAGES,
  MESSAGE_KEYS: messages.MESSAGE_KEYS,
  t: messages.t,
  // The storyboard
  storyboard: {
    QUESTIONS: storyboard.QUESTIONS,
    NOTHING_SENT: storyboard.NOTHING_SENT,
    screens: storyboard.screens,
    findScreen: storyboard.findScreen,
    matches: storyboard.matches,
    render: storyboard.renderStoryboard,
  },
  // Mapping helpers
  get: mapping.get,
  rows: mapping.rows,
  dig: mapping.dig,
  asString: mapping.asString,
  asNumber: mapping.asNumber,
  asInteger: mapping.asInteger,
  asDate: mapping.asDate,
  withoutNils: mapping.withoutNils,
};
