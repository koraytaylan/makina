import { afterEach, expect, test } from "bun:test"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY } from "@makina/core/roleCheckoutOnly.ts"
import {
  SANDBOX_REGISTRY_KEY,
  type SandboxProbe,
  sandboxMechanism,
} from "@makina/core/roleConfinement.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import { ask, fixture, removeRoleHookFixtures } from "./claudeRoleHarness.ts"

afterEach(removeRoleHookFixtures)

test("a checkout-only role whose checkout-only sandbox cannot be created is refused Bash, and never falls back to the plain sandbox", async () => {
  const f = await fixture(readOnlyArchitectRules())
  const checkoutOnly = reloadSafeRegistry<SandboxProbe>(
    CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY,
    () => ({}),
  )
  const plain = reloadSafeRegistry<SandboxProbe>(SANDBOX_REGISTRY_KEY, () => ({}))
  const [savedCheckoutOnly, savedPlain] = [checkoutOnly.probe, plain.probe]
  checkoutOnly.probe = Promise.resolve(false)
  plain.probe = Promise.resolve(true)
  try {
    const verdict = await ask(f, "Bash", { command: "make check", description: "check" })
    expect(verdict.decision).toBe("deny")
    // The refusal names the mechanism of the platform it is shown on: bubblewrap on Linux, Seatbelt on macOS.
    expect(String(verdict.reason)).toContain(`${sandboxMechanism()} cannot create the sandbox`)
    expect(verdict.input).toBeUndefined()
  } finally {
    checkoutOnly.probe = savedCheckoutOnly
    plain.probe = savedPlain
  }
})
