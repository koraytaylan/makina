/** A setup on the Now view while its wizard waits for an answer, and gone once it ends. */
import { expect, test } from "bun:test"
import { initializeMakina } from "../src/init.ts"
import type { InitAsk } from "../src/initWizardAsk.ts"
import { loadNowView } from "../src/nowViewLoad.ts"
import type { NowView } from "../src/nowViewTypes.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { pollUntil } from "./timing.ts"

const scratch = scratchDirectories("makina-init-shown-")
const POLLS = { attempts: 500, intervalMs: 10 }

test("a setup that waits for an answer says so, and leaves nothing behind", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const during: NowView[] = []
  const ask: InitAsk = async () => {
    let view = await loadNowView(root, { work: undefined })
    await pollUntil(async () => {
      view = await loadNowView(root, { work: undefined })
      return view.state === "needs you"
    }, POLLS)
    during.push(view)
  }
  await expect(
    initializeMakina(root, "", "code-mode", {
      wizard: { ask, signal: new AbortController().signal },
    }),
  ).rejects.toThrow("dismissed")
  expect(during[0]?.state).toBe("needs you")
  expect(during[0]?.blocks[0]?.sentence).toBe(
    "makina asks how to set up this repository: answer in the dialog.",
  )
  expect((await loadNowView(root, { work: undefined })).blocks).toEqual([])
})
