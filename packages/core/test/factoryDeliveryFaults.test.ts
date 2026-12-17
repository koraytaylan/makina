import { expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { DeliveryRecord } from "../src/deliveryRecord.ts"
import { gitOk } from "../src/git.ts"
import { withEnv } from "./env.ts"
import {
  DELIVERY_BRANCH,
  DELIVERY_SLUG,
  type DeliveryFixture,
  deliveryFixture,
  githubDelivery,
  REPOSITORY,
  TOKEN,
  TOKEN_VARIABLE,
} from "./factoryDeliveryFixture.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { commitChange, foreignCommit, remoteRef, URL_CREDENTIALS } from "./gitRemoteFixtures.ts"
import { required } from "./required.ts"

const STOPPED_PREFIX = "stopped safely while delivering the plan; reason: "
const KEPT =
  "; the plan's completion is recorded on its branch and nothing was merged; running the plan again repeats the delivery"
/** What a stop keeps when the plan's recorded request is merged: the record, for the start that lands it. */
const KEPT_MERGED =
  "; the plan's completion is recorded on its branch and its delivery record is kept; the next start of the plan looks at that request and lands the plan from its merge"
/** How the stop on a closed request begins, as the look that finds a request closed begins it. */
const CLOSED_PREFIX = "stopped safely; reason: "
/** What a stop keeps when the plan's recorded request was closed: the record, which now says so. */
const KEPT_CLOSED =
  "; the plan is not landed and its delivery record is kept; running it again delivers it as a new pull request"
const MOVED_BASE = /^refused: main moved from the run's base /u
const RESUME = `the plan branch ${DELIVERY_BRANCH} is preserved; resume with /makina-implement ${DELIVERY_SLUG}`

/** Run `body` against a fresh fixture and a fake GitHub, with `token` in the settings' variable. */
function withFault(
  token: string,
  body: (fixture: DeliveryFixture, github: FakeGithub) => Promise<void>,
) {
  return async () => {
    const fixture = await deliveryFixture()
    await withFakeGithub(
      { repository: REPOSITORY, token: TOKEN, bareRepository: fixture.remote.remote },
      (github) => withEnv({ [TOKEN_VARIABLE]: token }, () => body(fixture, github)),
    )
  }
}

/** The run's stop as saved, and the last stage its card reported. */
async function stopState(fixture: DeliveryFixture) {
  const saved = await fixture.saved()
  return {
    phase: saved?.phase,
    stopReason: saved?.stopReason,
    recorded: saved !== undefined && "delivery" in saved,
    stage: fixture.stages.at(-1)?.stage,
    note: fixture.stages.at(-1)?.note,
  }
}

/** The stop state of a delivery stopped with `cause`: no record, and the card stopped in delivery. */
function stoppedWith(cause: string) {
  return {
    phase: "stopped",
    stopReason: cause,
    recorded: false,
    stage: "stopped",
    note: "delivery",
  }
}

/** The stop cause in a stopped `report`. */
function causeOf(report: string): string {
  return report.slice(STOPPED_PREFIX.length).split(KEPT)[0] ?? ""
}

/** The whole report of a delivery stopped with `cause`. */
function stoppedReportOf(cause: string): string {
  return `${STOPPED_PREFIX}${cause}${KEPT}; ${RESUME}`
}

test(
  "a token the forge refuses stops the run with the request step, the forge and the token advice",
  withFault("test-token-wrong", async (fixture, github) => {
    const report = await fixture.deliver(githubDelivery(github.url))
    const cause = causeOf(report)
    expect(report).toBe(stoppedReportOf(cause))
    expect(cause).toBe(
      `the pull request for ${DELIVERY_BRANCH} could not be opened on GitHub: GitHub refused GET /repos/${REPOSITORY}/pulls with 401: Requires authentication; check that the token the [github] table gives is valid and may open pull requests on the repository, then run the plan again`,
    )
    expect(await stopState(fixture)).toEqual(stoppedWith(cause))
    expect(github.requests.filter((request) => request.method === "POST")).toEqual([])
    expect(await remoteRef(fixture.remote, "refs/heads/main")).toBe(fixture.remoteBase)
    const written = [report, JSON.stringify(await fixture.saved()), ...fixture.logs].join("\n")
    expect(written).not.toContain("test-token-wrong")
  }),
)

test(
  "a remote branch holding commits the run did not make stops the push and leaves the remote as it was",
  withFault(TOKEN, async (fixture, github) => {
    const foreign = await foreignCommit(fixture.remote, {
      branch: "main",
      ref: `refs/heads/${DELIVERY_BRANCH}`,
      name: "foreign",
    })
    const report = await fixture.deliver(githubDelivery(github.url))
    const cause = causeOf(report)
    expect(report).toBe(stoppedReportOf(cause))
    expect(cause).toStartWith(
      `the push of ${fixture.head.slice(0, 10)} to the branch ${DELIVERY_BRANCH} on the remote origin failed: `,
    )
    expect(cause).toEndWith(
      `; the branch ${DELIVERY_BRANCH} on the remote origin holds commits this run did not make; move them off that branch or remove it on the remote, then run the plan again`,
    )
    expect(await stopState(fixture)).toEqual(stoppedWith(cause))
    expect(await remoteRef(fixture.remote, `refs/heads/${DELIVERY_BRANCH}`)).toBe(foreign)
    expect(github.requests.map(({ method }) => method)).toEqual(["GET"])
  }),
)

test(
  "a remote Git cannot fetch from stops the fetch, and its URL's credentials reach no message",
  withFault(TOKEN, async (fixture, github) => {
    const missing = join(fixture.remote.parent, "missing.git")
    const url = `file://${URL_CREDENTIALS}@localhost${missing}`
    await gitOk(fixture.root, ["remote", "set-url", "origin", url])
    const report = await fixture.deliver(githubDelivery(github.url))
    const cause = causeOf(report)
    expect(report).toBe(stoppedReportOf(cause))
    expect(cause).toStartWith("the fetch of main from the remote origin failed: ")
    expect(cause).toEndWith(
      "; check that the remote origin exists, holds the branch main and that Git can fetch from it without a prompt",
    )
    expect(await stopState(fixture)).toEqual(stoppedWith(cause))
    const written = [report, ...fixture.logs].join("\n")
    expect(written).not.toContain(URL_CREDENTIALS)
    expect(written).not.toContain(missing)
    expect(github.requests).toEqual([])
    expect(await remoteRef(fixture.remote, `refs/heads/${DELIVERY_BRANCH}`)).toBe("")
  }),
)

test(
  "a delivery remote that is not configured stops the run before any network call",
  withFault(TOKEN, async (fixture, github) => {
    const report = await fixture.deliver(githubDelivery(github.url, 'remote = "upstream"'))
    const cause = causeOf(report)
    expect(report).toBe(stoppedReportOf(cause))
    expect(cause).toStartWith("the delivery could not reach its forge: ")
    expect(cause).toContain("upstream")
    expect(await stopState(fixture)).toEqual(stoppedWith(cause))
    expect(github.requests).toEqual([])
    expect(await remoteRef(fixture.remote, `refs/heads/${DELIVERY_BRANCH}`)).toBe("")
  }),
)

test(
  "a plan branch named like the base branch is never pushed: the run stops before any network call",
  withFault(TOKEN, async (fixture, github) => {
    const config = githubDelivery(github.url)
    config.baseBranch = DELIVERY_BRANCH
    const report = await fixture.deliver(config)
    const cause = causeOf(report)
    expect(report).toBe(stoppedReportOf(cause))
    expect(cause).toBe(
      `the plan branch ${DELIVERY_BRANCH} is the base branch, and makina never pushes to the base branch; set base_branch in factory.toml to the branch the request should merge into`,
    )
    expect(await stopState(fixture)).toEqual(stoppedWith(cause))
    expect(github.requests).toEqual([])
    expect(await remoteRef(fixture.remote, `refs/heads/${DELIVERY_BRANCH}`)).toBe("")
  }),
)

test(
  "a base that moved is refused before any network call, as the local landing refuses it",
  withFault(TOKEN, async (fixture, github) => {
    await commitChange(fixture.root, "moved")
    await expect(fixture.deliver(githubDelivery(github.url))).rejects.toThrow(MOVED_BASE)
    expect(await fixture.saved()).toBeUndefined()
    expect(github.requests).toEqual([])
    expect(await remoteRef(fixture.remote, `refs/heads/${DELIVERY_BRANCH}`)).toBe("")
  }),
)

test(
  "a base checkout with uncommitted changes does not stop a delivery, which leaves them as they are",
  withFault(TOKEN, async (fixture, github) => {
    await writeFile(join(fixture.root, "file.txt"), "edited\n")
    await writeFile(join(fixture.root, "untracked.txt"), "mine\n")
    const before = await gitOk(fixture.root, ["status", "--porcelain"])
    expect(await fixture.deliver(githubDelivery(github.url))).toStartWith("delivered: ")
    expect(openings(github)).toHaveLength(1)
    expect(await gitOk(fixture.root, ["status", "--porcelain"])).toBe(before)
    expect(await readFile(join(fixture.root, "file.txt"), "utf8")).toBe("edited\n")
  }),
)

/** The requests the fake GitHub was asked to open. */
function openings(github: FakeGithub) {
  return github.requests.filter(
    (request) => request.method === "POST" && request.path.endsWith("/pulls"),
  )
}

test(
  "a recorded request that was merged is never delivered again: the run stops before any push, naming it, and no request is opened",
  withFault(TOKEN, async (fixture, github) => {
    const config = githubDelivery(github.url)
    await fixture.deliver(config)
    github.merge(1)
    // The forge removed the merged request's branch, as a repository set to do so does.
    const branchRef = `refs/heads/${DELIVERY_BRANCH}`
    await gitOk(fixture.remote.remote, ["update-ref", "-d", branchRef])
    const report = await fixture.deliver(config)
    // Nothing was pushed: the branch the forge removed stays removed.
    expect(await remoteRef(fixture.remote, branchRef)).toBe("")
    // The report states what is true of a merged request: nothing is delivered, the next start lands it.
    expect(report).toBe(
      `${STOPPED_PREFIX}this plan was delivered as pull request 1, which is merged, so nothing was pushed and no second request was opened${KEPT_MERGED}; ${RESUME}`,
    )
    expect(openings(github)).toHaveLength(1)
    expect(() => github.pullRequest(2)).toThrow()
    expect(await fixture.saved()).toMatchObject({ phase: "stopped", delivery: { number: 1 } })
  }),
)

/**
 * Deliver the fixture's plan, close its request on the forge, remove the request's branch from the
 * remote and deliver again, with `record` deciding what the delivery record says before that second
 * delivery; its report, the cause a first sight of the close stops with, and the branch on the remote.
 */
async function deliveredAfterClose(
  fixture: DeliveryFixture,
  github: FakeGithub,
  record: (delivery: DeliveryRecord) => DeliveryRecord,
) {
  const config = githubDelivery(github.url)
  await fixture.deliver(config)
  const delivery = required(fixture.checkpoint.delivery, "the first delivery's record")
  fixture.checkpoint.delivery = record(delivery)
  github.close(1)
  const branchRef = `refs/heads/${DELIVERY_BRANCH}`
  await gitOk(fixture.remote.remote, ["update-ref", "-d", branchRef])
  const report = await fixture.deliver(config)
  return {
    config,
    report,
    cause: `the pull request ${delivery.url} was closed without being merged`,
    remoteBranch: await remoteRef(fixture.remote, branchRef),
  }
}

test(
  "a recorded request first found closed by a delivery is not replaced: the run stops before any push and says so, and only the delivery after that opens a new request",
  withFault(TOKEN, async (fixture, github) => {
    // The record a delivery writes says the request was not closed: the close was seen by no look.
    const { config, report, cause, remoteBranch } = await deliveredAfterClose(
      fixture,
      github,
      (delivery) => delivery,
    )
    expect(report).toBe(`${CLOSED_PREFIX}${cause}${KEPT_CLOSED}; ${RESUME}`)
    // Nothing was pushed and nothing opened: the close is told first.
    expect(remoteBranch).toBe("")
    expect(openings(github)).toHaveLength(1)
    expect(await fixture.saved()).toMatchObject({
      phase: "stopped",
      stopReason: cause,
      delivery: { number: 1, closed: true },
    })
    // The close was told, so running the plan again delivers it as a new request.
    const again = await fixture.deliver(config)
    expect(again).toContain(`pull request ${github.url}/${REPOSITORY}/pull/2 opened`)
    expect(await fixture.saved()).toMatchObject({
      phase: "review",
      delivery: { number: 2, closed: false },
    })
  }),
)

test(
  "a record an older version wrote counts as a close not yet seen: the delivery stops on it and opens nothing",
  withFault(TOKEN, async (fixture, github) => {
    const { report, cause, remoteBranch } = await deliveredAfterClose(
      fixture,
      github,
      ({ closed: _closed, ...older }) => older,
    )
    expect(report).toBe(`${CLOSED_PREFIX}${cause}${KEPT_CLOSED}; ${RESUME}`)
    expect([remoteBranch, openings(github).length]).toEqual(["", 1])
    expect(await fixture.saved()).toMatchObject({ phase: "stopped", delivery: { closed: true } })
  }),
)

test(
  "a stop a person requested stays that person's stop: a fault during it is not recorded as the cause",
  withFault("test-token-wrong", async (fixture, github) => {
    const stop = new AbortController()
    stop.abort(new Error("stop requested from /makina-stop"))
    await expect(fixture.deliver(githubDelivery(github.url), stop.signal)).rejects.toThrow()
    expect(await fixture.saved()).toBeUndefined()
  }),
)
