/** The intake record: its round trip, its private file, its safe file names and its fail-closed reading. */
import { expect, test } from "bun:test"
import { mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { errorMessage } from "../src/errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import {
  intakeDirectory,
  intakeFileName,
  listIntakeRecords,
  MAX_INTAKE_RECORD_BYTES,
  readIntakeRecord,
  saveIntakeRecord,
} from "../src/intakeRecord.ts"
import {
  type IntakeRecord,
  intakeRecordIssue,
  MAX_INTAKE_PARTS,
  MAX_INTAKE_TITLE_CHARACTERS,
} from "../src/intakeRecordShape.ts"
import { sha256Hex } from "../src/sha256.ts"
import { rejectionOf } from "./httpServer.ts"
import { fixture, registerPlanningBranchFixtures } from "./planningBranchFixture.ts"

registerPlanningBranchFixtures()

const PERMISSIONS = 0o777
const LONG_KEY_CHARACTERS = 100

/** A sub-item key one character past what a record keeps. */
const OVERLONG_PART = "A".repeat(LONG_KEY_CHARACTERS + 1)
/** One sub-item more than a record keeps. */
const TOO_MANY_PARTS = Array.from(
  { length: MAX_INTAKE_PARTS + 1 },
  (_unused, index) => `K-${index}`,
)

const RECORD: IntakeRecord = {
  source: "jira",
  key: "ABC-12",
  url: "https://example.atlassian.net/browse/ABC-12",
  title: "Add math",
  digest: sha256Hex("item"),
  state: "approved",
  attempts: 1,
  branch: "plans/math",
  plans: ["0001-math-core"],
}

test("a record round-trips through a private file in a private directory", async () => {
  const root = await fixture()
  await saveIntakeRecord(root, RECORD)
  expect(await readIntakeRecord(root, "jira", "ABC-12")).toEqual(RECORD)
  expect(await listIntakeRecords(root, "jira")).toEqual([RECORD])
  const withParts = { ...RECORD, parts: TOO_MANY_PARTS.slice(1), completionPosted: true as const }
  await saveIntakeRecord(root, withParts)
  expect(await readIntakeRecord(root, "jira", "ABC-12")).toEqual(withParts)
  await saveIntakeRecord(root, RECORD)
  expect(await listIntakeRecords(root, "github")).toEqual([])
  const directory = await intakeDirectory(root, "jira")
  const path = join(directory, intakeFileName("ABC-12"))
  expect((await stat(path)).mode % (PERMISSIONS + 1)).toBe(PRIVATE_FILE_MODE)
  expect((await stat(directory)).mode % (PERMISSIONS + 1)).toBe(PRIVATE_DIRECTORY_MODE)
})

test("a key maps to a file name that cannot escape its directory or collide by case", () => {
  expect(intakeFileName("12")).toBe("12.json")
  expect(intakeFileName("abc-12")).toBe("abc-12.json")
  expect(intakeFileName("ABC-12")).toBe("_41_42_43-12.json")
  expect(intakeFileName("../x")).toBe("_2E_2E_2Fx.json")
  expect(intakeFileName("a b_é")).toBe("a_20b_5F_C3_A9.json")
  expect(intakeFileName("_41")).not.toBe(intakeFileName("A"))
})

test("a key the mapping cannot represent is refused", () => {
  expect(() => intakeFileName("")).toThrow("refused: an item key must not be empty")
  expect(() => intakeFileName("A".repeat(LONG_KEY_CHARACTERS))).toThrow(
    "is too long to name its intake record",
  )
})

test.each([
  [null, "intake record is not an object"],
  [{ ...RECORD, digest: undefined }, "intake record.digest is missing"],
  [{ ...RECORD, extra: 1 }, 'intake record has the unknown key "extra"'],
  [
    { ...RECORD, source: "linear" },
    "intake record.source is not one of github, gitlab, azure, jira",
  ],
  [{ ...RECORD, key: "" }, "intake record.key is not a non-empty string"],
  [
    { ...RECORD, title: "x".repeat(MAX_INTAKE_TITLE_CHARACTERS + 1) },
    `intake record.title is not a string of at most ${MAX_INTAKE_TITLE_CHARACTERS}`,
  ],
  [{ ...RECORD, digest: "abc" }, "intake record.digest is not a sha256 digest in hex"],
  [{ ...RECORD, state: "taken" }, "intake record.state is not one of planning"],
  [{ ...RECORD, attempts: -1 }, "intake record.attempts is not a whole number of at least 0"],
  [{ ...RECORD, branch: "main" }, "intake record.branch is not a planning branch name"],
  [{ ...RECORD, plans: ["math"] }, "intake record.plans is not a list of 1 to 64 plan names"],
  [{ ...RECORD, parts: [] }, "intake record.parts is not a list of 1 to 100 sub-item keys"],
  [{ ...RECORD, parts: ["ABC-13", true] }, "intake record.parts is not a list of 1 to 100"],
  [{ ...RECORD, parts: ["ABC-13", ""] }, "intake record.parts is not a list of 1 to 100"],
  [{ ...RECORD, parts: [OVERLONG_PART] }, "intake record.parts is not a list of 1 to 100"],
  [{ ...RECORD, parts: TOO_MANY_PARTS }, "intake record.parts is not a list of 1 to 100"],
  [{ ...RECORD, cause: 1 }, "intake record.cause is not a non-empty string"],
  [{ ...RECORD, completionPosted: false }, "intake record.completionPosted is not true"],
  [{ ...RECORD, state: "blocked" }, "intake record is blocked but has no cause"],
  [{ ...RECORD, state: "ready", branch: undefined }, "intake record is ready but has no branch"],
  [{ ...RECORD, plans: undefined }, "intake record is approved but has no plans"],
])("the validator refuses %j", (value, issue) => {
  expect(intakeRecordIssue(JSON.parse(JSON.stringify(value)))).toStartWith(issue)
})

test("a record is never saved invalid", async () => {
  const root = await fixture()
  const error = await rejectionOf(
    saveIntakeRecord(root, { ...RECORD, state: "blocked" }),
    "an invalid save",
  )
  expect(errorMessage(error)).toBe(
    "refused to save the intake record of item ABC-12: intake record is blocked but has no cause",
  )
  expect(await listIntakeRecords(root, "jira")).toEqual([])
})

/** Write `text` where the record of `key` lives, as damage would. */
async function damage(root: string, key: string, text: string): Promise<string> {
  const path = join(await intakeDirectory(root, "jira"), intakeFileName(key))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  return path
}

test.each([
  ["not JSON", "{", "it is not JSON"],
  ["invalid", JSON.stringify({ ...RECORD, attempts: "one" }), "intake record.attempts is not"],
  ["misplaced", JSON.stringify({ ...RECORD, key: "ABC-13" }), "names item ABC-13 of jira"],
  ["too large", " ".repeat(MAX_INTAKE_RECORD_BYTES + 1), `exceeds ${MAX_INTAKE_RECORD_BYTES}`],
])(
  "a %s record fails reading and listing, naming its file, never read as untaken",
  async (_kind, text, cause) => {
    const root = await fixture()
    const path = await damage(root, "ABC-12", text)
    const read = await rejectionOf(readIntakeRecord(root, "jira", "ABC-12"), "a damaged read")
    expect(errorMessage(read)).toStartWith(`invalid intake record ${path}: `)
    expect(errorMessage(read)).toContain(cause)
    const listed = await rejectionOf(listIntakeRecords(root, "jira"), "a damaged listing")
    expect(errorMessage(listed)).toBe(errorMessage(read))
    expect(await readdir(dirname(path))).toEqual([intakeFileName("ABC-12")])
  },
)
