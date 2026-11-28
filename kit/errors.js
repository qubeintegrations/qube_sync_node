"use strict";

// The kit's own errors, each for one thing a caller can act on.

// A setting your app hasn't written yet, thrown the first time it's needed.
class NotConfigured extends Error {
  constructor(message) {
    super(message);
    this.name = "NotConfigured";
  }
}

// A run whose operation none of the operations setting has any more (taken out after it started).
class UnknownOperation extends Error {
  constructor(message) {
    super(message);
    this.name = "UnknownOperation";
  }
}

// A connection's event came before the row's qubeId was saved (createConnection hadn't answered
// yet, or its update hadn't committed: a simulated connection sends connection.connected at once).
// The job throws it so the queue retries once it's there.
class NotReady extends Error {
  constructor(message) {
    super(message);
    this.name = "NotReady";
  }
}

// Operation.start or PlainRequest.queue for a record whose link waits for its check after a
// company file change (Connection#checkingLink). Try again once it's settled; a job can retry on it.
class LinkBeingChecked extends NotReady {
  constructor(message) {
    super(message);
    this.name = "LinkBeingChecked";
  }
}

// The same for a record whose link the new company file has under another name: the app settles
// it with Connection#confirmLink or #rejectLink (README, "A different company file").
class LinkNeedsReview extends NotReady {
  constructor(message) {
    super(message);
    this.name = "LinkNeedsReview";
  }
}

// Operation.start or PlainRequest.queue (or a retry) for a record whose last run or request, from
// before its connection switched company file, may still be going at QuBe Sync: it's being
// settled there (README, "Work from the old file"). Try again shortly; a job can retry on it.
class OldFileWorkPending extends NotReady {
  constructor(message) {
    super(message);
    this.name = "OldFileWorkPending";
  }
}

// Operation.start was given a connection QuBe Sync hasn't made yet (no qubeId): the customer
// hasn't finished onboarding, or QuBe Sync didn't answer it.
class NotConnected extends TypeError {
  constructor(message) {
    super(message);
    this.name = "NotConnected";
  }
}

// An operation's input has no value for a reference QuickBooks requires (an invoice's
// customer_ref): the record has no QuickBooks link on the run's connection and no name to look it
// up by. The kit's mapped operations throw it from input, so the start fails, before anything is
// sent, saying which reference and which record.
class MissingReference extends TypeError {
  constructor(message) {
    super(message);
    this.name = "MissingReference";
  }
}

// What a store throws when a write breaks one of the tables' unique keys (another worker wrote
// the same row at the same moment). Connection#link tries once more when it sees one.
class StoreConflict extends Error {
  constructor(message) {
    super(message);
    this.name = "StoreConflict";
  }
}

// QuBe Sync refused a start (422 realtime_required): workflows run on realtime connections, and
// this one is standard. Its message is QuBe Sync's, saying how to upgrade it.
class RealtimeRequired extends Error {
  constructor(message) {
    super(message);
    this.name = "RealtimeRequired";
  }
}

module.exports = { NotConfigured, UnknownOperation, NotReady, LinkBeingChecked, LinkNeedsReview, OldFileWorkPending, NotConnected, MissingReference, StoreConflict, RealtimeRequired };
