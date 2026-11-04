import { afterEach, expect, test } from "bun:test"
import { reloadSafeRegistry } from "../src/hostRegistry.ts"
import { CHECKOUT_ONLY_SANDBOX_REGISTRY_KEY } from "../src/roleCheckoutOnly.ts"
import { SANDBOX_REGISTRY_KEY, type SandboxProbe } from "../src/roleConfinement.ts"
import { readOnlyArchitectRules } from "../src/verification.ts"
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
    expect(String(verdict.reason)).toContain("bubblewrap cannot create the sandbox")
    expect(verdict.input).toBeUndefined()
  } finally {
    checkoutOnly.probe = savedCheckoutOnly
    plain.probe = savedPlain
  }
})
