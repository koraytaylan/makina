import { expect, test } from "bun:test"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixtureScratchRoot } from "../src/execution.ts"
import { checkedPartReply, checkedPartReplyIssue } from "../src/itemReadingChecked.ts"
import {
  correctedReply,
  itemReplyIssue,
  parseItemReply,
  parsePartReply,
  partReplyIssue,
} from "../src/itemReadingReply.ts"
import { removeFixtures } from "./execution.ts"

/** The longest notes a reply may carry. */
const NOTES_LIMIT = 4000
/** A value that is no path. */
const NOT_TEXT = 3
const RESERVED = new Set(["lint"])
const ITEM_CONTEXT = { reserved: RESERVED }
const PART_CONTEXT = { keys: ["202", "203"], reserved: new Set(["lint", "all-clean"]) }

const ITEM = {
  toolchains: ["bun", "git"],
  setup: [{ name: "install", command: "bun install --frozen-lockfile" }],
  baseline: { name: "tree-clean", command: "git diff --check" },
  checks: [{ name: "all-clean", command: "git status --short" }],
  notes: "Nothing is missing.",
}
const PART = {
  touches: ["src/a.ts", "test/a.test.ts"],
  checks: [{ name: "a-test", command: "bun test test/a.test.ts" }],
  dependsOn: ["202"],
  role: "developer",
  notes: "",
}

const item = (changes: Record<string, unknown>): string => JSON.stringify({ ...ITEM, ...changes })
const part = (changes: Record<string, unknown>): string => JSON.stringify({ ...PART, ...changes })

test("a well-formed item reply is read, bare or in one code fence", () => {
  const reading = parseItemReply(item({}), ITEM_CONTEXT)
  expect(reading).toMatchObject({
    kind: "reading",
    baseline: ITEM.baseline,
    notes: "Nothing is missing.",
  })
  const fenced = `Here it is:\n\`\`\`json\n${item({})}\n\`\`\`\n`
  expect(parseItemReply(fenced, ITEM_CONTEXT).kind).toBe("reading")
})

test("a rejection is read as one, with its reason", () => {
  expect(parseItemReply('{"rejected":"the text contradicts itself"}', ITEM_CONTEXT)).toEqual({
    kind: "rejected",
    reason: "the text contradicts itself",
  })
  expect(parsePartReply('{"rejected":"no such file"}', PART_CONTEXT)).toEqual({
    kind: "rejected",
    reason: "no such file",
  })
})

test.each([
  ["prose with no object", "I looked at the item and it is fine."],
  ["two objects", `${item({})}\n${item({})}`],
  ["an array", "[1, 2]"],
  ["an empty reason", '{"rejected":""}'],
  ["a rejection with another key", '{"rejected":"no","notes":"x"}'],
  ["an unknown key", item({ extra: 1 })],
  ["no toolchains", item({ toolchains: [] })],
  ["a toolchain that is a path", item({ toolchains: ["/usr/bin/bun"] })],
  ["too many toolchains", item({ toolchains: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] })],
  [
    "a check name that is not a slug",
    item({ baseline: { name: "Tree Clean", command: "git diff" } }),
  ],
  ["a check with an unknown key", item({ baseline: { ...ITEM.baseline, timeout: 1 } })],
  ["a check command with a line break", item({ baseline: { name: "x", command: "a\nb" } })],
  ["a no-op command", item({ baseline: { name: "x", command: "true" } })],
  ["an empty command", item({ baseline: { name: "x", command: "  " } })],
  ["a name used twice", item({ checks: [{ name: "tree-clean", command: "git status" }] })],
  ["a name the settings use", item({ checks: [{ name: "lint", command: "git status" }] })],
  [
    "a name that collides with the baseline's task name",
    item({ checks: [{ name: "tree-clean-task", command: "git status" }] }),
  ],
  [
    "too many setup commands",
    item({
      setup: Array.from({ length: 5 }, (_, i) => ({ name: `s${i}`, command: "git status" })),
    }),
  ],
  ["notes that are not text", item({ notes: 3 })],
  ["notes beyond the bound", item({ notes: "x".repeat(NOTES_LIMIT + 1) })],
  ["no baseline", item({ baseline: undefined })],
  ["a baseline that is a list", item({ baseline: [ITEM.baseline] })],
])("an item reply with %s fails closed", (_name, reply) => {
  expect(() => parseItemReply(reply, ITEM_CONTEXT)).toThrow()
  expect(itemReplyIssue(reply, ITEM_CONTEXT)).toBeString()
})

test("a well-formed part reply is read", () => {
  expect(parsePartReply(part({}), PART_CONTEXT)).toMatchObject({
    kind: "reading",
    touches: PART.touches,
    dependsOn: ["202"],
    role: "developer",
  })
  expect(parsePartReply(part({ checks: [], role: "architect" }), PART_CONTEXT)).toMatchObject({
    role: "architect",
    checks: [],
  })
})

test.each([
  ["no files", part({ touches: [] })],
  ["a directory", part({ touches: ["src/"] })],
  ["a pattern", part({ touches: ["src/**/*.ts"] })],
  ["an absolute path", part({ touches: ["/etc/passwd"] })],
  ["a parent segment", part({ touches: ["../x.ts"] })],
  ["a backslash", part({ touches: ["src\\a.ts"] })],
  ["a path under the plan records", part({ touches: ["docs/plans/0001-x/PLAN.md"] })],
  ["a path under the host's directory", part({ touches: [".makina/factory.toml"] })],
  ["host configuration", part({ touches: [".claude/settings.json"] })],
  ["host configuration at depth", part({ touches: ["pkg/opencode.json"] })],
  ["a file named twice", part({ touches: ["src/a.ts", "src/a.ts"] })],
  ["a control character in a path", part({ touches: ["src/a\u0007.ts"] })],
  ["a path that is not text", part({ touches: [NOT_TEXT] })],
  ["too many files", part({ touches: Array.from({ length: 41 }, (_, i) => `src/f${i}.ts`) })],
  ["a key that is no other task's", part({ dependsOn: ["999"] })],
  ["dependsOn that is not a list", part({ dependsOn: "202" })],
  ["a key repeated", part({ dependsOn: ["202", "202"] })],
  ["a role that is neither", part({ role: "reviewer" })],
  [
    "a name the item's checks use",
    part({ checks: [{ name: "all-clean", command: "git status" }] }),
  ],
  [
    "a name used twice",
    part({
      checks: [
        { name: "x", command: "git status" },
        { name: "x", command: "git diff" },
      ],
    }),
  ],
  [
    "too many checks",
    part({
      checks: Array.from({ length: 7 }, (_, i) => ({ name: `c${i}`, command: "git status" })),
    }),
  ],
  ["an unknown key", part({ toolchains: ["bun"] })],
  ["no notes", part({ notes: undefined })],
])("a part reply with %s fails closed", (_name, reply) => {
  expect(() => parsePartReply(reply, PART_CONTEXT)).toThrow()
  expect(partReplyIssue(reply, PART_CONTEXT)).toBeString()
})

test("a refusal names the field it refuses", () => {
  expect(
    itemReplyIssue(item({ checks: [{ name: "BAD", command: "git status" }] }), ITEM_CONTEXT),
  ).toContain("checks[0] name")
  expect(partReplyIssue(part({ dependsOn: ["999"] }), PART_CONTEXT)).toContain('"999"')
})

test("a valid reply needs no correction", async () => {
  const ask = (): Promise<string> => Promise.reject(new Error("asked"))
  const reply = item({})
  expect(
    await correctedReply(reply, ask, {
      reader: "item reader",
      issue: (text) => itemReplyIssue(text, ITEM_CONTEXT),
      prompt: (issue) => issue,
    }),
  ).toBe(reply)
})

test("an invalid reply is corrected once, with the issue named in the prompt", async () => {
  const prompts: string[] = []
  const corrected = item({})
  const result = await correctedReply(
    item({ toolchains: [] }),
    (prompt) => {
      prompts.push(prompt)
      return Promise.resolve(corrected)
    },
    {
      reader: "item reader",
      issue: (text) => itemReplyIssue(text, ITEM_CONTEXT),
      prompt: (issue) => `fix: ${issue}`,
    },
  )
  expect(result).toBe(corrected)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain("toolchains")
})

test("a correction that turns a rejection into a reading leaves the rejection as it was, which the parse then refuses", async () => {
  const rejection = '{"rejected":"no","notes":"x"}'
  const result = await correctedReply(rejection, () => Promise.resolve(item({})), {
    reader: "item reader",
    issue: (text) => itemReplyIssue(text, ITEM_CONTEXT),
    prompt: (issue) => issue,
  })
  expect(result).toBe(rejection)
  expect(() => parseItemReply(result, ITEM_CONTEXT)).toThrow()
})

/** The issue of a reply that is no JSON object, as a reader's check would state it. */
function notJson(text: string): string | undefined {
  if (text.startsWith("{")) {
    return undefined
  }
  return "it is not JSON"
}

test("a correction whose judgement is asynchronous is asked for once, with the issue named", async () => {
  const prompts: string[] = []
  const corrected = item({})
  const result = await correctedReply(
    "first",
    (prompt) => {
      prompts.push(prompt)
      return Promise.resolve(corrected)
    },
    {
      reader: "item reader",
      issue: (text) => Promise.resolve(notJson(text)),
      prompt: (issue) => `fix: ${issue}`,
    },
  )
  expect(result).toBe(corrected)
  expect(prompts).toEqual(["fix: it is not JSON"])
})

test("a touch that is an existing directory in the checkout is refused, naming it and the way out", async () => {
  const root = await mkdtemp(join(fixtureScratchRoot(), "item-reply-"))
  try {
    const checkout = {
      directory: root,
      toolchains: ["bun"],
      variables: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
    }
    await mkdir(join(root, "src"))
    await writeFile(join(root, "src", "a.ts"), "")
    const issue = await checkedPartReplyIssue(part({ touches: ["src"] }), PART_CONTEXT, checkout)
    expect(issue).toContain(
      'touches[0] "src" is a directory in the repository; name the files in it that the task changes',
    )
    expect(
      (await checkedPartReply(part({ touches: ["src/a.ts"] }), PART_CONTEXT, checkout)).kind,
    ).toBe("reading")
    // A file that does not exist yet is a file the task creates.
    expect(
      await checkedPartReplyIssue(part({ touches: ["src/new.ts"] }), PART_CONTEXT, checkout),
    ).toBe(undefined)
    // A rejection names no touch.
    expect((await checkedPartReply('{"rejected":"no"}', PART_CONTEXT, checkout)).kind).toBe(
      "rejected",
    )
  } finally {
    await removeFixtures([root])
  }
})
