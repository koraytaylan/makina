/** Shared pieces of the feedback round end-to-end tests: a delivered fixture run and its round's roles. */
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrationWorktreePath, loadCheckpoint, planBranchName } from "@makina/core/checkpoint.ts"
import type { Checkpoint } from "@makina/core/checkpointTypes.ts"
import { pathPresent } from "@makina/core/fsPath.ts"
import { gitOk } from "@makina/core/git.ts"
import { branchHead } from "@makina/core/gitRepository.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { type FakeGitlab, fakeGitlab } from "@makina/core/test/fakeGitlab.ts"
import { remoteRef } from "@makina/core/test/gitRemoteFixtures.ts"
import {
  DELIVERY_TOKEN,
  DELIVERY_TOKEN_VARIABLE,
  type DeliveryHarness,
  deliveryHarness,
} from "./factoryDeliveryE2e.ts"
import type { Script, ScriptHandler } from "./factoryE2eFakeSession.ts"
import { verdictReply } from "./factoryE2eScripts.ts"

/** The GitLab project the fake hosts. */
const GITLAB_PROJECT = "acme/widgets"

/** GitLab's Developer access level. */
const GITLAB_DEVELOPER = 30

/** The account the fake GitHub says the delivery token belongs to, which authors what makina posts. */
const TOKEN_ACCOUNT = "makina-bot"

/** The fixture plan. */
export const FEEDBACK_SLUG = "0001-add-math-module"

/** The fixture plan's branch, which the request is opened from. */
export const FEEDBACK_BRANCH = planBranchName(FEEDBACK_SLUG)

/** A reviewer with write access on the fake GitHub. */
export const REVIEWER = { login: "ana", permission: "write" } as const

/** The file a round's architect writes to answer the feedback. */
export const ANSWER_FILE = "FEEDBACK-ANSWER.md"

/** What the round's roles saw and did, for a test to assert on. */
export interface RoundRoles {
  readonly architects: string[]
  readonly reviewers: string[]
}

/** A delivered fixture run whose round roles a test scripts, with what those roles saw. */
export interface FeedbackHarness extends DeliveryHarness {
  readonly roles: RoundRoles
  /** Run the plan with the forge token set. */
  readonly runWithToken: () => Promise<string>
  readonly checkout: string
  readonly saved: () => Promise<Checkpoint | undefined>
  /** The marked comments makina posted on request 1. */
  readonly postedComments: () => string[]
}

/** A round architect that writes {@link ANSWER_FILE} into the plan checkout, numbered by call. */
export function answeringArchitect(checkout: () => string, roles: RoundRoles): ScriptHandler {
  return async ({ prompt }) => {
    roles.architects.push(prompt)
    await writeFile(join(checkout(), ANSWER_FILE), `answer ${roles.architects.length}\n`)
    return "Renamed the helper as the reviewer asked."
  }
}

/** A round reviewer that accepts every answer. */
export function acceptingReviewer(roles: RoundRoles): ScriptHandler {
  return ({ prompt }) => {
    roles.reviewers.push(prompt)
    return verdictReply("ACCEPT")
  }
}

/**
 * A fixture run delivered as pull request 1, its feedback round roles given by `roles` (by default
 * an architect that writes {@link ANSWER_FILE} and a reviewer that accepts), not yet run.
 */
export async function feedbackHarness(
  name: string,
  script: (roles: RoundRoles, checkout: () => string) => Script = (roles, checkout) => ({
    integrationFix: answeringArchitect(checkout, roles),
    integration: acceptingReviewer(roles),
  }),
): Promise<FeedbackHarness> {
  const roles: RoundRoles = { architects: [], reviewers: [] }
  let root = ""
  const checkout = () => integrationWorktreePath(root, FEEDBACK_SLUG)
  const h = await deliveryHarness(name, script(roles, checkout))
  ;({ root } = h)
  return {
    ...h,
    roles,
    checkout: checkout(),
    runWithToken: () => withEnv({ [DELIVERY_TOKEN_VARIABLE]: DELIVERY_TOKEN }, () => h.run()),
    saved: () => loadCheckpoint(h.root, FEEDBACK_SLUG),
    postedComments: () =>
      h.github
        .comments(1)
        .filter((comment) => comment.author?.login === TOKEN_ACCOUNT)
        .map((comment) => comment.body),
  }
}

/** A trusted GitLab reviewer: an active member at Developer. */
export const GITLAB_REVIEWER = { id: 11, username: "ada" }

/** A feedback harness delivering to a fake GitLab project instead, with {@link GITLAB_REVIEWER} a member. */
export async function gitlabFeedbackHarness(
  name: string,
): Promise<FeedbackHarness & { readonly gitlab: FakeGitlab }> {
  const h = await feedbackHarness(name)
  const gitlab = await fakeGitlab({ project: GITLAB_PROJECT, token: DELIVERY_TOKEN })
  gitlab.addMember({ ...GITLAB_REVIEWER, accessLevel: GITLAB_DEVELOPER })
  h.config.gitlab = {
    tokenEnv: DELIVERY_TOKEN_VARIABLE,
    apiUrl: gitlab.url,
    project: GITLAB_PROJECT,
  }
  h.config.delivery = { kind: "pull_request", forge: "gitlab", remote: "origin", draft: false }
  return { ...h, gitlab }
}

/** The subjects of the plan branch's commits, newest first. */
export async function planSubjects(h: FeedbackHarness): Promise<string[]> {
  const log = await gitOk(h.root, ["log", "--format=%s", FEEDBACK_BRANCH])
  return log.trim().split("\n")
}

/** Scratch directories outside the fixture repository, for clones that play the forge's side. */
export const forgeDirectories = scratchDirectories("makina-e2e-feedback-forge-")

/** The request fixture of a delivered harness, for the remote fixtures: its clones go to scratch. */
export async function requestFixture(h: FeedbackHarness, head: string) {
  return {
    parent: await forgeDirectories(),
    root: h.root,
    remote: h.remote,
    base: (await h.saved())?.base ?? "",
    slug: FEEDBACK_SLUG,
    approval: "",
    head,
    worktree: h.checkout,
  }
}

/** The head of the request's branch on the bare remote. */
export async function remoteHead(h: FeedbackHarness): Promise<string> {
  return remoteRef(await requestFixture(h, ""), `refs/heads/${FEEDBACK_BRANCH}`)
}

/** The plan checkout's porcelain status; empty when clean. */
export async function checkoutStatus(h: FeedbackHarness): Promise<string> {
  return (await gitOk(h.checkout, ["status", "--porcelain"])).trim()
}

/** Whether the plan checkout is there; a run that rests in review has none. */
export function checkoutPresent(h: FeedbackHarness): Promise<boolean> {
  return pathPresent(h.checkout)
}

/**
 * Attach the plan checkout to the plan branch, as a feedback round does when it starts, so a test
 * can leave what a round interrupted in the middle left behind.
 */
export async function attachCheckout(h: FeedbackHarness): Promise<void> {
  await gitOk(h.root, ["worktree", "add", "-q", h.checkout, FEEDBACK_BRANCH])
}

/** `file` as the plan branch holds it. */
export function onPlanBranch(h: FeedbackHarness, file: string): Promise<string> {
  return gitOk(h.root, ["show", `${FEEDBACK_BRANCH}:${file}`])
}

/** A delivered harness with changes requested; the delivered head and the cursor before the round. */
export async function changesRequested(
  h: FeedbackHarness,
): Promise<{ head: string; cursor?: string }> {
  await h.runWithToken()
  h.github.submitReview(1, { author: REVIEWER, state: "CHANGES_REQUESTED", body: "Rename it" })
  const saved = await h.saved()
  return {
    head: await branchHead(h.root, FEEDBACK_BRANCH),
    cursor: saved?.delivery?.feedbackCursor,
  }
}
