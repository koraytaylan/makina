import { afterEach, expect, test } from "bun:test"
import { mkdir, symlink } from "node:fs/promises"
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
  DEVELOPER_RULES,
  FILE_PATH,
  type Fixture,
  fixture,
  NEW_STRING,
  OLD_STRING,
  removeRoleHookFixtures,
  scratch,
} from "./claudeRoleHarness.ts"
import { withRoleVariables } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** A read-only reviewer confined to its checkout, as integration reviewers are. */
const CHECKOUT_ONLY_REVIEWER: PermissionRule[] = readOnlyArchitectRules()
const NOTEBOOK_PATH = "notebook_path"
const NEW_SOURCE = "new_source"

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

/** Why a path the hook cannot hold to one reading is refused, after the words that name the path and its defect. */
const UNPINNED_PATH =
  "so a tool could read it as another path than the one judged; name it by its exact path, starting with ./ or /"
/** The same for a Glob pattern. */
const UNPINNED_PATTERN =
  "so a tool could read it as another pattern than the one judged; name the searched directory in path and the pattern relative to it"

/** Each call that names a path or pattern a file tool could read as another than the hook judges, and its refusal. */
const UNPINNED_CALLS: readonly [string, Record<string, unknown>, string][] = [
  ["Grep", { pattern: ".", path: "~" }, `Grep path "~" starts with ~, ${UNPINNED_PATH}`],
  [
    "Grep",
    { pattern: ".", path: "~/.local/state/makina/claude-roles" },
    `Grep path "~/.local/state/makina/claude-roles" starts with ~, ${UNPINNED_PATH}`,
  ],
  [
    "Grep",
    { pattern: ".", path: " /etc" },
    `Grep path " /etc" starts or ends with white space, ${UNPINNED_PATH}`,
  ],
  [
    "Glob",
    { pattern: "**/credential", path: "~/.local/state/makina" },
    `Glob path "~/.local/state/makina" starts with ~, ${UNPINNED_PATH}`,
  ],
  ["Glob", { pattern: "~/.ssh/*" }, `Glob pattern "~/.ssh/*" starts with ~, ${UNPINNED_PATTERN}`],
  [
    "Read",
    { [FILE_PATH]: "~/.ssh/config" },
    `Read path "~/.ssh/config" starts with ~, ${UNPINNED_PATH}`,
  ],
  [
    "Read",
    { [FILE_PATH]: " /etc/hosts" },
    `Read path " /etc/hosts" starts or ends with white space, ${UNPINNED_PATH}`,
  ],
  [
    "Read",
    { [FILE_PATH]: "README.md\n" },
    `Read path "README.md\\n" starts or ends with white space, ${UNPINNED_PATH}`,
  ],
  [
    "Read",
    { [FILE_PATH]: "README.md\0/etc/hosts" },
    `Read path "README.md\\u0000/etc/hosts" holds a NUL byte, ${UNPINNED_PATH}`,
  ],
  // A name whose absolute form ends with white space is another file once a tool drops that space.
  [
    "Read",
    { [FILE_PATH]: "notes /." },
    `Read path "notes /." ends with white space once its . and .. segments are taken, ${UNPINNED_PATH}`,
  ],
  [
    "Grep",
    { pattern: ".", path: "notes /" },
    `Grep path "notes /" ends with white space once its . and .. segments are taken, ${UNPINNED_PATH}`,
  ],
  [
    "Glob",
    { pattern: "notes /./*.md" },
    `Glob pattern "notes /./*.md" has the static directory "notes /.", which ends with white space once its . and .. segments are taken, ${UNPINNED_PATTERN}`,
  ],
  [
    "Glob",
    { pattern: "notes /*.md" },
    `Glob pattern "notes /*.md" has the static directory "notes ", which starts or ends with white space, ${UNPINNED_PATTERN}`,
  ],
]

test("a path or pattern a file tool could read as another than the one judged is refused by name: a home shorthand, white space around it or at the end of its absolute form, a NUL", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  const verdicts = await Promise.all(UNPINNED_CALLS.map(([tool, input]) => ask(f, tool, input)))
  expect(verdicts).toEqual(
    UNPINNED_CALLS.map(([, , reason]) => ({
      decision: "deny",
      reason: `refused: ${reason}`,
      input: undefined,
    })),
  )
})

test("an allowed file call runs on the absolute paths that were judged, a search that names none on its working directory, with every other field kept", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  const readme = join(f.checkout, "README.md")
  expect(await ask(f, "Read", { [FILE_PATH]: "README.md", limit: 1 })).toEqual({
    decision: "allow",
    reason: undefined,
    input: { [FILE_PATH]: readme, limit: 1 },
  })
  expect((await ask(f, "Read", { [FILE_PATH]: readme })).input).toEqual({ [FILE_PATH]: readme })
  expect((await ask(f, "Grep", { pattern: "x" })).input).toEqual({ pattern: "x", path: f.checkout })
  expect((await ask(f, "Glob", { pattern: "src/*.ts", path: "." })).input).toEqual({
    pattern: "src/*.ts",
    path: f.checkout,
  })
  const writer = await fixture(DEVELOPER_RULES)
  const touched = join(writer.checkout, "src", "a.ts")
  expect((await ask(writer, "Write", { [FILE_PATH]: "src/a.ts", content: "x" })).input).toEqual({
    [FILE_PATH]: touched,
    content: "x",
  })
  expect(
    (await ask(writer, "NotebookEdit", { [NOTEBOOK_PATH]: "src/a.ts", [NEW_SOURCE]: "x" })).input,
  ).toEqual({ [NOTEBOOK_PATH]: touched, [NEW_SOURCE]: "x" })
})

test("a search that names a file but no root searches its working directory, so that directory is judged and held too", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  const readme = join(f.checkout, "README.md")
  expect((await ask(f, "Grep", { pattern: "x", [FILE_PATH]: "README.md" })).input).toEqual({
    pattern: "x",
    [FILE_PATH]: readme,
    path: f.checkout,
  })
  expect((await ask(f, "Glob", { pattern: "*", [FILE_PATH]: readme }, f.root)).reason).toBe(
    `refused: Glob names two paths and ${f.root} is outside this role's checkout`,
  )
})

/** Texts only `path.resolve` reads as a name inside the checkout, and the name each is held to there. */
const PLAIN_NAME_CASES: readonly [string, string, string][] = [
  ["a name that starts with ~ behind ./", "./~notes.md", "~notes.md"],
  ["a shell variable", "$HOME/.ssh/config", "$HOME/.ssh/config"],
  ["a file URL", "file:///etc/hosts", "file:/etc/hosts"],
  ["a trailing slash", "src/", "src"],
  ["a decomposed letter, held in composed form", "Bu\u0308ro/a.txt", "B\u00fcro/a.txt"],
]

for (const [title, named, held] of PLAIN_NAME_CASES) {
  test(`a path with ${title} is held to the one file inside the checkout that was judged`, async () => {
    const f = await fixture(CHECKOUT_ONLY_REVIEWER)
    expect(await ask(f, "Read", { [FILE_PATH]: named })).toEqual({
      decision: "allow",
      reason: undefined,
      input: { [FILE_PATH]: join(f.checkout, held) },
    })
  })
}

/** The name, inside the role's checkout, of a link to a directory outside it. */
const LINK_OUT = "tree"

/** Links {@link LINK_OUT} in the checkout to a directory outside it, so `tree/..` is the checkout as text and that directory's parent to the system. */
async function linkOut(f: Fixture): Promise<void> {
  const outside = join(await scratch(), "deep")
  await mkdir(outside)
  await symlink(outside, join(f.checkout, LINK_OUT))
}

test("a path that steps back with .. through a link out of the checkout is refused where the system would open it: a read, a search and an edit", async () => {
  const f = await fixture(CHECKOUT_ONLY_REVIEWER)
  await linkOut(f)
  const outside = (path: string) =>
    `refused: ${path} is outside your checkout ${f.confinement.checkout}; this role reads, searches and writes only its own checkout, so work from your packet and the files in it`
  expect((await ask(f, "Read", { [FILE_PATH]: "tree/../planted" })).reason).toBe(
    outside("tree/../planted"),
  )
  expect((await ask(f, "Grep", { pattern: "x", path: "tree/.." })).reason).toBe(outside("tree/.."))
  expect((await ask(f, "Glob", { pattern: "*", path: "tree/.." })).reason).toBe(outside("tree/.."))
  const writer = await fixture(DEVELOPER_RULES)
  await linkOut(writer)
  const unwritable = `refused: tree/../src/a.ts is outside your checkout ${writer.confinement.checkout}; a factory role writes only inside its own checkout, and the rest of the repository is read-only to it`
  expect(
    (await ask(writer, "Write", { [FILE_PATH]: "tree/../src/a.ts", content: "x" })).reason,
  ).toBe(unwritable)
  const edit = { [FILE_PATH]: "tree/../src/a.ts", [OLD_STRING]: "a", [NEW_STRING]: "b" }
  expect((await ask(writer, "Edit", edit)).reason).toBe(unwritable)
})

test("a path through such a link that the rules allow both as text and as the system opens it is held to its normalized path inside the checkout", async () => {
  const f = await fixture(DEVELOPER_RULES)
  await linkOut(f)
  expect(await ask(f, "Read", { [FILE_PATH]: "tree/../planted" })).toEqual({
    decision: "allow",
    reason: undefined,
    input: { [FILE_PATH]: join(f.checkout, "planted") },
  })
  expect((await ask(f, "Grep", { pattern: "x", path: "tree/.." })).input).toEqual({
    pattern: "x",
    path: f.checkout,
  })
})
