/** What the suites that read a repair off the Now view share: scripted repair workers and the view's parts. */
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "@makina/core/git.ts"
import { loadNowView } from "@makina/core/nowViewLoad.ts"
import type { NowAction, NowBlock, NowCard, NowView } from "@makina/core/nowViewTypes.ts"
import { completeReport } from "@makina/core/test/developerReport.ts"
import { pollUntil, STEP_WAIT_MS, within } from "@makina/core/test/timing.ts"
import type { repairSessionHarness } from "./repairSessionHarness.ts"

const VIEW_POLL_MS = 20
const VIEW_POLLS = 500

type Sessions = ReturnType<typeof repairSessionHarness>

/** Commit the probe the math batch's execution checks run, so an accepted repair of it proves. */
async function commitMathProbe(root: string): Promise<void> {
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(
    join(root, "checks/math.ts"),
    'import { add } from "../src/math.ts"; if (add(2, 3) !== 5) throw new Error("addition is incorrect");\n',
  )
  await gitOk(root, ["add", "--", "checks/math.ts"])
  await gitOk(root, ["commit", "-qm", "chore: math probe"])
}

/** The reviewer's ACCEPT of a repair of `targets`. */
function accepting(targets: readonly string[]): string {
  return JSON.stringify({
    verdict: "ACCEPT",
    findings: [],
    targets,
    checks: [{ command: "git diff --check", exitCode: 0, output: "" }],
  })
}

/**
 * Hold the architect of the next repair at work until it is released or its turn is aborted. The
 * reviewer answers `verdict`.
 */
function holdArchitect(sessions: Pick<Sessions, "setWorker">, verdict: string) {
  const working = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  sessions.setWorker((role, _text, signal) => {
    if (role === "reviewer") {
      return Promise.resolve(verdict)
    }
    working.resolve()
    return new Promise<string>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      released.promise.then(() => resolve(completeReport("Repair complete")))
    })
  })
  return {
    working: () => within(working.promise, "the repair's architect", STEP_WAIT_MS),
    release: () => released.resolve(),
  }
}

/** The view of `root` once `holds` is true of it; the last view read is what a failure shows. */
async function viewWhen(root: string, holds: (view: NowView) => boolean): Promise<NowView> {
  let view = await loadNowView(root, { work: undefined })
  await pollUntil(
    async () => {
      view = await loadNowView(root, { work: undefined })
      return holds(view)
    },
    { attempts: VIEW_POLLS, intervalMs: VIEW_POLL_MS },
  )
  return view
}

/** Every card of a block. */
function cardsOf(block: NowBlock | undefined): NowCard[] {
  return (block?.sections ?? []).flatMap((section) => {
    if (section.kind === "cards") {
      return [...section.cards]
    }
    return []
  })
}

/** Every action the view offers: on a block, a card or a row. */
function actionsOf(view: NowView): NowAction[] {
  const lists = [...view.blocks.flatMap((block) => block.sections), ...view.quiet]
  return [
    ...view.blocks.flatMap((block) => block.actions),
    ...lists.flatMap((section) => {
      if (section.kind === "cards") {
        return section.cards.flatMap((card) => card.actions)
      }
      return section.rows.flatMap((row) => row.actions)
    }),
  ]
}

/** The view's one block, once `headline` is its headline. */
async function blockWithHeadline(root: string, headline: string): Promise<NowBlock> {
  const view = await viewWhen(root, ({ blocks }) =>
    blocks.some((entry) => entry.headline === headline),
  )
  const [block] = view.blocks
  if (view.blocks.length !== 1 || block?.headline !== headline) {
    const shown = view.blocks.map((entry) => entry.headline).join(", ")
    throw new Error(`expected the one block "${headline}", got: ${shown}`)
  }
  return block
}

/** The argument of the block's stop button. */
function stopTargetOf(block: NowBlock): string {
  const target = block.actions.find((action) => action.kind === "stop")?.target
  if (!target?.startsWith("repair-")) {
    throw new Error(`the block offers no stop of a repair: ${JSON.stringify(block.actions)}`)
  }
  return target
}

export {
  accepting,
  actionsOf,
  blockWithHeadline,
  cardsOf,
  commitMathProbe,
  holdArchitect,
  stopTargetOf,
  viewWhen,
}
