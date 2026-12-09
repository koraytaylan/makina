import { expect, test } from "bun:test"
import { realpath } from "node:fs/promises"
import { dirname } from "node:path"
import {
  checkedItemReply,
  checkedItemReplyIssue,
  checkedPartReply,
  checkedPartReplyIssue,
} from "../src/itemReadingChecked.ts"
import { programStub } from "./programStub.ts"

/** A machine whose home holds `home-tool` and whose system holds `system-tool`, and what a reading is given of it. */
async function machine(): Promise<{
  variables: Record<string, string>
  directory: string
}> {
  const homeBin = await realpath(await programStub("home-tool", "exit 0"))
  const systemBin = await realpath(await programStub("system-tool", "exit 0"))
  return {
    directory: systemBin,
    variables: Object.fromEntries([
      ["HOME", dirname(homeBin)],
      ["PATH", [homeBin, systemBin].join(":")],
    ]),
  }
}

const ITEM_CONTEXT = { reserved: new Set(["lint"]) }
const PART_CONTEXT = { keys: [], reserved: new Set<string>() }

const ITEM = {
  toolchains: ["system-tool"],
  setup: [],
  baseline: { name: "tree-clean", command: "system-tool one" },
  checks: [],
  notes: "",
}
const PART = { touches: ["src/a.ts"], checks: [], dependsOn: [], role: "developer", notes: "" }

const item = (changes: Record<string, unknown>): string => JSON.stringify({ ...ITEM, ...changes })
const part = (changes: Record<string, unknown>): string => JSON.stringify({ ...PART, ...changes })

test("an item reply naming a toolchain that is no program is refused, naming it and the way out", async () => {
  const { variables } = await machine()
  const issue = await checkedItemReplyIssue(
    item({ toolchains: ["system-tool", "no-such-tool"] }),
    ITEM_CONTEXT,
    { variables, gates: [] },
  )
  expect(issue).toContain(
    "toolchains names 'no-such-tool', which is no program on this machine's login PATH; name only installed programs, and run a tool the repository installs for itself through its package manager",
  )
})

test("an item reply whose check runs a program installed under the home that its toolchains leave out is refused", async () => {
  const { variables } = await machine()
  const issue = await checkedItemReplyIssue(
    item({ checks: [{ name: "probe", command: "home-tool run" }] }),
    ITEM_CONTEXT,
    { variables, gates: [] },
  )
  expect(issue).toContain(
    "check 'probe' runs 'home-tool', which is installed under the home directory; add it to toolchains",
  )
  const declared = item({
    toolchains: ["system-tool", "home-tool"],
    checks: [{ name: "probe", command: "home-tool run" }],
  })
  expect(await checkedItemReplyIssue(declared, ITEM_CONTEXT, { variables, gates: [] })).toBe(
    undefined,
  )
})

test("a configured gate that runs an undeclared program installed under the home is named as a gate", async () => {
  const { variables } = await machine()
  const gates = [{ name: "lint", command: "home-tool lint" }]
  const issue = await checkedItemReplyIssue(item({}), ITEM_CONTEXT, { variables, gates })
  expect(issue).toContain(
    "the configured gate 'lint' runs 'home-tool', which is installed under the home directory; add it to toolchains",
  )
})

test("an item reply that names a toolchain no program resolves is refused by the parse too", async () => {
  const { variables } = await machine()
  await expect(
    checkedItemReply(item({ toolchains: ["no-such-tool"] }), ITEM_CONTEXT, {
      variables,
      gates: [],
    }),
  ).rejects.toThrow("item reader reply is invalid: ")
  expect((await checkedItemReply(item({}), ITEM_CONTEXT, { variables, gates: [] })).kind).toBe(
    "reading",
  )
  // A rejection runs no command.
  expect(
    (await checkedItemReply('{"rejected":"no"}', ITEM_CONTEXT, { variables, gates: [] })).kind,
  ).toBe("rejected")
})

test("a part reply whose check runs an undeclared program installed under the home is refused, naming the item's toolchains", async () => {
  const { variables, directory } = await machine()
  const checkout = { directory, toolchains: ["system-tool", "other"], variables }
  const reply = part({ checks: [{ name: "probe", command: "home-tool run" }] })
  expect(await checkedPartReplyIssue(reply, PART_CONTEXT, checkout)).toContain(
    "check 'probe' runs 'home-tool', which is installed under the home directory and is not among the item's toolchains (system-tool, other); run the check with one of those",
  )
  await expect(checkedPartReply(reply, PART_CONTEXT, checkout)).rejects.toThrow(
    "part reader reply is invalid: check 'probe' runs 'home-tool'",
  )
  const system = part({ checks: [{ name: "probe", command: "system-tool run" }] })
  expect(await checkedPartReplyIssue(system, PART_CONTEXT, checkout)).toBe(undefined)
  const declared = { ...checkout, toolchains: ["home-tool"] }
  expect(await checkedPartReplyIssue(reply, PART_CONTEXT, declared)).toBe(undefined)
})
