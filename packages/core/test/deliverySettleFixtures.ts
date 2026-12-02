/**
 * A plan in review, built by hand: the repositories of {@link deliveredPlan}, a loopback GitHub
 * holding its pull request, the settings that reach both, and its checkpoint saved in `review`.
 */
import { loadCheckpoint, planBranchName, saveCheckpoint } from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { followDelivery } from "../src/deliverySettle.ts"
import type { ReviewCheckpoint } from "../src/deliverySettlement.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { githubForge } from "../src/forgeGithub.ts"
import { gitOk } from "../src/git.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Plan } from "../src/types.ts"
import { parsedLines } from "./configRefusal.ts"
import { type DeliveredPlan, deliveredPlan } from "./deliveryFixtures.ts"
import { withEnv } from "./env.ts"
import type { FakeGithub } from "./fakeGithub.ts"
import { FAST_LIMITS } from "./httpServer.ts"

/** The variable the settings name for the forge token. */
const TOKEN_VARIABLE = "FORGE_TOKEN"
/** The token the fake GitHub accepts. */
const TOKEN = "test-token"
/** The hosted repository the settings name. */
const REPOSITORY = "acme/widgets"
/** The conversation the plan was started from. */
const INVOKING_SESSION = "main-session"

/** A plan in review on the fake GitHub, and what a settlement of it is given and leaves behind. */
interface ReviewFixture extends DeliveredPlan {
  readonly github: FakeGithub
  /** The pull request's number. */
  readonly number: number
  readonly url: string
  readonly checkpoint: ReviewCheckpoint
  readonly deps: FactoryDeps
  readonly logs: string[]
  /** The milestones posted to the invoking conversation. */
  readonly posts: string[]
}

/** The tables of a factory.toml that deliver to `github` over the `origin` remote. */
function deliverySettingsLines(github: FakeGithub): string[] {
  return [
    "[github]",
    `token_env = "${TOKEN_VARIABLE}"`,
    `api_url = "${github.url}"`,
    `repository = "${REPOSITORY}"`,
    "[delivery]",
    'kind = "pull_request"',
    'forge = "github"',
  ]
}

/** Where a run in review is saved, and the head its plan branch was delivered at. */
interface ReviewRunSite {
  readonly root: string
  readonly slug: string
  readonly planDir: string
  readonly base: string
  readonly head: string
  readonly worktree: string
}

/**
 * Open the pull request of `site`'s plan branch on `github` and save the plan's run in review with
 * its delivery record, as a finished delivery leaves it; the saved checkpoint.
 */
async function saveReviewRun(github: FakeGithub, site: ReviewRunSite): Promise<ReviewCheckpoint> {
  const branch = planBranchName(site.slug)
  github.pushBranch(branch, site.head)
  const number = github.openPullRequest({ branch, base: "main" })
  const { url } = await githubForge(github.connection, FAST_LIMITS).readRequest(number)
  const now = Date.now()
  const checkpoint: ReviewCheckpoint = {
    ...{ slug: site.slug, planDir: site.planDir, baseBranch: "main" },
    ...{ base: site.base, phase: "review", planBranch: branch },
    ...{ integrationWorktree: site.worktree, startedAt: now, updatedAt: now, tasks: {} },
    [INVOKING_SESSION_ID_KEY]: INVOKING_SESSION,
    delivery: { forge: "github", number, url, branch, head: site.head, rounds: 0 },
  }
  await saveCheckpoint(site.root, checkpoint)
  return checkpoint
}

/** A session API that records every milestone and runs `onPost` on each. */
function recordingApi(posts: string[], onPost: (text: string) => void): SessionApi {
  return {
    synthetic: (input: { description?: string }) => {
      const text = input.description ?? ""
      posts.push(text)
      onPost(text)
      return Promise.resolve()
    },
  } as unknown as SessionApi
}

/** The plan's run in review on `github`: its pull request opened from the pushed plan branch. */
async function reviewFixture(
  github: FakeGithub,
  options: { signal?: AbortSignal; onPost?: (text: string) => void } = {},
): Promise<ReviewFixture> {
  const plan = await deliveredPlan()
  await gitOk(plan.root, ["remote", "add", "origin", plan.remote])
  const planDir = `docs/plans/${plan.slug}`
  const checkpoint = await saveReviewRun(github, { ...plan, base: plan.approval, planDir })
  const { number, url } = checkpoint.delivery
  const logs: string[] = []
  const posts: string[] = []
  const deps: FactoryDeps = {
    api: recordingApi(posts, options.onPost ?? (() => undefined)),
    root: plan.root,
    plan: { slug: plan.slug, relPath: checkpoint.planDir, tasks: [] } as unknown as Plan,
    config: parsedLines('base_branch = "main"', ...deliverySettingsLines(github)),
    [INVOKING_SESSION_ID_KEY]: INVOKING_SESSION,
    toolCalling: "code-mode",
    log: (line) => logs.push(line),
    ...(options.signal && { signal: options.signal }),
  }
  return { ...plan, github, number, url, checkpoint, deps, logs, posts }
}

/** What the fixture's follow answers when changes go on to a feedback round, which is a run. */
const ROUND_ANSWER = "feedback round"

/** Follow the fixture's request with the forge token set; its report, or {@link ROUND_ANSWER}. */
async function follow(fixture: ReviewFixture, token = TOKEN): Promise<string> {
  const following = await withEnv({ [TOKEN_VARIABLE]: token }, () =>
    followDelivery(fixture.deps, fixture.checkpoint),
  )
  if (following.kind === "round") {
    return ROUND_ANSWER
  }
  return following.report
}

/** The fixture's checkpoint as saved now. */
function savedRun(fixture: ReviewFixture): Promise<Checkpoint | undefined> {
  return loadCheckpoint(fixture.root, fixture.slug)
}

export type { ReviewFixture, ReviewRunSite }
export {
  deliverySettingsLines,
  follow,
  INVOKING_SESSION,
  REPOSITORY,
  ROUND_ANSWER,
  reviewFixture,
  savedRun,
  saveReviewRun,
  TOKEN,
  TOKEN_VARIABLE,
}
