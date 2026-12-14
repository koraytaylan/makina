import { expect, test } from "bun:test"
import { readdirSync, realpathSync, symlinkSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { applyFactoryConfig, parseFactoryConfig } from "@makina/core/config.ts"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { PLUGIN_CODE_ROOT } from "@makina/core/roleCheckoutOnly.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { LOOPBACK_HOST } from "../src/bridgeProtocol.ts"
import type { RoleSpec } from "../src/roleContract.ts"
import { MAX_RULE_TEXT_LENGTH, MAX_RULES_FILE_BYTES, parseRoleRulesFile } from "../src/roleRules.ts"
import { canonicalRolePath, roleFlags } from "../src/roleSettings.ts"
import { TOKEN } from "./claudeRoleHarness.ts"

const scratch = scratchDirectories("claude-role-flags-")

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
    confinement: {
      checkout,
      repository: checkout,
      gitDirectory: `${checkout}/.git`,
      commonDirectory: `${checkout}/.git`,
    },
  })
  for (const checkout of [PLUGIN_CODE_ROOT, `${PLUGIN_CODE_ROOT}/packages/claude/src`]) {
    expect(() => roleFlags(confined(checkout))).toThrow(
      `refused: role developer checkout ${checkout} is inside the plugin's own code`,
    )
    expect(() => roleFlags({ ...spec([]), cwd: checkout, confinement: undefined })).toThrow(
      `refused: role developer checkout ${checkout} is inside the plugin's own code`,
    )
  }
  expect(() => roleFlags(confined("/work/elsewhere"))).not.toThrow()
})

test("roleFlags refuses a spawn cwd that is a symlink into the plugin's code, and mutates nothing", async () => {
  const root = await scratch()
  const link = join(root, "checkout-link")
  symlinkSync(join(PLUGIN_CODE_ROOT, "packages", "claude", "src"), link)
  const linked: RoleSpec = { ...spec([]), cwd: link, confinement: undefined }
  const before = structuredClone(linked)
  expect(() => roleFlags(linked)).toThrow(
    `refused: role developer checkout ${link} is inside the plugin's own code`,
  )
  expect(linked).toEqual(before)
  expect(readdirSync(root)).toEqual(["checkout-link"])
})

test("roleFlags refuses a spawn cwd it cannot resolve, failing closed with the cause and writing nothing", async () => {
  const root = await scratch()
  const unresolvable = `${root}/bad\0cwd`
  expect(() => roleFlags({ ...spec([]), cwd: unresolvable, confinement: undefined })).toThrow(
    `refused: role developer checkout ${unresolvable} could not be resolved: `,
  )
  expect(readdirSync(root)).toEqual([])
})

test("roleFlags names a protected state path reached through a symbolic link by its real location", async () => {
  const root = await scratch()
  const state = join(root, "state")
  await mkdir(state)
  const link = join(root, "state-link")
  symlinkSync(state, link)
  const { rulesFile } = roleFlags({ ...spec([]), maskPaths: [link], confinement: undefined })
  expect(rulesFile.protectedPaths).toEqual([realpathSync(state), realpathSync(PLUGIN_CODE_ROOT)])
})

test("roleFlags refuses a spawn cwd that is a dangling symlink into the plugin's code, and mutates nothing", async () => {
  const root = await scratch()
  const dangling = join(root, "dangling-link")
  const target = join(PLUGIN_CODE_ROOT, "packages", "claude", "src", "does-not-exist")
  symlinkSync(target, dangling)
  const linked: RoleSpec = { ...spec([]), cwd: dangling, confinement: undefined }
  const before = structuredClone(linked)
  expect(() => roleFlags(linked)).toThrow(
    `refused: role developer checkout ${dangling} is inside the plugin's own code`,
  )
  expect(linked).toEqual(before)
  expect(readdirSync(root)).toEqual(["dangling-link"])
  expect(readdirSync(join(PLUGIN_CODE_ROOT, "packages", "claude", "src"))).not.toContain(
    "does-not-exist",
  )
})

test("roleFlags refuses a protected path it cannot resolve, failing closed with the cause and writing nothing", async () => {
  const root = await scratch()
  const unresolvable = `${root}/bad\0mask`
  expect(() =>
    roleFlags({ ...spec([]), maskPaths: [unresolvable], confinement: undefined }),
  ).toThrow(`refused: role developer protected path ${unresolvable} could not be resolved: `)
  expect(readdirSync(root)).toEqual([])
})

test("a plugin code root that cannot be resolved is refused by name, never as a raw errno, and nothing is written", async () => {
  const root = await scratch()
  const unresolvable = `${root}/plugin\0code`
  const before = readdirSync(root)
  expect(() => canonicalRolePath(spec([]), "plugin code root", unresolvable)).toThrow(
    `refused: role developer plugin code root ${unresolvable} could not be resolved: `,
  )
  expect(readdirSync(root)).toEqual(before)
})

test("the plugin code root resolves to its real path, and a valid spec still yields flags", () => {
  expect(canonicalRolePath(spec([]), "plugin code root", PLUGIN_CODE_ROOT)).toBe(
    realpathSync(PLUGIN_CODE_ROOT),
  )
  expect(() => roleFlags(spec([]))).not.toThrow()
})

test("role settings name no plugin folders, so neither the user's folders nor makina's own snapshot load into a role", () => {
  const { settings } = roleFlags(spec([]))
  expect((settings as { env?: Record<string, string> }).env).toEqual({
    [CLAUDE_CODE_PLUGIN_DIRS_KEY]: "",
  })
})

test("the rules file seals a shell environment without the variables the settings name for a service", async () => {
  const secret = "MAKINA_ROLE_FLAGS_TEST_JIRA_TOKEN"
  const email = "MAKINA_ROLE_FLAGS_TEST_JIRA_EMAIL"
  const unrelated = "MAKINA_ROLE_FLAGS_TEST_UNRELATED"
  applyFactoryConfig(
    parseFactoryConfig(
      `[jira]\nsite = "https://jira.example.test"\nemail_env = "${email}"\ntoken_env = "${secret}"\n`,
    ),
  )
  const { environment } = await withEnv(
    { [secret]: "test-token", [email]: "someone@example.test", [unrelated]: "kept" },
    () => Promise.resolve(parseRoleRulesFile(roleFlags(spec([])).rulesFile)),
  )
  expect(Object.keys(environment)).not.toContain(secret)
  expect(Object.keys(environment)).not.toContain(email)
  expect(environment[unrelated]).toBe("kept")
})
