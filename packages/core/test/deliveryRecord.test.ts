import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, loadCheckpoint, saveCheckpoint, slugDir } from "../src/checkpoint.ts"
import { CHECKPOINT_PHASES, type Checkpoint } from "../src/checkpointTypes.ts"
import { type DeliveryRecord, MAX_POSTED_NOTES, rememberPosted } from "../src/deliveryRecord.ts"
import { baseCheckpoint, COMMIT_OID_LENGTH, SHA256_OID_LENGTH } from "./checkpointFixtures.ts"
import { scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-delivery-record-")

const DELIVERY: DeliveryRecord = {
  forge: "github",
  number: 7,
  url: "https://github.com/owner/name/pull/7",
  branch: "plan/0001-a",
  head: "a".repeat(COMMIT_OID_LENGTH),
  rounds: 0,
}

/** The ids of two notes posted on a request, one as each forge names its own. */
const POSTED: string[] = ["comment:12", "340"]

/** A checkpoint in review of the fixture `root`, with `delivery` replacing its delivery record. */
function reviewCheckpoint(root: string, delivery: unknown): Record<string, unknown> {
  return { ...baseCheckpoint(root, { phase: "review" }), delivery }
}

/** Write `record` as the fixture's checkpoint file, as a host or a person could leave it. */
async function writeRawCheckpoint(root: string, record: unknown): Promise<string> {
  const directory = slugDir(root, "0001-a")
  await mkdir(directory, { recursive: true })
  const path = join(directory, CHECKPOINT_FILE)
  await writeFile(path, `${JSON.stringify(record)}\n`)
  return path
}

test("a checkpoint in review keeps its delivery record across a save and a load", async () => {
  const root = await scratch()
  const checkpoint: Checkpoint = {
    ...baseCheckpoint(root, { phase: "review" }),
    delivery: { ...DELIVERY, feedbackCursor: "2026-12-01T10:00:00Z", rounds: 2 },
  }
  await saveCheckpoint(root, checkpoint)
  expect((await loadCheckpoint(root, "0001-a"))?.delivery).toEqual(checkpoint.delivery)
})

test.each([
  [
    "an unfinished feedback batch",
    { answered: ["review:3"], round: { kept: DELIVERY.head, answered: ["review:3", "comment:4"] } },
  ],
  [
    "a cursor with IDs",
    {
      feedbackCursor: "2026-02-01T00:00:00Z",
      boundary: ["review:3"],
      round: {
        kept: DELIVERY.head,
        cursor: "2026-02-01T00:00:00Z",
        boundary: ["review:3", "comment:4"],
      },
    },
  ],
  ["a destination digest", { destination: "b".repeat(SHA256_OID_LENGTH) }],
  ["a SHA-256 head", { head: "b".repeat(SHA256_OID_LENGTH) }],
  ["a feedback round under way", { round: { kept: "c".repeat(COMMIT_OID_LENGTH) } }],
  [
    "a gated feedback round",
    { round: { kept: "c".repeat(COMMIT_OID_LENGTH), gated: true, cursor: "2026-12-01T10:00:00Z" } },
  ],
  ["a GitLab request", { forge: "gitlab", url: "https://gitlab.com/g/p/-/merge_requests/3" }],
  ["the notes posted on its request", { posted: POSTED }],
  ["a reported review limit", { rounds: 2, notifiedReviewLimit: 2 }],
  ["plain http to a loopback host", { url: "http://127.0.0.1:8080/owner/name/pull/7" }],
  ["a request a look found closed", { closed: true }],
  ["a request that was not closed when it was delivered", { closed: false }],
] as const)("a delivery record with %s is sound", async (_, change) => {
  const root = await scratch()
  await writeRawCheckpoint(root, reviewCheckpoint(root, { ...DELIVERY, ...change }))
  expect((await loadCheckpoint(root, "0001-a"))?.delivery).toEqual({ ...DELIVERY, ...change })
})

test.each(CHECKPOINT_PHASES.filter((phase) => phase !== "review"))(
  "a %s checkpoint without a delivery record is sound",
  async (phase) => {
    const root = await scratch()
    await writeRawCheckpoint(root, baseCheckpoint(root, { phase }))
    expect((await loadCheckpoint(root, "0001-a"))?.phase).toBe(phase)
  },
)

test.each([
  ["a review checkpoint without one", undefined, "a checkpoint in review has no delivery record"],
  ["a record that is not an object", "https://example.test/pull/7", "delivery is not an object"],
  ["an unknown key", { ...DELIVERY, merged: true }, 'delivery has the unknown key "merged"'],
  ["a missing number", { ...DELIVERY, number: undefined }, "delivery.number is missing"],
  [
    "an invalid reported review limit",
    { ...DELIVERY, notifiedReviewLimit: 0 },
    "delivery.notifiedReviewLimit is not a whole number of at least 1",
  ],
  [
    "an invalid destination",
    { ...DELIVERY, destination: "host" },
    "delivery.destination is not a SHA-256 digest",
  ],
  [
    "an unknown forge",
    { ...DELIVERY, forge: "gitea" },
    "delivery.forge is not one of github, gitlab",
  ],
  [
    "a zero number",
    { ...DELIVERY, number: 0 },
    "delivery.number is not a whole number of at least 1",
  ],
  ["a fractional number", { ...DELIVERY, number: 1.5 }, "delivery.number is not a whole number"],
  ["an empty url", { ...DELIVERY, url: "" }, "delivery.url is not a non-empty string"],
  ["an empty branch", { ...DELIVERY, branch: "" }, "delivery.branch is not a non-empty string"],
  ["a short head", { ...DELIVERY, head: "abc123" }, "delivery.head is not a full Git object id"],
  ["a ref as head", { ...DELIVERY, head: "main" }, "delivery.head is not a full Git object id"],
  [
    "negative rounds",
    { ...DELIVERY, rounds: -1 },
    "delivery.rounds is not a whole number of at least 0",
  ],
  [
    "an empty cursor",
    { ...DELIVERY, feedbackCursor: "" },
    "delivery.feedbackCursor is not a non-empty",
  ],
  [
    "a closed mark that is neither true nor false",
    { ...DELIVERY, closed: "yes" },
    "delivery.closed is not true or false",
  ],
  [
    "duplicate note IDs",
    { ...DELIVERY, answered: ["review:1", "review:1"] },
    "delivery.answered must be",
  ],
  [
    "an empty round batch",
    { ...DELIVERY, round: { kept: DELIVERY.head, answered: [] } },
    "delivery.round.answered must be",
  ],
  ["orphan boundary", { ...DELIVERY, boundary: ["review:1"] }, "delivery.boundary needs a cursor"],
  [
    "duplicate boundary",
    {
      ...DELIVERY,
      round: {
        kept: DELIVERY.head,
        cursor: "2026-02-01T00:00:00Z",
        boundary: ["review:1", "review:1"],
      },
    },
    "delivery.round.boundary must be",
  ],
  ["an unparsable url", { ...DELIVERY, url: "not a url" }, "delivery.url is not a valid URL"],
  [
    "plain http to a network host",
    { ...DELIVERY, url: "http://github.com/o/n/pull/7" },
    "delivery.url is not https",
  ],
  ["a round that is not an object", { ...DELIVERY, round: "started" }, "delivery.round is not"],
  [
    "a round with an unknown key",
    { ...DELIVERY, round: { kept: "a".repeat(COMMIT_OID_LENGTH), pushed: true } },
    'delivery.round has the unknown key "pushed"',
  ],
  ["a round without its kept commit", { ...DELIVERY, round: {} }, "delivery.round.kept"],
  ["a round keeping a ref", { ...DELIVERY, round: { kept: "main" } }, "delivery.round.kept"],
  [
    "a round with an empty cursor",
    { ...DELIVERY, round: { kept: "a".repeat(COMMIT_OID_LENGTH), cursor: "" } },
    "delivery.round.cursor",
  ],
  [
    "a round gated as anything but true",
    { ...DELIVERY, round: { kept: "a".repeat(COMMIT_OID_LENGTH), gated: false } },
    "delivery.round.gated",
  ],
  [
    "a combined-tree proof without a gated answer",
    { ...DELIVERY, round: { kept: DELIVERY.head, combinedTreeProof: true } },
    "delivery.round.combinedTreeProof needs a gated answer and a boolean",
  ],
  [
    "a combined-tree proof with an invalid value",
    { ...DELIVERY, round: { kept: DELIVERY.head, gated: true, combinedTreeProof: "yes" } },
    "delivery.round.combinedTreeProof needs a gated answer and a boolean",
  ],
  [
    "posted notes that are not a list",
    { ...DELIVERY, posted: "comment:1" },
    "delivery.posted is not",
  ],
  [
    "a posted note named by nothing",
    { ...DELIVERY, posted: ["comment:1", ""] },
    "delivery.posted names a note by something other than a non-empty string",
  ],
  [
    "a posted note named by something that is no text",
    { ...DELIVERY, posted: [true] },
    "delivery.posted names a note by something other than a non-empty string",
  ],
  [
    "more posted notes than a record keeps",
    { ...DELIVERY, posted: Array.from({ length: MAX_POSTED_NOTES + 1 }, (_, index) => `${index}`) },
    `delivery.posted names more than ${MAX_POSTED_NOTES} notes`,
  ],
  [
    "a url with a password",
    { ...DELIVERY, url: "https://a:b@github.com/o/n/pull/7" },
    "delivery.url carries a user name or password",
  ],
] as const)(
  "a checkpoint with %s is refused, naming the field, and left as it was",
  async (_, delivery, issue) => {
    const root = await scratch()
    const path = await writeRawCheckpoint(root, reviewCheckpoint(root, delivery))
    const before = await readFile(path, "utf8")
    await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow(
      `refused: invalid factory checkpoint at ${path}: ${issue}`,
    )
    expect(await readFile(path, "utf8")).toBe(before)
  },
)

test("a posted note is remembered after the ones before it, and only the newest are kept", () => {
  const delivery: DeliveryRecord = { ...DELIVERY }
  rememberPosted(delivery, "comment:1")
  rememberPosted(delivery, "comment:2")
  expect(delivery.posted).toEqual(["comment:1", "comment:2"])
  for (const index of Array.from({ length: MAX_POSTED_NOTES }, (_, value) => value)) {
    rememberPosted(delivery, `later:${index}`)
  }
  expect(delivery.posted).toHaveLength(MAX_POSTED_NOTES)
  expect(delivery.posted?.[0]).toBe("later:0")
  expect(delivery.posted?.at(-1)).toBe(`later:${MAX_POSTED_NOTES - 1}`)
})

test("a delivery record on a checkpoint in another phase is still validated", async () => {
  const root = await scratch()
  await writeRawCheckpoint(root, {
    ...baseCheckpoint(root, { phase: "landed" }),
    delivery: { ...DELIVERY, rounds: "two" },
  })
  await expect(loadCheckpoint(root, "0001-a")).rejects.toThrow(
    "delivery.rounds is not a whole number of at least 0",
  )
})
