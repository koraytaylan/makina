import { expect, test } from "bun:test"
import { compareCodeUnits } from "../src/compare.ts"
import { MAX_FEEDBACK_NOTES } from "../src/feedbackBatch.ts"
import { MAX_AUTHOR_LOOKUPS } from "../src/feedbackLookupCap.ts"
import { gitlabForge } from "../src/forgeGitlab.ts"
import { MAX_NOTE_CHARACTERS } from "../src/gitlabFeedback.ts"
import { FAKE_GITLAB_LIMITS, type FakeGitlab, withFakeGitlab } from "./fakeGitlab.ts"
import { FORBIDDEN, rejectionOf } from "./httpServer.ts"

const PROJECT = "group/subgroup/name"
/** GitLab's access levels. */
const REPORTER = 20
const DEVELOPER = 30
const MAINTAINER = 40
const ADA = { id: 11, username: "ada" }
const MAL = { id: 12, username: "mal" }
const BOB = { id: 13, username: "bob" }
const EVE = { id: 14, username: "eve" }
/** The user makina's token belongs to. */
const BOT = { id: 900, username: "makina-bot" }
/** The first user id of the authors that fill the lookup cap. */
const FIRST_FILLER_ID = 100
/** A line a diff note is on. */
const NOTE_LINE = 3
const CURSOR = "2026-03-01T10:00:00.000Z"
const BEFORE = "2026-03-01T09:00:00.000Z"
const AFTER = "2026-03-01T11:00:00.000Z"
const LATER = "2026-03-01T12:00:00.000Z"

type Forge = ReturnType<typeof gitlabForge>

function withFeedback(
  body: (gitlab: FakeGitlab, forge: Forge, iid: number) => Promise<void>,
  pageSize?: number,
): Promise<void> {
  return withFakeGitlab({ project: PROJECT, token: "test-token", pageSize }, (gitlab) => {
    gitlab.addMember({ ...ADA, accessLevel: DEVELOPER })
    gitlab.addMember({ ...MAL, accessLevel: REPORTER })
    const iid = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    return body(gitlab, gitlabForge(gitlab.connection, FAKE_GITLAB_LIMITS), iid)
  })
}

function memberLookups(gitlab: FakeGitlab): string[] {
  return gitlab.requests.filter((request) => request.path.includes("/members/")).map((r) => r.path)
}

test("only active members with at least Developer, inherited ones included, are trusted, each looked up once", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addMember({ ...EVE, accessLevel: MAINTAINER, membershipState: "awaiting" })
    gitlab.addDiscussion(iid, { author: ADA, body: "Developer", at: AFTER })
    gitlab.addDiscussion(iid, { author: ADA, body: "Developer again", at: LATER })
    gitlab.addDiscussion(iid, { author: MAL, body: "Reporter", at: AFTER })
    gitlab.addDiscussion(iid, { author: BOB, body: "Not a member", at: AFTER })
    gitlab.addDiscussion(iid, { author: EVE, body: "Awaiting", at: AFTER })
    const feedback = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(feedback.notes.map((note) => note.body)).toEqual(["Developer", "Developer again"])
    const expected = [ADA, MAL, BOB, EVE].map(
      (user) => `/api/v4/projects/group%2Fsubgroup%2Fname/members/all/${user.id}`,
    )
    expect(memberLookups(gitlab).toSorted(compareCodeUnits)).toEqual(
      expected.toSorted(compareCodeUnits),
    )
  })
})

test("a blocked member and a removed member are untrusted", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addMember({ ...EVE, accessLevel: MAINTAINER, state: "blocked" })
    gitlab.addDiscussion(iid, { author: EVE, body: "Blocked", at: AFTER })
    gitlab.addDiscussion(iid, { author: ADA, body: "Removed", at: AFTER }, { resolvable: true })
    gitlab.removeMember(ADA.id)
    expect(await forge.feedback(iid, { after: CURSOR, own: [] })).toEqual({
      changesRequested: false,
      notes: [],
      cursor: AFTER,
      boundary: ["101", "102"],
    })
  })
})

test("changes are requested by an unresolved resolvable discussion, never a comment or a resolved one", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addDiscussion(iid, { author: ADA, body: "A comment", at: AFTER })
    const resolved = gitlab.addDiscussion(
      iid,
      { author: ADA, body: "Fixed", at: AFTER },
      { resolvable: true },
    )
    gitlab.resolve(iid, resolved)
    expect((await forge.feedback(iid, { after: CURSOR, own: [] })).changesRequested).toBe(false)
    gitlab.addDiscussion(iid, { author: ADA, body: "Rename it", at: LATER }, { resolvable: true })
    const feedback = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(feedback.changesRequested).toBe(true)
    expect(feedback.notes.map((note) => note.body)).toEqual(["A comment", "Fixed", "Rename it"])
  })
})

test("an unresolved discussion asks for changes through a new trusted note at the cursor time", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    const thread = gitlab.addDiscussion(
      iid,
      { author: ADA, body: "Old", at: BEFORE },
      { resolvable: true },
    )
    gitlab.reply(iid, thread, { author: BOB, body: "Untrusted reply", at: AFTER })
    const first = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(first.changesRequested).toBe(false)
    expect(first.notes).toEqual([])
    expect(first.cursor).toBe(AFTER)
    gitlab.reply(iid, thread, { author: ADA, body: "Still wrong", at: AFTER })
    const past = { after: first.cursor, boundary: first.boundary, own: [] }
    const feedback = await forge.feedback(iid, past)
    expect(feedback.changesRequested).toBe(true)
    expect(feedback.notes.map((note) => note.body)).toEqual(["Still wrong"])
    expect(feedback.cursor).toBe(AFTER)
  })
})

test("system notes and the notes the host posted are never feedback, and system notes never move the cursor", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addMember({ ...BOT, accessLevel: DEVELOPER })
    gitlab.addSystemNote(iid, "added 1 commit", LATER)
    const thread = gitlab.addDiscussion(
      iid,
      { author: ADA, body: "x", at: BEFORE },
      { resolvable: true },
    )
    const own = String(gitlab.reply(iid, thread, { author: BOT, body: "Delivered", at: AFTER }))
    const feedback = await forge.feedback(iid, { after: CURSOR, own: [own] })
    expect(feedback).toEqual({ changesRequested: false, notes: [], cursor: AFTER, boundary: [own] })
    expect(memberLookups(gitlab)).toEqual([])
    // Unnamed, the same note is a Developer's in an unresolved thread, so it would ask for changes.
    expect((await forge.feedback(iid, { after: CURSOR, own: [] })).changesRequested).toBe(true)
  })
})

test("a note the host posted is left out by the id its post answered, never by its text", async () => {
  // The token's account is a Developer, so nothing but the id tells its note from a reviewer's.
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addMember({ ...BOT, accessLevel: DEVELOPER })
    const posted = await forge.comment(iid, "Delivered.")
    gitlab.addDiscussion(iid, { author: ADA, body: "Delivered." })
    const authors = async (own: readonly string[]) =>
      (await forge.feedback(iid, { after: undefined, own })).notes.map((note) => note.author)
    expect(await authors([])).toEqual(["makina-bot", "ada"])
    expect(await authors([posted])).toEqual(["ada"])
    expect(await authors(["0", `${posted}0`])).toEqual(["makina-bot", "ada"])
  })
})

test("the cursor moves past untrusted activity, and stays as given when nothing newer was read", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    expect(await forge.feedback(iid, { after: undefined, own: [] })).toEqual({
      changesRequested: false,
      notes: [],
      cursor: undefined,
    })
    gitlab.addDiscussion(iid, { author: BOB, body: "Drive-by", at: AFTER })
    expect((await forge.feedback(iid, { after: undefined, own: [] })).cursor).toBe(AFTER)
    expect((await forge.feedback(iid, { after: "2026-03-01T11:00:00Z", own: [] })).cursor).toBe(
      "2026-03-01T11:00:00Z",
    )
    expect((await forge.feedback(iid, { after: LATER, own: [] })).cursor).toBe(LATER)
  })
})

test("timestamps given with an offset are read in UTC, ordered and compared as such", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addDiscussion(iid, { author: ADA, body: "Eastern", at: "2026-03-01T13:30:00+02:00" })
    gitlab.addDiscussion(iid, { author: ADA, body: "Zulu", at: "2026-03-01T11:00:00.250Z" })
    gitlab.addDiscussion(iid, { author: ADA, body: "Western", at: "2026-03-01T05:00:00-05:00" })
    const feedback = await forge.feedback(iid, { after: "2026-03-01T11:00:00+01:00", own: [] })
    expect(feedback.notes.map((note) => [note.body, note.at])).toEqual([
      ["Zulu", "2026-03-01T11:00:00.250Z"],
      ["Eastern", "2026-03-01T11:30:00.000Z"],
    ])
    expect(feedback.cursor).toBe("2026-03-01T11:30:00.000Z")
  })
})

test("notes are oldest first, ties by id, with a diff note's file and new line", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addDiscussion(iid, {
      author: ADA,
      body: "On a line",
      at: AFTER,
      file: "src/a.ts",
      line: NOTE_LINE,
    })
    gitlab.addDiscussion(iid, {
      author: ADA,
      body: "On a removed line",
      at: AFTER,
      file: "src/b.ts",
    })
    const { notes } = await forge.feedback(iid, { after: undefined, own: [] })
    expect(notes).toEqual([
      { id: "101", author: "ada", at: AFTER, body: "On a line", file: "src/a.ts", line: NOTE_LINE },
      { id: "102", author: "ada", at: AFTER, body: "On a removed line", file: "src/b.ts" },
    ])
  })
})

test("discussions are read across every page", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addDiscussion(iid, { author: ADA, body: "One", at: AFTER })
    gitlab.addDiscussion(iid, { author: ADA, body: "Two", at: AFTER })
    gitlab.addDiscussion(iid, { author: ADA, body: "Three", at: LATER }, { resolvable: true })
    const feedback = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(feedback.notes.map((note) => note.body)).toEqual(["One", "Two", "Three"])
    expect(feedback.changesRequested).toBe(true)
    const pages = gitlab.requests.filter((request) => request.path.endsWith("/discussions"))
    expect(pages.map((request) => request.query.page ?? "1")).toEqual(["1", "2", "3"])
  }, 1)
})

test("authors past the lookup cap are not looked up, and their notes are left for the next look", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    const authors = Array.from({ length: MAX_AUTHOR_LOOKUPS + 1 }, (_, index) => ({
      id: FIRST_FILLER_ID + index,
      username: `dev${index}`,
    }))
    for (const [index, author] of authors.entries()) {
      gitlab.addMember({ ...author, accessLevel: DEVELOPER })
      gitlab.addDiscussion(iid, {
        author,
        body: `Note ${index}`,
        at: new Date(Date.parse(AFTER) + index).toISOString(),
      })
    }
    const feedback = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(feedback.notes).toHaveLength(MAX_AUTHOR_LOOKUPS)
    expect(feedback.notes.at(-1)?.author).toBe(`dev${MAX_AUTHOR_LOOKUPS - 1}`)
    expect(memberLookups(gitlab)).toHaveLength(MAX_AUTHOR_LOOKUPS)
  })
})

test("the first batch keeps the oldest notes and leaves the rest for the next read", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    const thread = gitlab.addDiscussion(iid, {
      author: ADA,
      body: "x".repeat(MAX_NOTE_CHARACTERS + 1),
      at: AFTER,
    })
    for (const index of Array.from({ length: MAX_FEEDBACK_NOTES }, (_, value) => value)) {
      gitlab.reply(iid, thread, { author: ADA, body: `Reply ${index}`, at: LATER })
    }
    const first = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(first.notes).toHaveLength(MAX_FEEDBACK_NOTES)
    expect(first.notes[0]?.body).toContain("characters omitted")
    expect(first.cursor).toBe(CURSOR)
    const past = { after: first.cursor, own: [], answered: first.answered }
    const next = await forge.feedback(iid, past)
    expect(next.notes.map((note) => note.body)).toEqual([`Reply ${MAX_FEEDBACK_NOTES - 1}`])
    expect(next.cursor).toBe(LATER)
    expect(first.notes[0]?.body.length).toBeLessThanOrEqual(MAX_NOTE_CHARACTERS)
  })
})

test("a cursor that is no ISO 8601 time is refused before any request", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    const error = await rejectionOf(
      forge.feedback(iid, { after: "yesterday", own: [] }),
      "feedback",
    )
    expect(String(error)).toContain("refused: the GitLab feedback cursor is not an ISO 8601 time")
    expect(gitlab.requests).toEqual([])
  })
})

test("a member lookup that fails other than not found fails the feedback", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addDiscussion(iid, { author: ADA, body: "Rename it", at: AFTER }, { resolvable: true })
    gitlab.intercept((request) => {
      if (request.path.includes("/members/")) {
        return Response.json({ message: "403 Forbidden" }, { status: FORBIDDEN })
      }
    })
    const error = await rejectionOf(forge.feedback(iid, { after: CURSOR, own: [] }), "feedback")
    expect(String(error)).toContain("members/all/11 with 403")
  })
})

test("member trust verdicts hit the short-TTL cache across repeated polls", async () => {
  await withFeedback(async (gitlab, forge, iid) => {
    gitlab.addDiscussion(iid, { author: ADA, body: "First", at: AFTER })
    const first = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(first.notes).toHaveLength(1)
    expect(memberLookups(gitlab)).toEqual([
      `/api/v4/projects/group%2Fsubgroup%2Fname/members/all/${ADA.id}`,
    ])
    gitlab.addDiscussion(iid, { author: ADA, body: "Second", at: LATER })
    const second = await forge.feedback(iid, { after: first.cursor, own: [] })
    expect(second.notes.map((note) => note.body)).toEqual(["Second"])
    expect(memberLookups(gitlab)).toEqual([
      `/api/v4/projects/group%2Fsubgroup%2Fname/members/all/${ADA.id}`,
    ])
  })
})
