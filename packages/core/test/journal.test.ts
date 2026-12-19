/** The journal: what each source records in it, how it is written, and which instance an entry belongs to. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runGates } from "../src/gates.ts"
import { git } from "../src/git.ts"
import { registryKey } from "../src/hostRegistry.ts"
import { serviceRequest } from "../src/httpClient.ts"
import {
  createJournal,
  currentJournal,
  journalEvent,
  journalFailure,
  journalPointer,
  journalSessionLine,
  journalSessionRecord,
  journalTranscript,
  registerJournal,
  unregisterJournal,
  withJournal,
} from "../src/journal.ts"
import { journalRoot, openJournal } from "../src/journalOpen.ts"
import { REDACTED } from "../src/journalRedaction.ts"
import { MAX_JOURNAL_SEGMENT_BYTES, MAX_JOURNAL_SEGMENTS } from "../src/journalWriter.ts"
import { noop } from "../src/noop.ts"
import { runShell } from "../src/runShell.ts"
import { withRunTiming } from "../src/runTiming.ts"
import { repoKey } from "../src/stateHome.ts"
import { withEnv, withStateHome } from "./env.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { FAST_LIMITS, withService } from "./httpServer.ts"
import { journalEntries, journalOfType, testJournal } from "./journalFixture.ts"
import { gitFixture } from "./verificationFixtures.ts"

const scratch = scratchDirectories("makina-journal-work-")
const SECRET = "ordinary-looking-secret-value"
const SECRET_VARIABLE = "FIXTURE_SERVICE_TOKEN"
/** The stream of a session whose id cannot name a file, named by its hash. */
const HASHED_STREAM = /sessions\/[0-9a-f]{64}$/u

/** The journals other tests of this process left loaded, put back after a test that needs none. */
const globals = globalThis as unknown as Record<symbol, unknown>
const JOURNALS = registryKey("journal")
const loaded = globals[JOURNALS]
afterEach(() => {
  globals[JOURNALS] = loaded
})

test("the journal separates checkout and input scans, gate waiting, execution and proof reuse", async () => {
  const { root, gate } = await gitFixture(scratch)
  const journal = await testJournal()
  const check = { ...gate, command: "test -s in.txt" }
  const sweep = () => runGates([check], root, noop, { rejectCheckoutChanges: true })
  await withJournal(journal, async () => {
    await Promise.all([
      withRunTiming("busy", async () => {
        expect((await sweep())[0]?.passed).toBe(true)
        expect((await sweep())[0]?.reused).toBe(true)
      }),
      withRunTiming("failed", () => Promise.reject(new Error("interrupted"))).catch(noop),
    ])
  })
  const entries = (type: string) => journalOfType(journal.directory, type)
  expect(await entries("run.timing")).toMatchObject([
    { plan: "failed", commands: 0, scans: 0, reused: 0 },
    { plan: "busy", commands: 1, scans: expect.any(Number), reused: 1, wallMs: expect.any(Number) },
  ])
  expect(await entries("gate.command")).toMatchObject([
    { gate: check.name, waitMs: expect.any(Number), ms: expect.any(Number) },
  ])
  expect(await entries("gate.sweep")).toMatchObject([
    { checked: 1, reused: 0 },
    { checked: 1, reused: 1 },
  ])
  expect((await entries("checkout.snapshot"))[0]).toMatchObject({
    files: 2,
    stage: "proof",
    gitMs: expect.any(Number),
    pathsMs: expect.any(Number),
    readMs: expect.any(Number),
    frameMs: expect.any(Number),
    ms: expect.any(Number),
  })
  expect((await entries("proof.inputs"))[0]).toMatchObject({ entries: 1, ms: expect.any(Number) })
})

test("an event is written behind the journal's opening facts", async () => {
  const journal = await testJournal()
  withJournal(journal, () => journalEvent("stage", { task: "one" }))
  const entries = await journalEntries(journal.directory)
  expect(entries.map((entry) => entry.type)).toEqual(["journal", "stage"])
  expect(entries[0]).toMatchObject({ test: true })
  expect(entries[1]).toMatchObject({ task: "one" })
  expect(typeof entries[1]?.at).toBe("string")
})

test("a Git command, a shell command and a service request are journaled with what they answered, without secrets", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const journal = await testJournal()
  await withEnv({ [SECRET_VARIABLE]: SECRET }, () =>
    withService(
      () => Response.json({ echoed: SECRET }),
      (service) =>
        withJournal(journal, async () => {
          await git(root, ["rev-parse", "--is-inside-work-tree"])
          await runShell(root, `echo said ${SECRET}`)
          await serviceRequest(
            {
              service: "GitHub",
              method: "GET",
              url: service.url("/items"),
              headers: { authorization: "token never-written-header" },
            },
            FAST_LIMITS,
          )
        }),
    ),
  )
  const [command] = await journalOfType(journal.directory, "git")
  expect(command).toMatchObject({ cwd: root, code: 0, stdout: "true\n" })
  const shells = await journalOfType(journal.directory, "shell")
  expect(shells.at(-1)).toMatchObject({ workdir: root, code: 0, output: `said ${REDACTED}` })
  const [request] = await journalOfType(journal.directory, "http")
  expect(request).toMatchObject({ method: "GET", status: 200, reply: { echoed: REDACTED } })
  const text = await readFile(join(journal.directory, "events.0001.jsonl"), "utf8")
  expect(text).not.toContain(SECRET)
  expect(text).not.toContain("never-written-header")
})

test("a failure keeps its message, stack and cause", async () => {
  const journal = await testJournal()
  const error = new Error("the outer step failed", { cause: new TypeError("the inner reason") })
  withJournal(journal, () => journalFailure("run", error, { plan: "0001-plan" }))
  const [failure] = await journalOfType(journal.directory, "failure")
  expect(failure).toMatchObject({
    where: "run",
    plan: "0001-plan",
    error: { message: "the outer step failed", cause: { name: "TypeError" } },
  })
  expect(JSON.stringify(failure)).toContain("journal.test.ts")
})

test("a role session's lines are kept with their direction, and its host's records once for each state", async () => {
  const journal = await testJournal()
  withJournal(journal, () => {
    journalSessionLine("role-1", "sent", '{"type":"user"}')
    journalSessionLine("role-1", "received", "not json")
    journalSessionRecord("ses/odd", "m1", { text: "partial" })
    journalSessionRecord("ses/odd", "m1", { text: "partial" })
    journalSessionRecord("ses/odd", "m1", { text: "whole" })
  })
  expect(await journalEntries(journal.directory, "sessions/role-1")).toMatchObject([
    { direction: "sent", record: { type: "user" } },
    { direction: "received", record: "not json" },
  ])
  const hashed = [...journal.streams.keys()].find((key) => HASHED_STREAM.test(key))
  expect(await journalEntries(journal.directory, hashed)).toMatchObject([
    { record: { text: "partial" } },
    { record: { text: "whole" } },
  ])
})

test("a record that cannot be spelled as JSON never fails the work, and is counted as lost", async () => {
  const journal = await testJournal()
  const record: Record<string, unknown> = {}
  record.itself = record
  withJournal(journal, () => journalSessionRecord("role-1", "m1", record))
  withJournal(journal, () => journalEvent("next"))
  expect(await journalOfType(journal.directory, "next")).toMatchObject([{ lostBefore: 1 }])
})

test("a host's transcript is copied into the journal without secrets, and a missing one is noted", async () => {
  const journal = await testJournal()
  const source = join(await scratch(), "agent.jsonl")
  await writeFile(source, `{"text":"${SECRET}"}\n`)
  await withEnv({ [SECRET_VARIABLE]: SECRET }, () =>
    withJournal(journal, async () => {
      await journalTranscript("role-2", source)
      await journalTranscript("role-3", `${source}.absent`)
    }),
  )
  const copy = join(journal.directory, "sessions", "role-2.transcript.jsonl")
  expect(await readFile(copy, "utf8")).toBe(`{"text":"${REDACTED}"}\n`)
  expect(await journalOfType(journal.directory, "transcript.missing")).toMatchObject([
    { sessionId: "role-3" },
  ])
})

test("an entry that cannot be written reaches nothing, and the next one written says how many were lost", async () => {
  const journal = await testJournal()
  await mkdir(join(journal.directory, ".."), { recursive: true })
  await writeFile(journal.directory, "a file where the journal's folder belongs")
  expect(() => withJournal(journal, () => journalEvent("unwritable"))).not.toThrow()
  await rm(journal.directory)
  withJournal(journal, () => journalEvent("written"))
  const entries = await journalEntries(journal.directory)
  expect(entries.map((entry) => entry.type)).toEqual(["journal", "written"])
  expect(entries[0]).toMatchObject({ lostBefore: 1 })
})

test("a full stream starts its next file, keeps its first and drops the oldest of the rest", async () => {
  const journal = await testJournal()
  withJournal(journal, () => journalEvent("first"))
  const file = (number: number) => join(journal.directory, `events.000${number}.jsonl`)
  await writeFile(file(2), "dropped\n")
  journal.streams.set("events", { number: MAX_JOURNAL_SEGMENTS, bytes: MAX_JOURNAL_SEGMENT_BYTES })
  withJournal(journal, () => journalEvent("next"))
  expect(await readFile(file(MAX_JOURNAL_SEGMENTS + 1), "utf8")).toContain('"next"')
  expect(await readFile(file(1), "utf8")).toContain('"first"')
  await expect(readFile(file(2), "utf8")).rejects.toThrow()
})

test("the pointer names the journal's folder once something is in it, and says to look through it", async () => {
  const journal = await testJournal()
  expect(withJournal(journal, () => journalPointer())).toBe("")
  const pointer = withJournal(journal, () => {
    journalEvent("failure")
    return journalPointer()
  })
  expect(pointer).toContain(`A full record of this is in ${journal.directory}.`)
  expect(pointer).toContain("look through it first")
})

test("outside any scope an entry goes to the only loaded journal, to the shared one among several, and nowhere with none", async () => {
  delete globals[JOURNALS]
  expect(currentJournal()).toBeUndefined()
  const [first, second, shared] = [await testJournal(), await testJournal(), await testJournal()]
  registerJournal(first, shared)
  expect(currentJournal()).toBe(first)
  registerJournal(second, shared)
  expect(currentJournal()).toBe(shared)
  expect(withJournal(second, () => currentJournal())).toBe(second)
  unregisterJournal(first)
  unregisterJournal(second)
  expect(currentJournal()).toBeUndefined()
})

test("a journal opens under the state home in its repository's folder, stating the checkout, its Git and its settings", async () => {
  const root = await scratch()
  await initTestRepository(root)
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".makina", "factory.toml"), 'base_branch = "main"\n')
  delete globals[JOURNALS]
  await withStateHome("journal-state-", async () => {
    const journal = await openJournal(root)
    journalEvent("loaded")
    unregisterJournal(journal)
    expect(journal.directory).toStartWith(join(journalRoot(), repoKey(root)))
    const [opening] = await journalOfType(journal.directory, "journal")
    expect(opening).toMatchObject({ directory: root, settings: 'base_branch = "main"\n' })
    expect(opening?.git).toStartWith("git version")
    expect(createJournal(journal.directory, {}).started).toBe(false)
  })
})
