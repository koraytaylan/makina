/** Azure Boards and Repos share one collection. A separate Git clone acts as the person merging the request. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { loadCheckpoint, planBranchName } from "@makina/core/checkpoint.ts"
import {
  loadFactoryConfig,
  readFactoryConfigText,
  writeFactoryConfigText,
} from "@makina/core/config.ts"
import { gitOk } from "@makina/core/git.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { readIntakeRecord } from "@makina/core/intakeRecord.ts"
import { PluginLifetime, trackingInto } from "@makina/core/pluginLifetime.ts"
import { RepairAgents } from "@makina/core/repairAgent.ts"
import { mergeOnForge } from "@makina/core/test/deliveryFixtures.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { type FakeAzureBoards, withFakeAzureBoards } from "@makina/core/test/fakeAzureBoards.ts"
import { pullRequestJson } from "@makina/core/test/fakeAzureReposRecords.ts"
import { routeFakeAzureRepos } from "@makina/core/test/fakeAzureReposRoutes.ts"
import { fakeAzureReposState, requestChanges } from "@makina/core/test/fakeAzureReposState.ts"
import { syncBareBranches } from "@makina/core/test/gitRemoteFixtures.ts"
import { required } from "@makina/core/test/required.ts"
import { pollUntil, STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import { beginWatch, type WatchWorkflows, watchPorts } from "@makina/core/watch.ts"
import { trackerTarget } from "@makina/core/workSource.ts"
import { DELIVERY_TOKEN, DELIVERY_TOKEN_VARIABLE } from "./factoryDeliveryE2e.ts"
import { FakeApi } from "./factoryE2eFakeApi.ts"
import { MATHMOD_TS } from "./factoryE2eFixtures.ts"
import { ACCEPT, checkoutOf } from "./factoryE2eScripts.ts"
import {
  partReply,
  readerFor,
  registerReadingHooks,
  TEST_TIMEOUT_MS,
} from "./itemReadingFixture.ts"
import { neutralView } from "./neutralSession.ts"
import { SHORT_POLL_MS } from "./watchHarness.ts"

registerReadingHooks()
const scratch = scratchDirectories("azure-interop-")
const project = "Widget Team"
const repository = "Widgets"
const options = { project, repository, token: DELIVERY_TOKEN }
const APPROVED = 10
const DONE = "Ready for QA"
const FILE = "src/math.ts"
const polls = { attempts: STEP_WAIT_MS / SHORT_POLL_MS, intervalMs: SHORT_POLL_MS }

function serveRepos(boards: FakeAzureBoards, remote: string) {
  const state = fakeAzureReposState(options)
  const repos = requestChanges(state)
  let approved = false
  let approvedReads = 0
  boards.intercept(async (request) => {
    if (!request.path.includes("/_apis/git/")) {
      return
    }
    if (request.method === "POST" && request.path.endsWith("/pullrequests")) {
      await syncBareBranches(remote, repos.setBranch)
    }
    if (approved && request.method === "GET" && request.path.endsWith("/pullrequests/1")) {
      approvedReads += 1
      return Response.json({
        ...pullRequestJson(repos.pullRequest(1)),
        reviewers: [{ uniqueName: "ada@example.test", vote: APPROVED }],
      })
    }
    return routeFakeAzureRepos(state, request)
  })
  return {
    ...repos,
    approve: () => {
      approved = true
    },
    readApproval: () => approvedReads > 1,
  }
}

async function start(root: string, planning: WatchWorkflows["planning"]) {
  const lifetime = new PluginLifetime()
  const lines: string[] = []
  const log = (line: string) => {
    lines.push(line)
  }
  const notice = (line: string) => {
    log(line)
    return Promise.resolve()
  }
  const api = neutralView(
    new FakeApi({
      develop: async ({ prompt }) => {
        const checkout = checkoutOf(prompt)
        await mkdir(join(checkout, "src"), { recursive: true })
        await writeFile(join(checkout, FILE), MATHMOD_TS)
        return "Implemented. Files changed: src/math.ts."
      },
      review: ACCEPT,
    }),
  )
  const deps = {
    api,
    modelExists: () => Promise.resolve(true),
    toolCalling: "direct" as const,
    onTaskStage: undefined,
  }
  const repairs = new RepairAgents(deps, trackingInto(new Set()))
  const input = { root, sessionId: "fake-parent", startedAt: Date.now() }
  const ports = watchPorts(
    { ...deps, repairs, planning, lifetime, log, keepRunLocationLoaded: undefined },
    input,
  )
  const config = await loadFactoryConfig(root)
  await beginWatch(
    {
      lifetime,
      log,
      notify: { notice, report: notice, progress: notice, outcome: notice },
      ports: { ...ports, pollMs: () => SHORT_POLL_MS },
    },
    input,
    config,
  )
  return { lifetime, lines }
}

async function prepare(boards: FakeAzureBoards) {
  const { root, planner, api } = await readerFor()
  const parent = await scratch()
  const remote = join(parent, "origin.git")
  await gitOk(root, ["init", "-q", "--bare", remote])
  await gitOk(root, ["remote", "add", "origin", remote])
  await gitOk(root, ["push", "-q", "origin", "main"])
  const base = await revParse(remote, "main")
  const repos = serveRepos(boards, remote)
  const ignored = boards.addWorkItem({ title: "Other", tags: ["ready-later"] })
  const id = boards.addWorkItem({
    title: "Add integers",
    description: "Implement add in src/math.ts.",
    tags: ["ready"],
  })
  api.partReplies.set(String(id), [partReply(FILE)])
  const { apiUrl } = boards.connection
  await writeFactoryConfigText(
    root,
    [
      await readFactoryConfigText(root),
      "[azure]",
      `token_env = "${DELIVERY_TOKEN_VARIABLE}"`,
      `api_url = "${apiUrl}"`,
      `project = "${project}"`,
      `repository = "${repository}"`,
      "[source]",
      'kind = "azure"',
      'labels = ["ready"]',
      'approve = "automatic"',
      'started = "Active"',
      `done = "${DONE}"`,
      "[delivery]",
      'kind = "pull_request"',
      'forge = "azure"',
      "",
    ].join("\n"),
  )
  const record = () => readIntakeRecord(root, trackerTarget("azure", apiUrl, project), String(id))
  return { root, planner, parent, remote, base, repos, ignored, id, record }
}

test(
  "the Azure watch delivers a tagged item, keeps an approved PR in review and updates Boards after the external merge",
  () =>
    withEnv({ [DELIVERY_TOKEN_VARIABLE]: DELIVERY_TOKEN }, () =>
      withFakeAzureBoards({ ...options, states: ["New", "Active", DONE] }, async (boards) => {
        const { root, planner, parent, remote, base, repos, ignored, id, record } =
          await prepare(boards)
        const { lifetime, lines } = await start(root, planner)
        try {
          const opened = () =>
            boards.requests.filter((r) => r.method === "POST" && r.path.endsWith("/pullrequests"))
          expect(
            await pollUntil(async () => {
              const plan = (await record())?.plans?.[0]
              return plan !== undefined && (await loadCheckpoint(root, plan))?.phase === "review"
            }, polls),
            lines.join("\n"),
          ).toBe(true)
          const slug = required((await record())?.plans?.[0], "approved plan")
          const branch = planBranchName(slug)
          const head = await revParse(remote, branch)
          const pr = repos.pullRequest(1)
          expect(pr).toMatchObject({ sourceBranch: branch, targetBranch: "main", status: "active" })
          expect(pr.description).toContain(`/_workitems/edit/${id}`)
          repos.setHead(1, head)
          repos.setMergeStatus(1, "succeeded")
          repos.approve()
          expect(await pollUntil(repos.readApproval, polls), lines.join("\n")).toBe(true)
          expect(await loadCheckpoint(root, slug)).toMatchObject({
            phase: "review",
            delivery: { head, number: 1 },
          })
          expect(await revParse(remote, "main")).toBe(base)
          expect(boards.workItem(id).state).toBe("Active")
          const merge = await mergeOnForge({ parent, root, remote, base, slug }, "merge")
          repos.complete(1, merge)
          expect(
            await pollUntil(async () => (await record())?.state === "done", polls),
            lines.join("\n"),
          ).toBe(true)
          expect(await revParse(remote, "main")).toBe(merge)
          expect(await revParse(root, "main")).toBe(merge)
          expect(await gitOk(remote, ["show", `main:${FILE}`])).toBe(MATHMOD_TS)
          expect((await loadCheckpoint(root, slug))?.phase).toBe("landed")
          expect(boards.workItem(id).state).toBe(DONE)
          expect(boards.workItem(ignored)).toMatchObject({ state: "New", history: [] })
          expect(opened()).toHaveLength(1)
        } finally {
          lifetime.end()
          await within(lifetime.settled(), "the Azure watch to unload", STEP_WAIT_MS)
        }
      }),
    ),
  TEST_TIMEOUT_MS,
)
