import { expect, test } from "bun:test"
import { errorMessage } from "../src/errorMessage.ts"
import type { RequestDraft } from "../src/forge.ts"
import { githubForge } from "../src/forgeGithub.ts"
import { HttpRequestError } from "../src/httpRequestError.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { FAST_LIMITS, rejectionOf } from "./httpServer.ts"

const REPOSITORY = "octo/widgets"
const TOKEN = "test-token"
const BRANCH = "makina/plan-7"
const HEAD = "1111111111111111111111111111111111111111"
const MERGE = "2222222222222222222222222222222222222222"
/** The status GitHub answers an unprocessable create with. */
const UNPROCESSABLE = 422
/** A pull request number. */
const PULL = 7
/** A number that is not whole. */
const FRACTION = 1.5

const DRAFT: RequestDraft = {
  branch: BRANCH,
  base: "main",
  title: "Plan 7",
  body: "Lands plan 7.",
  draft: true,
}

function withGithub<T>(body: (github: FakeGithub) => Promise<T>): Promise<T> {
  return withFakeGithub({ repository: REPOSITORY, token: TOKEN }, body)
}

function forgeOf(github: FakeGithub) {
  return githubForge(github.connection, FAST_LIMITS)
}

test("the GitHub forge names itself and its requests", async () => {
  await withGithub((github) => {
    const forge = forgeOf(github)
    expect(forge.name).toBe("GitHub")
    expect(forge.requestNoun).toBe("pull request")
    expect(forge.headRef(PULL)).toBe(`refs/pull/${PULL}/head`)
    return Promise.resolve()
  })
})

test("openRequest creates the pull request from the draft and answers it open", async () => {
  await withGithub(async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const request = await forgeOf(github).openRequest(DRAFT)
    expect(request).toEqual({
      number: 1,
      url: `${github.url}/${REPOSITORY}/pull/1`,
      state: "open",
      head: HEAD,
      target: "main",
    })
    const [sent] = github.requests
    expect(sent?.method).toBe("POST")
    expect(sent?.path).toBe(`/repos/${REPOSITORY}/pulls`)
    expect(sent?.body).toEqual({
      title: "Plan 7",
      head: BRANCH,
      base: "main",
      body: "Lands plan 7.",
      draft: true,
    })
    expect(github.pullRequest(1).draft).toBe(true)
  })
})

test("openRequest answers the open pull request when GitHub says one for the head exists", async () => {
  await withGithub(async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const existing = github.openPullRequest({ branch: BRANCH })
    const request = await forgeOf(github).openRequest(DRAFT)
    expect(request.number).toBe(existing)
    expect(github.requests.map((sent) => sent.method)).toEqual(["POST", "GET"])
    expect(github.requests[1]?.query.head).toBe(`octo:${BRANCH}`)
  })
})

test("openRequest keeps GitHub's refusal when no open pull request for the head exists", async () => {
  await withGithub(async (github) => {
    const error = await rejectionOf(forgeOf(github).openRequest(DRAFT), "open")
    expect(error).toBeInstanceOf(HttpRequestError)
    expect((error as HttpRequestError).status).toBe(UNPROCESSABLE)
    expect(errorMessage(error)).toBe(
      `GitHub refused POST /repos/${REPOSITORY}/pulls with 422: Validation Failed`,
    )
    expect(() => github.pullRequest(1)).toThrow("the fake GitHub has no pull request 1")
  })
})

test("findRequest answers undefined with no open pull request, and the lowest number of several", async () => {
  await withGithub(async (github) => {
    const forge = forgeOf(github)
    expect(await forge.findRequest(BRANCH)).toBeUndefined()
    github.pushBranch(BRANCH, HEAD)
    github.pushBranch("other", MERGE)
    github.openPullRequest({ branch: "other" })
    const first = github.openPullRequest({ branch: BRANCH })
    github.openPullRequest({ branch: BRANCH })
    const closed = github.openPullRequest({ branch: BRANCH })
    github.close(closed)
    const found = await forge.findRequest(BRANCH)
    expect(found?.number).toBe(first)
    expect(found?.state).toBe("open")
    expect(found?.head).toBe(HEAD)
    expect(found?.target).toBe("main")
    const release = github.openPullRequest({ branch: BRANCH, base: "release" })
    expect((await forge.findRequest(BRANCH, undefined, "release"))?.number).toBe(release)
  })
})

test("readRequest reads open, conflicted, closed and merged pull requests", async () => {
  await withGithub(async (github) => {
    const forge = forgeOf(github)
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH })
    expect(await forge.readRequest(number)).toEqual({
      number,
      url: `${github.url}/${REPOSITORY}/pull/${number}`,
      state: "open",
      head: HEAD,
      target: "main",
    })
    github.setMergeable(number, false)
    expect((await forge.readRequest(number)).conflicted).toBe(true)
    github.setMergeable(number, true)
    expect((await forge.readRequest(number)).conflicted).toBeUndefined()
    github.close(number)
    expect((await forge.readRequest(number)).state).toBe("closed")
    github.merge(number, MERGE)
    const merged = await forge.readRequest(number)
    expect(merged.state).toBe("merged")
    expect(merged.merged).toBe(MERGE)
  })
})

test("readRequest names the branch a pull request merges into, and no merge commit GitHub does not name", async () => {
  await withGithub(async (github) => {
    const forge = forgeOf(github)
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH })
    github.retarget(number, "release")
    github.merge(number)
    expect(await forge.readRequest(number)).toEqual({
      number,
      url: `${github.url}/${REPOSITORY}/pull/${number}`,
      state: "merged",
      head: HEAD,
      target: "release",
    })
  })
})

test("comment posts the text as one conversation comment, with nothing added, and answers its note's id", async () => {
  await withGithub(async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const number = github.openPullRequest({ branch: BRANCH })
    const posted = await forgeOf(github).comment(number, "Pushed the correction.")
    const [comment, ...others] = github.comments(number)
    expect(others).toEqual([])
    expect(comment?.body).toBe("Pushed the correction.")
    expect(posted).toBe(`comment:${comment?.id}`)
    expect(github.requests[0]?.path).toBe(`/repos/${REPOSITORY}/issues/${number}/comments`)
  })
})

test("a number that is not a positive whole number is refused and nothing is sent", async () => {
  await withGithub(async (github) => {
    const forge = forgeOf(github)
    const numbers = [0, -1, FRACTION, Number.NaN]
    const refusals = numbers.map(
      (number) =>
        `refused: the GitHub pull request number ${String(number)} is not a positive whole number`,
    )
    const failures = await Promise.all(
      numbers.map(async (number) => [
        errorMessage(await rejectionOf(forge.readRequest(number), "read")),
        errorMessage(await rejectionOf(forge.comment(number, "x"), "comment")),
        errorMessage(
          await rejectionOf(forge.feedback(number, { after: undefined, own: [] }), "feedback"),
        ),
        errorMessage(
          await rejectionOf(
            Promise.resolve().then(() => forge.headRef(number)),
            "headRef",
          ),
        ),
      ]),
    )
    expect(failures).toEqual(refusals.map((refusal) => [refusal, refusal, refusal, refusal]))
    expect(github.requests).toEqual([])
  })
})

test("openRequest passes any refusal other than unprocessable through unchanged, without a search", async () => {
  await withGithub(async (github) => {
    github.pushBranch(BRANCH, HEAD)
    const connection = { ...github.connection, token: "wrong-test-token" }
    const error = await rejectionOf(githubForge(connection, FAST_LIMITS).openRequest(DRAFT), "open")
    expect(errorMessage(error)).toBe(
      `GitHub refused POST /repos/${REPOSITORY}/pulls with 401: Requires authentication`,
    )
    expect(github.requests.map((sent) => sent.method)).toEqual(["POST"])
    expect(() => github.pullRequest(1)).toThrow("the fake GitHub has no pull request 1")
  })
})
