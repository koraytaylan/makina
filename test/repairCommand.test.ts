import { afterEach, expect, mock, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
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
let dispose: (() => Promise<void>) | undefined

afterEach(async () => {
  await dispose?.()
  dispose = undefined
  if (root) await rm(root, { recursive: true, force: true })
  root = ""
})

function sessionHarness(directory: string) {
  let info: Record<string, unknown> = {
    location: { directory },
    model: { providerID: "test", id: "main", variant: "high" },
  }
  const prompt = mock<SessionApi["prompt"]>(() => Promise.resolve({}))
  const create = mock<SessionApi["create"]>(() => Promise.resolve({ id: "repair-child" }))
  const wait = mock<SessionApi["wait"]>(() => Promise.resolve())
  const interrupt = mock(() => Promise.resolve())
  const environment = mock<NonNullable<SessionApi["environment"]>>(() => Promise.resolve())
  const synthetic = mock(() => Promise.resolve())
  const contextMessages = mock(() => {
    const admitted = prompt.mock.calls.find(([input]) => input.sessionID === "repair-child")?.[0]
    return Promise.resolve(
      admitted
        ? [
            { type: "user", id: admitted.id, content: [{ type: "text", text: admitted.text }] },
            {
              type: "assistant",
              id: "repair-result",
              content: [
                { type: "text", text: "Verified repair committed; original refusal cleared." },
              ],
              finish: "stop",
            },
          ]
        : [],
    )
  })
  const api = {
    get: ({ sessionID }: { sessionID: string }) =>
      Promise.resolve(sessionID === "repair-child" ? { location: { directory: root } } : info),
    prompt,
    create,
    wait,
    interrupt,
    environment,
    synthetic,
    context: contextMessages,
    move: () => Promise.resolve(),
    remove: () => Promise.resolve(),
  }
  return {
    api,
    prompt,
    create,
    wait,
    interrupt,
    environment,
    synthetic,
    contextMessages,
    setInfo: (value: Record<string, unknown>) => {
      info = value
    },
  }
}

async function fixture(options: { git?: boolean; nested?: boolean } = {}) {
  root = await mkdtemp(join(tmpdir(), "makina-repair-command-"))
  if (options.git !== false) {
    await gitOk(root, ["init", "-q", "-b", "main"])
    await gitOk(root, ["config", "user.email", "test@example.invalid"])
    await gitOk(root, ["config", "user.name", "Test"])
  }
  const directory = options.nested ? join(root, "src") : root
  if (options.nested) await mkdir(directory)
  const h = sessionHarness(directory)
  const commands = new Map<string, CommandDefinition>()
  const tools = new Map<
    string,
    {
      execute: (
        input: unknown,
        execution: { sessionID: string; signal: AbortSignal; progress: () => Promise<void> },
      ) => Promise<{ content: string }>
    }
  >()
  const models = mock(() =>
    Promise.resolve({
      data: [
        { enabled: true, providerID: "test", id: "main", variants: [{ id: "high" }] },
        { enabled: true, providerID: "test", id: "developer", variants: [{ id: "careful" }] },
      ],
    }),
  )
  const context = {
    session: h.api,
    model: { list: models },
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          namespace: noop,
          add: (definition: { name: string; execute: never }) =>
            tools.set(definition.name, definition),
        }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          add: (definition: CommandDefinition) => commands.set(definition.name, definition),
        }),
    },
  } as unknown as PluginContext
  dispose = await setupMakina(context)
  const command = commands.get("makina-repair")!
  return {
    ...h,
    models,
    feedback: (sessionId = "invoking-session", signal = new AbortController().signal) =>
      tools
        .get("repair_feedback")!
        .execute({}, { sessionID: sessionId, signal, progress: () => Promise.resolve() }),
    invoke: (text = "", delivery?: "steer" | "queue", attachments = {}) =>
      command.execute({
        sessionID: "invoking-session",
        prompt: { text, ...attachments },
        delivery,
      } as CommandInvocation),
  }
}

test.each(["", "/makina-repair", "makina-repair", " /MAKINA-REPAIR \n"])(
  "repair %j spawns a developer-role worker and announces feedback coordination without awaiting the repair",
  async (text) => {
    const h = await fixture({ nested: true })
    await h.invoke(text)
    expect(h.prompt).toHaveBeenCalledTimes(2)
    expect(h.prompt).toHaveBeenCalledWith(
      {
        sessionID: "repair-child",
        id: expect.any(String),
        text: `${text}\n\n${repairPacket({ root, instructions: "" })}`,
        delivery: "steer",
      },
      { signal: expect.any(AbortSignal) },
    )
    expect(h.create).toHaveBeenCalledWith(
      expect.objectContaining({
        parentID: "invoking-session",
        title: "Developer: Makina repair",
        agent: "build",
        location: { directory: root },
        model: { providerID: "test", id: "main", variant: "high" },
      }),
      { signal: expect.any(AbortSignal) },
    )
    expect(h.wait).toHaveBeenCalledTimes(1)
    expect(h.contextMessages).not.toHaveBeenCalled()
    expect(h.synthetic).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: "invoking-session",
        description: expect.stringContaining(
          "this conversation will update you based on its feedback",
        ),
        resume: false,
      }),
      { signal: expect.any(AbortSignal) },
    )
    const coordination = h.prompt.mock.calls[1]?.[0]
    expect({ ...coordination }).toMatchObject({
      sessionID: "invoking-session",
      text: expect.stringContaining("developer-role Makina repair subagent has been spawned"),
    })
    expect(coordination?.text).toContain("update them based on its feedback")
    expect(coordination?.text).toContain("makina_repair_feedback exactly once")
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
      sessionID: "repair-child",
      id: expect.any(String),
      text: `${text}\n\n${repairPacket({ root, instructions: "check plan 18 against 17; run its task proofs" })}`,
      delivery: "steer",
    },
    { signal: expect.any(AbortSignal) },
  )
  expect(h.prompt.mock.calls[1]?.[0]).toMatchObject({
    sessionID: "invoking-session",
    delivery: "queue",
  })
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
  expect(h.prompt).toHaveBeenCalledTimes(2)
  expect(h.prompt.mock.calls[0]).toEqual([
    {
      sessionID: "repair-child",
      id: expect.any(String),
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
  expect(h.prompt).toHaveBeenCalledTimes(2)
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
  expect(h.create).toHaveBeenCalledTimes(1)
  expect(h.interrupt).toHaveBeenCalledWith(
    { sessionID: "repair-child", resume: false },
    { signal: expect.any(AbortSignal) },
  )
})

test("repair uses the configured developer model rather than an architect, reviewer, or main override", async () => {
  const h = await fixture()
  h.setInfo({ location: { directory: root } })
  await mkdir(join(root, ".makina"))
  await writeFile(
    join(root, ".makina/factory.toml"),
    '[models]\ndeveloper = "test/developer#careful"\narchitect = "test/architect"\nreviewer = "test/reviewer"\n',
  )
  await h.invoke("repair plan 4")
  expect(h.create.mock.calls[0]?.[0]).toMatchObject({
    model: { providerID: "test", id: "developer", variant: "careful" },
    agent: "build",
  })
  expect(h.create.mock.calls[0]?.[0]).toMatchObject({
    permissions: expect.arrayContaining([
      { action: "makina_repair", resource: "*", effect: "allow" },
      { action: "makina_implement", resource: "*", effect: "deny" },
      { action: "subagent", resource: "*", effect: "deny" },
    ]),
  })
})

test("feedback awaits the exact child prompt once, retains its transcript, and disposes its scratch directory", async () => {
  const h = await fixture()
  await h.invoke("repair plan 4")
  const scratch = h.environment.mock.calls[0]?.[0].variables.TMPDIR
  if (!scratch) throw new Error("scratch directory was not configured")
  expect((await stat(scratch)).isDirectory()).toBe(true)
  expect(JSON.parse((await h.feedback()).content)).toEqual({
    ok: true,
    feedback: "Verified repair committed; original refusal cleared.",
  })
  expect(h.prompt).toHaveBeenCalledTimes(2)
  expect(h.interrupt).toHaveBeenCalled()
  await expect(stat(scratch)).rejects.toThrow()
  expect(JSON.parse((await h.feedback()).content)).toMatchObject({
    ok: false,
    error: expect.stringContaining("no admitted repair subagent"),
  })
})

test("another conversation cannot consume a repair's feedback and duplicate repair commands do not spawn workers", async () => {
  const h = await fixture()
  await h.invoke()
  expect(JSON.parse((await h.feedback("unrelated-session")).content)).toMatchObject({ ok: false })
  await h.invoke("another audit")
  expect(h.create).toHaveBeenCalledTimes(1)
  expect(h.prompt.mock.calls.at(-1)?.[0].text).toContain("already pending")
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
})

test("unavailable developer models fail before spawning rather than silently substituting", async () => {
  const h = await fixture()
  h.models.mockResolvedValue({ data: [] })
  await h.invoke()
  expect(h.create).not.toHaveBeenCalled()
  expect(h.prompt.mock.calls.at(-1)?.[0].text).toContain(
    "developer model test/main#high is unavailable",
  )
})

test("a failed feedback turn returns an error, cancels the worker, and never submits duplicate work", async () => {
  const h = await fixture()
  await mkdir(join(root, ".makina"))
  await writeFile(
    join(root, ".makina/factory.toml"),
    "[caps]\nagent_retries = 1\nagent_retry_backoff_ms = 1\n",
  )
  await h.invoke()
  h.contextMessages.mockResolvedValue([])
  expect(JSON.parse((await h.feedback()).content)).toMatchObject({
    ok: false,
    error: expect.stringContaining("no assistant reply"),
  })
  expect(h.prompt).toHaveBeenCalledTimes(2)
  expect(h.interrupt).toHaveBeenCalled()
})

test("interrupting feedback stops the repair subagent and makes no success claim", async () => {
  const h = await fixture()
  await h.invoke()
  const controller = new AbortController()
  controller.abort()
  expect(
    JSON.parse((await h.feedback("invoking-session", controller.signal)).content),
  ).toMatchObject({ ok: false, error: expect.stringContaining("interrupted") })
  expect(h.interrupt).toHaveBeenCalled()
})

test("unloading the plugin stops a repair even when the main chat has not awaited feedback", async () => {
  const h = await fixture()
  await h.invoke()
  await dispose?.()
  expect(h.interrupt).toHaveBeenCalled()
  expect(JSON.parse((await h.feedback()).content)).toMatchObject({ ok: false })
})

test("failed parent coordination admission stops the already-admitted child", async () => {
  const h = await fixture()
  h.prompt
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("coordination admission failed"))
  await h.invoke()
  expect(h.prompt.mock.calls[0]?.[0].sessionID).toBe("repair-child")
  expect(h.prompt.mock.calls.at(-1)?.[0].text).toContain("coordination admission failed")
  expect(h.interrupt).toHaveBeenCalled()
  expect(JSON.parse((await h.feedback()).content)).toMatchObject({ ok: false })
})

test("missing main-chat selection refuses a default developer model instead of spawning model-less work", async () => {
  const h = await fixture()
  h.setInfo({ location: { directory: root } })
  await h.invoke()
  expect(h.create).not.toHaveBeenCalled()
  expect(h.prompt.mock.calls.at(-1)?.[0].text).toContain("select a model in the main chat")
})

test("feedback ignores stale replies and requires the exact admitted repair prompt", async () => {
  const h = await fixture()
  await mkdir(join(root, ".makina"))
  await writeFile(
    join(root, ".makina/factory.toml"),
    "[caps]\nagent_retries = 1\nagent_retry_backoff_ms = 1\n",
  )
  await h.invoke()
  h.contextMessages.mockResolvedValue([
    { type: "user", id: "unrelated-prompt", content: [{ type: "text", text: "unrelated" }] },
    {
      type: "assistant",
      id: "old-result",
      content: [{ type: "text", text: "old success" }],
      finish: "stop",
    },
  ])
  expect(JSON.parse((await h.feedback()).content)).toMatchObject({
    ok: false,
    error: expect.stringContaining("no assistant reply"),
  })
  expect(h.prompt).toHaveBeenCalledTimes(2)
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
