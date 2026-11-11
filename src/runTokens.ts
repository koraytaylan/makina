import type { Checkpoint } from "./checkpointTypes.ts"
import {
  sumTokenStages,
  sumTokens,
  type TokenStages,
  type TokenTotals,
  totalTokens,
} from "./tokenUsage.ts"

/** Tokens spent by every task and by the integration roles, or undefined while none were reported. */
function runTokens(
  checkpoint: Pick<Checkpoint, "tasks" | "integrationTokens">,
): TokenTotals | undefined {
  const sum = sumTokens([
    ...Object.values(checkpoint.tasks).map((task) => task.tokens),
    checkpoint.integrationTokens,
  ])
  if (totalTokens(sum) > 0) {
    return sum
  }
  return undefined
}

/** Tokens spent by every task and integration role, split by stage, or undefined while none were reported. */
function runTokenStages(
  checkpoint: Pick<Checkpoint, "tasks" | "integrationTokenStages">,
): TokenStages | undefined {
  const sum = sumTokenStages([
    ...Object.values(checkpoint.tasks).map((task) => task.tokenStages),
    checkpoint.integrationTokenStages,
  ])
  if (Object.keys(sum).length > 0) {
    return sum
  }
  return undefined
}

export { runTokenStages, runTokens }
