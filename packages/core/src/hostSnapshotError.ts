/**
 * A host repair snapshot that could not be taken; the host's own fault, so it is
 * never reported as a role execution failure.
 */
export class HostSnapshotError extends Error {}
