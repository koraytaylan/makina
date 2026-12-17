import { expect, test } from "bun:test"
import { lookAtDelivery } from "../src/deliveryLook.ts"
import type { DeliveryRecord } from "../src/deliveryRecord.ts"
import { githubForge } from "../src/forgeGithub.ts"
import { gitlabForge } from "../src/forgeGitlab.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { FAKE_GITLAB_LIMITS, withFakeGitlab } from "./fakeGitlab.ts"
import { FAST_LIMITS, NOT_FOUND, rejectionOf, UNAUTHORIZED } from "./httpServer.ts"

const TOKEN = "test-token"
const BRANCH = "plan/0001-widget"
/** A pushed head, as a full object id. */
const HEAD = "a".repeat(COMMIT_OID_LENGTH)
/** The commit a merge put on the base. */
const MERGED = "b".repeat(COMMIT_OID_LENGTH)
/** GitLab's Developer access level. */
const DEVELOPER = 30
/** A reviewer GitHub says may write to the repository. */
const ANA = { login: "ana", permission: "write" } as const
const ADA = { id: 7, username: "ada" }
/** A merge request number the fake GitLab does not hold. */
const UNKNOWN_IID = 9

function record(number: number, url: string, forge: DeliveryRecord["forge"]): DeliveryRecord {
  return { forge, number, url, branch: BRANCH, head: HEAD, rounds: 0 }
}

test("an open pull request with no review asking for changes is open and keeps trusted comments unread", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH })
    const forge = githubForge(github.connection, FAST_LIMITS)
    const request = await forge.readRequest(number)
    github.addComment(number, {
      author: { login: "outside-bot", permission: "read" },
      body: "CI passed",
      at: "2026-02-01T00:00:00Z",
    })
    expect(await lookAtDelivery(forge, record(number, request.url, "github"), "main")).toEqual({
      kind: "open",
      request,
      cursor: "2026-02-01T00:00:00Z",
      boundary: ["comment:1"],
    })
    github.addComment(number, {
      author: ANA,
      body: "Looks fine so far",
      at: "2026-02-01T01:00:00Z",
    })
    expect(await lookAtDelivery(forge, record(number, request.url, "github"), "main")).toEqual({
      kind: "open",
      request,
    })
  })
})

test("a trusted review asking for changes after the cursor is a change request with its notes", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH })
    const forge = githubForge(github.connection, FAST_LIMITS)
    github.submitReview(number, { author: ANA, state: "CHANGES_REQUESTED", body: "Rename it" })
    const delivery = record(number, (await forge.readRequest(number)).url, "github")
    const look = await lookAtDelivery(forge, delivery, "main")
    expect(look.kind).toBe("changes")
    expect(look.kind === "changes" && look.feedback.notes.map((note) => note.body)).toEqual([
      "Rename it",
    ])
  })
})

test("the notes the record says were posted on the request are no feedback of the look", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH })
    const forge = githubForge(github.connection, FAST_LIMITS)
    // The token's account may write, so its comment reads as a reviewer's unless the record names it.
    const posted = await forge.comment(number, "The feedback is answered.")
    github.submitReview(number, { author: ANA, state: "CHANGES_REQUESTED", body: "Rename it" })
    const delivery = record(number, (await forge.readRequest(number)).url, "github")
    const notes = async (read: DeliveryRecord) => {
      const look = await lookAtDelivery(forge, read, "main")
      return look.kind === "changes" && look.feedback.notes.map((note) => note.body)
    }
    expect(await notes(delivery)).toEqual(["The feedback is answered.", "Rename it"])
    expect(await notes({ ...delivery, posted: [posted] })).toEqual(["Rename it"])
  })
})

test("the delivery's feedback cursor is what the look reads after", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH })
    const forge = githubForge(github.connection, FAST_LIMITS)
    github.submitReview(number, {
      author: ANA,
      state: "CHANGES_REQUESTED",
      body: "Rename it",
      at: "2026-02-01T00:00:00Z",
    })
    const delivery = record(number, (await forge.readRequest(number)).url, "github")
    const handled = { ...delivery, feedbackCursor: "2026-02-01T00:00:00Z" }
    expect((await lookAtDelivery(forge, handled, "main")).kind).toBe("open")
    const earlier = { ...delivery, feedbackCursor: "2026-01-31T00:00:00Z" }
    expect((await lookAtDelivery(forge, earlier, "main")).kind).toBe("changes")
  })
})

test("merged and closed pull requests are read without asking for feedback", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const merged = github.openPullRequest({ branch: BRANCH })
    github.merge(merged, MERGED)
    github.pushBranch("plan/0002-other", HEAD)
    const closed = github.openPullRequest({ branch: "plan/0002-other" })
    github.close(closed)
    const forge = githubForge(github.connection, FAST_LIMITS)
    const mergedLook = await lookAtDelivery(
      forge,
      record(merged, "https://x.invalid/1", "github"),
      "main",
    )
    expect(mergedLook.kind).toBe("merged")
    expect(mergedLook.request.merged).toBe(MERGED)
    const closedLook = await lookAtDelivery(
      forge,
      record(closed, "https://x.invalid/2", "github"),
      "main",
    )
    expect(closedLook.kind).toBe("closed")
    expect(github.requests.some((request) => request.path.endsWith("/reviews"))).toBe(false)
  })
})

test("a forge failure reaches the caller as the adapter's own error", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (github) => {
    const forge = githubForge({ ...github.connection, token: "wrong-token" }, FAST_LIMITS)
    const error = await rejectionOf(
      lookAtDelivery(forge, record(1, "https://x.invalid/1", "github"), "main"),
      "look",
    )
    expect(error).toBeInstanceOf(HttpRequestError)
    expect((error as HttpRequestError).status).toBe(UNAUTHORIZED)
  })
})

test("a GitLab merge request is open, has changes requested, is merged or is closed", async () => {
  await withFakeGitlab({ project: "group/name", token: TOKEN }, async (gitlab) => {
    const forge = gitlabForge(gitlab.connection, FAKE_GITLAB_LIMITS)
    gitlab.addMember({ ...ADA, accessLevel: DEVELOPER })
    const open = gitlab.addMergeRequest({ sourceBranch: BRANCH, sha: HEAD })
    const asked = gitlab.addMergeRequest({ sourceBranch: "plan/b", sha: HEAD })
    gitlab.addDiscussion(asked, { author: ADA, body: "Rename it" }, { resolvable: true })
    const merged = gitlab.addMergeRequest({ sourceBranch: "plan/c", sha: HEAD })
    gitlab.merge(merged, { mergeCommit: MERGED })
    const closed = gitlab.addMergeRequest({ sourceBranch: "plan/d", sha: HEAD })
    gitlab.close(closed)
    const look = (number: number) =>
      lookAtDelivery(forge, record(number, "https://x.invalid", "gitlab"), "main")
    expect((await look(open)).kind).toBe("open")
    expect((await look(asked)).kind).toBe("changes")
    expect((await look(merged)).request.merged).toBe(MERGED)
    expect((await look(closed)).kind).toBe("closed")
  })
})

test("an unknown GitLab merge request reaches the caller as the adapter's own error", async () => {
  await withFakeGitlab({ project: "group/name", token: TOKEN }, async (gitlab) => {
    const forge = gitlabForge(gitlab.connection, FAKE_GITLAB_LIMITS)
    const missing = await rejectionOf(
      lookAtDelivery(forge, record(UNKNOWN_IID, "https://x.invalid", "gitlab"), "main"),
      "look",
    )
    expect((missing as HttpRequestError).status).toBe(NOT_FOUND)
  })
})

test("after a round, a new review and conversation comment at the same second appear once", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH })
    const forge = githubForge(github.connection, FAST_LIMITS)
    const at = "2026-02-01T10:00:00Z"
    const review = { author: ANA, state: "CHANGES_REQUESTED", at } as const
    const delivery = record(number, "https://x.invalid/1", "github")
    github.submitReview(number, { ...review, body: "First" })
    const answered = async (expected: string[]) => {
      const look = await lookAtDelivery(forge, delivery, "main")
      if (look.kind !== "changes") {
        throw new Error("expected a feedback round")
      }
      expect(look.feedback.notes.map((note) => note.body)).toEqual(expected)
      delivery.feedbackCursor = look.feedback.cursor
      delivery.boundary = look.feedback.boundary
    }
    await answered(["First"])
    github.submitReview(number, { ...review, body: "Second" })
    github.addComment(number, { author: ANA, at, body: "Follow-up" })
    await answered(["Follow-up", "Second"])
    expect((await lookAtDelivery(forge, delivery, "main")).kind).toBe("open")
    expect(github.requests.some((request) => request.query.since === "2026-02-01T09:59:59Z")).toBe(
      true,
    )
  })
})

test("a retargeted open request is refused before any feedback is read", async () => {
  await withFakeGithub({ repository: "acme/widgets", token: TOKEN }, async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH, base: "release" })
    const forge = githubForge(github.connection, FAST_LIMITS)
    const delivery = record(number, "https://x.invalid", "github")
    await expect(lookAtDelivery(forge, delivery, "main")).rejects.toThrow(
      "request 1 targets release instead of main",
    )
    expect(github.requests.map(({ method }) => method)).toEqual(["GET"])
    expect(delivery.rounds).toBe(0)
  })
})
