import { afterEach, expect, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { PermissionRule } from "@makina/core/types.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import {
  ask,
  FILE_PATH,
  type Fixture,
  fixture,
  removeRoleHookFixtures,
  scratch,
} from "./claudeRoleHarness.ts"
import { ALLOW_ALL } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** A read-only reviewer confined to its checkout, as integration reviewers are. */
const CHECKOUT_ONLY_REVIEWER: PermissionRule[] = readOnlyArchitectRules()

/** The narrow no-break space macOS writes before AM or PM in a screenshot's name on some systems. */
const NARROW_SPACE_CODE_POINT = 0x20_2f
const NARROW_SPACE = String.fromCodePoint(NARROW_SPACE_CODE_POINT)
/** The two spaces a screenshot's name may hold before AM or PM: the one a call names, then the one a link is named with. */
const SCREENSHOT_SPACES: readonly [string, string, string][] = [
  ["a plain space", " ", NARROW_SPACE],
  ["a narrow no-break space", NARROW_SPACE, " "],
]

/** A screenshot's name with `space` before its AM. */
function screenshot(space: string): string {
  return `Shot 2026-01-01 at 1.00.00${space}AM.png`
}

/** Why a checkout-only role is refused `path`, which leads out of the fixture's checkout. */
function outsideCheckout(f: Fixture, path: string): string {
  return `refused: ${path} is outside your checkout ${f.confinement.checkout}; this role reads, searches and writes only its own checkout, so work from your packet and the files in it`
}

test.each(SCREENSHOT_SPACES)(
  "a Read of a screenshot named with %s is refused where the name with the other space leads out of the checkout, since Read opens that name when the first is missing",
  async (_title, named, linked) => {
    const f = await fixture(CHECKOUT_ONLY_REVIEWER)
    expect(await ask(f, "Read", { [FILE_PATH]: screenshot(named) })).toEqual({
      decision: "allow",
      reason: undefined,
      input: { [FILE_PATH]: join(f.checkout, screenshot(named)) },
    })
    const outside = join(await scratch(), "kept.png")
    await writeFile(outside, "")
    await symlink(outside, join(f.checkout, screenshot(linked)))
    expect(await ask(f, "Read", { [FILE_PATH]: screenshot(named) })).toEqual({
      decision: "deny",
      reason: outsideCheckout(f, screenshot(named)),
      input: undefined,
    })
  },
)

test("a Read of a screenshot inside a directory named like one is refused where the directory's name with the other space leads out, since Read swaps the first such name of the path", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  const outside = join(await scratch(), "deep")
  await mkdir(outside)
  await symlink(outside, join(f.checkout, screenshot(NARROW_SPACE)))
  const named = join(screenshot(" "), screenshot(" "))
  expect((await ask(f, "Read", { [FILE_PATH]: named })).reason).toBe(outsideCheckout(f, named))
})

test("an edit of a screenshot's name is held to that name, since only Read opens the name with the other space", async () => {
  const f = await fixture(ALLOW_ALL)
  const outside = join(await scratch(), "kept.png")
  await writeFile(outside, "")
  await symlink(outside, join(f.checkout, screenshot(NARROW_SPACE)))
  expect((await ask(f, "Write", { [FILE_PATH]: screenshot(" "), content: "x" })).input).toEqual({
    [FILE_PATH]: join(f.checkout, screenshot(" ")),
    content: "x",
  })
})
