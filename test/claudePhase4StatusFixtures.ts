import type { ModHookContext } from "../src/claude/modTypes.js"
import type { RunState } from "../src/dashboardTypes.ts"
import type { FactoryProgressSnapshot } from "../src/factoryProgress.ts"
import {
  captureMod,
  engineBridge,
  engineFor,
  modContext,
  passThrough,
  repository,
  type SessionStartHandler,
} from "./claudeBridgeHarness.ts"
import { pollUntil, within } from "./timing.ts"

/** Attempts and spacing of the bounded wait for the mod's background refresh. */
const STATUS_WAIT = { attempts: 400, intervalMs: 5 }

/** The session-end handler the mod registered, typed as the loader calls it. */
export type SessionEndHandler = (
  ctx: ModHookContext,
  event: { readonly reason: string },
  next: (event: { readonly reason: string }) => Promise<unknown>,
) => Promise<unknown>

/** A run snapshot in the given phase with 2 of 5 units done. */
export function snapshot(
  phase: RunState,
  extra: Partial<FactoryProgressSnapshot> = {},
): FactoryProgressSnapshot {
  return { slug: "phase4-status-run", phase, completed: 2, total: 5, ...extra }
}

/** Waits until the mod has pinned at least `count` status lines; throws if the refresh never lands. */
export async function waitForStatuses(statuses: readonly unknown[], count: number): Promise<void> {
  if (!(await pollUntil(() => statuses.length >= count, STATUS_WAIT))) {
    throw new Error(`the mod pinned fewer than ${count} status lines`)
  }
}

/**
 * Starts a main-chat mod whose engine reads `readStatus`, waits for its first refresh, and returns
 * the status lines it pinned. The mod is registered fresh, so its session.start always runs.
 */
export async function pinnedAtStart(
  scratch: () => Promise<string>,
  readStatus: () => Promise<string | undefined>,
): Promise<readonly (string | undefined)[]> {
  const root = await repository(scratch)
  const bridge = { ...engineBridge(root), readStatus }
  const { ctx, statuses } = modContext(root, engineFor(bridge))
  const start = captureMod().get("session.start") as SessionStartHandler
  await within(start(ctx, { cwd: root, isInteractive: false }, passThrough), "session start")
  await waitForStatuses(statuses, 1)
  return statuses
}
