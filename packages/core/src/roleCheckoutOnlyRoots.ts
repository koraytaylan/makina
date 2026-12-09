/**
 * The directories a checkout-only role's shell sees empty (the user's home and the per-user and scratch
 * trees) and the build directory it keeps writable. Shared by the role's sandboxed shell scope.
 */
import { homedir } from "node:os"
import { dirname } from "node:path"
import { existingCanonicalEntries } from "./existingPaths.ts"
import { type HostPlatform, hostPlatform } from "./hostPlatform.ts"
import { inPathTree } from "./planPaths.ts"
import { type Confinement, USER_RUNTIME_ROOT } from "./roleConfinement.ts"

/** The shared scratch root a role's shell sees empty, so no other process's scratch files are readable. */
const SCRATCH_ROOT = "/tmp"
/**
 * Directories, besides the user's home, a checkout-only role's shell sees empty: every per-user or
 * scratch tree, and the repository's main working tree when the role works in a linked checkout. The
 * role's own trees and `writable` build directories are bound back over them; system directories stay
 * visible but read-only under the sandbox's read-only root (BWRAP_PREFIX in roleSandboxBubblewrap.ts).
 */
const PRIVATE_ROOTS: readonly string[] = [
  "/home",
  "/root",
  SCRATCH_ROOT,
  "/var/tmp",
  "/mnt",
  "/media",
  "/srv",
  USER_RUNTIME_ROOT,
]
/**
 * macOS's private roots, chosen on the same principle (the role must not see a person's files): every home
 * directory and the shared one under `/Users`, mounted volumes, the shared scratch roots, and the per-user
 * temporary and cache trees under `/private/var/folders`. The superuser's home (`/private/var/root`) is not
 * listed: the system already refuses it to every other user.
 */
const MACOS_PRIVATE_ROOTS: readonly string[] = [
  "/Users",
  "/Volumes",
  "/private/tmp",
  "/private/var/tmp",
  "/private/var/folders",
]
/** The private roots of `platform`. */
function privateRoots(platform: HostPlatform): readonly string[] {
  if (platform === "macos") {
    return MACOS_PRIVATE_ROOTS
  }
  return PRIVATE_ROOTS
}
/** The private roots that exist at their canonical location, an enclosed one dropped for its encloser. */
async function checkoutOnlyHiddenRoots(
  confinement: Confinement,
  platform: HostPlatform = hostPlatform(),
): Promise<string[]> {
  const candidates = [homedir(), ...privateRoots(platform)]
  if (confinement.repository !== confinement.checkout) {
    candidates.push(confinement.repository)
  }
  const roots = (await existingCanonicalEntries(candidates))
    .filter(({ stats }) => stats.isDirectory())
    .map(({ path }) => path)
  return roots.filter((root) => !roots.some((other) => other !== root && inPathTree(root, other)))
}
/** The build directory a role's execution variables name, which a checkout-only shell keeps writable. */
function roleBuildDirectories(variables: Readonly<Record<string, string | undefined>>): string[] {
  const scratch = variables.TMPDIR
  if (scratch === undefined || scratch === "") {
    return []
  }
  return [dirname(scratch)]
}

export { checkoutOnlyHiddenRoots, roleBuildDirectories, SCRATCH_ROOT }
