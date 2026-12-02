/**
 * The writable-tree checks of one role process start: the link check over the trees the role's shell
 * can write, and the refusal of a writable tree that is the filesystem root, the home directory or
 * protected state. A refused start writes nothing.
 */

import { homedir } from "node:os"
import { dirname } from "node:path"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { planningCheckouts } from "@makina/core/planningRecords.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import { roleWritableScope } from "@makina/core/roleCheckoutOnly.ts"
import { ownWritableTrees } from "@makina/core/roleConfinement.ts"
import type { RoleSpec } from "./roleContract.ts"
import { roleEnvironment } from "./roleEnv.ts"
import { hardLinkRefusal, type LinkCheck } from "./roleHardLinks.ts"
import { allowsShell } from "./roleRules.ts"
import { protectedRolePaths, protectedStateRolePaths } from "./roleSettings.ts"
import { recordRunEvent } from "./runEvents.ts"

/**
 * The link check of `spec`, in the mask model the role's shell runs under (roleConfinement.ts): its protected trees, the
 * planning checkouts inside them (host checkouts, not role state), the
 * checkout and Git directory a mask may hold, the shared Git directory the shell binds back, and every tree the shell can
 * write. The writable trees are its own (ownWritableTrees) and the scope's (the build directory, declared toolchains,
 * signing home); the scope's pinned programs and scratch directory are read-only or hidden under the shell. The hook
 * derives the scope from the same variables, which the rules file records: the scrubbed host environment under the
 * role's own. A role with no confinement can write only its checkout.
 */
async function linkCheckOf(spec: Omit<RoleSpec, "bridge">): Promise<LinkCheck> {
  const protectedPaths = protectedRolePaths(spec)
  const stateTrees = protectedStateRolePaths(spec)
  const hostCheckoutTrees = await Promise.all(
    (await planningCheckouts()).map((path) => canonicalPath(path)),
  )
  if (spec.confinement === undefined) {
    const checkout = await canonicalPath(spec.cwd)
    return {
      protectedPaths,
      stateTrees,
      hostCheckoutTrees,
      roleTrees: [checkout],
      writableTrees: [checkout],
      unwritableTrees: [],
    }
  }
  const { scope } = await roleWritableScope(
    spec.confinement,
    roleEnvironment(hostEnvironment(), spec.env),
  )
  const { checkout, gitDirectory, commonDirectory } = spec.confinement
  const writable = [...ownWritableTrees(spec.confinement), ...scope.writable]
  const unwritable = [
    ...(scope.held ?? []),
    ...[scope.scratch].filter((path) => path !== undefined),
  ]
  const canonical = (paths: readonly string[]) =>
    Promise.all(paths.map((path) => canonicalPath(path)))
  return {
    protectedPaths,
    stateTrees,
    hostCheckoutTrees,
    roleTrees: await canonical([checkout, gitDirectory]),
    boundTrees: await canonical([commonDirectory]),
    writableTrees: await canonical(writable),
    unwritableTrees: await canonical(unwritable),
  }
}

/**
 * The check the hard-link walk of `spec` runs. A role whose rules allow it no shell writes only through its file
 * tools, which the hook confines to its checkout (roleFilePaths.ts), so its walk covers the checkout alone: no name in
 * a tree only a shell writes (the build directory, a toolchain home) is one such a role can write through.
 */
async function walkedCheck(spec: Omit<RoleSpec, "bridge">, check: LinkCheck): Promise<LinkCheck> {
  if (allowsShell(spec.rules)) {
    return check
  }
  const checkout = await canonicalPath(spec.confinement?.checkout ?? spec.cwd)
  return { ...check, writableTrees: [checkout], unwritableTrees: [] }
}

/**
 * Refuses the start of `spec` when a writable tree is the filesystem root, holds the home directory or protected state
 * (writableTreeRefusal), or when a writable tree the role can reach holds a second name for a file of its protected
 * state or for its plugin code, or a file of role state has a name the check cannot see (roleHardLinks.ts). The check
 * reads only the trees, so a refused start writes nothing.
 */
async function requireSafeWritableTrees(
  spec: Omit<RoleSpec, "bridge">,
  signal: AbortSignal,
): Promise<void> {
  recordRunEvent("Checking the role's writable trees for protected names before starting it.")
  const check = await linkCheckOf(spec)
  const home = await canonicalPath(spec.env.HOME || homedir())
  const refusal =
    writableTreeRefusal(check, home) ??
    (await hardLinkRefusal(await walkedCheck(spec, check), signal))
  if (refusal !== undefined) {
    throw new Error(refusal)
  }
}

/**
 * The refusal for a writable tree of `check` (roleWritableScope's trees and the role's own) that is the filesystem root,
 * holds the home directory or holds a protected path (role state or the plugin's code): the role's shell would then
 * write the home or protected state itself, whatever the masks hide. Undefined when no writable tree does.
 */
function writableTreeRefusal(check: LinkCheck, home: string): string | undefined {
  for (const tree of check.writableTrees) {
    if (dirname(tree) === tree) {
      return asRefusal(
        `${tree} is the filesystem root, which a role may not write, so the role does not start`,
      )
    }
    if (inPathTree(home, tree)) {
      return asRefusal(
        `writable tree ${tree} holds the home directory ${home}, which a role may not write, so the role does not start`,
      )
    }
    const protectedPath = check.protectedPaths.find((path) => inPathTree(path, tree))
    if (protectedPath !== undefined) {
      return asRefusal(
        `writable tree ${tree} holds protected path ${protectedPath}, which a role may not write, so the role does not start`,
      )
    }
  }
  return undefined
}

export { requireSafeWritableTrees, writableTreeRefusal }
