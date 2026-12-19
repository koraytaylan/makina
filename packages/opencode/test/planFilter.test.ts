/**
 * The plan filter of `[source] kind = "plans"`: auto mode and the watch choose only the plans whose
 * title or slug contains its text, and a bare implement, the watch's wait and its status say how
 * many unfinished plans it leaves out.
 */
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { cp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { IMPLEMENT_COMMAND_NAME } from "@makina/core/commandText.ts"
import { factoryConfigPath } from "@makina/core/config.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { watchIsLive } from "@makina/core/modeControl.ts"
import { autoImplementTargets, plansLeftOut } from "@makina/core/modeRuns.ts"
import { planDirPath, planStatusPath } from "@makina/core/planPaths.ts"
import { plan } from "@makina/core/test/nowViewFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { CommandSessions } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  PASSING_PROOF_SETTINGS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import { deliveredRun, refusedStart, startWatch, stopWatch } from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

const FIRST_SLUG = "0001-result"
const SECOND_SLUG = "0002-billing"
/** Polls a watch is given to say its wait and to end. */
const WATCH_POLLS = { attempts: 300, intervalMs: 10 }
const LEFT_OUT_BOTH = 'the plan filter source.title = "payroll" leaves out 2 unfinished plans'

/** The second plan's packet: the fixture's task, in the second plan's workstream. */
const SECOND_PACKET = `---\nid: result\ntitle: Create result module\nworkstream: "0002"\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/result.ts]\nstatus: todo\nmerged_as: ""\n---\n# Create result module\n`

function planSource(title: string): string {
  return `[source]\nkind = "plans"\ntitle = "${title}"\n`
}

/** The fixture repository with a second plan beside its own, under the plan filter `title`. */
async function twoPlans(title: string): Promise<void> {
  await repository(`${PASSING_PROOF_SETTINGS}${planSource(title)}`)
  await cp(join(root, `docs/plans/${FIRST_SLUG}`), join(root, `docs/plans/${SECOND_SLUG}`), {
    recursive: true,
  })
  await writeFile(join(root, `docs/plans/${SECOND_SLUG}/tasks/0101-result.md`), SECOND_PACKET)
  await commitAll(root, `chore: add ${SECOND_SLUG}`)
}

test("the modes' targets are the plans the filter selects, case ignored, and every plan without one", async () => {
  await twoPlans("BILLING")
  expect(await autoImplementTargets(root, { title: "BILLING" })).toEqual([
    { slug: SECOND_SLUG, resumed: false },
  ])
  expect(await autoImplementTargets(root, { title: "0001-RESULT" })).toEqual([
    { slug: FIRST_SLUG, resumed: false },
  ])
  expect(await autoImplementTargets(root)).toEqual([
    { slug: FIRST_SLUG, resumed: false },
    { slug: SECOND_SLUG, resumed: false },
  ])
  expect(await plansLeftOut(root, { title: "BILLING" })).toBe(1)
  expect(await plansLeftOut(root, undefined)).toBe(0)
})

test.each([
  [planSource(FIRST_SLUG), "leaves out 1 unfinished plan"],
  ["concurrency = 0", "could not read the settings"],
])(
  "auto mode checks changed settings before choosing another plan (%s)",
  async (settings, expected) => {
    await twoPlans("000")
    const api = new CommandSessions(() => root)
    api.onDevelop = () => writeFile(factoryConfigPath(root), `base_branch = "main"\n${settings}\n`)
    const { command: implement } = await command(api)
    await implement.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
      delivery: "steer",
    } as never)
    const outcome = await api.waitForNoticeContaining(expected)
    expect(String(outcome.description)).toContain("1 plan")
    expect(api.reports).toHaveLength(1)
    expect(
      api.notices.some(({ description }) =>
        String(description).includes(`implementing ${SECOND_SLUG}`),
      ),
    ).toBe(false)
  },
)

test("auto mode reselects without an attempt when its announcement races a filter edit", async () => {
  await twoPlans("0001-result")
  const api = new CommandSessions(() => root)
  const announce = api.synthetic.bind(api)
  spyOn(api, "synthetic").mockImplementation(async (notice) => {
    if (String(notice.description).includes(`implementing ${FIRST_SLUG}`)) {
      await writeFile(factoryConfigPath(root), `base_branch = "main"\n${planSource("payroll")}`)
    }
    return announce(notice)
  })
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  const outcome = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(outcome.description)).toContain(LEFT_OUT_BOTH)
  expect(String(outcome.description)).toContain("0 plans")
  expect(
    api.notices.some(({ description }) =>
      String(description).includes(
        'selection changed. Now considering the approved plans whose title or slug contains "payroll"',
      ),
    ),
  ).toBe(true)
  expect(api.reports).toHaveLength(0)
})

test("auto mode reselects without an attempt when its announcement races a plan rename", async () => {
  await repository(`${PASSING_PROOF_SETTINGS}${planSource("billing")}`)
  const path = planStatusPath(planDirPath(root, FIRST_SLUG))
  const status = (title: string) => `---\nstatus: todo\n---\n# Plan 0001 — ${title}\n`
  await writeFile(path, status("Billing"))
  await commitAll(root, "docs: name plan")
  const api = new CommandSessions(() => root)
  const announce = api.synthetic.bind(api)
  spyOn(api, "synthetic").mockImplementation(async (notice) => {
    if (String(notice.description).includes(`implementing ${FIRST_SLUG}`)) {
      await writeFile(path, status("Payroll"))
      await commitAll(root, "docs: rename plan")
    }
    return announce(notice)
  })
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  const outcome = await api.waitForNoticeContaining("Makina auto mode finished")
  expect(String(outcome.description)).toContain(
    'source.title = "billing" leaves out 1 unfinished plan',
  )
  expect(String(outcome.description)).toContain("0 plans")
  expect(api.children).toEqual([])
  expect(api.reports).toHaveLength(0)
})

test.each([
  [
    true,
    "1 plan attempted; these are still unfinished: 0003-0001-result-unreadable (could not read the plan files (permission denied))",
  ],
  [false, "1 plan implemented"],
] as const)(
  "the final summary separates excluded work and reports selected read errors (%s)",
  async (unreadable, expected) => {
    await twoPlans("0001-result")
    const api = new CommandSessions(() => root)
    const { command: implement } = await command(api)
    const dashboard = await import("@makina/core/dashboard.ts")
    const load = dashboard.loadDashboardPlans
    const cause = "could not read the plan files (permission denied)"
    const missing = "0003-0001-result-unreadable"
    const lists = spyOn(dashboard, "loadDashboardPlans").mockImplementation(async (...args) => {
      const plans = await load(...args)
      if (unreadable) {
        plans.push(plan(missing, { readError: cause }))
      }
      return plans
    })
    try {
      await implement.execute({
        [SESSION_ID_FIELD]: "parent",
        prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
        delivery: "steer",
      } as never)
      const finished = await api.waitForNoticeContaining("Makina auto mode finished")
      const text = String(finished.description)
      expect(text).toContain(
        'the plan filter source.title = "0001-result" leaves out 1 unfinished plan',
      )
      expect(text).not.toContain(SECOND_SLUG)
      expect(text).toContain(expected)
      expect(text).not.toContain("no unfinished plan")
      expect(api.reports).toHaveLength(1)
    } finally {
      lists.mockRestore()
    }
  },
)

test("a bare implement whose filter selects no plan starts nothing and says how many it leaves out", async () => {
  await twoPlans("payroll")
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  expect(api.lastNotice()).toBe(
    `No plan can be started now, so nothing was started: ${LEFT_OUT_BOTH}.`,
  )
  expect(api.children).toEqual([])
  expect(api.reports).toEqual([])
})

test("the watch names the filter in its start, its wait and its status, and runs nothing", async () => {
  await twoPlans("payroll")
  const api = new CommandSessions(() => root)
  const { commands } = await command(api)
  const watch = async (argument: string): Promise<void> => {
    await commands.get("makina-watch")?.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/makina-watch ${argument}`.trim() },
      delivery: "steer",
    } as never)
  }
  await watch("")
  const started = await api.waitForNoticeContaining("Makina watch started")
  expect(String(started.description)).toStartWith(
    'Makina watch started: it implements the approved plans whose title or slug contains "payroll", ',
  )
  const wait = await api.waitForNoticeContaining("Makina watch: nothing to do")
  expect(String(wait.description)).toBe(
    `Makina watch: nothing to do: no plan is waiting to be implemented; ${LEFT_OUT_BOTH}; it looks again every 60 s.`,
  )
  await watch("status")
  const status = await api.waitForNoticeContaining("\nWork: ")
  expect(String(status.description)).toEndWith(
    `\nWork: the approved plans whose title or slug contains "payroll"; ${LEFT_OUT_BOTH}.`,
  )
  await watch("stop")
  expect(await pollUntil(async () => !(await watchIsLive(root)), WATCH_POLLS)).toBe(true)
  expect(api.children).toEqual([])
})

test("a bare implement whose settings cannot be read is refused and starts nothing", async () => {
  await twoPlans("payroll")
  await writeFile(join(root, ".makina/factory.toml"), "base_branch = [\n")
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME}` },
    delivery: "steer",
  } as never)
  expect(api.lastNotice()).toStartWith("Makina auto mode refused: factory.toml is not valid TOML: ")
  expect(api.children).toEqual([])
  expect(api.reports).toEqual([])
})

test.each([
  ["payroll", true],
  ["RESULT", false],
] as const)(
  "the watch follows a request with filter %s and allows feedback only on selected plans",
  async (title, lookOnly) => {
    await repository(`${PASSING_PROOF_SETTINGS}${planSource(title)}`)
    await deliveredRun("review")
    const looks: (boolean | undefined)[] = []
    const probe = await startWatch({
      start: (_slug, _signal, withoutRound) => {
        looks.push(withoutRound)
        return refusedStart("request still open")
      },
    })
    try {
      expect(await pollUntil(() => probe.waits === 1, WATCH_POLLS)).toBe(true)
      expect(probe.starts).toEqual([FIRST_SLUG])
      expect(looks).toEqual([lookOnly])
    } finally {
      await stopWatch(probe)
    }
  },
)
