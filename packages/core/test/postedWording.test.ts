/**
 * What a tracker item or a request is told names the work, never the tool that tells it: no text
 * posted there holds the tool's name, one of its commands or one of its files, and none carries a
 * hidden mark. An adapter sends a text as it is given; its own tests prove that it adds nothing.
 */
import { expect, test } from "bun:test"
import { requestDraft } from "../src/deliveryRequest.ts"
import type { FactoryExecutionState } from "../src/factoryTypes.ts"
import { answeredComment, budgetSpentComment, unansweredComment } from "../src/feedbackText.ts"
import {
  approvedComment,
  blockedComment,
  completionComment,
  readyComment,
  TAKEN_COMMENT,
} from "../src/intakeComments.ts"
import { planDeliveredText, taskLandedText } from "../src/planFollowers.ts"
import type { Plan, Task } from "../src/types.ts"
import { COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"

/** The tool's name in any case, which also finds its commands and its settings directory. */
const NAMES_THE_TOOL = /makina/iu
/** The start of an HTML comment, which a tracker renders as nothing. */
const HIDDEN_TEXT = "<!--"
/** The texts of `posted` that name the tool or hide something from the reader. */
const signed = (posted: readonly string[]): string[] =>
  posted.filter((text) => NAMES_THE_TOOL.test(text) || text.includes(HIDDEN_TEXT))
const ROOT = "/repo"
const SLUG = "0001-add-a-flag"
const BRANCH = "plans/add-a-flag"
const ROUND = { round: 2, budget: 5 }
const DECISION = {
  question: { question: "Which width?", header: "Width", options: ["32", "64"], recommended: 1 },
  answer: "64",
}
const NOTE = { id: "1", author: "ada", body: "Rename it", at: "2026-01-01T00:00:00Z" }

test("no comment on a tracker item names the tool, one of its commands or one of its files, or hides a mark", () => {
  const task = { slug: SLUG, title: "Add the flag", done: 1, total: 2 }
  const comments = [
    TAKEN_COMMENT,
    readyComment(BRANCH, [SLUG], [DECISION], true),
    readyComment(BRANCH, [SLUG], [], false),
    approvedComment(BRANCH, [SLUG]),
    blockedComment("planning failed: no reviewer answered"),
    completionComment([SLUG], []),
    completionComment([SLUG], ["12", "13"]),
    taskLandedText(ROOT, task),
    taskLandedText(ROOT, { ...task, update: "The command has a flag now." }),
    planDeliveredText({
      slug: SLUG,
      noun: "pull request",
      url: "https://forge.example/acme/widgets/pull/7",
      baseBranch: "main",
    }),
  ]
  expect(signed(comments)).toEqual([])
  expect(signed(["Planned.", "Planned by Makina.", "Planned.\n\n<!-- run 7 -->"])).toHaveLength(2)
})

test("no comment on a request names the tool or hides a mark", () => {
  const head = "a".repeat(COMMIT_OID_LENGTH)
  const pushed = { ...ROUND, head, branch: `plan/${SLUG}` }
  const comments = [
    answeredComment(ROOT, { ...pushed, notes: [NOTE], report: "Renamed it." }),
    answeredComment(ROOT, { ...pushed, notes: [], report: "" }),
    unansweredComment(ROOT, SLUG, { ...ROUND, reason: "the reviewer refused the answer" }),
    budgetSpentComment(SLUG, ROUND.budget),
  ]
  expect(signed(comments)).toEqual([])
})

test("no request's title or body names the tool or hides a mark, with a tracker item or without one", async () => {
  const task = { id: "add-flag", title: "Add the flag" } as Task
  const inputs = {
    root: ROOT,
    plan: { slug: SLUG, relPath: `docs/plans/${SLUG}`, checks: [] } as unknown as Plan,
    config: parsedLines('base_branch = "main"'),
    state: {
      checkpoint: { tasks: {} },
      runnable: [task],
      statuses: new Map([[task.id, "done"]]),
      skipped: ["later-flag"],
      // No checkout is read: a plan whose title cannot be read is named by its slug.
      integrationWorktree: `${ROOT}/absent`,
      planBranch: `plan/${SLUG}`,
    } as unknown as FactoryExecutionState,
  }
  const item = {
    source: "jira" as const,
    key: "ABC-12",
    url: "https://example.atlassian.net/browse/ABC-12",
  }
  const drafts = [await requestDraft(inputs), await requestDraft({ ...inputs, item })]
  expect(signed(drafts.flatMap((draft) => [draft.title, draft.body]))).toEqual([])
  expect(drafts.map((draft) => draft.body)).toEqual([
    `Plan ${SLUG}: ${SLUG}\n\nTasks landed:\n- add-flag: Add the flag\n\nGated tasks skipped:\n- later-flag\n\nFinal plan gates passed:\n- \`true\`: \`true\`\n\nThis request was opened by an automated run of the plan; it lands on the base branch when it is merged.`,
    `Plan ${SLUG}: ${SLUG}\n\nTracker item: ABC-12 https://example.atlassian.net/browse/ABC-12\n\nTasks landed:\n- add-flag: Add the flag\n\nGated tasks skipped:\n- later-flag\n\nFinal plan gates passed:\n- \`true\`: \`true\`\n\nThis request was opened by an automated run of the plan; it lands on the base branch when it is merged.`,
  ])
})

test("a request whose rounds are spent says so for one round and for several", () => {
  const continues = `A person continues: answer it by hand, or raise the cap on feedback rounds and resume the plan ${SLUG}.`
  expect(budgetSpentComment(SLUG, 1)).toBe(
    `This request has spent its 1 feedback round, so this feedback is not answered. ${continues}`,
  )
  expect(budgetSpentComment(SLUG, ROUND.budget)).toBe(
    `This request has spent its 5 feedback rounds, so this feedback is not answered. ${continues}`,
  )
})
