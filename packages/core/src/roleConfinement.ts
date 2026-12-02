/**
 * Confines a factory role's writes to its own checkout: the rest of the
 * repository (its main working tree, its other worktrees and its factory state)
 * is read-only to the role. The shared Git directory is read-only to every
 * role's file tools and to a linked role's shell; a main working tree's role
 * writes it only from its shell (bashWritesSharedGit), and only Git does. A role that wrote outside its checkout once copied amended
 * plan records into the user's main working tree, which the next run then
 * refused. A checkout-only role is confined further (see roleCheckoutOnly.ts).
 */
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import { excerpt } from "./excerpt.ts"
import { canonicalPath } from "./fsCanonicalPath.ts"
import { gitOk } from "./git.ts"
import { commonDirectoryAndOwner } from "./gitRepository.ts"
import { type HostPlatform, hostPlatform } from "./hostPlatform.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { inPathTree } from "./planPaths.ts"
import {
  bashWritesSharedGit,
  type CheckoutOnlyShellScope,
  type ConfinedShellScope,
  type Confinement,
  NO_WRITABLE_SCOPE,
} from "./roleConfinementScope.ts"
import {
  bubblewrapCheckoutOnlyCommand,
  bubblewrapConfinedCommand,
  plainSandboxProbeCommand,
} from "./roleSandboxBubblewrap.ts"
import {
  seatbeltCheckoutOnlyCommand,
  seatbeltConfinedCommand,
  seatbeltProbeCommand,
} from "./roleSandboxSeatbelt.ts"
import { runShell } from "./runShell.ts"

/** The per-user runtime root: each user's runtime directory, with its GnuPG agent socket directory, lies under it. */
const USER_RUNTIME_ROOT = "/run/user"

/** Bound on the one-time probe of whether the host can sandbox role shells. */
const SANDBOX_PROBE_TIMEOUT_MS = 10_000
/** Bound on the runner diagnostic quoted when a sandbox probe does not run to its own exit. */
const SANDBOX_PROBE_DIAGNOSTIC_CHARACTERS = 400

/** A probe the host or a signal ended, or that never started: its outcome is unknown, not an answer. */
class UnknownSandboxProbeError extends Error {}

/** The errno codes with which the host fails to start a probe (its build directory or checkout unusable). */
const PROBE_START_FAILURE_CODES: ReadonlySet<string> = new Set([
  "ENOTDIR",
  "ENOENT",
  "EACCES",
  "EPERM",
  "EROFS",
  "ENOSPC",
  "EDQUOT",
])

/**
 * `command` rewritten to run in the plain role sandbox of the host's platform: the whole repository read-only, the
 * role's checkout writable again and the shared Git directory read-only for a linked role, the `scope`'s build
 * directory and toolchains writable, and every mask unreachable wherever it lies, while a mask that holds the
 * checkout leaves the checkout reachable. The shell reaches no process outside its sandbox. Bubblewrap builds
 * the view on Linux (bubblewrapConfinedCommand) and Seatbelt on macOS (seatbeltConfinedCommand), where each
 * states what it gives.
 */
export function confinedCommand(
  command: string,
  shell: string,
  confinement: Confinement,
  scope: ConfinedShellScope = NO_WRITABLE_SCOPE,
): string {
  if (hostPlatform() === "macos") {
    return seatbeltConfinedCommand(command, shell, confinement, scope)
  }
  return bubblewrapConfinedCommand(command, shell, confinement, scope)
}

/**
 * `command` rewritten for a checkout-only role: the plain sandbox's view, with every root in `scope.hidden`
 * hidden too, except the role's own trees and the `scope`'s writable and readable paths. Bubblewrap builds the
 * view on Linux (bubblewrapCheckoutOnlyCommand) and Seatbelt on macOS (seatbeltCheckoutOnlyCommand).
 */
export function checkoutOnlyCommand(
  command: string,
  shell: string,
  confinement: Confinement,
  scope: CheckoutOnlyShellScope,
): string {
  if (hostPlatform() === "macos") {
    return seatbeltCheckoutOnlyCommand(command, shell, confinement, scope)
  }
  return bubblewrapCheckoutOnlyCommand(command, shell, confinement, scope)
}

/**
 * Runs `command` from `checkout` as one fresh probe and reads whether it exits 0. A probe that runs to its own
 * exit and exits non-zero (bubblewrap missing or forbidden) answers false. A probe the host or a signal ended
 * (a timeout, an overflow, a kill) or that never started says nothing about the host: it rejects with
 * {@link UnknownSandboxProbeError}, so a caller never reads an unknown outcome as a host without the sandbox.
 */
export function runSandboxProbe(checkout: string, command: string): Promise<boolean> {
  return runShell(checkout, command, undefined, SANDBOX_PROBE_TIMEOUT_MS).then(
    (result) => {
      if (result.terminated === true) {
        throw new UnknownSandboxProbeError(
          `the sandbox probe in ${checkout} did not run to its own exit, so this host's sandbox support is unknown: ${excerpt(result.output, SANDBOX_PROBE_DIAGNOSTIC_CHARACTERS)}`,
        )
      }
      return result.code === 0
    },
    (error: unknown) => {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code
      if (typeof code === "string" && PROBE_START_FAILURE_CODES.has(code)) {
        throw new UnknownSandboxProbeError(
          `the sandbox probe in ${checkout} could not start, so this host's sandbox support is unknown: ${errorMessage(error)}`,
        )
      }
      throw error
    },
  )
}

/**
 * Whether bubblewrap runs `command` from `checkout`, memoized once per process under `key` in the
 * process-wide registry. A probe that runs to its own exit and exits non-zero (bubblewrap missing or
 * forbidden) is a host without that sandbox. A probe the host or a signal ended (a timeout, an overflow, a
 * kill) or that never started says nothing about the host: it rejects with {@link UnknownSandboxProbeError},
 * the rejection is not memoized, and the next call probes again. A caller therefore never reads an unknown
 * outcome as a host without the sandbox. Each call of {@link runSandboxProbe} is a fresh probe.
 */
export function probeSandbox(checkout: string, key: string, command: string): Promise<boolean> {
  const state = reloadSafeRegistry<SandboxProbe>(key, () => ({}))
  state.probe ??= runSandboxProbe(checkout, command)
  return state.probe.catch((error: unknown) => {
    state.probe = undefined
    throw error
  })
}

/**
 * The command that probes the plain role sandbox of `platform`: Seatbelt's probe on macOS, else bubblewrap's
 * with the `extra` words its view needs.
 */
export function plainProbeCommand(
  extra: readonly string[] = [],
  platform: HostPlatform = hostPlatform(),
): string {
  if (platform === "macos") {
    return seatbeltProbeCommand()
  }
  return plainSandboxProbeCommand(extra)
}

/** The mechanism that sandboxes role shells on `platform`, as a message names it. */
export function sandboxMechanism(platform: HostPlatform = hostPlatform()): string {
  if (platform === "macos") {
    return "Seatbelt"
  }
  return "bubblewrap"
}

/**
 * Whether this host can sandbox role shells, probed once per process: with bubblewrap on Linux, where some
 * hosts lack it or forbid the user namespaces it needs, and with Seatbelt on macOS, which cannot be applied
 * inside another Seatbelt sandbox. A probe whose outcome is unknown rejects instead (see {@link probeSandbox}).
 */
export function sandboxAvailable(checkout: string): Promise<boolean> {
  return probeSandbox(checkout, SANDBOX_REGISTRY_KEY, plainProbeCommand())
}

export type {
  CheckoutOnlyShellScope,
  ConfinedShellScope,
  Confinement,
  ConfinementMask,
  WritableScope,
} from "./roleConfinementScope.ts"
export { USER_RUNTIME_ROOT }

/**
 * The role's own trees the shell binds writable (roleTreeBinds): its checkout, the shared Git directory when a main
 * working tree's role writes it, and a linked worktree's own Git directory. A linked role's shared directory is
 * bound read-only, so it is not listed.
 */
export function ownWritableTrees(confinement: Confinement): string[] {
  const { checkout, gitDirectory, commonDirectory } = confinement
  return [
    checkout,
    ...[commonDirectory].filter(() => bashWritesSharedGit(confinement)),
    ...[gitDirectory].filter((directory) => directory !== commonDirectory),
  ]
}

/** Process-wide registry key of the memoized sandbox probe. */
export const SANDBOX_REGISTRY_KEY = "role-sandbox"

/** The memoized answer to whether role shells can be sandboxed. */
export interface SandboxProbe {
  probe?: Promise<boolean>
}

/** Resolve the confinement of a role working in `checkout`. */
export async function roleConfinement(checkout: string): Promise<Confinement> {
  const [resolved, gitDirectory, { common, owner }] = await Promise.all([
    realpath(checkout),
    gitOk(checkout, ["rev-parse", "--absolute-git-dir"]).then((output) => realpath(output.trim())),
    commonDirectoryAndOwner(checkout),
  ])
  const [repository, commonDirectory] = await Promise.all([realpath(owner), realpath(common)])
  return { checkout: resolved, repository, gitDirectory, commonDirectory }
}

/**
 * The refusal a file-tool write to `path`, resolved against `cwd`, gets under `confinement`, or undefined when
 * the write may proceed. The shared Git directory is refused wherever it lies, even outside the repository when
 * it is separate; otherwise a path outside the repository or inside the role's checkout is allowed.
 */
export async function confinedWriteRefusal(
  path: string,
  cwd: string,
  confinement: Confinement,
): Promise<string | undefined> {
  const target = await canonicalPath(resolve(cwd, path))
  if (inPathTree(target, confinement.commonDirectory)) {
    return sharedGitRefusal(path, confinement)
  }
  if (inPathTree(target, confinement.checkout) || !inPathTree(target, confinement.repository)) {
    return undefined
  }
  return confinementRefusal(path, confinement)
}

/** The refusal a confined role receives for a write outside its checkout. */
export function confinementRefusal(path: string, confinement: Confinement): string {
  return refusalOf(
    `${path} is outside your checkout ${confinement.checkout}; a factory role writes only inside its own checkout, and the rest of the repository is read-only to it`,
  )
}

/** The refusal a confined role receives for an edit inside the shared Git directory, which only Git writes. */
export function sharedGitRefusal(path: string, confinement: Confinement): string {
  return refusalOf(
    `${path} is inside the shared Git directory ${confinement.commonDirectory}, which edit and write tools never change`,
  )
}
