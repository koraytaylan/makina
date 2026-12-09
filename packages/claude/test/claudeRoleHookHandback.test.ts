import { afterEach, expect, test } from "bun:test"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { ROLE_RULES_DIGEST_VARIABLE, ROLE_RULES_VARIABLE } from "../src/roleEnv.ts"
import { environmentSeal, hookResponse } from "../src/roleHook.ts"
import { HOOK_ABSTAINS } from "../src/roleSettings.ts"
import { HANDBACK_TOOL } from "../src/roleWire.ts"
import {
  fixture,
  removeRoleHookFixtures,
  stdin,
  TOOL_NAME,
  verdictOf,
} from "./claudeRoleHarness.ts"
import { runHookProgram } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** A role process's own seal over the fixture's rules. */
const sealOf = ({ rulesPath, digest }: { rulesPath: string; digest: string }) => ({
  path: rulesPath,
  digest,
})

test("the hand-back tool gets no answer at all, so only the host's classifier judges it", async () => {
  const f = await fixture(implementingArchitectRules())
  expect(
    await hookResponse(stdin(HANDBACK_TOOL, { text: "done" }, f.checkout), sealOf(f)),
  ).toBeUndefined()
})

test("the hand-back abstains before any rules are read, so a role with broken rules still hands back", async () => {
  const f = await fixture(implementingArchitectRules())
  expect(
    await hookResponse(stdin(HANDBACK_TOOL, {}, f.checkout), {
      path: undefined,
      digest: undefined,
    }),
  ).toBeUndefined()
})

test("only the exact hand-back name abstains: any near spelling is an unknown tool, refused", async () => {
  const f = await fixture(implementingArchitectRules())
  const near = [`${HANDBACK_TOOL}s`, HANDBACK_TOOL.toLowerCase(), `mcp__x__${HANDBACK_TOOL}`]
  const verdicts = await Promise.all(
    near.map(async (tool) => verdictOf(await hookResponse(stdin(tool, {}, f.checkout), sealOf(f)))),
  )
  verdicts.forEach((verdict, index) => {
    expect(verdict).toMatchObject({
      decision: "deny",
      reason: `refused: ${near[index]} is not a tool of this role`,
    })
  })
})

test("the hook program says nothing and exits 0 for the hand-back, and writes every other answer as JSON", async () => {
  const f = await fixture(implementingArchitectRules())
  const handback = await runHookProgram(stdin(HANDBACK_TOOL, { text: "done" }, f.checkout))
  expect(handback).toEqual({ code: 0, stdout: HOOK_ABSTAINS })
  const denied = await runHookProgram(JSON.stringify({ [TOOL_NAME]: "Read" }))
  expect(denied.code).toBe(0)
  expect(verdictOf(JSON.parse(denied.stdout)).decision).toBe("deny")
})

test("the seal of a role process is read from the environment the hook is given, and an environment that names none gives none", () => {
  const sealed = {
    [ROLE_RULES_VARIABLE]: "/state/role/rules.json",
    [ROLE_RULES_DIGEST_VARIABLE]: "digest",
  }
  expect(environmentSeal(sealed)).toEqual({ path: "/state/role/rules.json", digest: "digest" })
  expect(environmentSeal({})).toEqual({ path: undefined, digest: undefined })
})
