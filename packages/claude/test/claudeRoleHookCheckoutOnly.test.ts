import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { shellQuote } from "@makina/core/execution.ts"
import { CHECKOUT_ONLY_RULE, checkoutOnlyVariables } from "@makina/core/roleCheckoutOnly.ts"
import { BWRAP_PREFIX, PROCESS_NAMESPACE_WORDS } from "@makina/core/roleSandboxBubblewrap.ts"
import { SEATBELT_PROGRAM } from "@makina/core/roleSandboxSeatbelt.ts"
import { bySandbox } from "@makina/core/test/sandboxMechanism.ts"
import type { PermissionRule } from "@makina/core/types.ts"
import { readOnlyArchitectRules } from "@makina/core/verification.ts"
import {
  ask,
  FILE_PATH,
  fixture,
  NEW_STRING,
  OLD_STRING,
  removeRoleHookFixtures,
} from "./claudeRoleHarness.ts"
import { withRoleVariables } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** A read-only reviewer confined to its checkout, as integration reviewers are. */
const CHECKOUT_ONLY_REVIEWER: PermissionRule[] = readOnlyArchitectRules()

test("a checkout-only role's file tools reach nothing outside its checkout, the main working tree included", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  const outside = join(f.root, "README.md")
  const refused = await ask(f, "Read", { [FILE_PATH]: outside })
  expect(refused.reason).toBe(
    `refused: ${outside} is outside your checkout ${f.confinement.checkout}; this role reads, searches and writes only its own checkout, so work from your packet and the files in it`,
  )
  expect((await ask(f, "Grep", { pattern: "x", path: "/etc" })).decision).toBe("deny")
  expect((await ask(f, "Glob", { pattern: "../**" })).decision).toBe("deny")
  expect((await ask(f, "Read", { [FILE_PATH]: "README.md" })).decision).toBe("allow")
  // Without the rule the same reviewer still reads the main working tree.
  const open = await fixture(readOnlyArchitectRules().filter((rule) => rule !== CHECKOUT_ONLY_RULE))
  expect((await ask(open, "Read", { [FILE_PATH]: join(open.root, "README.md") })).decision).toBe(
    "allow",
  )
})

test("a checkout-only role's Bash hides the home and private roots, then binds back only its own trees", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  const verdict = await ask(f, "Bash", { command: "git status" })
  expect(verdict.decision).toBe("allow")
  const command = String(verdict.input?.command)
  const namespace = PROCESS_NAMESPACE_WORDS.map(shellQuote).join(" ")
  const { checkout, repository } = f.confinement
  expect(
    command.startsWith(bySandbox(`${BWRAP_PREFIX} ${namespace} `, `${SEATBELT_PROGRAM} -p `)),
  ).toBe(true)
  expect(command).toContain(bySandbox(`'--tmpfs' '/home'`, `(subpath "/Users")`))
  expect(command).toContain(
    bySandbox(
      `'--bind' '${checkout}' '${checkout}'`,
      `(allow file-write* (subpath "${checkout}"))`,
    ),
  )
  // The repository is never shown again: no read-only bind under bubblewrap, no read rule under Seatbelt.
  expect(command).not.toContain(
    bySandbox(
      `'--ro-bind' '${repository}'`,
      `(allow file-read* process-exec* (subpath "${repository}")`,
    ),
  )
})

test("a checkout-only role reads a tree its role variables name readable, and edits none of it", async () => {
  const base = await fixture(CHECKOUT_ONLY_REVIEWER)
  const blocked = join(base.root, "README.md")
  expect((await ask(base, "Read", { [FILE_PATH]: blocked })).decision).toBe("deny")
  const variables = checkoutOnlyVariables({ readable: [base.root] })
  const f = await withRoleVariables(base, CHECKOUT_ONLY_REVIEWER, variables)
  expect((await ask(f, "Read", { [FILE_PATH]: blocked })).decision).toBe("allow")
  const edit = await ask(f, "Edit", {
    [FILE_PATH]: blocked,
    [OLD_STRING]: "a",
    [NEW_STRING]: "b",
  })
  expect(edit.decision).toBe("deny")
})

test("a checkout-only role with no confinement refuses every file read and search, since it reaches no checkout", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER, false)
  const outside = join(f.root, "README.md")
  const refused = await ask(f, "Read", { [FILE_PATH]: outside })
  expect(refused.decision).toBe("deny")
  expect(String(refused.reason)).toContain(`${outside} is outside your checkout`)
  expect((await ask(f, "Grep", { pattern: "x", path: "/etc" })).decision).toBe("deny")
  expect((await ask(f, "Glob", { pattern: "../**" })).decision).toBe("deny")
  expect((await ask(f, "Read", { [FILE_PATH]: "README.md" })).decision).toBe("deny")
})
