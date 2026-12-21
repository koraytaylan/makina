import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { stopRequestPath } from "@makina/core/checkpoint.ts"
import { liveRunOrAdmission } from "@makina/core/checkpointLock.ts"
import { requestStop } from "@makina/core/checkpointStop.ts"
import { PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { within } from "@makina/core/test/timing.ts"
import { parseModelRef } from "../src/modelGrammar.ts"
import {
  FACTORY_TEST_TIMEOUT_MS,
  MODELS_ALL,
  MODELS_REVIEWER_ONLY,
  registerFactoryE2eHooks,
} from "./factoryE2eFixtures.ts"
import { type Harness, harness } from "./factoryE2eHarness.ts"
import { preflightStarted } from "./factoryE2eRunHelpers.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"
import { changesRequested, feedbackHarness } from "./factoryFeedbackE2e.ts"

registerFactoryE2eHooks()

test("a chat without a selected model is refused before any preflight witness or milestone", async () => {
  const h = await harness("no-selection-preflight", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  h.api.parentModel = undefined
  await expect(h.run()).rejects.toThrow("select a model in the main chat")
  expect(preflightStarted(h.api)).toBe(false)
  expect(
    h.logs.filter((line) => line.startsWith("Preflight '") || line.startsWith("Execution '")),
  ).toEqual([])
  expect(h.api.created).toEqual([])
})

test(
  "a fully pinned role configuration runs without a main-chat model selection",
  async () => {
    const h = await harness(
      "pinned-without-selection",
      "true",
      { develop: DEVELOP, review: ACCEPT },
      { configText: MODELS_ALL },
    )
    h.api.parentModel = undefined
    expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
    const modelsFor = (prefix: string) =>
      new Set(
        h.api.created
          .filter((entry) => String(entry.title).startsWith(prefix))
          .map((entry) => JSON.stringify(entry.model)),
      )
    expect(modelsFor("Developer:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "dev-model" })]),
    )
    expect(modelsFor("Reviewer:")).toEqual(
      new Set([JSON.stringify({ [PROVIDER_ID_KEY]: "test", id: "rev-model" })]),
    )
    // Integration review is a reviewer's work, so an architect session never starts without a takeover.
    expect(modelsFor("Architect:")).toEqual(new Set())
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test("a dashboard stop written after admission but before the run begins names its source", async () => {
  const h = await harness("stop-before-start", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  // The admitted run announces its role models before the locked run begins;
  // the dashboard's marker is written right then.
  const marker = stopRequestPath(h.root, "0001-add-math-module")
  h.api.synthetic = (input) => {
    if (String(input.text).includes("Models: developer ")) {
      writeFileSync(marker, '{"source":"dashboard","requestedAt":1}\n')
    }
    h.api.activity.push(input)
    return Promise.resolve({})
  }
  const report = await h.run()
  expect(await gitOk(h.root, ["log", "-1", "--format=%s"])).toBe(
    "chore: ignore makina factory settings\n",
  )
  expect(report).toStartWith("stopped safely before starting: ")
  expect(report).toContain("dashboard")
  expect(report).not.toContain("implementation was interrupted")
  expect(h.api.created.some((entry) => String(entry.title).startsWith("Developer:"))).toBe(false)
})

test("a fresh run whose base checkout turns dirty after admission logs the deferred migration, still lands, and keeps the change", async () => {
  const h = await harness("migration-deferred", "true", {
    develop: DEVELOP,
    review: ACCEPT,
  })
  // The admitted run announces its role models before the migration; a user
  // edit landing then must defer the migration, never be swept into it.
  h.api.synthetic = (input) => {
    if (String(input.text).includes("Models: developer ")) {
      writeFileSync(join(h.root, "untracked.txt"), "user data\n")
    }
    h.api.activity.push(input)
    return Promise.resolve({})
  }
  // The landing is built apart from the person's checkout and moves it past a file the plan does not
  // change, so the edit is neither swept in nor refused.
  expect(await h.run()).toStartWith("completed: plan 0001-add-math-module")
  expect(h.logs).toContain(
    "local settings migration deferred until after landing: the base checkout has uncommitted changes",
  )
  expect(await readFile(join(h.root, "untracked.txt"), "utf8")).toBe("user data\n")
  expect(await gitOk(h.root, ["log", "--format=%s"])).not.toContain(
    "chore: ignore makina factory settings",
  )
})

test("an unavailable inherited model refuses before preflight, naming the inheriting role", async () => {
  const h = await harness(
    "inherited-unavailable",
    "true",
    { develop: DEVELOP, review: ACCEPT },
    {
      configText: MODELS_REVIEWER_ONLY,
      modelExists: async (model) => parseModelRef(model).id !== "parent-model",
    },
  )
  await expect(h.run()).rejects.toThrow(
    "refused: developer/architect model test/parent-model#high is unavailable; select an available main-chat model or developer/architect override",
  )
  expect(preflightStarted(h.api)).toBe(false)
  expect(h.api.created).toEqual([])
})

/** Hold a host request open until the dashboard stop has settled the admission. */
async function stopPendingRequest(
  h: Harness,
  step: "selected model" | "notice" | "model announcement",
  run: () => Promise<string>,
) {
  const sessions = h.api.created.length
  const started = Promise.withResolvers<void>()
  const host = Promise.withResolvers<Record<string, unknown>>()
  function waitForHost() {
    started.resolve()
    return host.promise
  }
  if (step === "selected model") {
    h.api.get = waitForHost
  } else {
    const send = h.api.synthetic.bind(h.api)
    h.api.synthetic = (input) => {
      if (step === "notice" || String(input.text).includes("Models: developer ")) {
        return waitForHost()
      }
      return send(input)
    }
  }
  const report = run()
  try {
    await within(started.promise, step)
    await requestStop(h.root, h.plan.slug, "dashboard")
    return {
      report: await within(report, "admission stop"),
      live: await liveRunOrAdmission(h.root, h.plan.slug),
      sessionsStarted: h.api.created.length - sessions,
    }
  } finally {
    host.resolve({})
    await Promise.allSettled([report])
  }
}

const STOPPED_ADMISSION = {
  report: "stopped safely before admission: stop requested from the dashboard",
  live: false,
  sessionsStarted: 0,
}

test.each(["selected model", "notice"] as const)(
  "a dashboard stop during the %s releases both locks while the host request is still pending",
  async (step) => {
    const h = await harness("stop-admission", "true", { develop: DEVELOP, review: ACCEPT })
    expect(await stopPendingRequest(h, step, h.run)).toEqual(STOPPED_ADMISSION)
    expect(preflightStarted(h.api)).toBe(false)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a stop during the final model announcement belongs to the admitted run",
  async () => {
    const h = await harness("stop-announcement", "true", { develop: DEVELOP, review: ACCEPT })
    expect(await stopPendingRequest(h, "model announcement", h.run)).toEqual({
      ...STOPPED_ADMISSION,
      report: "stopped safely before starting: stop requested from the dashboard",
    })
    expect(preflightStarted(h.api)).toBe(true)
  },
  FACTORY_TEST_TIMEOUT_MS,
)

test(
  "a dashboard stop during the feedback admission notice leaves the delivered plan in review",
  async () => {
    const h = await feedbackHarness("stop-feedback-admission")
    try {
      await changesRequested(h)
      const saved = await h.saved()
      expect(await stopPendingRequest(h, "notice", h.runWithToken)).toEqual(STOPPED_ADMISSION)
      expect(await h.saved()).toEqual(saved)
    } finally {
      await h.github.stop()
    }
  },
  FACTORY_TEST_TIMEOUT_MS,
)
