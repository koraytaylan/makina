import { describe, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { isFreshHostNotice, publishHostNotice, readHostNotice } from "../src/hostNotice.ts"
import { makinaStateHome, repoKey } from "../src/stateHome.ts"
import { withStateHome } from "./env.ts"

const ROOT = "/tmp/notice-test-repository"
const EARLY = 500
const LATE = 1500
const NOTICE_TIME = 1000

describe("host notices", () => {
  test("a published notice reads back for its repository, and none is absent", async () => {
    await withStateHome("host-notice-", async () => {
      expect(await readHostNotice(ROOT)).toBeUndefined()
      await publishHostNotice(ROOT, "Checking for interrupted runs to resume.")
      const notice = await readHostNotice(ROOT)
      expect(notice?.text).toBe("Checking for interrupted runs to resume.")
      expect(typeof notice?.at).toBe("number")
      expect(await readHostNotice(`${ROOT}-other`)).toBeUndefined()
    })
  })

  test("a notice is fresh only when it was published after the viewer started and is newer than the one shown", () => {
    const notice = { at: NOTICE_TIME, text: "x" }
    expect(isFreshHostNotice(notice, EARLY, 0)).toBe(true)
    expect(isFreshHostNotice(notice, LATE, 0)).toBe(false)
    expect(isFreshHostNotice(notice, EARLY, NOTICE_TIME)).toBe(false)
  })

  test("a record that is not a notice is refused, never shown as empty", async () => {
    await withStateHome("host-notice-invalid-", async () => {
      await publishHostNotice(ROOT, "placeholder")
      const path = join(makinaStateHome(), "notices", `${repoKey(ROOT)}.json`)
      await writeFile(path, JSON.stringify({ unexpected: true }))
      await expect(readHostNotice(ROOT)).rejects.toThrow("is not a notice")
    })
  })
})
