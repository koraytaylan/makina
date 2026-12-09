/**
 * A checkout the host could not return to the state it had pinned: it is left as found, and the host
 * commits nothing more in it.
 */
export class UnrestoredCheckoutError extends Error {}
