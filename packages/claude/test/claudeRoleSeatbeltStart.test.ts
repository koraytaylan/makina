import { describe, expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import process from "node:process"
import { HOME_KEY, PATH_KEY } from "@makina/core/externalKeys.ts"
import { implementingArchitectRules } from "@makina/core/factoryRoles.ts"
import { SEATBELT_PROGRAM } from "@makina/core/roleSandboxSeatbelt.ts"
import { runProgram } from "@makina/core/runProgram.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { SEATBELT } from "@makina/core/test/sandboxMechanism.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import {
  SANDBOX_REQUIRED_MESSAGE,
  SEATBELT_REQUIRED_MESSAGE,
  sandboxRequiredMessage,
} from "../src/roleSandboxStart.ts"

const scratch = scratchDirectories("claude-seatbelt-start-")

/** The repository this suite runs from, which the child below reads its modules from and must never write. */
const REPOSITORY_ROOT = resolve(import.meta.dir, "..", "..", "..")

/**
 * An outer sandbox as a host run inside one has: any profile that denies something makes Seatbelt refuse a
 * second. This one denies every write into the repository, so nothing the child runs can leave a file in it.
 */
const OUTER_PROFILE = `(version 1) (allow default) (deny file-write* (subpath ${JSON.stringify(REPOSITORY_ROOT)}))`

/** Bounds on the child that asks the start gate from inside the outer sandbox. */
const CHILD_TIMEOUT_MS = 60_000
const CHILD_OUTPUT_BYTES = 65_536
/** Headroom beyond the child's deadline for the test's own setup, so that deadline is what ends a slow child. */
const TEST_HEADROOM_MS = 10_000

const module = (path: string): string => JSON.stringify(resolve(import.meta.dir, path))

/**
 * The program a child runs inside the outer sandbox: both availability answers, then the start gate's refusal
 * for a plain and for a checkout-only role, as one JSON line.
 */
function gateScript(directory: string): string {
  const rules = JSON.stringify([implementingArchitectRules(), readOnlyArchitectRules()])
  return `(async () => {
  const { sandboxAvailable } = await import(${module("../../core/src/roleConfinement.ts")})
  const { checkoutOnlySandboxAvailable } = await import(${module("../../core/src/roleCheckoutOnly.ts")})
  const { requireRoleSandbox } = await import(${module("../src/roleSandboxStart.ts")})
  const cwd = ${JSON.stringify(directory)}
  const refusals = await Promise.all(${rules}.map((rules) =>
    requireRoleSandbox({ rules, cwd }).then(() => "", (error) => error.message)))
  console.log(JSON.stringify({
    available: [await sandboxAvailable(cwd), await checkoutOnlySandboxAvailable(cwd)],
    refusals,
  }))
})()`
}

test("the start refusal names the mechanism of the platform it is shown on", () => {
  expect(sandboxRequiredMessage("linux")).toBe(SANDBOX_REQUIRED_MESSAGE)
  expect(sandboxRequiredMessage("wsl")).toBe(SANDBOX_REQUIRED_MESSAGE)
  expect(sandboxRequiredMessage("macos")).toBe(SEATBELT_REQUIRED_MESSAGE)
  expect(SEATBELT_REQUIRED_MESSAGE).toContain("start Claude Code outside any sandbox")
  expect(SEATBELT_REQUIRED_MESSAGE).not.toContain("bubblewrap")
})

describe.skipIf(!SEATBELT)("a host that itself runs inside a Seatbelt sandbox", () => {
  test(
    "no role sandbox can be created there, so the start gate refuses a plain role and a checkout-only role alike",
    async () => {
      // The child's home is a directory of this test alone: Bun keeps its transpiler cache under the home.
      const home = await realpath(await scratch())
      const run = await runProgram(
        SEATBELT_PROGRAM,
        ["-p", OUTER_PROFILE, process.execPath, "-e", gateScript(process.cwd())],
        {
          variables: { [PATH_KEY]: "/usr/bin:/bin", [HOME_KEY]: home },
          timeoutMs: CHILD_TIMEOUT_MS,
          maxBytes: CHILD_OUTPUT_BYTES,
        },
      )
      expect(run).toMatchObject({ ended: "exited", code: 0 })
      const stdout = String(Object.entries(run).find(([key]) => key === "stdout")?.[1])
      expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "")).toEqual({
        available: [false, false],
        refusals: [
          `refused: ${SEATBELT_REQUIRED_MESSAGE}`,
          `refused: ${SEATBELT_REQUIRED_MESSAGE}`,
        ],
      })
    },
    CHILD_TIMEOUT_MS + TEST_HEADROOM_MS,
  )
})
