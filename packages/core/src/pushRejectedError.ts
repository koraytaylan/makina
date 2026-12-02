/**
 * A push the remote refused as not a fast-forward: the remote branch holds commits the pushed
 * commit lacks. Nothing on the remote changed.
 */
export class PushRejectedError extends Error {}
