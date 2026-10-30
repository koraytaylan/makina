import { expect, test } from "bun:test"
import { LOOPBACK_HOST } from "../src/claude/bridgeProtocol.ts"
import type { RoleSpec } from "../src/claude/roleContract.ts"
import { MAX_RULE_TEXT_LENGTH, MAX_RULES_FILE_BYTES } from "../src/claude/roleRules.ts"
import { PLUGIN_CODE_ROOT, roleFlags } from "../src/claude/roleSettings.ts"
import { TOKEN } from "./claudeRoleHarness.ts"

function spec(rules: RoleSpec["rules"]): RoleSpec {
  return {
    sessionId: "6f1f4c4e-1f0c-4e5d-9a52-3f9c2b1d7a10",
    title: "developer",
    cwd: "/checkout",
    pin: { model: "haiku", effort: "low" },
    env: {},
    stateDir: "/state/developer",
    confinement: undefined,
    bridge: { url: `http://${LOOPBACK_HOST}:4100/mcp`, token: TOKEN },
    maskPaths: [],
    rules,
  }
}

test("roleFlags refuses a rule set whose rules file the hook could not read, and accepts one under the bound", () => {
  const rule = {
    action: "read",
    resource: "r".repeat(MAX_RULE_TEXT_LENGTH),
    effect: "allow" as const,
  }
  expect(() => roleFlags(spec(Array.from({ length: 100 }, () => rule)))).toThrow(
    `refused: role developer rules exceed ${MAX_RULES_FILE_BYTES} bytes once serialized`,
  )
  const { rulesFile } = roleFlags(spec(Array.from({ length: 50 }, () => rule)))
  expect(Buffer.byteLength(JSON.stringify(rulesFile), "utf8")).toBeLessThanOrEqual(
    MAX_RULES_FILE_BYTES,
  )
})

test("roleFlags refuses a spawn cwd that is the plugin's code root or inside it, confined or not, so the hook stays out of every role's reach", () => {
  const confined = (checkout: string): RoleSpec => ({
    ...spec([]),
    cwd: checkout,
    confinement: { checkout, repository: checkout, gitDirectory: `${checkout}/.git` },
  })
  for (const checkout of [PLUGIN_CODE_ROOT, `${PLUGIN_CODE_ROOT}/src/claude`]) {
    expect(() => roleFlags(confined(checkout))).toThrow(
      `refused: role developer checkout ${checkout} is inside the plugin's own code`,
    )
    expect(() => roleFlags({ ...spec([]), cwd: checkout, confinement: undefined })).toThrow(
      `refused: role developer checkout ${checkout} is inside the plugin's own code`,
    )
  }
  expect(() => roleFlags(confined("/work/elsewhere"))).not.toThrow()
})
