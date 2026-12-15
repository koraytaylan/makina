/** Intake through the real reading host: a sub-issue its reader rejects is left out, the rest starts, and the close leaves it open. */
import { expect, test } from "bun:test"
import { gitOk } from "@makina/core/git.ts"
import { intakeStep } from "@makina/core/intake.ts"
import { readIntakeRecord } from "@makina/core/intakeRecord.ts"
import type { IntakeInputs } from "@makina/core/intakeTypes.ts"
import { noop } from "@makina/core/noop.ts"
import type { Planning } from "@makina/core/planning.ts"
import { githubSource } from "@makina/core/sourceGithub.ts"
import { ROLLUP_COMPLETE } from "@makina/core/statusRollup.ts"
import { parsedLines } from "@makina/core/test/configRefusal.ts"
import { type FakeGithub, withFakeGithub } from "@makina/core/test/fakeGithub.ts"
import { INTAKE_LIMITS, LABEL, REPOSITORY, TOKEN } from "@makina/core/test/intakeFixture.ts"
import { board, publishPlan } from "@makina/core/test/statusHarness.ts"
import { readerFor, registerReadingHooks, TEST_TIMEOUT_MS } from "./itemReadingFixture.ts"

registerReadingHooks()

const SUPERSEDED = "its own text says another sub-issue replaced it"
const COMPLETED = "---\nstatus: completed\n---\n"

/** An issue with three open sub-issues. */
interface Family {
  readonly issue: number
  readonly first: number
  readonly second: number
  readonly third: number
}

function family(github: FakeGithub): Family {
  const labels = [LABEL]
  const issue = github.addIssue({ title: "Add math", body: "Add integer math.", labels })
  const sub = (title: string) =>
    github.addIssue({ title, body: `Write ${title}.`, labels, parent: issue })
  return { issue, first: sub("add"), second: sub("subtract"), third: sub("multiply") }
}

/** One intake step's inputs, read by `planner` and approved in code. */
function inputsOver(github: FakeGithub, root: string, planner: Planning): IntakeInputs {
  return {
    root,
    config: parsedLines(
      'base_branch = "main"',
      "[github]",
      'token_env = "INTAKE_TOKEN"',
      `api_url = "${github.url}"`,
      `repository = "${REPOSITORY}"`,
      "[source]",
      'kind = "github"',
      'approve = "automatic"',
      `labels = ["${LABEL}"]`,
    ),
    source: githubSource(github.connection, { labels: [LABEL] }, INTAKE_LIMITS),
    read: (request) => planner.readItem(request),
    sessionId: crypto.randomUUID(),
    log: noop,
    notice: () => Promise.resolve(),
    signal: new AbortController().signal,
  }
}

function bodies(github: FakeGithub, issue: number): string[] {
  return github.comments(issue).map((comment) => comment.body)
}

/** What one step that read and approved the item left: its plan, record, task files, plan document and comments. */
async function startedItem(github: FakeGithub, root: string, inputs: IntakeInputs, who: Family) {
  const step = await intakeStep(inputs)
  if (step.kind !== "planned") {
    throw new Error(JSON.stringify(step))
  }
  const [plan] = step.plans as [string]
  const tasks = `docs/plans/${plan}/tasks`
  return {
    plan,
    record: await readIntakeRecord(root, inputs.source.target, String(who.issue)),
    taskFiles: (await gitOk(root, ["ls-tree", "--name-only", "HEAD", `${tasks}/`])).trim(),
    document: await gitOk(root, ["show", `HEAD:docs/plans/${plan}/PLAN.md`]),
    onLeftOut: bodies(github, who.second),
    onItem: bodies(github, who.issue),
  }
}

test(
  "an item whose reader rejects one sub-issue starts without it, and its close leaves that sub-issue open",
  async () => {
    await withFakeGithub({ repository: REPOSITORY, token: TOKEN }, async (github) => {
      const who = family(github)
      const { root, api, planner } = await readerFor()
      api.partReplies.set(String(who.second), [JSON.stringify({ rejected: SUPERSEDED })])
      const inputs = inputsOver(github, root, planner)
      const started = await startedItem(github, root, inputs, who)
      const { plan } = started
      const tasks = `docs/plans/${plan}/tasks`
      expect(started.record).toMatchObject({
        state: "approved",
        parts: [String(who.first), String(who.third)],
        left: [String(who.second)],
        plans: [plan],
      })
      expect(started.taskFiles).toBe(
        [`${tasks}/0100-item-${who.first}.md`, `${tasks}/0101-item-${who.third}.md`].join("\n"),
      )
      expect(started.document).toContain(`"leftOut":[{"key":"${who.second}"`)
      expect(started.document).toContain(SUPERSEDED)
      expect(started.onLeftOut).toEqual([
        `This sub-item is left out of the work on #${who.issue}, which starts without it: ${SUPERSEDED}\n\nIt stays open: close it if it is not wanted, or rewrite it so that it can be worked.`,
      ])
      const naming = `left out, with the reason as a comment on it: #${who.second}.`
      expect(started.onItem.filter((text) => text.includes(naming))).toHaveLength(1)

      // The plan is complete in both records: the close closes the worked sub-issues and the item.
      await publishPlan(root, plan, COMPLETED)
      const row = `| 0001 | Add | ${ROLLUP_COMPLETE} | 2/2 | ok | [status](${plan}/STATUS.md) |`
      await board(root, row)
      expect((await intakeStep(inputs)).kind).toBe("closed")
      const states = [who.issue, who.first, who.second, who.third].map(
        (number) => github.issue(number).state,
      )
      expect(states).toEqual(["closed", "closed", "open", "closed"])
      expect(bodies(github, who.issue).at(-1)).toBe(
        `Every plan of this item is complete: ${plan}. Its 2 sub-items were closed with it. 1 sub-item was left out and stays open: #${who.second}.`,
      )
    })
  },
  TEST_TIMEOUT_MS,
)
