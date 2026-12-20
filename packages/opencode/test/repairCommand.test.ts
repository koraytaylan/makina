/** Repair command admission: the announced workflow, the pinned role models, forwarded requests and refusals before spawning. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { attemptRecordDirectory } from "@makina/core/attemptRecord.ts"
import { REPAIR_COMMAND_NAME } from "@makina/core/commandText.ts"
import { PARENT_ID_KEY, PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { createPlanningBranch } from "@makina/core/planningBranch.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { planStatusError } from "@makina/core/statusDependencies.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import {
  roleVerification,
  UNBOUND_VERIFICATION_ERROR,
  verificationShellRestricted,
} from "@makina/core/verification.ts"
import {
  architectRules,
  closeRepairFixtures,
  EXPECTED_ROLE_TURNS,
  fixture,
  lastNotice,
  reviewRules,
} from "./repairCommandFixture.ts"

const REPAIR_SCOPE_REFUSAL = /repair (?:scope|names plans 99)/u
const DEPENDENCY = "0017-air-view-currents-winds-and-thermals"
const DEPENDENT = "0018-sculpted-aeolia"
const PLAN_PATH = `docs/plans/${DEPENDENCY}`
const LEGACY_STATUS = "# Plan 0017\n\n- **Status:** 📋 Planned.\n"
const TASK = '---\nid: ground\nstatus: planned\nmerged_as: ""\ngated: false\n---\n# Ground\n'

afterEach(closeRepairFixtures)

test("a planning reference never swallows another plan selector, and instructions never select a batch", async () => {
  await withStateHome("repair-batch-state-", async () => {
    const h = await fixture()
    const batch = await createPlanningBranch(h.root, "math-tools", "main", [
      { slug: "math-core", objective: "Provide integer addition", dependsOn: [] },
    ])
    const draft = `planning:math-tools/${batch.plans[0].slug}`
    const before = await gitOk(batch.directory, ["status", "--porcelain"])
    const mixed = [`${draft} and plan 4`, `4,${draft}`, `all, ${draft}`]
    await forEachSequentially(mixed, async (request) => {
      await h.invoke(request)
      expect(lastNotice(h)).toContain("name one scope per repair")
    })
    expect(h.prompt).not.toHaveBeenCalled()
    expect(h.create).not.toHaveBeenCalled()
    expect(await gitOk(batch.directory, ["status", "--porcelain"])).toBe(before)
    await h.invoke(`${draft} -- compare plan 4`)
    const scope = `Repair targets: ${batch.branch} (${batch.plans[0].slug}).`
    expect(h.prompt.mock.calls[0]?.[0].text).toContain(scope)
    await h.invoke(`4 -- compare ${draft}`)
    expect(h.prompt.mock.calls.at(-1)?.[0].text).toContain("Repair targets: 0004-target.")
  })
})

test.each(["4,99", "plan 4 and plan 99", "4 --bad", "from 2 failing tests", "planning:missing"])(
  "ambiguous or incomplete repair %j refuses before a handoff, worker or checkout edit",
  async (text) => {
    const h = await fixture()
    const before = await gitOk(h.root, ["status", "--porcelain"])
    await h.invoke(text)
    expect(lastNotice(h)).toMatch(REPAIR_SCOPE_REFUSAL)
    expect(h.create).not.toHaveBeenCalled()
    expect(h.prompt).not.toHaveBeenCalled()
    expect(await gitOk(h.root, ["status", "--porcelain"])).toBe(before)
  },
)

test.each(["", `/${REPAIR_COMMAND_NAME}`, REPAIR_COMMAND_NAME, " /MAKINA-REPAIR \n"])(
  "repair %j spawns no session and announces the reviewed workflow without blocking",
  async (text) => {
    const h = await fixture({ nested: true })
    await h.invoke(text)
    expect(h.create).not.toHaveBeenCalled()
    expect(h.prompt).toHaveBeenCalledTimes(1)
    expect(h.contextMessages).not.toHaveBeenCalled()
    const coordination = h.prompt.mock.calls[0]?.[0].text
    expect(coordination).toContain("Makina has admitted this repair and drives it itself")
    expect(coordination).not.toContain("developer")
    expect(coordination).toContain("another architect")
    expect(coordination).toContain("architect")
    expect(coordination).toContain("makina_repair_feedback exactly once")
    expect(coordination).toContain("update them based on this workflow's verified feedback")
    // Admission is shown to the main chat: every notice is a repair admission step.
    const admissionNotices = h.synthetic.mock.calls.map(([input]) => input.description)
    expect(admissionNotices.every((notice) => (notice ?? "").startsWith("Repair "))).toBe(true)
    expect(await gitOk(h.root, ["status", "--porcelain"])).toBe("")
  },
)

test("the host runs repair then independent review architects and relays verified evidence", async () => {
  const h = await fixture()
  await h.invoke("repair plan 4")
  const result = JSON.parse((await h.feedback()).content)
  expect(result.ok).toBe(true)
  expect(result.feedback).toContain("Repair verified")
  expect(result.feedback).toContain("Repair journal:")
  const created = h.create.mock.calls.map(([input]) => input)
  expect(created.map((input) => input?.title)).toEqual([
    "Architect: Makina repair · test/main#high",
    "Architect review: Makina repair · test/main#high",
  ])
  expect(created.every((input) => input?.[PARENT_ID_KEY] === "invoking-session")).toBe(true)
  expect(created[0]).toMatchObject({
    agent: "build",
    model: { [PROVIDER_ID_KEY]: "test", id: "main", variant: "high" },
    location: { directory: h.root },
  })
  expect(created[0]?.permissions).toEqual(architectRules())
  expect(created[1]?.permissions).toEqual(reviewRules())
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
      'developer = "test/developer#careful"',
      'reviewer = "test/reviewer"',
      'architect = "test/architect"',
      "",
    ].join("\n"),
  )
  await h.invoke()
  expect(JSON.parse((await h.feedback()).content).ok).toBe(true)
  expect(h.create.mock.calls.map(([input]) => input?.model)).toEqual([
    { [PROVIDER_ID_KEY]: "test", id: "architect" },
    { [PROVIDER_ID_KEY]: "test", id: "architect" },
  ])
  expect(h.create.mock.calls.map(([input]) => input?.title)).toEqual([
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
  for (const id of ids) {
    expect(() => roleVerification(id)).toThrow(UNBOUND_VERIFICATION_ERROR)
  }
  const [architect, reviewer] = h.create.mock.calls.map(([input]) => input?.permissions)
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
  "repair forwards %j and original attachment offsets to its workers",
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

test("a repair role's brief carries the host-required targets after the repair packet", async () => {
  const h = await fixture()
  await h.invoke("4 -- compare plan 99")
  await h.feedback()
  const brief = h.prompt.mock.calls.find(([input]) => input.sessionID === "repair-role-1")?.[0].text
  if (!brief) {
    throw new Error("the repair architect was never prompted")
  }
  const packet = brief.indexOf("You are a Makina repair specialist")
  const notice = brief.indexOf(
    "# Host-required repair targets\n0004-target: the independent review must name every one",
  )
  expect(brief.startsWith("4 -- compare plan 99")).toBe(true)
  expect(brief).toContain("Repair only these plans.")
  expect(packet).toBeGreaterThan(0)
  expect(notice).toBeGreaterThan(packet)
})
