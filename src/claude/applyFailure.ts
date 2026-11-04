/**
 * A request the mod could not apply on Claude's surface, or an answered host_reply it could not read.
 * Both happen after the connection is up, so the cycle reports them as what they are.
 */
export class ApplyFailure extends Error {}
