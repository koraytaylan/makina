import type { ModHookContext } from "../src/claude/modTypes.js"
import { pollUntil } from "./timing.ts"

/** Attempts and spacing of the bounded wait for the mod's background refresh. */
const STATUS_WAIT = { attempts: 400, intervalMs: 5 }

/** The session-end handler the mod registered, typed as the loader calls it. */
export type SessionEndHandler = (
  ctx: ModHookContext,
  event: { readonly reason: string },
  next: (event: { readonly reason: string }) => Promise<unknown>,
) => Promise<unknown>

/** Waits until the mod has set the status at least `count` times; throws if it never does. */
export async function waitForStatuses(statuses: readonly unknown[], count: number): Promise<void> {
  if (!(await pollUntil(() => statuses.length >= count, STATUS_WAIT))) {
    throw new Error(`the mod set the status fewer than ${count} times`)
  }
}
