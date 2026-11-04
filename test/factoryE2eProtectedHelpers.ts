import { spyOn } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadCheckpoint } from "../src/checkpoint.ts"
import { gitOk } from "../src/git.ts"
import { sh } from "./execution.ts"
import { boundedReceipt } from "./factoryE2eBoundedReview.ts"
import type { FakeApi } from "./factoryE2eFakeApi.ts"
import type { ScriptHandler } from "./factoryE2eFakeSession.ts"
import {
  AUTHORIZATION_PATH,
  BOUNDED_REVIEW_PREFIX,
  PLAN_RECORD_PATH,
} from "./factoryE2eFixtures.ts"
import { devWork, verdictReply } from "./factoryE2eScripts.ts"

/** Make every turn of the sessions `failing` selects end in a permanent provider rejection. */
export function injectPermanentFailure(api: FakeApi, failing: (sessionId: string) => boolean) {
  const context = api.context.bind(api)
  return spyOn(api, "context").mockImplementation(async (input) => {
    const messages = await context(input)
    if (failing(input.sessionID)) {
      return [
        ...messages,
        {
          type: "idle",
          id: "permanent-batch-failure",
          outcome: "failed",
          error: { type: "provider.invalid-request", status: 413, message: "rejected" },
        },
      ]
    }
    return messages
  })
}

/**
 * Two concurrent batch reviews: the first answers only once the second is in
 * flight, and the second stays in flight until the host interrupts its session.
 */
export function siblingBatchScript() {
  const state = {
    failing: undefined as string | undefined,
    sibling: undefined as string | undefined,
    running: false,
    interruptedWhileRunning: false,
  }
  const started = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const handler: ScriptHandler = async ({ prompt }) => {
    if (!prompt.startsWith(BOUNDED_REVIEW_PREFIX)) {
      return verdictReply("REJECT", [{ title: "missing collateral", severity: "major" }])
    }
    if (state.failing === undefined) {
      state.failing = prompt
      await started.promise
      return boundedReceipt(prompt)
    }
    state.sibling = prompt
    state.running = true
    started.resolve()
    await released.promise
    state.running = false
    return boundedReceipt(prompt)
  }
  const interrupted = () => {
    state.interruptedWhileRunning ||= state.running
    released.resolve()
  }
  return { state, handler, interrupted, release: () => released.resolve() }
}

/** Commit the plan owner's authorization record into the approved plan revision. */
export async function seedOwnerAuthorization(root: string): Promise<void> {
  await writeFile(
    join(root, PLAN_RECORD_PATH, "AUTHORIZATION.md"),
    "# Owner authorization\n\nThe owner authorizes amending the 0101 approved criterion.\n",
  )
  await sh(root, `git add ${PLAN_RECORD_PATH}/AUTHORIZATION.md && git commit -qm 'docs: authorize'`)
}

/** A develop handler that reports `blocker` for task 0101 and implements every other task. */
export function blockTask0101(blocker: () => string): ScriptHandler {
  return ({ prompt }) => {
    if (prompt.includes("# Task 0101-")) {
      return blocker()
    }
    return devWork(prompt)
  }
}

/** Append the amendment architect's own entry to the authorization record a packet names. */
export async function recordAmendmentAuthorization(prompt: string): Promise<void> {
  const path = AUTHORIZATION_PATH.exec(prompt)?.[1]
  if (!path) {
    throw new Error("amendment packet did not name the authorization record")
  }
  const earlier = await readFile(path, "utf8").catch(() => "")
  await writeFile(
    path,
    `${earlier}\n## Amendment\n\nThe approved criterion contradicts its source.\n`,
  )
}

/** The task criterion file beside the authorization record a packet names. */
export function criterionFileOf(prompt: string): string {
  const path = AUTHORIZATION_PATH.exec(prompt)?.[1]
  if (!path) {
    throw new Error("amendment packet did not name the authorization record")
  }
  return join(path, "..", "tasks", "0101-add-math-functions.md")
}

/** An integration review that asks for one protected-record amendment of the task packet. */
export const PROTECTED_RECORD_REJECTION = () =>
  verdictReply("REJECT", [
    {
      title: "the approved criterion needs an amendment",
      severity: "major",
      file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
    },
  ])

/** Gate the task packet instead of amending its criterion: a task-set change the host refuses. */
export async function gateTheTask(criterion: string, prompt: string): Promise<string> {
  const text = await readFile(criterion, "utf8")
  await writeFile(criterion, text.replace("gated: false", "gated: true"))
  await recordAmendmentAuthorization(prompt)
  return "Gated the task instead of amending its criterion."
}

/** Declare `names` as the plan's toolchains in the PLAN.md beside the task packet `criterion`. */
export async function declareToolchains(
  criterion: string,
  prompt: string,
  names: string[],
): Promise<string> {
  const planPath = join(dirname(dirname(criterion)), "PLAN.md")
  const text = await readFile(planPath, "utf8")
  await writeFile(planPath, text.replace("---\n", `---\ntoolchains: [${names.join(", ")}]\n`))
  await recordAmendmentAuthorization(prompt)
  return `Declared the toolchains ${names.join(", ")}.`
}

/** A protected-record finding that requires a plan amendment. */
export const PROTECTED_CRITERION_REJECT = () =>
  verdictReply("REJECT", [
    {
      title: "the approved criterion needs an amendment",
      severity: "major",
      file: `${PLAN_RECORD_PATH}/tasks/0101-add-math-functions.md`,
    },
  ])

/** Whether a host amendment was approved or committed, and the integration checkout's plan-record status. */
export async function amendmentState(root: string) {
  const integration = join(root, ".makina", "factory", "0001-add-math-module", "wt", "plan")
  return {
    planApproved: (await loadCheckpoint(root, "0001-add-math-module"))?.planApproved,
    committed: (await gitOk(root, ["log", "--all", "--format=%s"])).includes(
      "record architect-authorized amendment",
    ),
    recordStatus: await gitOk(integration, ["status", "--porcelain", "--", PLAN_RECORD_PATH]),
  }
}

/** No host amendment was approved or committed, and the plan record is untouched. */
export const NO_AMENDMENT = { planApproved: undefined, committed: false, recordStatus: "" }

/** A plan-record JSON manifest whose tracked copy outside the record the project's gates read. */
export const RECORD_MANIFEST = `${PLAN_RECORD_PATH}/MANIFEST.json`

/** The tracked copy of {@link RECORD_MANIFEST}, the same JSON value in another layout. */
export const MANIFEST_COPY = "verification/task-checks.json"

/** The approved manifest value, and the value an amendment extends its touches to. */
export const APPROVED_MANIFEST = {
  tasks: [{ id: "add-math-functions", touches: ["src/mathmod.ts"] }],
}

export const AMENDED_MANIFEST = {
  tasks: [{ id: "add-math-functions", touches: ["src/mathmod.ts", "src/mathview.ts"] }],
}

/** Commit the record manifest and its compact tracked copy into the approved plan revision. */
export async function seedRecordManifestCopy(root: string): Promise<void> {
  await writeFile(join(root, RECORD_MANIFEST), `${JSON.stringify(APPROVED_MANIFEST, null, 2)}\n`)
  await mkdir(join(root, "verification"), { recursive: true })
  await writeFile(join(root, MANIFEST_COPY), `${JSON.stringify(APPROVED_MANIFEST)}\n`)
  await sh(root, `git add ${RECORD_MANIFEST} ${MANIFEST_COPY} && git commit -qm 'docs: manifest'`)
}

/** Amend the record manifest in the checkout an amendment packet names, and its copy when `copy`. */
export async function amendRecordManifest(prompt: string, copy: boolean): Promise<void> {
  const checkout = join(criterionFileOf(prompt), "..", "..", "..", "..", "..")
  await writeFile(join(checkout, RECORD_MANIFEST), `${JSON.stringify(AMENDED_MANIFEST, null, 2)}\n`)
  if (copy) {
    await writeFile(join(checkout, MANIFEST_COPY), `${JSON.stringify(AMENDED_MANIFEST)}\n`)
  }
}
