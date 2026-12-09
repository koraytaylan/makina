/** The mod's answer to a spawn or a send the host denied: the session's stop is told apart from every other denial there, on the host's whole text. */
import { beforeEach, expect, test } from "bun:test"
import { excerpt } from "@makina/core/excerpt.ts"
import { applyRoleRequest } from "../src/modRoles.ts"
import { MAX_ROLE_REASON_CHARACTERS, type RoleAnswer } from "../src/roleWireAnswers.ts"
import { LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"
import { clearRoleMemory, roleHarness, sendRequest, spawnRequest } from "./claudeModRolesHarness.ts"

/** The host's sentence for a stopped session. */
const STOP_SENTENCE = "the session was stopped and nobody has sent input since"

/** A text longer than an answer's reason, with the host's sentence in the middle its cut drops. */
const LONG_STOP = `${"a".repeat(MAX_ROLE_REASON_CHARACTERS)} ${STOP_SENTENCE} ${"b".repeat(MAX_ROLE_REASON_CHARACTERS)}`

/** Texts of the host that state the session's stop, as a spawn and as a send word it. */
const STOP_TEXTS: readonly [string, string][] = [
  ["the sentence alone", STOP_SENTENCE],
  ["the sentence after the host's own words", `Agent "r-1" was not resumed: ${STOP_SENTENCE}.`],
  ["the sentence where the reason's cut drops it", LONG_STOP],
]

/** Texts that share words with the stop's sentence and state another denial. */
const OTHER_TEXTS: readonly [string, string][] = [
  [
    "another sentence of the host",
    "--configure-git: incomplete startup artifacts; the session was stopped rather than run with unsigned commits",
  ],
  ["the sentence's first words alone", "the session was stopped"],
  ["a hook's own refusal", "this role agent has no readable role record, so it was not started"],
]

beforeEach(clearRoleMemory)

test("the cut of a long reason drops the host's sentence, so the kind is what carries the stop", () => {
  expect(excerpt(LONG_STOP, MAX_ROLE_REASON_CHARACTERS)).not.toContain(STOP_SENTENCE)
})

test.each(STOP_TEXTS)(
  "a spawn and a send the host denies with %s are answered as the session's stop",
  async (_title, text) => {
    const stopped: RoleAnswer = {
      outcome: "denied",
      kind: "session-stopped",
      reason: excerpt(text, MAX_ROLE_REASON_CHARACTERS),
    }
    const spawn = roleHarness({ spawn: () => Promise.resolve({ deny: text }) })
    expect(await applyRoleRequest(spawn.$, spawnRequest(), LIVE_SIGNAL)).toEqual(stopped)
    const send = roleHarness({ send: () => Promise.resolve({ isDelivered: false, reason: text }) })
    expect(await applyRoleRequest(send.$, sendRequest(), LIVE_SIGNAL)).toEqual(stopped)
  },
)

test.each(OTHER_TEXTS)(
  "a spawn and a send the host denies with %s are answered as plain denials",
  async (_title, text) => {
    const denied: RoleAnswer = { outcome: "denied", reason: text }
    const spawn = roleHarness({ spawn: () => Promise.resolve({ deny: text }) })
    expect(await applyRoleRequest(spawn.$, spawnRequest(), LIVE_SIGNAL)).toEqual(denied)
    const send = roleHarness({ send: () => Promise.resolve({ isDelivered: false, reason: text }) })
    expect(await applyRoleRequest(send.$, sendRequest(), LIVE_SIGNAL)).toEqual(denied)
  },
)
