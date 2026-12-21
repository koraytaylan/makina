/** `/makina-implement <item>` with a tracker as the source: which arguments name an item, and what refuses its start. */

import { expect, spyOn, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { intakeStep } from "../src/intake.ts"
import { intakeDirectory, intakeFileName, saveIntakeRecord } from "../src/intakeRecord.ts"
import { itemDigest } from "../src/intakeText.ts"
import { itemKeyOf, startItemIfNamed } from "../src/itemImplement.ts"
import {
  liveModes,
  readWatchRecord,
  startAutoModeControl,
  startWatchControl,
} from "../src/modeControl.ts"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowBlock } from "../src/nowViewTypes.ts"
import { PluginLifetime } from "../src/pluginLifetime.ts"
import type { WatchWorkflows } from "../src/watch.ts"
import { watchStatusText } from "../src/watchStatus.ts"
import { withEnv } from "./env.ts"
import { type FakeGithub, withFakeGithub } from "./fakeGithub.ts"
import { admittedIssue, intakeConfig, intakeHarness, LABEL, TOKEN } from "./intakeFixture.ts"
import { plantUnverifiableAutoMode, plantUnverifiableWatch } from "./modeControlFixtures.ts"
import { registerPlanningBranchFixtures } from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const GITHUB = { repository: "acme/widgets", token: TOKEN }
/** The variable the settings of `intakeConfig` name for the token. */
const TOKEN_VARIABLE = "INTAKE_TOKEN"

const trackerConfig = (github: FakeGithub) => intakeConfig(github, "automatic")

/** The pieces of a plugin instance a refused start reads: its lifetime. */
function workflows(): WatchWorkflows {
  return { lifetime: new PluginLifetime(), log: () => undefined } as unknown as WatchWorkflows
}

/** Write the tracker settings into the harness checkout. */
async function writeSettings(root: string, github: FakeGithub, extra: string[] = []) {
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(
    join(root, ".makina/factory.toml"),
    [
      'base_branch = "main"',
      "[github]",
      `token_env = "${TOKEN_VARIABLE}"`,
      `api_url = "${github.url}"`,
      'repository = "acme/widgets"',
      "[source]",
      'kind = "github"',
      'approve = "automatic"',
      `labels = ["${LABEL}"]`,
      ...extra,
      "",
    ].join("\n"),
  )
}

test("with a tracker as the source a number, a #number and a ticket key name an item, and a slug or path names a plan", () =>
  withFakeGithub(GITHUB, (github) => {
    const config = trackerConfig(github)
    expect(itemKeyOf(config, "335")).toBe("335")
    expect(itemKeyOf(config, " #335 ")).toBe("335")
    expect(itemKeyOf(config, "00335")).toBe("335")
    expect(itemKeyOf(config, " #00335 ")).toBe("335")
    expect(itemKeyOf(config, "ABC-123")).toBe("ABC-123")
    expect(itemKeyOf(config, "0001-add-math")).toBeUndefined()
    expect(itemKeyOf(config, "docs/plans/0001-add-math")).toBeUndefined()
    expect(itemKeyOf(config, "")).toBeUndefined()
    return Promise.resolve()
  }))

test("with the plan records as the source every argument names a plan", async () => {
  const { parseFactoryConfig } = await import("../src/config.ts")
  const config = parseFactoryConfig("")
  expect(itemKeyOf(config, "335")).toBeUndefined()
})

test("an argument that names a plan is left to the plan start", () =>
  withFakeGithub(GITHUB, async (github) => {
    const harness = await intakeHarness(github)
    await writeSettings(harness.root, github)
    const targets = ["0001-add-math", "plan:1", "./docs/plans/0001-add-math"]
    const results = await Promise.all(
      targets.map((argument) =>
        startItemIfNamed(workflows(), { sessionId: "s", root: harness.root, argument }),
      ),
    )
    expect(results).toEqual(targets.map(() => undefined))
    expect(github.requests).toEqual([])
  }))

test("an invalid item number or empty explicit plan target reports how to correct it without contacting the tracker", () =>
  withFakeGithub(GITHUB, async (github) => {
    const { root } = await intakeHarness(github)
    await writeSettings(root, github)
    const invalid = ["0", "#000", "#abc", "-1", "+1", "1.2", "9007199254740992"]
    const results = await Promise.all(
      invalid.map((argument) => startItemIfNamed(workflows(), { sessionId: "s", root, argument })),
    )
    for (const result of results) {
      expect(result?.failed).toBe(true)
      expect(result?.content).toContain("use a positive decimal tracker item number")
    }
    const result = await startItemIfNamed(workflows(), { sessionId: "s", root, argument: "plan:" })
    expect(result?.failed).toBe(true)
    expect(result?.content).toContain("name a local plan after plan:")
    expect(github.requests).toEqual([])
    expect(await readWatchRecord(root)).toBeUndefined()
  }))

test("an item the settings do not select is refused with the selection in force and starts nothing", () =>
  withFakeGithub(GITHUB, async (github) => {
    const unlabelled = github.addIssue({ title: "Unlabelled", body: "x", labels: [] })
    const harness = await intakeHarness(github)
    await writeSettings(harness.root, github)
    const result = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
      startItemIfNamed(workflows(), {
        sessionId: "s",
        root: harness.root,
        argument: String(unlabelled),
      }),
    )
    expect(result).toMatchObject({ failed: true })
    expect(result?.content).toContain(`${unlabelled} is not an open item of GitHub`)
    expect(result?.content).toContain(LABEL)
    expect(github.requests.map((request) => request.path)).toEqual([
      `/repos/${GITHUB.repository}/issues/${unlabelled}`,
    ])
  }))

test("an item that an earlier run closed is refused as complete even if an unrelated record is damaged", () =>
  withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Done already")
    const unrelated = admittedIssue(github, "Unrelated")
    const harness = await intakeHarness(github)
    await writeSettings(harness.root, github)
    await saveIntakeRecord(harness.root, {
      ...harness.inputs.source.target,
      key: String(issue),
      url: `${github.url}/acme/widgets/issues/${issue}`,
      title: "Done already",
      digest: itemDigest({ title: "Done already", body: "Add it." }),
      state: "done",
      attempts: 1,
      branch: "plans/done",
      plans: ["0001-done"],
    })
    const directory = await intakeDirectory(harness.root, harness.inputs.source.target)
    await writeFile(join(directory, intakeFileName(String(unrelated))), "{")
    const result = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
      startItemIfNamed(workflows(), {
        sessionId: "s",
        root: harness.root,
        argument: String(issue),
      }),
    )
    expect(result).toMatchObject({ failed: true })
    expect(result?.content).toContain("already complete and closed")
    expect(github.requests).toEqual([])
  }))

test.each([
  ["a watch", "watch", startWatchControl],
  ["auto mode", "auto", startAutoModeControl],
] as const)(
  "an item start while %s runs for the repository is refused before any tracker request and starts nothing",
  (named, kind, startControl) =>
    withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github)
      await writeSettings(harness.root, github)
      const running = await startControl(harness.root, new AbortController().signal)
      try {
        const result = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
          startItemIfNamed(workflows(), {
            sessionId: "s",
            root: harness.root,
            argument: String(issue),
          }),
        )
        expect(result).toEqual({
          content: `Makina implementation refused: ${named} already runs for this repository and would start the same plans; let it finish or end it with /makina-stop, then run the command again`,
          failed: true,
        })
        expect(github.requests).toEqual([])
        expect(await readWatchRecord(harness.root)).toBeUndefined()
        expect((await liveModes(harness.root)).map((mode) => mode.kind)).toEqual([kind])
      } finally {
        await running.dispose()
      }
    }),
)

test.each([
  ["a watch", plantUnverifiableWatch],
  ["auto mode", plantUnverifiableAutoMode],
] as const)(
  "an item start while %s may run under a lock that cannot be verified is refused with the cause before any tracker request and starts nothing",
  (_named, plant) =>
    withFakeGithub(GITHUB, async (github) => {
      const issue = admittedIssue(github, "Add math")
      const harness = await intakeHarness(github)
      await writeSettings(harness.root, github)
      const unverified = await plant(harness.root)
      const result = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
        startItemIfNamed(workflows(), {
          sessionId: "s",
          root: harness.root,
          argument: String(issue),
        }),
      )
      expect(result).toEqual({
        content: `Makina implementation refused: ${unverified}`,
        failed: true,
      })
      expect(github.requests).toEqual([])
      expect(await readWatchRecord(harness.root)).toBeUndefined()
    }),
)

test("a deferred issue is not yet taken and must still pass the current selection", () =>
  withFakeGithub(GITHUB, async (github) => {
    const issue = admittedIssue(github, "Deferred")
    github.issue(issue).reportedSubIssues = 1
    const { root, inputs, record } = await intakeHarness(github)
    await writeSettings(root, github)
    expect((await intakeStep(inputs)).kind).toBe("deferred")
    const saved = await record(issue)
    const status = await watchStatusText(root, "s", "model")
    expect(status).toContain(
      `${issue}: deferred, retry from ${new Date(saved?.partsRetry?.at ?? 0).toISOString()}`,
    )
    expect(status).not.toContain("Deferred")
    github.issue(issue).labels = []
    const result = await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
      startItemIfNamed(workflows(), { sessionId: "s", root, argument: String(issue) }),
    )
    expect(result?.failed).toBe(true)
    expect(result?.content).toContain(`${issue} is not an open item of GitHub`)
    expect(await readWatchRecord(root)).toBeUndefined()
    expect(await record(issue)).toEqual(saved)
    expect(github.comments(issue)).toEqual([])
  }))

test("the Now view says an item is being read, and why it did not start", () => {
  const seen: (NowBlock | undefined)[] = []
  return withFakeGithub(GITHUB, async (github) => {
    const { root } = await intakeHarness(github, { approve: "automatic" })
    await writeSettings(root, github)
    const original = globalThis.fetch
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      if (seen.length === 0) {
        seen.push((await loadNowView(root, { work: undefined })).blocks[0])
      }
      return original(input, init)
    }) as typeof fetch)
    try {
      await withEnv({ [TOKEN_VARIABLE]: TOKEN }, () =>
        startItemIfNamed(workflows(), { sessionId: "ses", root, argument: "999" }),
      )
    } finally {
      spy.mockRestore()
    }
    expect(seen[0]).toMatchObject({ headline: "Reading the item", state: "working" })
    expect(seen[0]?.actions.map((action) => action.kind)).toEqual(["stop"])
    const [after] = (await loadNowView(root, { work: undefined })).blocks
    expect(after).toMatchObject({ headline: "Item start failed", state: "needs you" })
    expect(after?.sentence).toContain("is not an open item")
  })
})
