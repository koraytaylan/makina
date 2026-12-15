/** The lookup cap of a GitLab feedback read: whom it looks up first, where its cursor stops and when it fails. */
import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import { MAX_AUTHOR_LOOKUPS } from "../src/feedbackLookupCap.ts"
import { gitlabForge } from "../src/forgeGitlab.ts"
import { clearGitlabTrustedMembersCache } from "../src/gitlabFeedback.ts"
import { FAKE_GITLAB_LIMITS, type FakeGitlab, withFakeGitlab } from "./fakeGitlab.ts"
import { rejectionOf } from "./httpServer.ts"

/** GitLab's access levels. */
const REPORTER = 20
const DEVELOPER = 30
const ADA = { id: 11, username: "ada" }
/** The user id of `dev0`; each later one's is one higher. */
const FIRST_ID = 100
const CURSOR = "2026-03-01T10:00:00.000Z"
const EARLY = "2026-03-01T10:30:00.000Z"
const AFTER = "2026-03-01T11:00:00.000Z"
const LATER = "2026-03-01T12:00:00.000Z"

type Forge = ReturnType<typeof gitlabForge>

/** Run `body` with a fake GitLab holding one merge request and the Developer `ADA`. */
function withRequest(
  body: (gitlab: FakeGitlab, forge: Forge, iid: number) => Promise<void>,
): Promise<void> {
  return withFakeGitlab({ project: "group/name", token: "test-token" }, (gitlab) => {
    gitlab.addMember({ ...ADA, accessLevel: DEVELOPER })
    const iid = gitlab.addMergeRequest({ sourceBranch: "plan/one" })
    return body(gitlab, gitlabForge(gitlab.connection, FAKE_GITLAB_LIMITS), iid)
  })
}

/** The time of the note of `dev<index>`: each a millisecond after the one before. */
function noteTime(index: number): string {
  return new Date(Date.parse(AFTER) + index).toISOString()
}

/** What the notes of `writers` share. */
interface Writing {
  readonly accessLevel: number
  /** Whether each note opens a thread that waits on a resolution. */
  readonly resolvable: boolean
  /** The time of every note; each has its own `noteTime` when none is given. */
  readonly at?: string
}

/** `count` members `dev<index>`, each the author of one note whose text is their name. */
function writers(gitlab: FakeGitlab, iid: number, count: number, writing: Writing): void {
  for (let index = 0; index < count; index += 1) {
    const author = { id: FIRST_ID + index, username: `dev${index}` }
    gitlab.addMember({ ...author, accessLevel: writing.accessLevel })
    const note = { author, body: author.username, at: writing.at ?? noteTime(index) }
    gitlab.addDiscussion(iid, note, { resolvable: writing.resolvable })
  }
}

const MEMBER_LOOKUP = /\/members\/all\/(?<id>\d+)$/u

/** The user ids the fake was asked about as members, in the order asked. */
function lookedUp(gitlab: FakeGitlab): number[] {
  return gitlab.requests.flatMap((request) => {
    const id = MEMBER_LOOKUP.exec(request.path)?.groups?.id
    if (id === undefined) {
      return []
    }
    return [Number(id)]
  })
}

test("a look looks up no more people than the lookup cap, oldest first, and stops its cursor before what the next person wrote, where the next look reads on", async () => {
  await withRequest(async (gitlab, forge, iid) => {
    writers(gitlab, iid, MAX_AUTHOR_LOOKUPS + 1, { accessLevel: DEVELOPER, resolvable: false })
    const first = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(first.notes).toHaveLength(MAX_AUTHOR_LOOKUPS)
    expect(first.notes.at(-1)?.author).toBe(`dev${MAX_AUTHOR_LOOKUPS - 1}`)
    expect(lookedUp(gitlab)).toHaveLength(MAX_AUTHOR_LOOKUPS)
    expect(first.cursor).toBe(noteTime(MAX_AUTHOR_LOOKUPS - 1))
    const second = await forge.feedback(iid, { after: first.cursor, own: [] })
    expect(second.notes.map((note) => note.author)).toEqual([`dev${MAX_AUTHOR_LOOKUPS}`])
    expect(lookedUp(gitlab).slice(MAX_AUTHOR_LOOKUPS)).toEqual([FIRST_ID + MAX_AUTHOR_LOOKUPS])
    expect(second.cursor).toBe(noteTime(MAX_AUTHOR_LOOKUPS))
  })
})

test("an unresolved thread by a member who may push is a request for changes at once, however many people wrote before it: those whose threads wait are looked up first", async () => {
  await withRequest(async (gitlab, forge, iid) => {
    writers(gitlab, iid, MAX_AUTHOR_LOOKUPS, { accessLevel: REPORTER, resolvable: false })
    gitlab.addDiscussion(iid, { author: ADA, body: "Rename it", at: LATER }, { resolvable: true })
    const first = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(first.changesRequested).toBe(true)
    expect(first.notes.map((note) => note.body)).toEqual(["Rename it"])
    expect(lookedUp(gitlab)).toHaveLength(MAX_AUTHOR_LOOKUPS)
    expect(lookedUp(gitlab)).toContain(ADA.id)
    expect(first.cursor).toBe(noteTime(MAX_AUTHOR_LOOKUPS - 2))
    // Bypass the cross-poll permission cache so this lookup-cap test verifies fresh second-pass ordering.
    clearGitlabTrustedMembersCache()
    const second = await forge.feedback(iid, { after: first.cursor, own: [] })
    expect(second.changesRequested).toBe(true)
    expect(second.notes.map((note) => note.body)).toEqual(["Rename it"])
    expect(lookedUp(gitlab).slice(MAX_AUTHOR_LOOKUPS)).toEqual([
      ADA.id,
      FIRST_ID + MAX_AUTHOR_LOOKUPS - 1,
    ])
    expect(second.cursor).toBe(LATER)
    expect(await forge.feedback(iid, { after: second.cursor, own: [] })).toEqual({
      changesRequested: false,
      notes: [],
      cursor: LATER,
    })
  })
})

test("a look whose oldest unread feedback is by a person it cannot look up fails rather than answer without progress, and looks nobody up", async () => {
  await withRequest(async (gitlab, forge, iid) => {
    const writing = { accessLevel: DEVELOPER, resolvable: false, at: AFTER }
    writers(gitlab, iid, MAX_AUTHOR_LOOKUPS + 1, writing)
    const error = await rejectionOf(forge.feedback(iid, { after: CURSOR, own: [] }), "feedback")
    expect(errorMessage(error)).toBe(
      `GitLab cannot be asked about everyone who wrote on merge request ${iid}: one look asks about at most ${MAX_AUTHOR_LOOKUPS} people, and the oldest feedback it has not read is by a person past that limit, so the feedback cannot be read`,
    )
    expect(lookedUp(gitlab)).toEqual([])
  })
})

test("more people with a waiting thread than the lookup cap fail the look when none of those looked up may push, and are a request when one may", async () => {
  await withRequest(async (gitlab, forge, iid) => {
    writers(gitlab, iid, MAX_AUTHOR_LOOKUPS + 1, { accessLevel: REPORTER, resolvable: true })
    const error = await rejectionOf(forge.feedback(iid, { after: CURSOR, own: [] }), "feedback")
    expect(errorMessage(error)).toBe(
      `GitLab cannot be asked about everyone who asks for changes on merge request ${iid}: one look asks about at most ${MAX_AUTHOR_LOOKUPS} people, and none of those asked about may write, so whether a reviewer asks for changes cannot be told`,
    )
    expect(lookedUp(gitlab)).toHaveLength(MAX_AUTHOR_LOOKUPS)
  })
  await withRequest(async (gitlab, forge, iid) => {
    gitlab.addDiscussion(iid, { author: ADA, body: "Rename it", at: EARLY }, { resolvable: true })
    writers(gitlab, iid, MAX_AUTHOR_LOOKUPS, { accessLevel: REPORTER, resolvable: true })
    const feedback = await forge.feedback(iid, { after: CURSOR, own: [] })
    expect(feedback.changesRequested).toBe(true)
    expect(feedback.notes.map((note) => note.body)).toEqual(["Rename it"])
    expect(feedback.cursor).toBe(noteTime(MAX_AUTHOR_LOOKUPS - 2))
  })
})
