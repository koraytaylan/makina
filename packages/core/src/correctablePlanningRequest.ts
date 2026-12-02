/**
 * A bound architect's request that is rejected before admission: the architect may
 * correct it in the same session, so it never cancels the role or its batch.
 */
export class CorrectablePlanningRequest extends Error {}
