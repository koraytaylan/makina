/**
 * The fixture plan run by a real OpenCode: the host drives every task's stages itself, no
 * coordinator session exists, each role session is a child of the run's own held session and
 * keeps its transcript, and the main chat's model is not woken by its roles.
 */

import { Database } from "bun:sqlite"
import { existsSync, readFileSync } from "node:fs"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { headCopy } from "./headCopy.ts"
import { PLAN_SLUG, pollUntil, rebuildFixture, run } from "./liveSession.ts"
import { OpenCodeSession, SCRIPTED_MODEL } from "./openCodeSession.ts"
import { roleScripts } from "./roleScripts.ts"
import type { Scenario } from "./scenarios.ts"
import { type ScriptChooser, startScriptedModel } from "./scriptedModel.ts"

const RUN_TIMEOUT_MS = 900_000
const TASKS = ["roman-numerals", "interval-algebra", "duration-text"]
/** The most turns the main chat's model may take: the final report and the end of auto mode, with one to spare. */
const MAX_MAIN_TURNS = 3
/** A request of the main chat: its first message is the notice that auto mode started. */
const MAIN_CHAT_OPENING = "[makina notice"
/** Role models pinned to the scripted model, which declares no variant for an inherited one to name. */
const SETTINGS = `concurrency = 3

[models]
developer = "${SCRIPTED_MODEL}"
reviewer = "${SCRIPTED_MODEL}"
architect = "${SCRIPTED_MODEL}"
`

/** The ordinary roles, writing files through OpenCode's own `write` tool and its argument names. */
function openCodeRoles(): ScriptChooser {
  const ordinary = roleScripts([])
  return (text) => {
    const script = ordinary(text)
    if (script === undefined) {
      return
    }
    const steps = script.steps.map((step) => {
      if (step.tool !== "Write") {
        return step
      }
      const { file_path: path, content } = step.input
      return { ...step, tool: "write", input: { path, content } }
    })
    return { ...script, steps }
  }
}

/** One session of the isolated OpenCode. */
interface SessionRow {
  id: string
  parent: string | null
  title: string
}

/** What the run left in the isolated OpenCode's session tree, each defect named. */
function sessionDefects(database: string): string[] {
  const db = new Database(database, { readonly: true })
  const rows = db
    // A chat that ran no model turn has no title yet.
    .query("select id, parent_id as parent, coalesce(title, '') as title from session_v2")
    .all() as SessionRow[]
  db.close()
  const defects: string[] = []
  const coordinators = rows.filter((row) => row.title.includes("orchestrator"))
  if (coordinators.length > 0) {
    defects.push(`a coordinator session exists: ${coordinators[0]?.title}`)
  }
  const anchors = new Set(
    rows.filter((row) => row.title.startsWith("Makina run")).map((row) => row.id),
  )
  const roles = rows.filter(
    (row) => row.title.startsWith("Developer:") || row.title.startsWith("Reviewer:"),
  )
  if (roles.length < TASKS.length * 2) {
    defects.push(`only ${roles.length} role sessions kept their transcript`)
  }
  const strays = roles.filter((row) => row.parent === null || !anchors.has(row.parent))
  if (strays.length > 0) {
    defects.push(
      `${strays.length} role sessions are not children of the run's session: ${strays[0]?.title}`,
    )
  }
  return defects
}

/** What the run's stage record says, each defect named. */
function stageDefects(repo: string): string[] {
  const path = join(repo, ".makina", "factory", PLAN_SLUG, "stages.json")
  if (!existsSync(path)) {
    return ["the run left no stage record"]
  }
  const record = JSON.parse(readFileSync(path, "utf8")) as {
    cards: Partial<Record<string, { stage: string }>>
  }
  return TASKS.filter((task) => record.cards[task]?.stage !== "done").map(
    (task) => `the stage record does not show ${task} done: ${record.cards[task]?.stage}`,
  )
}

const openCodeRun: Scenario = async (root) => {
  const plugin = await headCopy(root)
  const repo = await rebuildFixture(root)
  await writeFile(join(repo, ".makina", "factory.toml"), SETTINGS)
  const model = startScriptedModel(openCodeRoles())
  const session = new OpenCodeSession({ root, modelUrl: model.url, plugin }, repo)
  const failures: string[] = []
  try {
    await session.start()
    await session.command("/makina-implement")
    let phase = "none"
    await pollUntil(RUN_TIMEOUT_MS, async () => {
      phase = await session.phase()
      return phase === "landed" || phase === "failed" || phase === "stopped"
    })
    const subject = run(["git", "log", "-1", "--format=%s", "develop"], repo).trim()
    if (subject !== `chore: land plan ${PLAN_SLUG}`) {
      failures.push(`the plan did not land: phase ${phase}, develop at "${subject}"`)
    }
    failures.push(...sessionDefects(session.database()), ...stageDefects(repo))
    const mainTurns = model.unclaimed.filter((text) => text.startsWith(MAIN_CHAT_OPENING)).length
    if (mainTurns > MAX_MAIN_TURNS) {
      failures.push(`the main chat's model was called ${mainTurns} times during the run`)
    }
  } finally {
    session.stop()
    model.stop()
    await rm(plugin, { recursive: true, force: true })
  }
  return failures
}

export { openCodeRun }
