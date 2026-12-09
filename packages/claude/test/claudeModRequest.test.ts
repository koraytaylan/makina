import { expect, test } from "bun:test"
import { SUMMARY_COMMAND_NAME } from "@makina/core/commandText.ts"
import { mapSequentially } from "@makina/core/sequential.ts"
import { withStateHome } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { pinHermeticGitIdentity } from "@makina/core/test/init.ts"
import { BAND_REQUEST_ARGUMENT, parseBandReading } from "../src/bandModel.ts"
import { commandLabel, commandUsage, MOD_REQUEST_COMMAND_NAME } from "../src/commandCatalog.ts"
import { runHostCommand } from "../src/commands.ts"
import { PANE_REQUEST_ARGUMENT, parsePaneModel } from "../src/paneModel.ts"
import { command, reasonOf, repository, textOf } from "./claudeBridgeHarness.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-mod-request-")

/** A session with no run, whose band request reads as idle. */
const NO_RUN_SESSION_ID = "no-such-session"

test(`a typed /${SUMMARY_COMMAND_NAME} ${PANE_REQUEST_ARGUMENT} or ${BAND_REQUEST_ARGUMENT} refuses with its usage and never answers with the mod's payload`, () =>
  withStateHome("claude-dashboard-pane-typed-", async () => {
    const root = await repository(scratch)
    const typed = [PANE_REQUEST_ARGUMENT, BAND_REQUEST_ARGUMENT]
    const results = await Promise.all(
      typed.map((argument) => command(root, SUMMARY_COMMAND_NAME, argument)),
    )
    expect(results).toEqual(
      typed.map((argument) => ({
        ok: false,
        reason: "command-failed",
        message: `${commandLabel(SUMMARY_COMMAND_NAME)} did not run: unexpected argument "${argument}"; usage: ${commandUsage(SUMMARY_COMMAND_NAME)}`,
      })),
    )
  }))

test("the mod request command serves only the exact pane and band arguments", () =>
  withStateHome("claude-dashboard-pane-request-", async () => {
    const root = await repository(scratch)
    const model = parsePaneModel(
      textOf(await command(root, MOD_REQUEST_COMMAND_NAME, PANE_REQUEST_ARGUMENT)),
    )
    expect(model?.now.state).toBe("idle")
    expect(model?.now.idle?.headline).toBe("Nothing is running.")
    expect(model?.plans.total).toBe(0)
    const band = await runHostCommand(
      { projectDir: root, sessionId: NO_RUN_SESSION_ID },
      MOD_REQUEST_COMMAND_NAME,
      BAND_REQUEST_ARGUMENT,
    )
    expect(parseBandReading(textOf(band))).toEqual({ kind: "idle", opens: [], pace: "quiet" })
    const refused = await command(root, MOD_REQUEST_COMMAND_NAME, "page")
    expect(refused).toEqual({
      ok: false,
      reason: "invalid-arguments",
      message: 'unexpected mod request "page"',
    })
    expect(reasonOf(await command(root, MOD_REQUEST_COMMAND_NAME, ""))).toBe("invalid-arguments")
    const nearMisses = [
      `${PANE_REQUEST_ARGUMENT} `,
      ` ${PANE_REQUEST_ARGUMENT}`,
      PANE_REQUEST_ARGUMENT.toUpperCase(),
      `${PANE_REQUEST_ARGUMENT} ${BAND_REQUEST_ARGUMENT}`,
      `${PANE_REQUEST_ARGUMENT}2`,
      `${BAND_REQUEST_ARGUMENT} `,
      BAND_REQUEST_ARGUMENT.toUpperCase(),
      `${BAND_REQUEST_ARGUMENT}2`,
    ]
    const reasons = await mapSequentially(nearMisses, async (near) =>
      reasonOf(await command(root, MOD_REQUEST_COMMAND_NAME, near)),
    )
    expect(reasons).toEqual(nearMisses.map(() => "invalid-arguments"))
  }))
