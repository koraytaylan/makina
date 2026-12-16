import { plainFailureCause } from "./errorMessage.ts"

/**
 * A run's checkpoint that exists but is not a valid checkpoint of its plan: no later load repairs it,
 * so a resume never keeps its marker. A checkpoint that cannot be read is not one.
 */
export class InvalidCheckpointError extends Error {}

/** A checkpoint read failure in plain words, without the filesystem path or parser output. */
export function checkpointFailureText(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  if (typeof code === "string") {
    return plainFailureCause(error)
  }
  return "the checkpoint is invalid"
}
