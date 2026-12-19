import { expect, test } from "bun:test"
import { deliverAnswer, postComment } from "../src/feedbackPush.ts"
import { gitOk } from "../src/git.ts"
import { deliveryService } from "../src/services.ts"
import { parsedLines } from "./configRefusal.ts"
import {
  REPOSITORY,
  reviewFixture,
  savedRun,
  stopRun,
  TOKEN,
  TOKEN_VARIABLE,
  unchangedStart,
} from "./deliverySettleFixtures.ts"
import { withEnv } from "./env.ts"
import { DELIVERY_BRANCH, deliveryFixture, githubDelivery } from "./factoryDeliveryFixture.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { remoteFixture, remoteRef, URL_CREDENTIALS } from "./gitRemoteFixtures.ts"
import { required } from "./required.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }

test("a recorded request blocks switching its stopped run to local delivery", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    await stopRun(fixture)
    fixture.deps.config.delivery = undefined
    const asked = github.requests.length
    const { answered, unchanged } = await unchangedStart(fixture)
    expect(answered).toContain('factory.toml sets no [delivery] with kind = "pull_request"')
    expect(unchanged).toBe(true)
    expect(github.requests).toHaveLength(asked)
  })
})

test("a push destination changed during a feedback round gets no answer or comment and leaves the gated answer for resume", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const { deps, checkpoint, head } = fixture
    checkpoint.delivery.round = { kept: head, gated: true }
    const answer = {
      deps,
      checkpoint,
      notes: [],
      report: "",
      count: { round: 1, budget: deps.config.reviewRounds },
    }
    const other = await remoteFixture()
    await gitOk(fixture.root, ["remote", "set-url", "--push", "origin", other.remote])
    const asked = github.requests.length
    await withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      const cached = await deliveryService(deps)
      await expect(postComment(answer, "update", { service: cached })).rejects.toThrow(
        "delivery destination changed",
      )
      await expect(postComment(answer, "update")).rejects.toThrow("delivery destination changed")
      expect(await deliverAnswer(answer, head)).toContain("delivery destination changed")
    })
    expect(await savedRun(fixture)).toMatchObject({
      phase: "stopped",
      delivery: { round: { kept: head, gated: true }, rounds: 0 },
    })
    expect(await remoteRef(other, `refs/heads/${checkpoint.delivery.branch}`)).toBe("")
    expect(github.requests).toHaveLength(asked)
  })
})

test("a stopped delivery and a gated feedback answer both refuse a changed push destination before resume", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    const asked = github.requests.length
    await gitOk(fixture.root, ["remote", "set-url", "--push", "origin", "/other.git"])
    await stopRun(fixture)
    const refused = {
      answered: expect.stringContaining("delivery destination changed"),
      unchanged: true,
    }
    expect(await unchangedStart(fixture)).toEqual(refused)
    fixture.checkpoint.delivery.round = { kept: fixture.head, gated: true }
    await stopRun(fixture)
    expect(await unchangedStart(fixture)).toEqual(refused)
    expect(github.requests).toHaveLength(asked)
  })
})

test("a repeated delivery refuses a changed repository before reading the request or pushing again", async () => {
  const fixture = await deliveryFixture()
  await withFakeGithub({ ...GITHUB, bareRepository: fixture.remote.remote }, (github) =>
    withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      const config = githubDelivery(github.url)
      await fixture.deliver(config)
      const recorded = required(fixture.checkpoint.delivery, "the delivered request")
      const asked = github.requests.length
      const branchRef = `refs/heads/${DELIVERY_BRANCH}`
      await gitOk(fixture.remote.remote, ["update-ref", "-d", branchRef])
      config.github = { ...required(config.github, "GitHub settings"), repository: "other/widgets" }
      expect(await fixture.deliver(config)).toContain("delivery destination changed")
      expect(await remoteRef(fixture.remote, branchRef)).toBe("")
      expect(github.requests).toHaveLength(asked)
      expect(await fixture.saved()).toMatchObject({ phase: "stopped", delivery: recorded })
    }),
  )
})

test("delivery binds both Git addresses and the resolved project independently of HTTP credentials and the forge token", async () => {
  const { root } = await remoteFixture()
  await gitOk(root, ["remote", "add", "origin", "https://gitlab.com/group/sub/name.git"])
  const service = (token: string, ...lines: string[]) =>
    deliveryService({
      root,
      config: parsedLines(
        "[gitlab]",
        `token_env = "${TOKEN_VARIABLE}"`,
        ...lines,
        "[delivery]",
        'kind = "pull_request"',
      ),
      environment: { [TOKEN_VARIABLE]: token },
    })
  const { destination } = await service(TOKEN)
  const project = 'project = "group/sub/name"'
  await gitOk(root, [
    "remote",
    "set-url",
    "--push",
    "origin",
    `https://${URL_CREDENTIALS}@gitlab.com/group/sub/name.git`,
  ])
  expect((await service("rotated", project)).destination).toBe(destination)
  expect((await service(TOKEN, 'project = "group/other/name"')).destination).not.toBe(destination)
  await gitOk(root, ["remote", "set-url", "origin", "https://mirror.example/group/sub/name.git"])
  expect((await service(TOKEN, project)).destination).not.toBe(destination)
})
