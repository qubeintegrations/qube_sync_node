// Generated from operations.json by scripts/generate-operations.js: don't edit.

/** How queue() and the entity methods send an operation. */
export interface OperationEntry {
  readonly entity: string;
  readonly action: string;
  readonly method: string;
  /** Relative to the connection. */
  readonly path: string;
  readonly paramsIn: "body" | "query";
  readonly paged: boolean;
  /** The id list a query looks records up by, else null (a query with neither, and every other action). */
  readonly idParam: "list_id" | "txn_id" | null;
}

/** The sha256 of the operations.json these were generated from. */
export declare const DIGEST: string;
/** Every operation by id. */
export declare const OPERATIONS: Readonly<Record<string, OperationEntry>>;
/** The Client's entity accessors, each loading its module on first use. */
export declare const ENTITIES: Readonly<Record<string, () => unknown>>;
