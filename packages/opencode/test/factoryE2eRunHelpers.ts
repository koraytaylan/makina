import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { ReadinessModelLookup } from "@makina/core/feasibilityModels.ts"
import type { FakeApi } from "./factoryE2eFakeApi.ts"
import { PLAN_RECORD_PATH, PREFLIGHT_MILESTONE } from "./factoryE2eFixtures.ts"
import { checkoutOf, devWork } from "./factoryE2eScripts.ts"

/** The plan amendment architects a run created. */
export function amendersOf(created: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return created.filter((entry) => String(entry.title).startsWith("Architect: plan amendment"))
}

/** The rule letting a plan amendment architect read the blocked add-math-functions task's worktree. */
export function blockedTaskGrant(root: string) {
  const runs = join(root, ".makina", "factory", "0001-add-math-module")
  return {
    action: "external_directory",
    resource: join(runs, "wt", "add-math-functions", "**"),
    effect: "allow",
  }
}

/** Edit task 0101's packet in the checkout a prompt names, then claim success as a worker that never noticed the host would discard it. */
export async function editPacketAndClaimSuccess(prompt: string): Promise<string> {
  const packet = join(checkoutOf(prompt), PLAN_RECORD_PATH, "tasks", "0101-add-math-functions.md")
  await writeFile(packet, `${await readFile(packet, "utf8")}\nA forged unrecorded criterion.\n`)
  return devWork(prompt)
}

export function validRoleTitles(entries: Array<{ title?: unknown }>): boolean {
  return entries.every(
    (entry) =>
      !String(entry.title).includes("0001-add-math-module") &&
      String(entry.title).endsWith(" · test/parent-model#high"),
  )
}

/** Whether the witness preflight announced its start in the invoking chat. */
export function preflightStarted(api: FakeApi): boolean {
  return api.activity.some((entry) => String(entry.description).includes(PREFLIGHT_MILESTONE))
}

/** Harness options recording each catalog lookup's model reference and signal. */
export function recordedLookups(configText: string) {
  const lookups: string[] = []
  const signals: (AbortSignal | undefined)[] = []
  return {
    lookups,
    signals,
    options: {
      configText,
      modelExists: ((model, _root, signal) => {
        lookups.push(model)
        signals.push(signal)
        return Promise.resolve(true)
      }) satisfies ReadinessModelLookup,
    },
  }
}
