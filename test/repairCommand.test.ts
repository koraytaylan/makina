import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CommandDefinition, CommandInvocation } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import { setupMakina } from "../src/plugin.ts"
import { repairPacket } from "../src/prompts.ts"
import { REPORT_FRAME, type SessionApi } from "../src/sessions.ts"
import { planStatusError } from "../src/status.ts"

const DEPENDENCY = "0017-air-view-currents-winds-and-thermals"
const DEPENDENT = "0018-sculpted-aeolia"
const PLAN_PATH = `docs/plans/${DEPENDENCY}`
const LEGACY_STATUS = "# Plan 0017\n\n- **Status:** 📋 Planned.\n"
const LEGACY_SCOPE = "# Air view\n\nApproved requirements stay unchanged.\n"
const TASK = '---\nid: ground\nstatus: planned\nmerged_as: ""\ngated: false\n---\n# Ground\n'
let root = ""

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ""
})

async function fixture(options: { git?: boolean; nested?: boolean } = {}) {
  root = await mkdtemp(join(tmpdir(), "makina-repair-command-"))
  if (options.git !== false) {
    await gitOk(root, ["init", "-q", "-b", "main"])
    await gitOk(root, ["config", "user.email", "test@example.invalid"])
    await gitOk(root, ["config", "user.name", "Test"])
  }
  const directory = options.nested ? join(root, "src") : root
  if (options.nested) await mkdir(directory)
  let info: Record<string, unknown> = { location: { directory } }
  const prompt = mock<SessionApi["prompt"]>(() => Promise.resolve({}))
  const create = mock(() => Promise.resolve({ id: "unexpected-child" }))
  const wait = mock(() => Promise.resolve())
  const commands = new Map<string, CommandDefinition>()
  const context = {
    session: { get: () => Promise.resolve(info), prompt, create, wait },
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({ namespace: noop, add: noop }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          add: (definition: CommandDefinition) => commands.set(definition.name, definition),
        }),
    },
  } as unknown as PluginContext
  await setupMakina(context)
  const command = commands.get("makina-repair")!
  return {
    prompt,
    create,
    wait,
    setInfo: (value: Record<string, unknown>) => {
      info = value
    },
    invoke: (text = "", delivery?: "steer" | "queue", attachments = {}) =>
      command.execute({
        sessionID: "invoking-session",
        prompt: { text, ...attachments },
        delivery,
      } as CommandInvocation),
  }
}

test.each(["", "/makina-repair", "makina-repair", " /MAKINA-REPAIR \n"])(
  "repair %j admits the default model-led audit without creating a worker or waiting",
  async (text) => {
    const h = await fixture({ nested: true })
    await h.invoke(text)
    expect(h.prompt).toHaveBeenCalledTimes(1)
    expect(h.prompt).toHaveBeenCalledWith(
      {
        sessionID: "invoking-session",
        text: `${text}\n\n${repairPacket({ root, instructions: "" })}`,
        delivery: "steer",
      },
      { signal: expect.any(AbortSignal) },
    )
    expect(h.create).not.toHaveBeenCalled()
    expect(h.wait).not.toHaveBeenCalled()
    expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  },
)

test.each([
  "check plan 18 against 17; run its task proofs",
  "/makina-repair check plan 18 against 17; run its task proofs",
  "MAKINA-REPAIR\ncheck plan 18 against 17; run its task proofs",
])("repair preserves the focused instructions from %j and queued attachments", async (text) => {
  const h = await fixture()
  const attachments = { files: [{ uri: "file:///evidence.md" }], skills: [{ id: "investigation" }] }
  await h.invoke(text, "queue", attachments)
  expect(h.prompt).toHaveBeenCalledWith(
    {
      ...attachments,
      sessionID: "invoking-session",
      text: `${text}\n\n${repairPacket({ root, instructions: "check plan 18 against 17; run its task proofs" })}`,
      delivery: "queue",
    },
    { signal: expect.any(AbortSignal) },
  )
})

test("file, skill, and agent mentions retain their original offsets after protocol admission", async () => {
  const h = await fixture()
  const text = "/makina-repair check @evidence with @investigation and @reviewer"
  const mention = (name: string) => ({
    start: text.indexOf(name),
    end: text.indexOf(name) + name.length,
    text: name,
  })
  const attachments = {
    files: [{ uri: "file:///evidence.md", mention: mention("@evidence") }],
    skills: [{ id: "investigation", mention: mention("@investigation") }],
    agents: [{ name: "reviewer", mention: mention("@reviewer") }],
  }
  await h.invoke(text, "steer", attachments)
  const admitted = h.prompt.mock.calls[0]?.[0] as CommandInvocation["prompt"]
  expect(admitted).toMatchObject(attachments)
  expect(admitted.text).toStartWith(`${text}\n\n`)
  for (const attachment of [...attachments.files, ...attachments.skills, ...attachments.agents]) {
    expect(admitted.text.slice(attachment.mention.start, attachment.mention.end)).toBe(
      attachment.mention.text,
    )
  }
})

async function legacyPlan(): Promise<void> {
  await mkdir(join(root, PLAN_PATH, "tasks"), { recursive: true })
  await writeFile(join(root, PLAN_PATH, "SCOPE.md"), LEGACY_SCOPE)
  await writeFile(join(root, PLAN_PATH, "STATUS.md"), LEGACY_STATUS)
  await writeFile(join(root, PLAN_PATH, "tasks/0101-ground.md"), TASK)
  await writeFile(
    join(root, "docs/plans/STATUS.md"),
    `| Plan | Title | Status | Tasks | Outcome | Status doc |\n| ${DEPENDENCY.split("-")[0]} | Air view | 📋 Planned | 0/1 | — | status |\n`,
  )
  await gitOk(root, ["add", "--", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "chore: seed legacy plan"])
}

test("legacy planned packets and a real dependency refusal reach the agent, never a healthy dialog", async () => {
  const h = await fixture()
  await legacyPlan()
  const before = await gitOk(root, ["rev-parse", "HEAD"])
  const refusal = await planStatusError(root, DEPENDENT, [DEPENDENCY])
  expect(refusal).toContain(`missing completion record in ${DEPENDENCY}/STATUS.md`)
  await h.invoke(`check why implementing 18 fails: ${refusal}`)
  expect(h.prompt).toHaveBeenCalledTimes(1)
  expect(h.prompt.mock.calls[0]).toEqual([
    {
      sessionID: "invoking-session",
      delivery: "steer",
      text: `check why implementing 18 fails: ${refusal}\n\n${repairPacket({ root, instructions: `check why implementing 18 fails: ${refusal}` })}`,
    },
    { signal: expect.any(AbortSignal) },
  ])
  expect(await readFile(join(root, PLAN_PATH, "SCOPE.md"), "utf8")).toBe(LEGACY_SCOPE)
  expect(await readFile(join(root, PLAN_PATH, "STATUS.md"), "utf8")).toBe(LEGACY_STATUS)
  expect(await readFile(join(root, PLAN_PATH, "tasks/0101-ground.md"), "utf8")).toBe(TASK)
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(before)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe("")
  expect(await planStatusError(root, DEPENDENT, [DEPENDENCY])).toBe(refusal)
})

test("handoff preserves overlapping user edits, unrelated staged files, and malformed records", async () => {
  const h = await fixture()
  await legacyPlan()
  await writeFile(join(root, PLAN_PATH, "STATUS.md"), "---\nstatus: [broken\n---\nuser edit\n")
  await writeFile(join(root, "staged.txt"), "user staged work\n")
  await gitOk(root, ["add", "--", "staged.txt"])
  await writeFile(join(root, "untracked.txt"), "user untracked work\n")
  const before = await gitOk(root, ["status", "--porcelain"])
  const head = await gitOk(root, ["rev-parse", "HEAD"])
  await h.invoke("inspect the broken completion marker; do not touch my edits")
  expect(h.prompt).toHaveBeenCalledTimes(1)
  expect(await gitOk(root, ["status", "--porcelain"])).toBe(before)
  expect(await gitOk(root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await gitOk(root, ["diff", "--cached", "--name-only"])).toBe("staged.txt\n")
})

test("non-repositories refuse before admitting repair instructions", async () => {
  const h = await fixture({ git: false })
  await h.invoke("audit", "queue")
  expect(h.prompt.mock.calls[0]).toEqual([
    {
      sessionID: "invoking-session",
      delivery: "queue",
      text: `${REPORT_FRAME}\n\nMakina repair handoff failed: refused: ${root} is not a git repository`,
    },
    { signal: expect.any(AbortSignal) },
  ])
  expect(h.create).not.toHaveBeenCalled()
})

test("missing session location reports a refusal, never uses the plugin checkout", async () => {
  const h = await fixture()
  h.setInfo({})
  await h.invoke()
  expect(h.prompt.mock.calls[0]).toEqual([
    {
      sessionID: "invoking-session",
      delivery: "steer",
      text: `${REPORT_FRAME}\n\nMakina repair handoff failed: cannot determine the session's repository directory`,
    },
    { signal: expect.any(AbortSignal) },
  ])
})

test("failed prompt admission reports the failure instead of claiming repair completed", async () => {
  const h = await fixture()
  h.prompt.mockRejectedValueOnce(new Error("admission failed"))
  await h.invoke()
  expect(h.prompt.mock.calls.at(-1)).toEqual([
    {
      sessionID: "invoking-session",
      delivery: "steer",
      text: `${REPORT_FRAME}\n\nMakina repair handoff failed: admission failed`,
    },
    { signal: expect.any(AbortSignal) },
  ])
  expect(h.create).not.toHaveBeenCalled()
  expect(h.wait).not.toHaveBeenCalled()
})

test("the repair protocol names evidence, exact completion rules, safety boundaries, and execution proof", () => {
  const packet = repairPacket({ root: "/repo", instructions: "check 18 against 17" })
  for (const rule of [
    "PLAN.md (or legacy SCOPE.md)",
    "missing or malformed records as findings",
    "git merge-base --is-ancestor",
    "account for squash landing from the actual landed diff",
    "run the packet's relevant Done when proofs",
    "BOTH its own STATUS.md marker and its docs/plans/STATUS.md row",
    "frontmatter takes precedence over legacy bullets",
    "a completed PLAN.md alone cannot release a dependency",
    "integration/acceptance evidence",
    "never change version numbers",
    "do not call makina_implement",
    "use makina_repair with the named plan",
    "leaving unfinished tasks pending",
    "write .makina/factory state or locks",
    "overlapping changes require user guidance",
    "never git add -A or unrelated staged files",
    "use makina_validate_plan",
    "Verify the original refusal condition without starting implementation",
    "explicitly report it as still blocked",
    "never claim success from inspection or status edits alone",
  ]) {
    expect(packet).toContain(rule)
  }
})
