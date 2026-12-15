// Scoped watch reloads through the OpenCode plugin entry.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { backgroundRunKey } from "@makina/core/backgroundRun.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { watchIsLive, writeWatchRecord } from "@makina/core/modeControl.ts"
import type { RunEnding } from "@makina/core/pluginContract.ts"
import { trackRunEnding } from "@makina/core/supervisedRuns.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { withFakeGithub } from "@makina/core/test/fakeGithub.ts"
import { admittedIssue, TOKEN } from "@makina/core/test/intakeFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { watchStatusText } from "@makina/core/watchStatus.ts"
import { watchView } from "@makina/core/watchView.ts"
import { trackerTarget } from "@makina/core/workSource.ts"
import { CommandSessions, RESULT_SLUG } from "./commandSessions.ts"
import {
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  ORIGINAL_TRACKER,
  OTHER_TRACKER,
  STARTED_AT,
  TOKEN_VARIABLE,
  trackerSettings,
  WATCH_POLLS,
  WATCH_SESSION,
  watchRecord,
} from "./watchHarness.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
afterEach(cleanUpCommandFixtures)

function noticed(api: CommandSessions, text: string): boolean {
  return api.notices.some((notice) => String(notice.description).includes(text))
}

test("plugin reload preserves the tracker picked by implement and stops before using a replacement tracker", () =>
  withFakeGithub({ repository: ORIGINAL_TRACKER, token: TOKEN }, (original) =>
    withFakeGithub({ repository: OTHER_TRACKER, token: TOKEN }, (other) =>
      withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
        const key = admittedIssue(original, "Original issue")
        expect(admittedIssue(other, "Different issue with the same number")).toBe(key)
        await repository()
        await trackerSettings(ORIGINAL_TRACKER, original.url)
        const api = new CommandSessions(() => root)
        const first = await command(api)
        const underway = Promise.withResolvers<RunEnding>()
        trackRunEnding(backgroundRunKey(root, RESULT_SLUG), underway.promise)
        try {
          await first.command.execute({
            [SESSION_ID_FIELD]: WATCH_SESSION,
            prompt: { text: `/makina-implement ${key}` },
            delivery: "steer",
          } as never)
          expect(
            await pollUntil(() => noticed(api, `${RESULT_SLUG} is already under way`), WATCH_POLLS),
          ).toBe(true)
          expect(await watchRecord()).toMatchObject({
            item: String(key),
            tracker: trackerTarget("github", original.url, ORIGINAL_TRACKER).tracker,
          })
          await first.dispose()
        } finally {
          underway.resolve("landed")
        }
        await trackerSettings(OTHER_TRACKER, other.url)
        const reloaded = new CommandSessions(() => root)
        await command(reloaded)
        expect(
          await pollUntil(
            () =>
              noticed(
                reloaded,
                "ended: the configured tracker differs from the tracker it started with",
              ),
            WATCH_POLLS,
          ),
        ).toBe(true)
        expect(await watchIsLive(root)).toBe(false)
        expect(await watchRecord()).toBeUndefined()
        expect(other.requests).toEqual([])
      }),
    ),
  ))

test("plugin reload reconnects to the pinned tracker and applies its current selection", () =>
  withFakeGithub({ repository: ORIGINAL_TRACKER, token: TOKEN }, (original) =>
    withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      const item = String(original.addIssue({ title: "Issue outside the current selection" }))
      await repository()
      await trackerSettings(ORIGINAL_TRACKER, original.url)
      await writeWatchRecord(root, {
        root,
        sessionId: WATCH_SESSION,
        startedAt: STARTED_AT,
        item,
        tracker: trackerTarget("github", original.url, ORIGINAL_TRACKER).tracker,
      })
      const api = new CommandSessions(() => root)
      await command(api)
      expect(await pollUntil(() => noticed(api, "found nothing to do"), WATCH_POLLS)).toBe(true)
      expect(noticed(api, "resumed after a host plugin reload")).toBe(true)
      expect(original.requests.length).toBeGreaterThan(0)
      expect(original.requests.every((request) => request.method === "GET")).toBe(true)
      expect(await watchRecord()).toBeUndefined()
    }),
  ))

test("plugin reload leaves a legacy scoped record intact and asks for a fresh start without reaching the configured tracker", () =>
  withFakeGithub({ repository: OTHER_TRACKER, token: TOKEN }, (other) =>
    withEnv({ [TOKEN_VARIABLE]: TOKEN }, async () => {
      const item = String(admittedIssue(other, "An issue this record cannot authorize"))
      await repository()
      await trackerSettings(OTHER_TRACKER, other.url)
      const legacy = { root, sessionId: WATCH_SESSION, startedAt: STARTED_AT, item }
      await writeWatchRecord(root, legacy)
      const api = new CommandSessions(() => root)
      const { commands } = await command(api)
      expect(
        await pollUntil(
          () => noticed(api, "was not resumed: its saved record has no verified tracker"),
          WATCH_POLLS,
        ),
      ).toBe(true)
      expect(noticed(api, `then run /makina-implement ${item} again`)).toBe(true)
      expect(await watchIsLive(root)).toBe(false)
      expect(await watchRecord()).toEqual(legacy)
      expect(await watchView(root)).toEqual({ kind: "off" })
      expect(await watchStatusText(root, WATCH_SESSION)).toContain(
        "off; its saved record has no verified tracker",
      )
      expect(other.requests).toEqual([])
      await commands.get("makina-watch")?.execute({
        [SESSION_ID_FIELD]: WATCH_SESSION,
        prompt: { text: "/makina-watch stop" },
        delivery: "steer",
      } as never)
      expect(noticed(api, "the saved record with no verified tracker was removed")).toBe(true)
      expect(await watchRecord()).toBeUndefined()
    }),
  ))
