import { beforeEach, expect, test } from "bun:test"
import { applyRoleRequest } from "../src/claude/modRoles.ts"
import type { ModHookContext } from "../src/claude/modTypes.js"
import { LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"
import { AGENT, clearRoleMemory, ROLE_TYPE, roleHarness } from "./claudeModRolesHarness.ts"

beforeEach(clearRoleMemory)

test("the refused tool calls of an agent's transcript are counted, and a denied read fails", async () => {
  const { host, $ } = roleHarness()
  const request = { kind: "role.refusals" as const, agentId: AGENT }
  expect(await applyRoleRequest($, request, LIVE_SIGNAL)).toEqual({
    outcome: "failed",
    reason: `no agent ${AGENT}`,
  })
  host.agents.push({
    id: AGENT,
    type: ROLE_TYPE,
    status: "completed",
    description: "role",
    prompt: "go",
    messages: [
      {
        role: "assistant",
        text: "",
        toolUses: [
          { tool: "Read", input: {}, isError: true },
          { tool: "Read", input: {} },
        ],
      },
    ],
  })
  expect(await applyRoleRequest($, request, LIVE_SIGNAL)).toEqual({ outcome: "refusals", count: 1 })
})

test("the host's release is named, and null for a build that states none", async () => {
  const { $ } = roleHarness()
  const request = { kind: "role.host" as const }
  const release = (base?: string) =>
    applyRoleRequest(
      {
        ...$,
        session: { ...$.session, version: () => Promise.resolve({ base }) },
      } as ModHookContext,
      request,
      LIVE_SIGNAL,
    )
  expect(await release("2.1.319")).toEqual({ outcome: "host", release: "2.1.319" })
  expect(await release("2.1.325")).toEqual({ outcome: "host", release: "2.1.325" })
  expect(await release()).toEqual({ outcome: "host", release: null })
})
