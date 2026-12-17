type PushRejection = "stale" | "non-fast-forward"

/** The remote branch changed or the push would rewrite it. Nothing on the remote changed. */
class PushRejectedError extends Error {
  readonly reason: PushRejection

  constructor(message: string, reason: PushRejection) {
    super(message)
    this.reason = reason
  }
}

/**
 * Porcelain push summaries (`git push --porcelain`: flag, `from:to`, summary) of a ref the remote
 * refused because its branch holds commits the pushed one lacks: `fetch first` when this repository
 * lacks those commits, `non-fast-forward` when it has them.
 */
const NON_FAST_FORWARD_SUMMARIES = new Set([
  "[rejected] (non-fast-forward)",
  "[rejected] (fetch first)",
])
/** The porcelain push flag of a ref that was rejected or failed. */
const REJECTED_FLAG = "!"
/** Fields of one porcelain push status line. */
const PUSH_STATUS_FIELDS = 3

/** Git's porcelain summary for the rejected ref alone, excluding any remote diagnostics. */
function pushRejection(output: string, ref: string): PushRejection | undefined {
  for (const line of output.split("\n")) {
    const fields = line.split("\t")
    if (
      fields.length === PUSH_STATUS_FIELDS &&
      fields[0] === REJECTED_FLAG &&
      fields[1]?.endsWith(`:${ref}`)
    ) {
      if (fields[2] === "[rejected] (stale info)") {
        return "stale"
      }
      if (NON_FAST_FORWARD_SUMMARIES.has(fields[2] ?? "")) {
        return "non-fast-forward"
      }
    }
  }
  return undefined
}

export { PushRejectedError, pushRejection }
