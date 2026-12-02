/**
 * The role hook's rewrite of a Bash call: the sandboxed form of the command, with the protected state masked and
 * the shell's scope and environment taken from the role's sealed rules, never from the process the hook runs in.
 */

import { dirname, join } from "node:path"
import { BASH_PROGRAM } from "@makina/core/execution.ts"
import { existingCanonicalEntries } from "@makina/core/existingPaths.ts"
import { PRIVATE_FILE_MODE, writeFileAtomic } from "@makina/core/fsPath.ts"
import {
  checkoutOnlySandboxAvailable,
  checkoutOnlyShellScope,
  confinesToCheckout,
  roleWritableScope,
} from "@makina/core/roleCheckoutOnly.ts"
import {
  type Confinement,
  type ConfinementMask,
  checkoutOnlyCommand,
  confinedCommand,
  sandboxAvailable,
} from "@makina/core/roleConfinement.ts"
import { environmentFileContent } from "@makina/core/roleShellEnvironment.ts"
import type { RoleRulesFile } from "./roleRules.ts"
import { recordedShellCommand, shellJobsDirectory } from "./roleShellJobs.ts"

/** The file beside a role's rules holding the words that give its shell its recorded environment. */
const SHELL_ENVIRONMENT_FILE = "shell-environment"

/** A role's verified rules and where they were read from. */
interface SealedRules {
  readonly file: RoleRulesFile
  readonly path: string
}

/**
 * Writes the role's recorded environment where the sandboxed shell's bubblewrap, or on macOS its loader, reads
 * it, rewriting it on every call, so no earlier content is ever trusted, and returns the file. It lies beside the
 * rules, in private state every role shell masks and every file tool refuses.
 */
async function writeShellEnvironment(sealed: SealedRules): Promise<string> {
  const path = join(dirname(sealed.path), SHELL_ENVIRONMENT_FILE)
  await writeFileAtomic(path, environmentFileContent(sealed.file.environment), {
    mode: PRIVATE_FILE_MODE,
  })
  return path
}

/**
 * The confinement masks for a sandboxed shell: each protected path that exists, as a directory the
 * shell sees empty or as a file it sees as /dev/null. Absent paths need no mask. A path is masked at
 * its canonical location, since bubblewrap cannot mount over a symbolic link.
 */
async function confinementMasks(protectedPaths: readonly string[]): Promise<ConfinementMask[]> {
  const entries = await existingCanonicalEntries(protectedPaths)
  return entries.map(({ path, stats }): ConfinementMask => {
    if (stats.isDirectory()) {
      return { path, kind: "directory" }
    }
    return { path, kind: "file" }
  })
}

/**
 * The sandboxed form of a confined role's Bash `command`, or undefined when this host cannot create the sandbox
 * the role needs, in which case the command must not run. A checkout-only role (confinesToCheckout) gets the
 * checkout-only shell, which hides the home directory and the per-user and scratch roots; it never falls back to
 * the plain sandbox, since that would show the home directory. Any other confined role gets the plain sandbox.
 * Both sandboxes mask the protected state wherever it lies, give the shell its own process namespace and replace
 * its environment with the role's recorded one, so nothing of the environment the hook runs in reaches it. Inside
 * the sandbox the command runs recorded as one of the role's shell jobs (roleShellJobs.ts), so a later call can see
 * and stop it. The static screen before this is an early refusal only; it is not what keeps the role's shell from
 * protected state.
 */
async function roleShellCommand(
  given: string,
  sealed: SealedRules,
  confinement: Confinement,
): Promise<string | undefined> {
  const { file } = sealed
  const jobs = shellJobsDirectory(file.environment)
  let command = given
  if (jobs !== undefined) {
    command = recordedShellCommand(given, jobs)
  }
  const masks = await confinementMasks(file.protectedPaths)
  if (confinesToCheckout(file.rules)) {
    if (!(await checkoutOnlySandboxAvailable(confinement.checkout))) {
      return undefined
    }
    const scope = await checkoutOnlyShellScope(confinement, file.environment)
    const environmentFile = await writeShellEnvironment(sealed)
    return checkoutOnlyCommand(command, BASH_PROGRAM, confinement, {
      ...scope,
      masks,
      environmentFile,
    })
  }
  if (!(await sandboxAvailable(confinement.checkout))) {
    return undefined
  }
  const { scope } = await roleWritableScope(confinement, file.environment)
  const environmentFile = await writeShellEnvironment(sealed)
  return confinedCommand(command, BASH_PROGRAM, confinement, { ...scope, masks, environmentFile })
}

export { roleShellCommand, type SealedRules, SHELL_ENVIRONMENT_FILE }
