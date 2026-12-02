import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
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

const STOPPED_PREFIX = "stopped safely while delivering the plan; reason: "
const KEPT =
  "; the plan's completion is recorded on its branch and nothing was merged; running the plan again repeats the delivery"
const MOVED_BASE = /^refused: main moved from the run's base /u
const DIRTY_BASE = /^refused: base checkout .* has uncommitted changes/u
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
      `the pull request for ${DELIVERY_BRANCH} could not be opened on GitHub: GitHub refused GET /repos/${REPOSITORY}/pulls with 401: Requires authentication; check that the token the github.token_env setting names is valid and may open pull requests on the repository, then run the plan again`,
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
    expect(github.requests).toEqual([])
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
  "a base checkout with uncommitted changes is refused before any network call",
  withFault(TOKEN, async (fixture, github) => {
    await writeFile(join(fixture.root, "file.txt"), "edited\n")
    await expect(fixture.deliver(githubDelivery(github.url))).rejects.toThrow(DIRTY_BASE)
    expect(await fixture.saved()).toBeUndefined()
    expect(github.requests).toEqual([])
    expect(await remoteRef(fixture.remote, `refs/heads/${DELIVERY_BRANCH}`)).toBe("")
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
