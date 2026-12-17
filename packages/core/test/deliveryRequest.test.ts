/** The request a finished plan is delivered as: what its body does with the words its plan's authors wrote. */
import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MAX_REQUEST_BODY_CHARACTERS, requestDraft } from "../src/deliveryRequest.ts"
import type { FactoryExecutionState } from "../src/factoryTypes.ts"
import { gitOk } from "../src/git.ts"
import type { Plan, Task } from "../src/types.ts"
import { parsedLines } from "./configRefusal.ts"
import { withEnv } from "./env.ts"
import {
  BASE_BRANCH_LINE,
  DELIVERY_BRANCH,
  DELIVERY_PLAN_DIR,
  DELIVERY_SLUG,
  deliveryFixture,
  deliveryLines,
  githubDelivery,
  REPOSITORY,
  TOKEN,
  TOKEN_VARIABLE,
} from "./factoryDeliveryFixture.ts"
import { withFakeGithub } from "./fakeGithub.ts"
import { withFakeGitlab } from "./fakeGitlab.ts"
import { remoteRef } from "./gitRemoteFixtures.ts"

/** A character no forge shows, which keeps what follows it from being read as a name or a reference. */
const ZW = "\u200B"
/** A closing keyword of GitHub or GitLab right before something either would close or link. */
const LIVE_CLOSE =
  /\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?):?\s+(?:issues?\s+)?(?:\S*[#!]\d|GH-\d|https?:\/\/|[A-Z][A-Z0-9_]+-\d)/iu
/** An issue or request reference a forge would link, outside a code span. */
const LIVE_REFERENCE = /(?:[#!]|\bGH-)\d/iu
/** A name a forge would notify, outside a code span. */
const LIVE_MENTION = /@\w/u
/** The note an excerpt leaves where it cut a text's middle. */
const OMITTED_MIDDLE = /\.\.\.\[\d+ characters omitted\]\.\.\./u
/** One gate line of the long-body test, whole: its name and its command, each a code span. */
const WHOLE_GATE_LINE = /^- `gate-\d+`: `echo \d+ (?:@octocat ?)+`$/u
/** A code span of a body's line, with its delimiters. */
const CODE_SPAN = /(?<fence>`+)(?:(?!\k<fence>).)+?\k<fence>(?!`)/gu

interface Check {
  name: string
  command: string
}

/** Names one gate command of the long-body test holds. */
const MENTIONS_PER_COMMAND = 200
const FEW_GATES = 6
/** More gates than a body lists whole. */
const MANY_GATES = 40
const LONG_TITLE_WORDS = 170
/** More tasks, each with a long title, than a body has room for. */
const MANY_TASKS = 40

interface Drafted {
  readonly planTitle?: string
  readonly taskTitle?: string
  /** The plan's checks, or what they are in the repository at the root given. */
  readonly checks?: readonly Check[] | ((root: string) => readonly Check[])
  /** How many landed tasks hold the task title; one unless given. */
  readonly tasks?: number
}

/** The request drafted for the fixture's plan, with the given titles and plan checks. */
async function drafted(given: Drafted = {}) {
  const fixture = await deliveryFixture()
  await writeFile(
    join(fixture.worktree, DELIVERY_PLAN_DIR, "STATUS.md"),
    `---\nstatus: completed\n---\n# Plan 0001 — ${given.planTitle ?? "Deliver the widgets"}\n`,
  )
  const title = given.taskTitle ?? "Add the widget"
  const tasks = [{ id: "add-widget", title } as Task]
  for (let index = 1; index < (given.tasks ?? 1); index += 1) {
    tasks.push({ id: `add-widget-${index}`, title } as Task)
  }
  let checks = given.checks ?? []
  if (typeof checks === "function") {
    checks = checks(fixture.root)
  }
  const plan = { slug: DELIVERY_SLUG, relPath: DELIVERY_PLAN_DIR, checks }
  const draft = await requestDraft({
    gates: checks,
    root: fixture.root,
    plan: plan as unknown as Plan,
    config: parsedLines(BASE_BRANCH_LINE),
    state: {
      checkpoint: fixture.checkpoint,
      runnable: tasks,
      statuses: new Map(tasks.map((task) => [task.id, "done"])),
      skipped: [],
      integrationWorktree: fixture.worktree,
      planBranch: DELIVERY_BRANCH,
    } as unknown as FactoryExecutionState,
  })
  return { fixture, body: draft.body }
}

/** The lines of `body` under its final gates heading. */
function gateSection(body: string): string[] {
  const section = body.split("\n\n").find((part) => part.startsWith("Final plan gates passed:"))
  return (section ?? "").split("\n").slice(1)
}

test("no name in a plan's or a task's title notifies anyone from the request's body", async () => {
  const { body } = await drafted({
    planTitle: "Give @acme/security the widgets",
    taskTitle: "Ask [~jdoe] and @octocat",
  })
  expect(body).toStartWith(
    [
      `Plan ${DELIVERY_SLUG}: Give @​acme/security the widgets`,
      "Tasks landed:\n- add-widget: Ask [​~jdoe] and @​octocat",
      "Verification was task-only. No combined-tree gate ran.",
    ].join("\n\n"),
  )
})

test("a title's closing keyword closes nothing and its references link nothing: each is broken, and the title reads the same", async () => {
  const { body } = await drafted({
    planTitle: "Fixes #12",
    taskTitle:
      "closes acme/widgets#13 and !14, see GH-15; Resolves: https://forge.example/acme/widgets/issues/16, implements ABC-17",
  })
  expect(body).toStartWith(
    [
      `Plan ${DELIVERY_SLUG}: Fixes #${ZW}12`,
      `Tasks landed:\n- add-widget: closes acme/widgets#${ZW}13 and !${ZW}14, see GH-${ZW}15; Resolves${ZW}: https://forge.example/acme/widgets/issues/16, implements${ZW} ABC-17`,
    ].join("\n\n"),
  )
  expect(body).not.toMatch(LIVE_CLOSE)
  expect(body).not.toMatch(LIVE_REFERENCE)
  // The patterns find what they are for.
  expect("Fixes #12").toMatch(LIVE_CLOSE)
  expect("resolves https://forge.example/issues/1").toMatch(LIVE_CLOSE)
  expect("see GH-15").toMatch(LIVE_REFERENCE)
})

test("a title keeps the paths it names: a route is no local path, and the title is on the branch the request publishes", async () => {
  const { body } = await drafted({
    planTitle: "Serve /api/v1/widgets",
    taskTitle: "Serve GET /api/v1/widgets and read /etc/widgets/routes.toml",
  })
  expect(body).toContain(`Plan ${DELIVERY_SLUG}: Serve /api/v1/widgets\n`)
  expect(body).toContain(
    "\n- add-widget: Serve GET /api/v1/widgets and read /etc/widgets/routes.toml\n",
  )
})

test("a final gate's name and command are posted as code, so no name or reference in them acts, and a local path is replaced", async () => {
  const { body } = await drafted({
    checks: (root) => [
      { name: "true", command: "true" },
      {
        name: "types @octocat",
        command:
          "bunx @types/node --project /Users/someone/private/tsconfig.json `date` in $PWD fixes #12",
      },
      { name: "outside", command: "sh /nonexistent-root/check.sh" },
      { name: "inside", command: `sh ${root}/scripts/check.sh` },
    ],
  })
  expect(gateSection(body)).toEqual([
    "- `true`: `true`",
    "- `types @octocat`: ``bunx @types/node --project <local path> `date` in $PWD fixes #12``",
    "- `outside`: `sh <local path>`",
    "- `inside`: `sh scripts/check.sh`",
  ])
  // Outside its code spans the body names no one and refers to nothing.
  const outside = body.replace(CODE_SPAN, "")
  expect(outside).not.toMatch(LIVE_MENTION)
  expect(outside).not.toMatch(LIVE_REFERENCE)
  expect(outside).not.toContain("`")
})

test("a gate command that holds backticks or line breaks cannot close its code span: the delimiter is longer and the command is one line", async () => {
  const { body } = await drafted({
    checks: [
      { name: "ticks", command: "echo ``` @octocat ``` `" },
      { name: "`edge`", command: "`@all`" },
      { name: "lines", command: "bun test \\\n  packages/core\r\n- @all\n/merge" },
    ],
  })
  expect(gateSection(body)).toEqual([
    "- `ticks`: ```` echo ``` @octocat ``` ` ````",
    "- `` `edge` ``: `` `@all` ``",
    "- `lines`: `bun test \\   packages/core  - @all /merge`",
  ])
  const outside = body.replace(CODE_SPAN, "")
  expect(outside).not.toMatch(LIVE_MENTION)
  expect(outside).not.toContain("`")
})

test("a body too long for a forge loses the middle of its tasks, never a part of a gate line", async () => {
  const gates = (count: number): Check[] =>
    Array.from({ length: count }, (_, index) => ({
      name: `gate-${index}`,
      command: `echo ${index} ${"@octocat ".repeat(MENTIONS_PER_COMMAND)}`,
    }))
  const { body } = await drafted({ checks: gates(FEW_GATES) })
  expect(gateSection(body)).toHaveLength(FEW_GATES)
  const long = await drafted({
    taskTitle: "long title ".repeat(LONG_TITLE_WORDS),
    tasks: MANY_TASKS,
    checks: gates(MANY_GATES),
  })
  expect(long.body.length).toBeLessThanOrEqual(MAX_REQUEST_BODY_CHARACTERS)
  // The tasks lose their middle, which the body says.
  const [beforeGates = ""] = long.body.split("\n\nFinal plan gates passed:\n")
  expect(beforeGates).toMatch(OMITTED_MIDDLE)
  expect(beforeGates).toStartWith(`Plan ${DELIVERY_SLUG}: Deliver the widgets\n\nTasks landed:\n`)
  // More gate lines than a body lists: whole lines are kept, and the rest are counted.
  const lines = gateSection(long.body)
  expect(lines.length).toBeLessThan(MANY_GATES)
  expect(lines.at(-1)).toBe(`- and ${MANY_GATES - (lines.length - 1)} more gates`)
  for (const line of lines.slice(0, -1)) {
    expect(line).toMatch(WHOLE_GATE_LINE)
  }
  expect(long.body.replace(CODE_SPAN, "")).not.toMatch(LIVE_MENTION)
  expect(long.body).toEndWith(
    "\n\nThis request was opened by an automated run of the plan; it lands on the base branch when it is merged.",
  )
})

test.each(["recorded", "discovered"])(
  "a %s request targeting another base stops delivery before the push",
  async (kind) => {
    const fixture = await deliveryFixture()
    await withFakeGithub(
      { repository: REPOSITORY, token: TOKEN, bareRepository: fixture.remote.remote },
      (github) =>
        withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
          const config = githubDelivery(github.url)
          await fixture.deliver(config)
          github.retarget(1, "release")
          if (kind === "discovered") {
            fixture.checkpoint.delivery = undefined
          }
          const ref = `refs/heads/${DELIVERY_BRANCH}`
          await gitOk(fixture.remote.remote, ["update-ref", ref, fixture.remoteBase])
          const report = await fixture.deliver(config)
          expect(report).toContain("request 1 targets release instead of main")
          expect(await remoteRef(fixture.remote, ref)).toBe(fixture.remoteBase)
          expect(await fixture.saved()).toMatchObject({ phase: "stopped" })
          expect(() => github.pullRequest(2)).toThrow()
        }),
    )
  },
)

test.each([
  ["closed", "request 1 was closed during delivery"],
  ["retargeted", "request 1 targets release instead of main"],
])("a request %s during publication cannot enter review", async (change, cause) => {
  const fixture = await deliveryFixture()
  await withFakeGitlab({ project: "group/widgets", token: TOKEN }, async (gitlab) => {
    const config = parsedLines(
      BASE_BRANCH_LINE,
      "[gitlab]",
      `token_env = "${TOKEN_VARIABLE}"`,
      `api_url = "${gitlab.url}"`,
      'project = "group/widgets"',
      ...deliveryLines().map((line) => line.replace('"github"', '"gitlab"')),
    )
    if (change === "closed") {
      gitlab.addMergeRequest({ sourceBranch: DELIVERY_BRANCH })
    }
    gitlab.intercept(({ method, path }) => {
      if (method === "POST" && path.endsWith("/merge_requests")) {
        gitlab.addMergeRequest({ sourceBranch: DELIVERY_BRANCH, targetBranch: "release" })
      }
      if (path.endsWith("/merge_requests/1")) {
        gitlab.close(1)
      }
    })
    const report = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () => fixture.deliver(config))
    expect(report).toContain(cause)
    expect(await fixture.saved()).toMatchObject({ phase: "stopped" })
    expect(await fixture.saved()).not.toHaveProperty("delivery")
  })
})

test("a request lists no-op integration commands without claiming verification", async () => {
  const { body } = await drafted({ checks: [{ name: "placeholder", command: "true" }] })
  expect(body).toContain("only no-op integration commands ran (no combined-tree proof)")
  expect(body).toContain("- `placeholder`: `true`")
  expect(body).not.toContain("Final plan gates passed")
})
