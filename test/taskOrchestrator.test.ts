import { expect, test } from "bun:test"
import { type SessionApi, takeActivityWarnings } from "../src/sessions.ts"
import {
  delegateTaskRole,
  finishTaskOrchestrator,
  orchestratorStage,
  type TaskOrchestrator,
} from "../src/taskOrchestrator.ts"

const OVERSIZED_INSTRUCTIONS = 4001

function fixture(reply: (text: string, sessionId: string) => string) {
  const prompts: Array<{ sessionID: string; text: string }> = []
  const created: Record<string, unknown>[] = []
  const notices: Record<string, unknown>[] = []
  const titles: Array<{ sessionID: string; title: string }> = []
  const interrupted: string[] = []
  const messages = new Map<string, unknown[]>()
  const api: SessionApi = {
    create: (input) => {
      created.push(input ?? {})
      return Promise.resolve({ id: "architect" })
    },
    get: () => Promise.resolve({ location: { directory: "/owned/worktree" } }),
    move: () => Promise.resolve(),
    remove: () => Promise.reject(new Error("must retain completed transcripts")),
    prompt: (input) => {
      prompts.push(input)
      const answer = reply(input.text, input.sessionID)
      const turns = messages.get(input.sessionID) ?? []
      turns.push({ id: input.id, type: "user", content: [{ type: "text", text: input.text }] })
      turns.push({
        id: `${input.id}-reply`,
        type: "assistant",
        content: [{ type: "text", text: answer }],
      })
      messages.set(input.sessionID, turns)
      return Promise.resolve({ id: input.id })
    },
    wait: () => Promise.resolve(),
    context: ({ sessionID }) => Promise.resolve(messages.get(sessionID) ?? []),
    synthetic: (input) => {
      notices.push(input)
      return Promise.resolve()
    },
    update: (input) => {
      titles.push(input)
      return Promise.resolve()
    },
    interrupt: ({ sessionID }) => {
      interrupted.push(sessionID)
      return Promise.resolve()
    },
  }
  const task = taskFor(api)
  return { task, api, prompts, created, notices, titles, interrupted }
}

function taskFor(api: SessionApi): TaskOrchestrator {
  return {
    api,
    id: "orchestrator",
    parentId: "main",
    slug: "add-result",
    brief: "Approved task and proof; work only in /owned/worktree.",
    spawn: {
      parentID: "main",
      title: "add-result",
      directory: "/owned/worktree",
      agent: "build",
      model: "test/main#high",
      permissions: [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "deny" },
      ],
    },
    architectModel: "test/architect",
    turns: { retries: 0, backoffMs: 0 },
  }
}

test("orchestrator delegates with approved context and bounded, focused worker instructions", async () => {
  const h = fixture(
    () =>
      `\`\`\`json\n${JSON.stringify({ role: "reviewer", instructions: "Verify the proof independently." })}\n\`\`\``,
  )
  expect(await delegateTaskRole(h.task, "reviewer", "review evidence")).toBe(
    "review evidence\n\n# Task orchestrator delegation\nVerify the proof independently.",
  )
  expect(h.prompts[0]).toMatchObject({ sessionID: "orchestrator" })
  expect(h.prompts[0]?.text).toContain(h.task.brief)
  expect(h.prompts[0]?.text).toContain("never implement or approve it yourself")
  expect(h.created).toEqual([])
})

test("one read-only architect consultation is nested under the task and returned to its coordinator", async () => {
  const h = fixture((text, sessionId) => {
    if (sessionId === "architect") return "Use the existing boundary."
    if (text.includes("Architect guidance:"))
      return '{"role":"developer","instructions":"Use the existing boundary and prove it."}'
    return '{"role":"architect","instructions":"Which boundary owns this change?"}'
  })
  expect(await delegateTaskRole(h.task, "developer", "develop packet")).toContain(
    "Use the existing boundary and prove it.",
  )
  expect(h.created).toHaveLength(1)
  expect(h.created[0]).toMatchObject({
    parentID: "orchestrator",
    title: "add-result — architect",
    model: { providerID: "test", id: "architect" },
  })
  expect(h.created[0]?.permissions).toEqual([
    { action: "edit", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
  ])
  expect(h.prompts.at(-1)?.text).toContain("Architect guidance:\nUse the existing boundary.")
  expect(h.interrupted).toEqual(["architect"])
  expect(
    h.notices.some(
      (notice) =>
        notice.sessionID === "orchestrator" && String(notice.text).includes("Architect guidance:"),
    ),
  ).toBe(true)
})

test("architect requests cannot recurse or bypass the required developer", async () => {
  const h = fixture(() => '{"role":"architect","instructions":"Consult again."}')
  await expect(delegateTaskRole(h.task, "developer", "packet")).rejects.toThrow(
    "no valid developer delegation",
  )
  expect(h.created).toHaveLength(1)
  expect(h.interrupted).toEqual(["architect"])
})

test.each([
  "not JSON",
  "null",
  "[]",
  '{"role":"developer"}',
  '{"role":"architect","instructions":"skip review"}',
  JSON.stringify({ role: "reviewer", instructions: "x".repeat(OVERSIZED_INSTRUCTIONS) }),
])("invalid reviewer delegation fails closed after one format retry: %s", async (text) => {
  const h = fixture(() => text)
  await expect(delegateTaskRole(h.task, "reviewer", "packet")).rejects.toThrow(
    "no valid reviewer delegation",
  )
  expect(h.prompts).toHaveLength(2)
  expect(h.created).toEqual([])
})

test("one format correction can recover without changing the required role", async () => {
  const h = fixture((text) =>
    text.startsWith("Invalid task delegation")
      ? '{"role":"reviewer","instructions":"Check proof."}'
      : "invalid",
  )
  expect(await delegateTaskRole(h.task, "reviewer", "packet")).toContain("Check proof.")
  expect(h.prompts).toHaveLength(2)
})

test("stages and verified task reports reach the main chat without deleting evidence", async () => {
  const h = fixture(() => "Proof passed; independent review accepted.")
  await orchestratorStage(h.task, "review")
  expect(h.notices[0]?.description).toBe("Task add-result: review.")
  await finishTaskOrchestrator(h.task, { ok: true, detail: "landed as abc" })
  expect(h.titles).toEqual([
    { sessionID: "orchestrator", title: "add-result — review" },
    { sessionID: "orchestrator", title: "add-result — done" },
  ])
  expect(h.notices.at(-1)).toMatchObject({
    sessionID: "main",
    resume: false,
    metadata: { role: "orchestrator", stage: "done", task: "add-result" },
  })
  expect(h.notices.at(-1)?.text).toContain("landed as abc")
  expect(h.notices.at(-1)?.description).toBe(
    "Task add-result done: landed as abc\nProof passed; independent review accepted.",
  )
  expect(h.interrupted).toEqual(["orchestrator"])
})

test("summary and title failures preserve the verified outcome and surface diagnostics", async () => {
  const h = fixture(() => {
    throw new Error("summary unavailable")
  })
  h.api.update = () => Promise.reject(new Error("title unavailable"))
  await finishTaskOrchestrator(h.task, { ok: false, detail: "gates failed" })
  expect(h.notices.at(-1)?.text).toContain("Task add-result failed: gates failed")
  expect(h.notices.at(-1)?.text).toContain("Orchestrator summary unavailable")
  expect(takeActivityWarnings(h.api, "main")).toEqual(["Error: title unavailable"])
  expect(h.interrupted).toEqual(["orchestrator"])
})

test("nested delivery diagnostics are folded into the main report", async () => {
  const consultation = fixture((text, id) =>
    id === "architect"
      ? "advice"
      : JSON.stringify({
          role: text.includes("Architect guidance:") ? "developer" : "architect",
          instructions: "coordinate",
        }),
  )
  consultation.api.synthetic = (input) =>
    input.sessionID === "orchestrator"
      ? Promise.reject(new Error("nested delivery failed"))
      : Promise.resolve()
  await delegateTaskRole(consultation.task, "developer", "packet")
  await finishTaskOrchestrator(consultation.task, { ok: true, detail: "landed" })
  expect(takeActivityWarnings(consultation.api, "main")).toEqual(["Error: nested delivery failed"])
  expect(takeActivityWarnings(consultation.api, "orchestrator")).toEqual([])
})
