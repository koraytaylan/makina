/**
 * What a role's real shell does to host configuration with the placeholders in place (hostConfigurationHold.ts):
 * under bubblewrap, the directories exist for the checkout's life and the settings files for the command, so the
 * names that matter cannot be made at the root. Both mechanisms answer alike, except where Seatbelt names a path
 * that bubblewrap, which binds what exists, cannot (stated with `bySandbox`). Skipped where no sandbox runs.
 */
import { describe, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import {
  prepareHostConfiguration,
  withHostConfigurationFiles,
} from "../src/hostConfigurationHold.ts"
import { roleConfinement, sandboxAvailable } from "../src/roleConfinement.ts"
import { runShell } from "../src/runShell.ts"
import {
  attempt,
  attempts,
  linkedCheckout,
  porcelain,
  treeOf,
  VIEWS,
} from "./hostConfigurationFixture.ts"
import { bySandbox } from "./sandboxMechanism.ts"

const SANDBOXED = await sandboxAvailable(process.cwd())

/** What a role's shell tries at the checkout's root, with the placeholders in place. */
const ATTEMPTS: ReadonlyArray<readonly [string, string]> = [
  ["make inside the directory", "mkdir .opencode/plugin"],
  ["create inside the directory", ": > .opencode/x.ts"],
  ["make inside the other directory", "mkdir -p .claude/agents"],
  ["remove the directory", "rm -rf .opencode"],
  ["move the directory", "mv .opencode x"],
  ["create the settings file", ": > opencode.json"],
  ["remove the settings file", "rm -f opencode.json"],
  ["move onto the settings file", "mv other.txt opencode.json"],
  ["link the other settings file", "ln -sf /tmp/x opencode.jsonc"],
]

/**
 * What each attempt answers: bubblewrap holds the placeholders, so every one fails; Seatbelt holds the names,
 * which do not exist, so a removal of an absent name has nothing to refuse and succeeds, changing nothing.
 */
const ANSWERS: string[] = ATTEMPTS.map(([label]) => {
  if (label === "remove the directory" || label === "remove the settings file") {
    return `${label}: ${bySandbox("refused", "written")}`
  }
  return `${label}: refused`
})

/** Runs `script` in the checkout's role view the way the OpenCode host does: prepared, with the files held. */
async function heldRun(
  checkout: string,
  build: (command: string, confinement: Awaited<ReturnType<typeof roleConfinement>>) => string,
  script: string,
) {
  await prepareHostConfiguration(checkout)
  const confinement = await roleConfinement(checkout)
  return withHostConfigurationFiles(confinement, () =>
    runShell(checkout, build(script, confinement)),
  )
}

describe.skipIf(!SANDBOXED)("host configuration at the root of a linked role's checkout", () => {
  test.each(VIEWS)(
    "on the %s view, the names that matter cannot be made, changed, removed or moved, and nothing is left behind",
    async (_view, build) => {
      const { checkout } = await linkedCheckout()
      await writeFile(join(checkout, "other.txt"), "other\n")
      await prepareHostConfiguration(checkout)
      const before = await treeOf(checkout)
      const run = await heldRun(
        checkout,
        build,
        ATTEMPTS.map(([label, command]) => attempt(label, command)).join("; "),
      )
      expect(attempts(run.output)).toEqual([...ANSWERS])
      expect(await treeOf(checkout)).toEqual(before)
      expect(await readFile(join(checkout, "other.txt"), "utf8")).toBe("other\n")
      expect(await porcelain(checkout)).toBe("?? other.txt\n")
    },
  )
})

describe.skipIf(!SANDBOXED)("the settings files of a role's shell command", () => {
  test.each(VIEWS)(
    "on the %s view, the settings files are there while the command runs, empty, and gone after it",
    async (_view, build) => {
      const { checkout } = await linkedCheckout()
      const run = await heldRun(
        checkout,
        build,
        [
          attempt("settings file seen", "test -f opencode.json && test ! -s opencode.json"),
          attempt("other settings file seen", "test -f opencode.jsonc && test ! -s opencode.jsonc"),
          attempt("directory seen", "test -d .opencode && test -d .claude && test -d .agents"),
        ].join("; "),
      )
      expect(attempts(run.output)).toEqual([
        `settings file seen: ${bySandbox("written", "refused")}`,
        `other settings file seen: ${bySandbox("written", "refused")}`,
        `directory seen: ${bySandbox("written", "refused")}`,
      ])
      expect(await treeOf(checkout)).not.toContain("opencode.json")
      expect(await treeOf(checkout)).not.toContain("opencode.jsonc")
      expect(await porcelain(checkout)).toBe("")
    },
  )
})

describe.skipIf(!SANDBOXED)("the names the placeholders do not cover", () => {
  test.each(VIEWS)(
    "on the %s view, a name the placeholders do not cover is made under bubblewrap and refused by Seatbelt",
    async (_view, build) => {
      const { checkout } = await linkedCheckout()
      const run = await heldRun(
        checkout,
        build,
        [
          attempt("MCP servers", ": > .mcp.json"),
          attempt("worktree list", ": > .worktreeinclude"),
          attempt("below the root", "mkdir -p sub/.claude"),
        ].join("; "),
      )
      // Bubblewrap binds only what exists, and only at the root; the host judges what a task changes at any depth.
      expect(attempts(run.output)).toEqual([
        `MCP servers: ${bySandbox("written", "refused")}`,
        `worktree list: ${bySandbox("written", "refused")}`,
        `below the root: ${bySandbox("written", "refused")}`,
      ])
    },
  )
})
