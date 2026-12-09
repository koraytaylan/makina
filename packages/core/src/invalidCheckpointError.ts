/**
 * A run's checkpoint that exists but is not a valid checkpoint of its plan: no later load repairs it,
 * so a resume never keeps its marker. A checkpoint that cannot be read is not one.
 */
export class InvalidCheckpointError extends Error {}
