import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { stopRequestPath } from "../src/checkpoint.ts"
import { stopRequested } from "../src/checkpointStop.ts"
import { revParse } from "../src/gitRepository.ts"
import { mergeOnForge } from "./deliveryFixtures.ts"
import { follow, REPOSITORY, reviewFixture, savedRun, TOKEN } from "./deliverySettleFixtures.ts"
import { withFakeGithub } from "./fakeGithub.ts"

const GITHUB = { repository: REPOSITORY, token: TOKEN }

test("a stop marker left by a feedback round that was stopped does not hold back the merged request's landing", async () => {
  await withFakeGithub(GITHUB, async (github) => {
    const fixture = await reviewFixture(github)
    // A round stopped before its gates passed rests the run in review and leaves the marker behind.
    await writeFile(
      stopRequestPath(fixture.root, fixture.slug),
      `${JSON.stringify({ source: "dashboard", requestedAt: Date.now() })}\n`,
    )
    const commit = await mergeOnForge(fixture, "merge")
    github.merge(fixture.number, commit)
    expect(await follow(fixture)).toStartWith(
      `completed: plan ${fixture.slug} — pull request ${fixture.url} was merged`,
    )
    expect((await savedRun(fixture))?.phase).toBe("landed")
    expect(await revParse(fixture.root, "HEAD")).toBe(commit)
    expect(await stopRequested(fixture.root, fixture.slug)).toBe(false)
  })
})
