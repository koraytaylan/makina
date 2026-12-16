/** The intake record: its round trip, its private file, its safe file names and its fail-closed reading. */

import { expect, test } from "bun:test"
import { mkdir, readdir, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { compareCodeUnits } from "../src/compare.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { PRIVATE_DIRECTORY_MODE, PRIVATE_FILE_MODE } from "../src/fsPath.ts"
import {
  intakeDirectory,
  intakeFileName,
  listDashboardIntake,
  listIntakeRecords,
  MAX_INTAKE_RECORD_BYTES,
  readIntakeRecord,
  rememberPostedComment,
  saveIntakeRecord,
} from "../src/intakeRecord.ts"
import {
  type IntakeRecord,
  intakeRecordIssue,
  MAX_INTAKE_NOTED,
  MAX_INTAKE_PARTS,
  MAX_INTAKE_POSTED,
  MAX_INTAKE_POSTED_ID_CHARACTERS,
  MAX_INTAKE_TITLE_CHARACTERS,
  withNoted,
  withPostedId,
} from "../src/intakeRecordShape.ts"
import { sha256Hex } from "../src/sha256.ts"
import { trackerTarget } from "../src/workSource.ts"
import { rejectionOf } from "./httpServer.ts"
import { JIRA } from "./intakeFixture.ts"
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

/** A comment id one character past what a record keeps. */
const OVERLONG_ID = "i".repeat(MAX_INTAKE_POSTED_ID_CHARACTERS + 1)
/** One comment id more than a record keeps. */
const TOO_MANY_IDS = Array.from({ length: MAX_INTAKE_POSTED + 1 }, (_unused, index) => `c${index}`)
/** One digest more than a record keeps. */
const TOO_MANY_DIGESTS = Array.from({ length: MAX_INTAKE_NOTED + 1 }, (_unused, index) =>
  sha256Hex(`note ${index}`),
)

const RECORD: IntakeRecord = {
  ...JIRA,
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
  expect(await readIntakeRecord(root, RECORD, "ABC-12")).toEqual(RECORD)
  expect(await listIntakeRecords(root, RECORD)).toEqual([RECORD])
  const withParts = {
    ...RECORD,
    parts: TOO_MANY_PARTS.slice(1),
    closedPartCount: MAX_INTAKE_PARTS,
    left: ["ABC-13"],
    completionPosted: true as const,
  }
  await saveIntakeRecord(root, withParts)
  expect(await readIntakeRecord(root, RECORD, "ABC-12")).toEqual(withParts)
  const withReasons = {
    ...withParts,
    leftReasons: [{ key: "ABC-13", reason: "Superseded by another sub-item." }],
  }
  await saveIntakeRecord(root, withReasons)
  expect(await readIntakeRecord(root, RECORD, "ABC-12")).toEqual(withReasons)
  await saveIntakeRecord(root, RECORD)
  const other = trackerTarget("github", "https://api.github.com", "acme/widgets")
  expect(await listIntakeRecords(root, other)).toEqual([])
  const directory = await intakeDirectory(root, RECORD)
  const path = join(directory, intakeFileName("ABC-12"))
  expect((await stat(path)).mode % (PERMISSIONS + 1)).toBe(PRIVATE_FILE_MODE)
  expect((await stat(directory)).mode % (PERMISSIONS + 1)).toBe(PRIVATE_DIRECTORY_MODE)
})

test("the fullest record the shape allows is still one a reader accepts", async () => {
  const root = await fixture()
  const fullest: IntakeRecord = {
    ...RECORD,
    title: "t".repeat(MAX_INTAKE_TITLE_CHARACTERS),
    parts: Array.from({ length: MAX_INTAKE_PARTS }, (_unused, index) =>
      `${index}`.padEnd(LONG_KEY_CHARACTERS, "k"),
    ),
    left: Array.from({ length: MAX_INTAKE_PARTS }, (_unused, index) =>
      `${index}`.padEnd(LONG_KEY_CHARACTERS, "l"),
    ),
    posted: Array.from({ length: MAX_INTAKE_POSTED }, (_unused, index) =>
      `${index}`.padEnd(MAX_INTAKE_POSTED_ID_CHARACTERS, "i"),
    ),
    noted: TOO_MANY_DIGESTS.slice(1),
    completionPosted: true,
  }
  await saveIntakeRecord(root, fullest)
  expect(await readIntakeRecord(root, RECORD, "ABC-12")).toEqual(fullest)
})

test("a comment id and a reading comment's digest are kept newest last, the oldest dropped past their bounds", () => {
  const ids = Array.from({ length: MAX_INTAKE_POSTED }, (_unused, index) => `c${index}`)
  const full = { ...RECORD, posted: ids }
  const next = withPostedId(full, "newest")
  expect(next.posted).toHaveLength(MAX_INTAKE_POSTED)
  expect(next.posted?.[0]).toBe("c1")
  expect(next.posted?.at(-1)).toBe("newest")
  expect(full.posted).toHaveLength(MAX_INTAKE_POSTED)
  const digests = TOO_MANY_DIGESTS.slice(1)
  const noted = withNoted({ ...RECORD, noted: digests }, sha256Hex("fresh"))
  expect(noted.noted).toHaveLength(MAX_INTAKE_NOTED)
  expect(noted.noted?.[0]).toBe(digests[1])
  expect(noted.noted?.at(-1)).toBe(sha256Hex("fresh"))
  expect(withPostedId(RECORD, "c1").posted).toEqual(["c1"])
})

test("an id no record may keep is never kept, and the record stays as it was", () => {
  expect(withPostedId(RECORD, "")).toBe(RECORD)
  expect(withPostedId(RECORD, OVERLONG_ID)).toBe(RECORD)
})

test("a comment's id is added to the item's record, writes that overlap one after another, and an item without a record changes nothing", async () => {
  const root = await fixture()
  await rememberPostedComment(root, RECORD, "ABC-12", "c0")
  expect(await listIntakeRecords(root, RECORD)).toEqual([])
  await saveIntakeRecord(root, RECORD)
  const ids = ["c1", "c2", "c3", "c4"]
  await Promise.all(ids.map((id) => rememberPostedComment(root, RECORD, "ABC-12", id)))
  // Every id is kept: no write was lost to another's read of the same record.
  const kept = (await readIntakeRecord(root, RECORD, "ABC-12"))?.posted ?? []
  expect(kept.toSorted(compareCodeUnits)).toEqual(ids)
})

test("a comment's id is not added to a record that cannot be read, which stays as it is", async () => {
  const root = await fixture()
  const path = await damage(root, "ABC-12", "{")
  const error = await rejectionOf(
    rememberPostedComment(root, RECORD, "ABC-12", "c1"),
    "a damaged record",
  )
  expect(errorMessage(error)).toStartWith(`invalid intake record ${path}: `)
  expect(await Bun.file(path).text()).toBe("{")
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
  [{ ...RECORD, left: [] }, "intake record.left is not a list of 1 to 100 sub-item keys"],
  [{ ...RECORD, left: ["ABC-13", true] }, "intake record.left is not a list of 1 to 100"],
  [{ ...RECORD, left: ["ABC-13", ""] }, "intake record.left is not a list of 1 to 100"],
  [{ ...RECORD, left: [OVERLONG_PART] }, "intake record.left is not a list of 1 to 100"],
  [{ ...RECORD, left: TOO_MANY_PARTS }, "intake record.left is not a list of 1 to 100"],
  [{ ...RECORD, left: "ABC-13" }, "intake record.left is not a list of 1 to 100"],
  [{ ...RECORD, cause: 1 }, "intake record.cause is not a non-empty string"],
  [{ ...RECORD, completionPosted: false }, "intake record.completionPosted is not true"],
  [{ ...RECORD, posted: "c1" }, "intake record.posted is not a list of at most 1000 comment ids"],
  [{ ...RECORD, posted: ["c1", ""] }, "intake record.posted is not a list of at most 1000"],
  [{ ...RECORD, posted: ["c1", 2] }, "intake record.posted is not a list of at most 1000"],
  [{ ...RECORD, posted: [OVERLONG_ID] }, "intake record.posted is not a list of at most 1000"],
  [{ ...RECORD, posted: TOO_MANY_IDS }, "intake record.posted is not a list of at most 1000"],
  [{ ...RECORD, noted: "a" }, "intake record.noted is not a list of at most 400 sha256 digests"],
  [{ ...RECORD, noted: ["abc"] }, "intake record.noted is not a list of at most 400"],
  [{ ...RECORD, noted: TOO_MANY_DIGESTS }, "intake record.noted is not a list of at most 400"],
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
  expect(await listIntakeRecords(root, RECORD)).toEqual([])
})

/** Write `text` where the record of `key` lives, as damage would. */
async function damage(root: string, key: string, text: string): Promise<string> {
  const path = join(await intakeDirectory(root, RECORD), intakeFileName(key))
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
  return path
}

test.each([
  ["not JSON", "{", "it is not JSON"],
  ["invalid", JSON.stringify({ ...RECORD, attempts: "one" }), "intake record.attempts is not"],
  [
    "unbound",
    JSON.stringify({ ...RECORD, tracker: undefined }),
    "intake record.tracker is missing",
  ],
  [
    "malformed tracker",
    JSON.stringify({ ...RECORD, tracker: "../other" }),
    "intake record.tracker is not a sha256 digest",
  ],
  [
    "foreign tracker",
    JSON.stringify({ ...RECORD, tracker: sha256Hex("other") }),
    "belongs to a different tracker",
  ],
  ["misplaced", JSON.stringify({ ...RECORD, key: "ABC-13" }), "names item ABC-13 of jira"],
  ["too large", " ".repeat(MAX_INTAKE_RECORD_BYTES + 1), `exceeds ${MAX_INTAKE_RECORD_BYTES}`],
])(
  "a %s record fails reading and listing, naming its file, never read as untaken",
  async (_kind, text, cause) => {
    const root = await fixture()
    const path = await damage(root, "ABC-12", text)
    const read = await rejectionOf(readIntakeRecord(root, RECORD, "ABC-12"), "a damaged read")
    expect(errorMessage(read)).toStartWith(`invalid intake record ${path}: `)
    expect(errorMessage(read)).toContain(cause)
    const listed = await rejectionOf(listIntakeRecords(root, RECORD), "a damaged listing")
    expect(errorMessage(listed)).toBe(errorMessage(read))
    expect(await readdir(dirname(path))).toEqual([intakeFileName("ABC-12")])
  },
)

test("dashboard intake reuses unchanged records, detects same-size edits and refuses links", async () => {
  const root = await fixture()
  await saveIntakeRecord(root, RECORD)
  const path = join(await intakeDirectory(root, RECORD), intakeFileName(RECORD.key))
  const earlier = new Date("2024-01-01T00:00:00Z")
  await utimes(path, earlier, earlier)
  const list = () => listDashboardIntake(root, RECORD)
  const [first] = await list()
  expect(first).toEqual({ ...RECORD, savedAt: earlier.getTime() })
  expect((await list())[0]).toBe(first)
  expect(await listIntakeRecords(root, RECORD)).toEqual([RECORD])
  await writeFile(path, JSON.stringify({ ...RECORD, title: "New math" }))
  expect((await list())[0]?.title).toBe("New math")
  await unlink(path)
  expect(await list()).toEqual([])
  const target = join(dirname(path), "target")
  await writeFile(target, JSON.stringify(RECORD))
  await symlink(target, path)
  await expect(list()).rejects.toThrow("invalid intake record")
})
