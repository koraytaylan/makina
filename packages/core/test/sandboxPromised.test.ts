/**
 * The confinement suites skip when the platform's sandbox cannot be made, since a suite run inside a role's own
 * sandbox cannot nest one. Continuous integration installs the sandbox on every system it runs, so there a probe that
 * fails is a broken check, never a reason for those suites to skip in silence.
 */
import { describe, expect, test } from "bun:test"
import process from "node:process"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { hostPlatform } from "../src/hostPlatform.ts"
import { sandboxAvailable } from "../src/roleConfinement.ts"

/** The variable continuous integration services, GitHub Actions among them, set in every job. */
const CI_VARIABLE = "CI"
/** The platforms a role's shell is sandboxed on: bubblewrap on Linux and WSL, Seatbelt on macOS. */
const SANDBOXED_PLATFORMS: ReadonlySet<string> = new Set(["linux", "wsl", "macos"])

const underIntegration = (hostEnvironment()[CI_VARIABLE] ?? "") !== ""
const promised = underIntegration && SANDBOXED_PLATFORMS.has(hostPlatform())

describe.skipIf(!promised)("under continuous integration", () => {
  test("the platform's sandbox is made, so the confinement suites never skip there", async () => {
    expect(await sandboxAvailable(process.cwd())).toBe(true)
  })
})
