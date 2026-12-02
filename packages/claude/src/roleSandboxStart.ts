/**
 * The start gate of a Claude Code factory role: a role starts only when the platform's sandbox, the real program
 * (bubblewrap on Linux, Seatbelt on macOS), can create the sandbox its shell will run in. The probe runs fresh at
 * every start, so a host that lost its sandbox since the last start refuses the role instead of trusting an earlier
 * answer. A checkout-only role is probed for its checkout-only view, which is the stronger one; every other role
 * for the plain view.
 */

import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import { type HostPlatform, hostPlatform } from "@makina/core/hostPlatform.ts"
import { checkoutOnlyProbeCommand, confinesToCheckout } from "@makina/core/roleCheckoutOnly.ts"
import {
  plainProbeCommand,
  runSandboxProbe,
  sandboxMechanism,
} from "@makina/core/roleConfinement.ts"
import { CLEAR_ENVIRONMENT_WORD } from "@makina/core/roleShellEnvironment.ts"
import type { RoleSpec } from "./roleContract.ts"
import { recordRunEvent } from "./runEvents.ts"

/** The refusal a role gets when this host cannot create the sandbox its shell runs in. Plain text, no markup. */
const SANDBOX_REQUIRED_MESSAGE =
  "bubblewrap cannot create the sandbox a factory role runs its shell in, so the role does not start; install bubblewrap 0.5 or later and allow unprivileged user namespaces"

/**
 * The refusal on macOS, where Seatbelt needs no installation: it fails when the host itself runs inside a Seatbelt
 * sandbox, since one cannot be applied inside another.
 */
const SEATBELT_REQUIRED_MESSAGE =
  "Seatbelt cannot create the sandbox a factory role runs its shell in, so the role does not start; a macOS sandbox cannot be created inside another one, so start Claude Code outside any sandbox and check that /usr/bin/sandbox-exec runs"

/** The refusal a role gets on `platform` when its sandbox cannot be created, naming that platform's mechanism. */
function sandboxRequiredMessage(platform: HostPlatform = hostPlatform()): string {
  if (platform === "macos") {
    return SEATBELT_REQUIRED_MESSAGE
  }
  return SANDBOX_REQUIRED_MESSAGE
}

/**
 * The probe a role's start runs: its checkout-only view when its rules confine it to its checkout, else the plain
 * view, each with the word that clears the environment, since every Claude Code role shell runs with its own. On
 * macOS both are Seatbelt's one probe, whose profile holds every kind of rule a role's shell runs under.
 */
function probeCommandOf(spec: Pick<RoleSpec, "rules">): string {
  if (confinesToCheckout(spec.rules)) {
    return checkoutOnlyProbeCommand([CLEAR_ENVIRONMENT_WORD])
  }
  return plainProbeCommand([CLEAR_ENVIRONMENT_WORD])
}

/**
 * Refuses the start of `spec` unless the platform's sandbox creates the view its shell needs in the role's checkout. The
 * check runs before the role writes any state or spawns any process; a probe whose outcome is unknown refuses
 * the start too, since an unknown answer is not a sandbox.
 */
async function requireRoleSandbox(spec: Pick<RoleSpec, "rules" | "cwd">): Promise<void> {
  recordRunEvent(`Checking the ${sandboxMechanism()} sandbox before starting a role.`)
  const required = sandboxRequiredMessage()
  const command = probeCommandOf(spec)
  let available: boolean
  try {
    available = await runSandboxProbe(spec.cwd, command)
  } catch (error) {
    throw new Error(
      asRefusal(`${required}; its sandbox support could not be checked: ${errorMessage(error)}`),
      { cause: error },
    )
  }
  if (!available) {
    throw new Error(asRefusal(required))
  }
}

export {
  requireRoleSandbox,
  SANDBOX_REQUIRED_MESSAGE,
  SEATBELT_REQUIRED_MESSAGE,
  sandboxRequiredMessage,
}
