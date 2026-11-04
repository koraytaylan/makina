import { basename } from "node:path"
import type { PermissionRule } from "../src/types.ts"
import { ask, type Fixture } from "./claudeRoleHarness.ts"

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
