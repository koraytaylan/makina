/** What the journal removes before writing: a secret variable's value, credential shapes and URL credentials. */
import { expect, test } from "bun:test"
import { REDACTED, secretValues, withoutSecrets } from "../src/journalRedaction.ts"

const NAMED_VALUE = "value-the-settings-name"
const TOKEN_VALUE = 'quoted"secret-value'
const SHORT_VALUE = "32000"
/** Repeats that take minutes to read for a pattern that rescans from each of them, and a bound far above one pass. */
const LONG_RUN_UNITS = 250_000
const LONG_RUN_MILLISECONDS = 2000
/** Reads of each long run, the fastest of which is held to the bound, so one stall of a loaded machine is no failure. */
const LONG_RUN_READS = 3
/** Enough characters for any credential shape. */
const BODY = ["a1B2c3D4", "e5F6g7H8", "i9J0k1L2", "m3N4"].join("")

test("the values of a named variable and of one whose name says it holds a secret are removed, in text and in JSON", () => {
  const values = secretValues(
    Object.fromEntries([
      ["TRACKER_PASS", NAMED_VALUE],
      ["SOME_API_TOKEN", TOKEN_VALUE],
      ["MAX_OUTPUT_TOKENS", SHORT_VALUE],
      ["HOME", "/home/someone"],
    ]),
    ["TRACKER_PASS"],
  )
  const text = `${NAMED_VALUE} ${TOKEN_VALUE} ${JSON.stringify(TOKEN_VALUE)} ${SHORT_VALUE} /home/someone`
  expect(withoutSecrets(text, values)).toBe(
    `${REDACTED} ${REDACTED} "${REDACTED}" ${SHORT_VALUE} /home/someone`,
  )
})

test.each([
  `ghp_${BODY}`,
  `github_pat_${BODY}`,
  `glpat-${BODY}`,
  `sk-ant-${BODY}`,
  ["AKIA", "ABCDEFGH", "IJKLMNOP"].join(""),
  `xoxb-${BODY}`,
  `eyJ${BODY}.eyJ${BODY}.${BODY}`,
])("a credential is removed by its shape: %s", (credential) => {
  expect(withoutSecrets(`before ${credential} after`, [])).toBe(`before ${REDACTED} after`)
})

test("an authorization header keeps its scheme, a URL its host, and a private key goes without what follows it", () => {
  expect(withoutSecrets(`Authorization: Bearer ${BODY}`, [])).toBe(
    `Authorization: Bearer ${REDACTED}`,
  )
  expect(withoutSecrets("push https://user:pass@example.test/repo.git", [])).toBe(
    "push https://***@example.test/repo.git",
  )
  const key = `-----BEGIN RSA PRIVATE KEY-----\\n${BODY}\\n-----END RSA PRIVATE KEY-----`
  expect(withoutSecrets(`"${key}", "kept": 1`, [])).toBe(`"${REDACTED}", "kept": 1`)
  expect(withoutSecrets('a line naming "-----BEGIN PRIVATE KEY-----", then "more"', [])).toBe(
    `a line naming "${REDACTED}", then "more"`,
  )
})

test.each(["a.", "eyJ-"])(
  "a long run of %s that never makes a credential is read at once",
  (unit) => {
    const text = unit.repeat(LONG_RUN_UNITS)
    const durations = Array.from({ length: LONG_RUN_READS }, () => {
      const started = performance.now()
      expect(withoutSecrets(text, [])).toBe(text)
      return performance.now() - started
    })
    expect(Math.min(...durations)).toBeLessThan(LONG_RUN_MILLISECONDS)
  },
)

test("ordinary text is left as it is", () => {
  const text =
    "Basic understanding of task-oriented work at https://example.test/a?b=1, git@host:repo"
  expect(withoutSecrets(text, [])).toBe(text)
})
