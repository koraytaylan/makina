/**
 * The start gate of a Claude Code factory role: a role starts only when bubblewrap, the real binary, can create
 * the sandbox its shell will run in. The probe runs fresh at every start, so a host that lost bubblewrap since
 * the last start refuses the role instead of trusting an earlier answer. A checkout-only role is probed for its
 * checkout-only view, which is the stronger one; every other role for the plain view.
 */

import { asRefusal, errorMessage } from "@makina/core/errorMessage.ts"
import {
  checkoutOnlySandboxProbeCommand,
  confinesToCheckout,
} from "@makina/core/roleCheckoutOnly.ts"
import { plainSandboxProbeCommand, runSandboxProbe } from "@makina/core/roleConfinement.ts"
import { CLEAR_ENVIRONMENT_WORD } from "@makina/core/roleShellEnvironment.ts"
import type { RoleSpec } from "./roleContract.ts"
import { recordRunEvent } from "./runEvents.ts"

/** The refusal a role gets when this host cannot create the sandbox its shell runs in. Plain text, no markup. */
const SANDBOX_REQUIRED_MESSAGE =
  "bubblewrap cannot create the sandbox a factory role runs its shell in, so the role does not start; install bubblewrap 0.5 or later and allow unprivileged user namespaces"

/**
 * The probe a role's start runs: its checkout-only view when its rules confine it to its checkout, else the plain
 * view, each with the word that clears the environment, since every Claude Code role shell runs with its own.
 */
function probeCommandOf(spec: Pick<RoleSpec, "rules">): string {
  if (confinesToCheckout(spec.rules)) {
    return checkoutOnlySandboxProbeCommand([CLEAR_ENVIRONMENT_WORD])
  }
  return plainSandboxProbeCommand([CLEAR_ENVIRONMENT_WORD])
}

/**
 * Refuses the start of `spec` unless bubblewrap creates the sandbox its shell needs in the role's checkout. The
 * check runs before the role writes any state or spawns any process; a probe whose outcome is unknown refuses
 * the start too, since an unknown answer is not a sandbox.
 */
async function requireRoleSandbox(spec: Pick<RoleSpec, "rules" | "cwd">): Promise<void> {
  recordRunEvent("Checking the bubblewrap sandbox before starting a role.")
  const command = probeCommandOf(spec)
  let available: boolean
  try {
    available = await runSandboxProbe(spec.cwd, command)
  } catch (error) {
    throw new Error(
      asRefusal(
        `${SANDBOX_REQUIRED_MESSAGE}; its sandbox support could not be checked: ${errorMessage(error)}`,
      ),
      { cause: error },
    )
  }
  if (!available) {
    throw new Error(asRefusal(SANDBOX_REQUIRED_MESSAGE))
  }
}

export { requireRoleSandbox, SANDBOX_REQUIRED_MESSAGE }
