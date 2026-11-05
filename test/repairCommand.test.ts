/** Repair command admission: the spawned orchestrator, its pinned models, forwarded requests and refusals before spawning. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "../src/attemptRecord.ts"
import { REPAIR_COMMAND_NAME } from "../src/commandText.ts"
import { PARENT_ID_KEY, PROVIDER_ID_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { planStatusError } from "../src/statusDependencies.ts"
import {
  roleVerification,
  verificationBound,
  verificationShellRestricted,
} from "../src/verification.ts"
import {
  architectRules,
  closeRepairFixtures,
  coordinatorFinishes,
  EXPECTED_ROLE_TURNS,
  fixture,
  lastNotice,
  reviewRules,
} from "./repairCommandFixture.ts"

const DEPENDENCY = "0017-air-view-currents-winds-and-thermals"
const DEPENDENT = "0018-sculpted-aeolia"
const PLAN_PATH = `docs/plans/${DEPENDENCY}`
const LEGACY_STATUS = "# Plan 0017\n\n- **Status:** 📋 Planned.\n"
const TASK = '---\nid: ground\nstatus: planned\nmerged_as: ""\ngated: false\n---\n# Ground\n'

afterEach(closeRepairFixtures)

test.each(["", `/${REPAIR_COMMAND_NAME}`, REPAIR_COMMAND_NAME, " /MAKINA-REPAIR \n"])(
  "repair %j spawns only an orchestrator and announces the reviewed workflow without blocking",
  async (text) => {
    const h = await fixture({ nested: true })
    await h.invoke(text)
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.create.mock.calls[0]?.[0]).toMatchObject({
      [PARENT_ID_KEY]: "invoking-session",
      title: "Repair orchestrator: Makina repair · test/main#high",
      agent: "build",
      model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "high" },
      location: { directory: h.root },
    })
    expect(h.prompt).toHaveBeenCalledTimes(1)
    expect(h.contextMessages).not.toHaveBeenCalled()
    const coordination = h.prompt.mock.calls[0]?.[0].text
    expect(coordination).toContain("orchestrator has been spawned")
    expect(coordination).not.toContain("developer")
    expect(coordination).toContain("another architect")
    expect(coordination).toContain("architect")
    expect(coordination).toContain("makina_repair_feedback exactly once")
    expect(h.synthetic.mock.calls[0]?.[0].description).toContain(
      "update you based on verified feedback",
    )
    expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
  },
)

test("the orchestrator runs repair then independent review architects and relays verified evidence", async () => {
  const h = await fixture()
  await h.invoke("repair plan 4")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  expect(result.feedback).toContain("independently verified")
  expect(result.feedback).toContain("git diff --check")
  const created = h.create.mock.calls.map(([input]) => input)
  expect(created.map((input) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/main#high",
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
  expect(created.slice(1).every((input) => input?.parentID === "repair-child")).toBe(true)
  expect(created[0]?.permissions).toContainEqual({ action: "shell", resource: "*", effect: "deny" })
  expect(created[0]?.permissions).toContainEqual({
    action: "makina_task",
    resource: "*",
    effect: "allow",
  })
  expect(created[1]?.permissions).toEqual(architectRules())
  expect(created[2]?.permissions).toEqual(reviewRules())
  await Promise.all(
    h.shellEnvironments.map(async (input) => {
      const scratch = input.variables.TMPDIR
      if (!scratch) {
        throw new Error("scratch was not configured")
      }
      await expect(stat(scratch)).rejects.toThrow()
    }),
  )
  expect(JSON.parse((await h.feedback()).content).ok).toBe(false)
})

test("each nested role uses its own model override, without needing an inherited main-chat selection", async () => {
  const h = await fixture()
  h.setInfo({ location: { directory: h.root } })
  await h.configure(
    [
      "[models]",
      'orchestrator = "test/orchestrator"',
      'developer = "test/developer#careful"',
      'reviewer = "test/reviewer"',
      'architect = "test/architect"',
      "",
    ].join("\n"),
  )
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(h.create.mock.calls.map(([input]) => input?.model)).toEqual([
    { [PROVIDER_ID_KEY]: "test", id: "orchestrator" },
    { [PROVIDER_ID_KEY]: "test", id: "architect" },
    { [PROVIDER_ID_KEY]: "test", id: "architect" },
  ])
  expect(h.create.mock.calls.map(([input]) => input?.title)).toEqual([
    "Repair orchestrator: Makina repair · test/orchestrator",
    "Architect: Makina repair · test/architect",
    "Architect review: Makina repair · test/architect",
  ])
})

test("repair and review architects execute shell and integration gates without shell restrictions", async () => {
  const h = await fixture()
  await h.configure('[[gates]]\nname = "check"\ncommand = "git diff --check"\n')
  const ids: string[] = []
  h.setProbe(async (id) => {
    ids.push(id)
    expect(verificationShellRestricted(id)).toBe(false)
    expect(roleVerification(id, "check").gates[0]?.command).toBe("git diff --check")
    expect((await h.shell(id, "git diff --check", h.root)).content).toBe("")
    expect((await h.shell(id, "git branch --show-current", h.root)).content.trim()).toBe("main")
  })
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(ids).toHaveLength(2)
  expect(ids.every((id) => !verificationBound(id))).toBe(true)
  const [, architect, reviewer] = h.create.mock.calls.map(([input]) => input?.permissions)
  expect(architect).toEqual(architectRules())
  expect(reviewer).toEqual(reviewRules())
})

test("a refused repair scope is reported and durably recorded with its reason", async () => {
  const h = await fixture({ nested: true })
  await h.invoke("repair plans 50 and onwards")
  expect(lastNotice(h)).toContain("no published plan under docs/plans matches")
  expect(h.create).not.toHaveBeenCalled()
  const directory = attemptRecordDirectory(h.root, "repairs")
  const records = await readdir(directory)
  expect(records).toHaveLength(1)
  const record = JSON.parse(await readFile(join(directory, records[0] ?? ""), "utf8"))
  expect(record).toMatchObject({ phase: "refused" })
  expect(record.detail).toContain("no published plan under docs/plans matches")
})

test.each(["check plan 4 against 17", `/${REPAIR_COMMAND_NAME} check plan 4 against 17`])(
  "repair forwards %j and original attachment offsets to the orchestrator and its workers",
  async (text) => {
    const h = await fixture()
    const original = `${text} @evidence @investigation @reviewer`
    const mention = (name: string) => ({
      start: original.indexOf(name),
      end: original.indexOf(name) + name.length,
      text: name,
    })
    const attachments = {
      files: [{ uri: "file:///evidence.md", mention: mention("@evidence") }],
      skills: [{ id: "investigation", mention: mention("@investigation") }],
      agents: [{ name: "reviewer", mention: mention("@reviewer") }],
    }
    await h.invoke(original, "queue", attachments)
    expect(h.prompt.mock.calls[0]?.[0].delivery).toBe("queue")
    expect(h.prompt.mock.calls[0]?.[0].text).toStartWith(`${original}\n\n`)
    expect(h.prompt.mock.calls[0]?.[0]).toMatchObject(attachments)
    expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
    const delegated = h.prompt.mock.calls.filter(
      ([input]) => input.sessionID !== "invoking-session",
    )
    expect(delegated).toHaveLength(EXPECTED_ROLE_TURNS)
    for (const [input] of delegated) {
      expect(input.text).toStartWith(`${original}\n\n`)
      expect({ ...input }).toMatchObject(attachments)
      for (const attachment of [
        ...attachments.files,
        ...attachments.skills,
        ...attachments.agents,
      ]) {
        expect(input.text.slice(attachment.mention.start, attachment.mention.end)).toBe(
          attachment.mention.text,
        )
      }
    }
  },
)

test("an early coordinator continuation does not reuse attachment offsets against rewritten text", async () => {
  const h = await fixture()
  h.endEarlyOnce("I stopped before the host reviewed the repair")
  const text = "repair @evidence"
  const files = [
    {
      uri: "file:///evidence.md",
      mention: { start: text.indexOf("@evidence"), end: text.length, text: "@evidence" },
    },
  ]
  await h.invoke(text, "steer", { files })
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  const turns = h.prompt.mock.calls.filter(([input]) => input.sessionID === "repair-child")
  expect(turns).toHaveLength(2)
  expect(turns[0]?.[0].files).toEqual(files)
  expect(turns[1]?.[0].files).toBeUndefined()
  expect(coordinatorFinishes(h)).toBe(1)
})

async function legacyPlan(root: string): Promise<void> {
  await mkdir(join(root, PLAN_PATH, "tasks"), { recursive: true })
  await writeFile(join(root, PLAN_PATH, "SCOPE.md"), "# Approved legacy scope\n")
  await writeFile(join(root, PLAN_PATH, "STATUS.md"), LEGACY_STATUS)
  await writeFile(join(root, PLAN_PATH, "tasks/0101-ground.md"), TASK)
  await writeFile(
    join(root, "docs/plans/STATUS.md"),
    "| Plan | Title | Status | Tasks | Outcome | Status doc |\n| 0017 | Air view | 📋 Planned | 0/1 | — | status |\n",
  )
  await gitOk(root, ["add", "--", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "chore: seed legacy plan"])
}

test("legacy refusal evidence and overlapping user edits are preserved at command admission", async () => {
  const h = await fixture()
  await legacyPlan(h.root)
  const refusal = await planStatusError(h.root, DEPENDENT, [DEPENDENCY])
  expect(refusal).toContain("is not a recognized plan status")
  await writeFile(join(h.root, PLAN_PATH, "STATUS.md"), "---\nstatus: [broken\n---\nuser edit\n")
  await writeFile(join(h.root, "staged.txt"), "user staged work\n")
  await gitOk(h.root, ["add", "--", "staged.txt"])
  const before = await gitOk(h.root, ["status", "--porcelain"])
  const head = await gitOk(h.root, ["rev-parse", "HEAD"])
  await h.invoke(`check why implementing 18 fails: ${refusal}`)
  expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
  expect(await gitOk(h.root, ["rev-parse", "HEAD"])).toBe(head)
  expect(await readFile(join(h.root, PLAN_PATH, "tasks/0101-ground.md"), "utf8")).toBe(TASK)
})

test.each(["non-repository", "missing location", "unavailable model", "missing selection"])(
  "%s refuses before spawning",
  async (kind) => {
    const h = await fixture({ git: kind !== "non-repository" })
    if (kind === "missing location") {
      h.setInfo({})
    }
    if (kind === "unavailable model") {
      h.models.mockResolvedValue({ data: [] })
    }
    if (kind === "missing selection") {
      h.setInfo({ location: { directory: h.root } })
    }
    await h.invoke("audit", "queue")
    expect(h.create).not.toHaveBeenCalled()
    expect(h.prompt).not.toHaveBeenCalled()
    expect(lastNotice(h)).toStartWith("Makina repair handoff failed:")
  },
)

test("repair admission refuses a named plan that is not published, before spawning workers", async () => {
  const h = await fixture()
  await h.invoke("repair 0009-missing please")
  expect(lastNotice(h)).toContain(
    "refused: repair names plan 0009-missing, which is not a published plan",
  )
  expect(h.create).not.toHaveBeenCalled()
})

test("the orchestrator protocol carries the host-required targets between its contract and the packet", async () => {
  const h = await fixture()
  await h.invoke("repair 0004-target")
  await h.feedback()
  const protocol = h.prompt.mock.calls.find(([input]) => input.sessionID === "repair-child")?.[0]
    .text
  if (!protocol) {
    throw new Error("the orchestrator was never prompted")
  }
  const contract = protocol.indexOf("You are the Makina repair orchestrator")
  const notice = protocol.indexOf(
    "# Host-required repair targets\n0004-target: the independent review must name every one",
  )
  const packet = protocol.indexOf("# Worker repair protocol")
  expect(protocol.startsWith("repair 0004-target")).toBe(true)
  expect(contract).toBeGreaterThan(0)
  expect(notice).toBeGreaterThan(contract)
  expect(packet).toBeGreaterThan(notice)
})
