/**
 * A host_poll reply the mod cannot parse, such as Claude Code's error text for an over-limit
 * result. Its backlog returns unchanged, so only a bounded run of them is retried.
 */
export class MalformedPollReply extends Error {}
