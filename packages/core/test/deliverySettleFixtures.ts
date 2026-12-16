/**
 * A plan in review, built by hand: the repositories of {@link deliveredPlan}, a loopback GitHub
 * holding its pull request, the settings that reach both, and its checkpoint saved in `review`.
 */
import { loadCheckpoint, planBranchName, saveCheckpoint } from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { MAX_MERGE_SEARCH_COMMITS } from "../src/deliveryMerged.ts"
import { followDelivery } from "../src/deliverySettle.ts"
import type { ReviewCheckpoint } from "../src/deliverySettlement.ts"
import { answerDeliveredPlan, type DeliveredStart } from "../src/deliveryStart.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { stoppedReport } from "../src/factoryReport.ts"
import type { FactoryDeps } from "../src/factoryTypes.ts"
import { pathPresent } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { branchExists, revParse } from "../src/gitRepository.ts"
import { statusClean } from "../src/gitStatus.ts"
import { deliveryService } from "../src/services.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { Plan } from "../src/types.ts"
import { parsedLines } from "./configRefusal.ts"
import { type DeliveredPlan, deliveredPlan, repositoryState } from "./deliveryFixtures.ts"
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
  const { forge, destination } = await deliveryService({
    root: site.root,
    config: parsedLines(...deliverySettingsLines(github)),
    limits: FAST_LIMITS,
    environment: { [TOKEN_VARIABLE]: TOKEN },
  })
  const { url } = await forge.readRequest(number)
  const now = Date.now()
  const checkpoint: ReviewCheckpoint = {
    ...{ slug: site.slug, planDir: site.planDir, baseBranch: "main" },
    ...{ base: site.base, phase: "review", planBranch: branch },
    ...{ integrationWorktree: site.worktree, startedAt: now, updatedAt: now, tasks: {} },
    [INVOKING_SESSION_ID_KEY]: INVOKING_SESSION,
    delivery: { forge: "github", destination, number, url, branch, head: site.head, rounds: 0 },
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
  if (!("report" in following)) {
    return ROUND_ANSWER
  }
  return following.report
}

/** The fixture's checkpoint as saved now. */
function savedRun(fixture: ReviewFixture): Promise<Checkpoint | undefined> {
  return loadCheckpoint(fixture.root, fixture.slug)
}

/** The stop on the fixture's request closed without a merge, wherever the close is first seen: its cause and its report. */
function closedStop(fixture: ReviewFixture): { cause: string; report: string } {
  const cause = `the pull request ${fixture.url} was closed without being merged`
  const report = stoppedReport("code-mode", fixture.slug, {
    situation: "",
    cause,
    kept: "the plan is not landed and its delivery record is kept; running it again delivers it as a new pull request",
    planBranch: fixture.checkpoint.planBranch,
  })
  return { cause, report }
}

/** The cause a feedback round that could not be answered stops its run with. */
const STOP_CAUSE = "feedback round 1/5 could not be answered"

/** Save the fixture's run stopped with its delivery record kept, as an unanswered round leaves it. */
async function stopRun(fixture: ReviewFixture): Promise<void> {
  await saveCheckpoint(fixture.root, {
    ...fixture.checkpoint,
    phase: "stopped",
    stopReason: STOP_CAUSE,
  })
}

/** One start of the fixture's plan: who starts it and how, the forge token and the dependencies it is given. */
type Start = DeliveredStart & { token?: string; deps?: FactoryDeps }

/** Answer the start of the fixture's plan with the forge token set. */
function startAnswer(fixture: ReviewFixture, start: Start = {}): Promise<string | undefined> {
  const { token = TOKEN, deps = fixture.deps, ...how } = start
  return withEnv(
    { [TOKEN_VARIABLE]: token },
    async () => (await answerDeliveredPlan(deps, how))?.report,
  )
}

/** Answer a start that must change nothing: the answer, and whether the run and repository kept their state. */
async function unchangedStart(fixture: ReviewFixture, start: Start = {}) {
  const before = await repositoryState(fixture.root)
  const saved = JSON.stringify(await savedRun(fixture))
  const answered = await startAnswer(fixture, start)
  return {
    answered,
    unchanged:
      (await repositoryState(fixture.root)) === before &&
      JSON.stringify(await savedRun(fixture)) === saved,
  }
}

/** What a merged settlement left: its report, the saved run, the base and the plan's leftovers. */
async function settled(fixture: ReviewFixture) {
  const report = await follow(fixture)
  const saved = await savedRun(fixture)
  return {
    report,
    phase: saved?.phase,
    delivery: saved?.delivery,
    head: await revParse(fixture.root, "HEAD"),
    clean: await statusClean(fixture.root),
    worktree: await pathPresent(fixture.worktree),
    branch: await branchExists(fixture.root, fixture.checkpoint.planBranch),
  }
}

/** Settle a merged request that must be refused, and what it left. */
async function refusedSettlement(fixture: ReviewFixture) {
  const before = await repositoryState(fixture.root)
  const report = await follow(fixture)
  return {
    report,
    phase: (await savedRun(fixture))?.phase,
    unchanged: (await repositoryState(fixture.root)) === before,
    worktree: await pathPresent(fixture.worktree),
  }
}

/** The refusal of a merge the forge names no commit of and the remote base does not hold. */
function unheldChangesRefusal(fixture: ReviewFixture): string {
  return `refused: the pull request ${fixture.url} was merged, but main on the remote origin does not hold its changes: the remote has not caught up, main was rewound after the merge, or the merge lies more than ${MAX_MERGE_SEARCH_COMMITS} commits back; nothing changed, and plan ${fixture.slug} stays in review`
}

export type { ReviewFixture, ReviewRunSite }
export {
  closedStop,
  deliverySettingsLines,
  follow,
  INVOKING_SESSION,
  REPOSITORY,
  ROUND_ANSWER,
  refusedSettlement,
  reviewFixture,
  STOP_CAUSE,
  savedRun,
  saveReviewRun,
  settled,
  startAnswer,
  stopRun,
  TOKEN,
  TOKEN_VARIABLE,
  unchangedStart,
  unheldChangesRefusal,
}
