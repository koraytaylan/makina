import { writeFile } from "node:fs/promises"
import { basename } from "node:path"
import process from "node:process"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { PLUGIN_CODE_ROOT } from "@makina/core/roleCheckoutOnly.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { rulesFileDigest } from "../src/roleRules.ts"
import { HOOK_PROGRAM, roleFlags } from "../src/roleSettings.ts"
import { ask, type Fixture, roleSpec } from "./claudeRoleHarness.ts"

/** How long the hook program may run: below the suite's 20 s per-test limit, so its own error names a hang. */
const HOOK_DEADLINE_MS = 15_000

/** Rules that allow every tool, so a refusal can only come from the Bash screen or the confinement. */
export const ALLOW_ALL: PermissionRule[] = [{ action: "*", resource: "*", effect: "allow" }]

/** The protected state's rules file name, which the role's own state directory holds. */
export function ruleName(f: Fixture): string {
  return basename(f.rulesPath)
}

/** The verdict the hook gives one Bash command in the fixture's checkout. */
export function bash(f: Fixture, command: string) {
  return ask(f, "Bash", { command })
}

/**
 * The fixture's role with `variables` in its recorded environment, re-sealed as the engine seals it. The hook
 * reads nothing of a role's scope from its own process, so a role's variables reach it only this way.
 */
export async function withRoleVariables(
  f: Fixture,
  rules: PermissionRule[],
  variables: Readonly<Record<string, string>>,
): Promise<Fixture> {
  const { rulesFile } = roleFlags({ ...roleSpec(f, rules), env: variables })
  await writeFile(f.rulesPath, JSON.stringify(rulesFile))
  return { ...f, digest: rulesFileDigest(rulesFile) }
}

/**
 * Runs the real hook program on one stdin, as Claude Code does from the code root, with `variables` added. Past
 * {@link HOOK_DEADLINE_MS} it is killed and the run fails.
 */
export async function runHookProgram(
  input: string,
  variables: Readonly<Record<string, string>> = {},
): Promise<{ code: number | null; stdout: string }> {
  const child = Bun.spawn([process.execPath, HOOK_PROGRAM], {
    cwd: PLUGIN_CODE_ROOT,
    env: { ...hostEnvironment(), ...variables },
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "inherit",
  })
  let timedOut = false
  const deadline = setTimeout(() => {
    timedOut = true
    child.kill("SIGKILL")
  }, HOOK_DEADLINE_MS)
  try {
    const stdout = await new Response(child.stdout).text()
    const code = await child.exited
    if (timedOut) {
      throw new Error(`the hook program ran past ${HOOK_DEADLINE_MS} ms and was killed`)
    }
    return { code, stdout }
  } finally {
    clearTimeout(deadline)
  }
}
