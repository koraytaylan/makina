/**
 * The Seatbelt form of a role's sandboxed shell (macOS): the plain and the checkout-only view as profiles
 * (seatbeltProfile.ts) and the command line that runs a shell under one. The profile builders are pure and
 * take canonical paths, so they are tested on any system; the command builders canonicalize first, since
 * Seatbelt matches real paths. roleConfinement.ts chooses this mechanism or bubblewrap by platform.
 *
 * What a view gives up against bubblewrap is stated where it is built: a hidden root is refused, not shown
 * empty; the process temporary directory is the role's own scratch directory, not a tmpfs emptied after the
 * call; and the sandbox does not die with the shell that started it.
 */
import { homedir } from "node:os"
import { join } from "node:path"
import { BASH_PROGRAM, shellQuote } from "./execution.ts"
import { canonicalPathSync } from "./fsCanonicalPath.ts"
import { caseFoldedSubpathPattern } from "./hostConfigurationPaths.ts"
import { inPathTree } from "./planPaths.ts"
import {
  bashWritesSharedGit,
  type CheckoutOnlyShellScope,
  type ConfinedShellScope,
  type Confinement,
  gitConfigurationFiles,
  heldGitSubpaths,
  NO_WRITABLE_SCOPE,
  sharedGitPathsHeld,
  sparsePatternsHeld,
} from "./roleConfinementScope.ts"
import { ENVIRONMENT_LOADER, environmentFileRedirection } from "./roleShellEnvironment.ts"
import { type SeatbeltView, type SeatbeltWriteRule, seatbeltProfile } from "./seatbeltProfile.ts"

/**
 * The program that applies a profile, by its absolute path: a `sandbox-exec` found on a `PATH` the role can
 * write would be the role's own program.
 */
const SEATBELT_PROGRAM = "/usr/bin/sandbox-exec"

/** The program that starts the environment loader with an empty environment. */
const EMPTY_ENVIRONMENT_PROGRAM = "/usr/bin/env -i"

/** The `$0` of the loader shell, as its process shows it. */
const LOADER_NAME = "makina-shell"

/** The program a sandbox probe runs: it exits 0 when Seatbelt applied the probe's profile. */
const PROBE_PROGRAM = "/usr/bin/true"

/** The home-relative directory of the person's keychains, which no role shell reads on any view. */
const KEYCHAINS: readonly string[] = ["Library", "Keychains"]

/**
 * The view of a probe: every kind of rule a role's profile holds, so a host whose Seatbelt cannot apply one
 * of them answers the probe as it would answer a role's shell. It names only system paths.
 */
const PROBE_VIEW: SeatbeltView = {
  hidden: ["/Users"],
  exposed: ["/Users/Shared"],
  writes: [
    { path: "/private/var/empty", writable: true },
    { path: "/private/var/empty", writable: false },
  ],
  masks: ["/private/var/empty"],
  heldPatterns: [caseFoldedSubpathPattern("/private/var/empty", "held")],
  hostConfigurationRoots: ["/private/var/empty"],
}

/** The write rules of a role's own trees, in the order bubblewrap mounts them (roleSandboxBubblewrap.ts). */
function roleTreeWrites(confinement: Confinement): SeatbeltWriteRule[] {
  const { checkout, gitDirectory, commonDirectory } = confinement
  const rules: SeatbeltWriteRule[] = [{ path: checkout, writable: true }]
  if (!bashWritesSharedGit(confinement)) {
    rules.push({ path: commonDirectory, writable: false })
  } else if (!inPathTree(commonDirectory, checkout)) {
    rules.push({ path: commonDirectory, writable: true })
  }
  if (gitDirectory !== commonDirectory) {
    rules.push({ path: gitDirectory, writable: true })
  }
  return rules
}

/** The write rules of a scope's writable, held and scratch parts, in bubblewrap's mount order. */
function scopeWrites(scope: ConfinedShellScope): SeatbeltWriteRule[] {
  const rules: SeatbeltWriteRule[] = [
    ...scope.writable.map((path) => ({ path, writable: true })),
    ...(scope.held ?? []).map((path) => ({ path, writable: false })),
  ]
  if (scope.scratch !== undefined) {
    rules.push({ path: scope.scratch, writable: true })
  }
  return rules
}

/**
 * The profile of a role's shell whose inputs are canonical. A mask that holds the checkout or its Git directory
 * is a hidden root, so the role's own trees stay reachable inside it; every other mask is denied last, so it
 * hides its path even inside a writable tree. `home`'s keychains are masked on every view. A plain view
 * passes no hidden root: it reads everything but the masks and writes only its own trees and scope. The
 * files that decide the checkout's Git configuration (gitConfigurationFiles), and what else of the shared
 * Git directory a main working tree's role does not write (sharedGitPathsHeld), are read-only after every
 * rule that could allow them, whether they exist or not.
 */
function roleSeatbeltProfile(
  confinement: Confinement,
  scope: CheckoutOnlyShellScope,
  home: string,
): string {
  const { checkout, gitDirectory, commonDirectory } = confinement
  const masks = (scope.masks ?? []).map((mask) => mask.path)
  const holdsRoleTree = (mask: string): boolean =>
    inPathTree(checkout, mask) || inPathTree(gitDirectory, mask)
  const holding = masks.filter(holdsRoleTree)
  const writes = [...roleTreeWrites(confinement), ...scopeWrites(scope)]
  // As under bubblewrap, a readable path inside a mask that holds the checkout stays hidden with that mask.
  const readable = (scope.readable ?? []).filter(
    (path) => !holding.some((mask) => inPathTree(path, mask)),
  )
  const held = [
    ...gitConfigurationFiles(confinement),
    ...sharedGitPathsHeld(confinement),
    ...sparsePatternsHeld(confinement),
  ].map((path) => ({ path, writable: false }))
  const heldPatterns = heldGitSubpaths(confinement).map(([base, rel]) =>
    caseFoldedSubpathPattern(base, rel),
  )
  return seatbeltProfile({
    hidden: [...scope.hidden, ...holding],
    exposed: [...new Set([commonDirectory, ...writes.map((rule) => rule.path), ...readable])],
    writes: [...writes, ...held],
    masks: [...masks.filter((mask) => !holdsRoleTree(mask)), join(home, ...KEYCHAINS)],
    heldPatterns,
    hostConfigurationRoots: [checkout],
  })
}

/**
 * `command` run by `shell` under `profile`. With an environment file, the sandbox first runs the loader with
 * an empty environment, which reads the file from the inherited descriptor, so no value appears in an argument
 * list; a file that cannot be opened ends the command before Seatbelt runs. Seatbelt is never `exec`ed, as
 * bubblewrap is not, and the trailing `exit` passes the shell's status on.
 */
function seatbeltShell(
  profile: string,
  shell: string,
  command: string,
  file: string | undefined,
): string {
  const sandbox = `${SEATBELT_PROGRAM} -p ${shellQuote(profile)}`
  if (file === undefined) {
    return `${sandbox} ${shellQuote(shell)} -c ${shellQuote(command)}; exit $?`
  }
  return `${sandbox} ${EMPTY_ENVIRONMENT_PROGRAM} ${shellQuote(BASH_PROGRAM)} -c ${shellQuote(ENVIRONMENT_LOADER)} ${LOADER_NAME} ${shellQuote(shell)} ${shellQuote(command)}${environmentFileRedirection(file)}; exit $?`
}

function canonicalList(paths: readonly string[] | undefined): string[] {
  return (paths ?? []).map((path) => canonicalPathSync(path))
}

/** `confinement` and `scope` with every path at its real location, where Seatbelt matches it. */
function canonicalInputs(
  confinement: Confinement,
  scope: CheckoutOnlyShellScope,
): { confinement: Confinement; scope: CheckoutOnlyShellScope } {
  const canonical: CheckoutOnlyShellScope = {
    hidden: canonicalList(scope.hidden),
    readable: canonicalList(scope.readable),
    writable: canonicalList(scope.writable),
    held: canonicalList(scope.held),
    masks: (scope.masks ?? []).map((mask) => ({ ...mask, path: canonicalPathSync(mask.path) })),
  }
  if (scope.scratch !== undefined) {
    canonical.scratch = canonicalPathSync(scope.scratch)
  }
  return {
    confinement: {
      checkout: canonicalPathSync(confinement.checkout),
      repository: canonicalPathSync(confinement.repository),
      gitDirectory: canonicalPathSync(confinement.gitDirectory),
      commonDirectory: canonicalPathSync(confinement.commonDirectory),
    },
    scope: canonical,
  }
}

/**
 * `command` rewritten for a checkout-only role on macOS: Seatbelt refuses every read under a `hidden` root
 * except the role's own trees, the `scope`'s writable trees and its `readable` paths, refuses every write
 * outside those writable trees, and denies the protected-state `masks` last. See {@link seatbeltConfinedCommand}
 * for what both views deny besides files.
 * @throws {Error} When a path cannot be resolved or named in a profile; the command is then not built.
 */
function seatbeltCheckoutOnlyCommand(
  command: string,
  shell: string,
  confinement: Confinement,
  scope: CheckoutOnlyShellScope,
): string {
  const real = canonicalInputs(confinement, scope)
  const profile = roleSeatbeltProfile(real.confinement, real.scope, canonicalPathSync(homedir()))
  return seatbeltShell(profile, shell, command, scope.environmentFile)
}

/**
 * `command` rewritten to run under Seatbelt with everything read-only but the role's checkout, the Git
 * directories bubblewrap leaves writable and the `scope`'s writable trees, and with the protected-state
 * `masks` unreadable. The shell cannot signal or inspect a process outside its sandbox, reach the keychain
 * or the pasteboard, have the preferences daemon read or write a file its view does not, open an application
 * or drive a terminal (seatbeltProfile.ts).
 * @throws {Error} When a path cannot be resolved or named in a profile; the command is then not built.
 */
function seatbeltConfinedCommand(
  command: string,
  shell: string,
  confinement: Confinement,
  scope: ConfinedShellScope = NO_WRITABLE_SCOPE,
): string {
  return seatbeltCheckoutOnlyCommand(command, shell, confinement, { ...scope, hidden: [] })
}

/** The command that probes whether this host's Seatbelt applies a role's profile (see {@link PROBE_VIEW}). */
function seatbeltProbeCommand(): string {
  return `${SEATBELT_PROGRAM} -p ${shellQuote(seatbeltProfile(PROBE_VIEW))} ${PROBE_PROGRAM}`
}

export {
  roleSeatbeltProfile,
  SEATBELT_PROGRAM,
  seatbeltCheckoutOnlyCommand,
  seatbeltConfinedCommand,
  seatbeltProbeCommand,
  seatbeltShell,
}
