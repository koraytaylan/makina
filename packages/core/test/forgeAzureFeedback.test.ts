import { expect, test } from "bun:test"
import { MAX_NOTE_CHARACTERS } from "../src/azureFeedback.ts"
import { MAX_FEEDBACK_NOTES } from "../src/feedbackBatch.ts"
import { azureForge } from "../src/forgeAzure.ts"
import { FAKE_AZURE_LIMITS, type FakeAzureRepos, withFakeAzureRepos } from "./fakeAzureRepos.ts"
import { jsonReply, rejectionOf } from "./httpServer.ts"

const PROJECT = "My Project"
const REPOSITORY = "name"
const ADA = { uniqueName: "ada@example.test" }
const BOB = { uniqueName: "bob@example.test" }
/** The identity makina's token belongs to. */
const BOT = { uniqueName: "makina-bot@example.test" }
/** A line a thread is on. */
const NOTE_LINE = 3
const CURSOR = "2026-03-01T10:00:00.000Z"
const BEFORE = "2026-03-01T09:00:00.000Z"
const AFTER = "2026-03-01T11:00:00.000Z"
const LATER = "2026-03-01T12:00:00.000Z"
/** The id of the fifth thread of a pull request, the one left pending. */
const PENDING_THREAD = 5

type Forge = ReturnType<typeof azureForge>

function forgeFor(azure: FakeAzureRepos, reviewers: readonly string[]): Forge {
  return azureForge(azure.connection, reviewers, FAKE_AZURE_LIMITS)
}

function withFeedback(
  body: (azure: FakeAzureRepos, forge: Forge, id: number) => Promise<void>,
): Promise<void> {
  const options = { project: PROJECT, repository: REPOSITORY, token: "test-token" }
  return withFakeAzureRepos(options, (azure) => {
    const id = azure.addPullRequest({ sourceBranch: "plan/one" })
    return body(azure, forgeFor(azure, [ADA.uniqueName]), id)
  })
}

test("only the named reviewers are trusted, compared without regard to case, and others' text is never answered", async () => {
  await withFeedback(async (azure, _forge, id) => {
    const forge = forgeFor(azure, ["ADA@Example.test", "  "])
    azure.addThread(id, {
      author: { uniqueName: "Ada@example.TEST" },
      content: "Mixed case",
      at: AFTER,
    })
    azure.addThread(id, { author: ADA, content: "Developer", at: LATER })
    azure.addThread(id, { author: BOB, content: "Not a reviewer", at: AFTER })
    const feedback = await forge.feedback(id, { after: CURSOR, own: [] })
    expect(feedback.notes.map((note) => note.body)).toEqual(["Mixed case", "Developer"])
    expect(JSON.stringify(feedback)).not.toContain("Not a reviewer")
    expect(azure.requests.map((request) => request.method)).toEqual(["GET"])
  })
})

test("with no reviewers nothing is trusted and nothing is requested, the cursor as given", async () => {
  await withFeedback(async (azure, _forge, id) => {
    const forge = forgeFor(azure, [])
    azure.addThread(id, { author: ADA, content: "Rename it", at: AFTER })
    expect(await forge.feedback(id, { after: CURSOR, own: [] })).toEqual({
      changesRequested: false,
      notes: [],
      cursor: CURSOR,
    })
    expect(await forge.feedback(id, { after: undefined, own: [] })).toEqual({
      changesRequested: false,
      notes: [],
      cursor: undefined,
    })
    expect(azure.requests).toEqual([])
  })
})

test("changes are requested by an active or pending thread, never by a resolved one", async () => {
  await withFeedback(async (azure, forge, id) => {
    azure.addThread(id, { author: ADA, content: "Done", at: AFTER }, { status: "closed" })
    azure.addThread(id, { author: ADA, content: "Fixed", at: AFTER }, { status: "fixed" })
    azure.addThread(id, { author: ADA, content: "Won't fix", at: AFTER }, { status: "wontFix" })
    azure.addThread(id, { author: ADA, content: "No status", at: AFTER }, { status: null })
    expect((await forge.feedback(id, { after: CURSOR, own: [] })).changesRequested).toBe(false)
    azure.addThread(id, { author: ADA, content: "Waiting", at: LATER }, { status: "pending" })
    expect((await forge.feedback(id, { after: CURSOR, own: [] })).changesRequested).toBe(true)
    azure.setThreadStatus(id, PENDING_THREAD, "closed")
    expect((await forge.feedback(id, { after: CURSOR, own: [] })).changesRequested).toBe(false)
    azure.addThread(id, { author: ADA, content: "Rename it", at: LATER })
    const feedback = await forge.feedback(id, { after: CURSOR, own: [] })
    expect(feedback.changesRequested).toBe(true)
    expect(feedback.notes.map((note) => note.body)).toEqual([
      "Done",
      "Fixed",
      "Won't fix",
      "No status",
      "Waiting",
      "Rename it",
    ])
  })
})

test("an active thread asks for changes only through a trusted comment after the cursor", async () => {
  await withFeedback(async (azure, forge, id) => {
    const thread = azure.addThread(id, { author: ADA, content: "Old", at: BEFORE })
    azure.reply(id, thread, { author: BOB, content: "Untrusted reply", at: AFTER })
    expect(await forge.feedback(id, { after: CURSOR, own: [] })).toEqual({
      changesRequested: false,
      notes: [],
      cursor: AFTER,
    })
    azure.reply(id, thread, { author: ADA, content: "Still wrong", at: LATER })
    const feedback = await forge.feedback(id, { after: AFTER, own: [] })
    expect(feedback.changesRequested).toBe(true)
    expect(feedback.notes.map((note) => note.body)).toEqual(["Still wrong"])
    expect(feedback.cursor).toBe(LATER)
  })
})

test("system and code change comments, deleted comments and threads, and blank comments are never feedback", async () => {
  await withFeedback(async (azure, forge, id) => {
    azure.addSystemComment(id, "updated the source branch", LATER)
    const thread = azure.addThread(
      id,
      { author: ADA, content: "Real", at: AFTER },
      { status: "closed" },
    )
    azure.reply(id, thread, { author: ADA, content: "Changed", at: LATER, type: "codeChange" })
    azure.reply(id, thread, { author: ADA, content: "Removed", at: LATER, deleted: true })
    azure.reply(id, thread, { author: ADA, content: " \n\t", at: LATER })
    azure.addThread(id, { author: ADA, content: "Gone", at: LATER }, { deleted: true })
    const feedback = await forge.feedback(id, { after: CURSOR, own: [] })
    expect(feedback.notes.map((note) => note.body)).toEqual(["Real"])
    expect(feedback.changesRequested).toBe(false)
    expect(feedback.cursor).toBe(AFTER)
  })
})

test("a comment the host posted is left out by the id its post answered, never by its text", async () => {
  // The token's account is a named reviewer, so nothing but the id tells its comment from another's.
  await withFeedback(async (azure, _forge, id) => {
    const forge = forgeFor(azure, [ADA.uniqueName, BOT.uniqueName])
    const posted = await forge.comment(id, "Delivered.")
    azure.addThread(id, { author: ADA, content: "Delivered." })
    const authors = async (own: readonly string[]) =>
      (await forge.feedback(id, { after: undefined, own })).notes.map((note) => note.author)
    expect(await authors([])).toEqual([BOT.uniqueName, ADA.uniqueName])
    expect(await authors([posted])).toEqual([ADA.uniqueName])
    expect(await authors(["1", `${posted}0`, "1:2"])).toEqual([BOT.uniqueName, ADA.uniqueName])
  })
})

test("the host's own resolved thread is never a request for changes, even when it is not named", async () => {
  await withFeedback(async (azure, _forge, id) => {
    const forge = forgeFor(azure, [BOT.uniqueName])
    await forge.comment(id, "Delivered.")
    const feedback = await forge.feedback(id, { after: undefined, own: [] })
    expect(feedback.changesRequested).toBe(false)
    expect(feedback.notes.map((note) => note.body)).toEqual(["Delivered."])
  })
})

test("the cursor moves past untrusted activity, and stays as given when nothing newer was read", async () => {
  await withFeedback(async (azure, forge, id) => {
    expect(await forge.feedback(id, { after: undefined, own: [] })).toEqual({
      changesRequested: false,
      notes: [],
      cursor: undefined,
    })
    azure.addThread(id, { author: BOB, content: "Drive-by", at: AFTER })
    expect((await forge.feedback(id, { after: undefined, own: [] })).cursor).toBe(AFTER)
    expect((await forge.feedback(id, { after: "2026-03-01T11:00:00Z", own: [] })).cursor).toBe(
      "2026-03-01T11:00:00Z",
    )
    expect((await forge.feedback(id, { after: LATER, own: [] })).cursor).toBe(LATER)
  })
})

test("timestamps given with an offset or seven fraction digits are read in UTC, ordered and compared as such", async () => {
  await withFeedback(async (azure, forge, id) => {
    azure.addThread(id, { author: ADA, content: "Eastern", at: "2026-03-01T13:30:00+02:00" })
    azure.addThread(id, { author: ADA, content: "Zulu", at: "2026-03-01T11:00:00.2500000Z" })
    azure.addThread(id, { author: ADA, content: "Western", at: "2026-03-01T05:00:00-05:00" })
    const feedback = await forge.feedback(id, { after: "2026-03-01T11:00:00+01:00", own: [] })
    expect(feedback.notes.map((note) => [note.body, note.at])).toEqual([
      ["Zulu", "2026-03-01T11:00:00.250Z"],
      ["Eastern", "2026-03-01T11:30:00.000Z"],
    ])
    expect(feedback.cursor).toBe("2026-03-01T11:30:00.000Z")
  })
})

test("notes are oldest first, ties by id, with a thread's file, without its leading slash, and line", async () => {
  await withFeedback(async (azure, forge, id) => {
    azure.addThread(
      id,
      { author: ADA, content: "On a line", at: AFTER },
      { file: "src/a.ts", line: NOTE_LINE },
    )
    azure.addThread(id, { author: ADA, content: "On a file", at: AFTER }, { file: "src/b.ts" })
    azure.addThread(id, { author: ADA, content: "Earlier", at: CURSOR })
    const { notes } = await forge.feedback(id, { after: BEFORE, own: [] })
    expect(notes).toEqual([
      { id: "3:1", author: ADA.uniqueName, at: CURSOR, body: "Earlier" },
      {
        id: "1:1",
        author: ADA.uniqueName,
        at: AFTER,
        body: "On a line",
        file: "src/a.ts",
        line: NOTE_LINE,
      },
      { id: "2:1", author: ADA.uniqueName, at: AFTER, body: "On a file", file: "src/b.ts" },
    ])
    expect(azure.requests[0]?.path).toBe(
      `/org/My%20Project/_apis/git/repositories/name/pullrequests/${id}/threads`,
    )
  })
})

test("the first batch keeps the oldest notes and leaves the rest for the next read", async () => {
  await withFeedback(async (azure, forge, id) => {
    const thread = azure.addThread(id, {
      author: ADA,
      content: "x".repeat(MAX_NOTE_CHARACTERS + 1),
      at: AFTER,
    })
    for (const index of Array.from({ length: MAX_FEEDBACK_NOTES }, (_, value) => value)) {
      azure.reply(id, thread, { author: ADA, content: `Reply ${index}`, at: LATER })
    }
    const first = await forge.feedback(id, { after: CURSOR, own: [] })
    expect(first.notes).toHaveLength(MAX_FEEDBACK_NOTES)
    expect(first.notes[0]?.body).toContain("characters omitted")
    expect(first.cursor).toBe(CURSOR)
    const next = await forge.feedback(id, {
      after: first.cursor,
      own: [],
      answered: first.answered,
    })
    expect(next.notes.map((note) => note.body)).toEqual([`Reply ${MAX_FEEDBACK_NOTES - 1}`])
    expect(next.cursor).toBe(LATER)
    azure.reply(id, thread, {
      author: ADA,
      content: "x".repeat(MAX_NOTE_CHARACTERS + 1),
      at: "2026-03-02T00:00:00Z",
    })
    const cut = (await forge.feedback(id, { after: LATER, own: [] })).notes[0]?.body ?? ""
    expect(cut.length).toBeLessThanOrEqual(MAX_NOTE_CHARACTERS)
    expect(cut).toContain("characters omitted")
  })
})

test("a cursor that is no ISO 8601 time is refused before any request", async () => {
  await withFeedback(async (azure, forge, id) => {
    const error = await rejectionOf(forge.feedback(id, { after: "yesterday", own: [] }), "feedback")
    expect(String(error)).toContain(
      "refused: the Azure DevOps feedback cursor is not an ISO 8601 time",
    )
    const silent = forgeFor(azure, [])
    const refused = await rejectionOf(
      silent.feedback(id, { after: "yesterday", own: [] }),
      "feedback",
    )
    expect(String(refused)).toContain("is not an ISO 8601 time")
    expect(azure.requests).toEqual([])
  })
})

test("threads with null status or isDeleted and bot comments without uniqueName are skipped cleanly while advancing cursor", async () => {
  await withFeedback(async (azure, forge, id) => {
    azure.intercept((request) => {
      if (request.path.endsWith("/threads")) {
        return jsonReply({
          value: [
            {
              id: 10,
              status: null,
              isDeleted: null,
              comments: [
                {
                  id: 1,
                  commentType: "text",
                  isDeleted: null,
                  author: { displayName: "Azure Pipelines" },
                  publishedDate: LATER,
                  content: "Build succeeded",
                },
                {
                  id: 2,
                  commentType: "text",
                  author: { uniqueName: "" },
                  publishedDate: LATER,
                  content: "Bot check",
                },
              ],
            },
          ],
        })
      }
    })
    const feedback = await forge.feedback(id, { after: BEFORE, own: [] })
    expect(feedback).toEqual({ changesRequested: false, notes: [], cursor: LATER })
  })
})
