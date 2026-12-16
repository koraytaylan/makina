import { saveCheckpoint } from "../src/checkpoint.ts"
import { baseCheckpoint, COMMIT_OID_LENGTH } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { deliveryLines, githubLines } from "./factoryDeliveryFixture.ts"

const scratch = scratchDirectories("makina-in-flight-")
const DELIVERING = parsedLines(...githubLines("http://127.0.0.1:9"), ...deliveryLines())
const REVIEWED = "0001-reviewed"
const NEXT = "0002-next"
const URL = "https://github.com/acme/widgets/pull/3"

async function repository(): Promise<string> {
  const root = await scratch()
  await initTestRepository(root)
  return root
}

/** Saves `slug`'s run in review, its request at {@link URL}. */
async function inReview(root: string, slug: string): Promise<void> {
  await saveCheckpoint(
    root,
    baseCheckpoint(root, {
      slug,
      phase: "review",
      delivery: {
        forge: "github",
        number: 3,
        url: URL,
        branch: `plan/${slug}`,
        head: "a".repeat(COMMIT_OID_LENGTH),
        rounds: 0,
      },
    }),
  )
}

export { DELIVERING, inReview, NEXT, REVIEWED, repository, scratch, URL }
