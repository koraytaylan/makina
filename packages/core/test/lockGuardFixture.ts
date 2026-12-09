/**
 * A lock's guard as a process would have left it, and what a guard that stays held refuses with,
 * for the suites of the locks a guard is taken beside.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * The bound of a test that waits out a held guard or races many holders: hundreds of real file
 * operations, which a loaded machine slows past the default five seconds.
 */
export const GUARD_TEST_TIMEOUT_MS = 30_000

/** The name of the owner file the process `pid` places in a guard it holds. */
export function ownerName(pid: number): string {
  return `${pid}.0f0f0f0f-0000-4000-8000-000000000000`
}

/** A guard at `guard` as the process `pid` would hold it; the directories above it are made. */
export async function plantGuard(guard: string, pid: number): Promise<void> {
  await mkdir(guard, { recursive: true })
  await writeFile(join(guard, ownerName(pid)), "")
}

/** What work that is `busy` is refused with while the process `pid` keeps `guard` held. */
export function heldGuardText(busy: string, guard: string, pid: number): string {
  return `${busy}; ${guard} stayed held by process ${pid}; remove it if no makina process is at work on it`
}
