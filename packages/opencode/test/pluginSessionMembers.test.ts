import { afterEach, expect, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { join } from "node:path"
import { SESSION_ID_FIELD, TMPDIR_KEY } from "@makina/core/externalKeys.ts"
import { roleEnvironmentMembers } from "../src/pluginSessionMembers.ts"
import type { EnvironmentRegistry } from "../src/pluginSessionRegistry.ts"
import { roleCheckout } from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

test.each([
  ["a checkout-only", true],
  ["a write-confined", false],
])(
  "%s role's shell scope comes from the host environment the adapter reads, under the role's own variables",
  async (_kind, checkoutOnly) => {
    const checkout = await roleCheckout(cleanups)
    const registry: EnvironmentRegistry = {
      sessions: new Map(),
      execution: new AsyncLocalStorage(),
      prompts: new Map(),
      holds: new Map(),
    }
    const hostScratch = join(checkout, "host-scratch")
    const roleScratch = join(checkout, "role-scratch")
    const members = roleEnvironmentMembers(registry, Symbol("owner"), { [TMPDIR_KEY]: hostScratch })
    await members.environment({
      [SESSION_ID_FIELD]: "inherits",
      variables: {},
      checkout,
      checkoutOnly,
    })
    await members.environment({
      [SESSION_ID_FIELD]: "overrides",
      variables: { [TMPDIR_KEY]: roleScratch },
      checkout,
      checkoutOnly,
    })
    const scratchOf = (sessionId: string) => {
      const role = registry.sessions.get(sessionId)
      return (role?.checkoutOnly ?? role?.writable)?.scratch
    }
    expect(scratchOf("inherits")).toBe(hostScratch)
    expect(scratchOf("overrides")).toBe(roleScratch)
  },
)
