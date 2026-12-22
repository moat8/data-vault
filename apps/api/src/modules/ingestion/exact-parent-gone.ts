import type { ObjectRef } from "./source-plugin.js";

/** A valid, completely drained addressed discovery proved this exact parent absent. */
export class ExactParentGone extends Error {
  constructor(readonly requested: ObjectRef) {
    super(`complete addressed discovery found no ${requested.kind} ${requested.sourceObjectId}`);
    this.name = "ExactParentGone";
  }
}
