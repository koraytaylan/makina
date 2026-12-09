/**
 * What a person's keys do to a live run: roles are held at a known step, so each key lands while a role
 * is really working, and each scenario then lets the plan finish and judges how it ended.
 */

import { existsSync, readFileSync, readlinkSync } from "node:fs"
import process from "node:process"
import { noop } from "@makina/core/noop.ts"
import { type LiveSession, pollUntil } from "./liveSession.ts"
import { MAIN_ROLE, MAIN_TURN_WORD } from "./roleScripts.ts"
import { finishRun, openRun, type Scenario } from "./scenarios.ts"
import type { ScriptedModel, StepGate } from "./scriptedModel.ts"

const WAIT_TIMEOUT_MS = 60_000
const KEY_SETTLE_MS = 2500
const DEVELOPERS = 3
const DEVELOPER_PREFIX = "developer:"
const HELD_STEP = 1
const STOP_REFUSAL = "refused: the session was stopped"
const AGENT_VIEW = "Message @"
/** Into a label, past its first cells, so a press lands on the text and not on a border. */
const TITLE_OFFSET = 2
/** The detail tab's button that opens its task's agent, and the title of the task the scenarios open. */
const AGENT_BUTTON = "[ agent"
const ROMAN_TITLE = "Add Roman numeral conversion"
const LIST_DWELL_MS = 30_000
const LIST_RETURN_HINT = "esc returns to it"
const SESSION_PROCESS = "claude"
/** A resumed run starts from `stopped`, so here only its true ends count. */
const SETTLED_PHASES: ReadonlySet<string> = new Set(["landed", "failed", "cleaned"])

/** A gate that holds the matching calls until released, and counts how many it holds. */
function holdingGate(holds: (role: string, step: number) => boolean) {
  let release: () => void = noop
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  const held = new Set<string>()
  const gate: StepGate = async (role, step) => {
    if (holds(role, step)) {
      held.add(role)
      await released
    }
  }
  return { gate, held, release }
}

/** Polls until `ready`, naming what never came. */
async function waitFor(what: string, ready: () => boolean): Promise<void> {
  if (!(await pollUntil(WAIT_TIMEOUT_MS, ready))) {
    throw new Error(`never saw: ${what}`)
  }
}

/** Whether the session's debug log holds a line. */
function logged(session: LiveSession, text: string): boolean {
  return readFileSync(session.debugLog, "utf8").includes(text)
}

/** Every role that opened more than one conversation, which means a key restarted it. */
function restartedRoles(model: ScriptedModel): string[] {
  return [...model.starts]
    .filter(([, starts]) => starts > 1)
    .map(([role, starts]) => `${role} started ${starts} times`)
}

/** The first screen cell of `text`, one-based, or undefined while none is drawn. */
function cellOf(session: LiveSession, text: string): { column: number; row: number } | undefined {
  const lines = session.screen().split("\n")
  const index = lines.findIndex((line) => line.includes(text))
  if (index < 0) {
    return undefined
  }
  return { column: (lines[index] ?? "").indexOf(text) + TITLE_OFFSET, row: index + 1 }
}

/**
 * Opens a task's agent view from the pane: a press on its card's title opens its detail tab, whose
 * `agent` button puts its latest role in the main view; the button is pressable once the pane has the agent.
 */
async function openAgentView(session: LiveSession, title: string): Promise<void> {
  const opened = await pollUntil(WAIT_TIMEOUT_MS, async () => {
    if (session.screen().includes(AGENT_VIEW)) {
      return true
    }
    const cell = cellOf(session, AGENT_BUTTON) ?? cellOf(session, title)
    if (cell === undefined) {
      throw new Error(`no card or agent button for ${title}:\n${session.screen()}`)
    }
    session.click(cell.column, cell.row)
    await Bun.sleep(KEY_SETTLE_MS)
    return false
  })
  if (!opened) {
    throw new Error(`the agent view of ${title} never opened:\n${session.screen()}`)
  }
}

/** Esc at an empty prompt, then Esc stopping a main turn, with roles working through both. */
const escInMainChat: Scenario = async (root) => {
  const developers = holdingGate(
    (role, step) => role.startsWith(DEVELOPER_PREFIX) && step === HELD_STEP,
  )
  const main = holdingGate((role, step) => role === MAIN_ROLE && step === 0)
  const open = await openRun(root, "esc-main", [])
  const { model, session } = open
  const failures: string[] = []
  model.setGate(async (role, step) => {
    await developers.gate(role, step)
    await main.gate(role, step)
  })
  await waitFor("three developers held", () => developers.held.size === DEVELOPERS)
  await session.frame("held")
  if (!session.atEmptyPrompt()) {
    throw new Error(`no empty prompt for the bare Esc:\n${session.screen()}`)
  }
  session.key("Escape")
  await Bun.sleep(KEY_SETTLE_MS)
  await session.frame("after-bare-esc")
  await session.command(`${MAIN_TURN_WORD} one`)
  await waitFor("the main turn held", () => main.held.size === 1)
  await session.frame("main-turn")
  session.key("Escape")
  await Bun.sleep(KEY_SETTLE_MS)
  await session.frame("after-turn-esc")
  developers.release()
  await Bun.sleep(KEY_SETTLE_MS)
  await waitFor("a spawn refused for the stop", () => logged(session, STOP_REFUSAL))
  await session.frame("refused")
  main.release()
  // Esc put the stopped prompt back in the box, so the next turn is that prompt sent again.
  if (!session.screen().includes(`❯ ${MAIN_TURN_WORD} one`)) {
    throw new Error(`the stopped prompt is not in the box:\n${session.screen()}`)
  }
  session.key("Enter")
  // A main turn asks again after each stop, so only a role's second start means a key restarted it.
  const restarted = restartedRoles(model).filter((text) => !text.startsWith(MAIN_ROLE))
  failures.push(...(await finishRun(open)), ...restarted)
  return failures
}

/** Opens a held developer's card and presses Esc in its view. */
const escInAgentView: Scenario = async (root) => {
  const task = "roman-numerals"
  const developers = holdingGate(
    (role, step) => role.startsWith(DEVELOPER_PREFIX) && step === HELD_STEP,
  )
  const open = await openRun(root, "esc-agent", [])
  const { model, session } = open
  model.setGate(developers.gate)
  await waitFor("three developers held", () => developers.held.size === DEVELOPERS)
  await session.frame("held")
  await openAgentView(session, ROMAN_TITLE)
  await session.frame("agent-view")
  session.key("Escape")
  await Bun.sleep(KEY_SETTLE_MS)
  await session.frame("after-esc")
  if (session.screen().includes(AGENT_VIEW)) {
    session.key("Escape")
    session.key("Escape")
    await Bun.sleep(KEY_SETTLE_MS)
    await session.frame("after-double-esc")
  }
  developers.release()
  const failures = await finishRun(open)
  // A second Esc stops the role on purpose; the host starts it again, and nothing else may have moved.
  const others = restartedRoles(model).filter((text) => !text.includes(task))
  return [...failures, ...others]
}

/** Ends every Claude Code process still in the disposable `repo`: the moved session runs under the daemon. */
function endSessionsIn(repo: string): void {
  const listed = Bun.spawnSync(["pgrep", "-f", SESSION_PROCESS]).stdout.toString()
  for (const pid of listed.split("\n").filter(Boolean)) {
    const path = `/proc/${pid}/cwd`
    if (existsSync(path) && readlinkSync(path) === repo) {
      process.kill(Number(pid), "SIGTERM")
    }
  }
}

/**
 * Left from an agent view moves the conversation into a forked background session, which leaves the
 * roles behind and the run with no agents: the run stands still. The next session in the checkout, once
 * both have ended, must pick it up and land it. The developers are held before their first write: a
 * checkout a developer left dirty goes to an automatic repair, whose architect this script does not play.
 */
const backgroundSession: Scenario = async (root) => {
  const developers = holdingGate((role, step) => role.startsWith(DEVELOPER_PREFIX) && step === 0)
  const open = await openRun(root, "background-session", [])
  const { model, session } = open
  model.setGate(developers.gate)
  await waitFor("three developers held", () => developers.held.size === DEVELOPERS)
  await openAgentView(session, ROMAN_TITLE)
  session.key("Left")
  await Bun.sleep(KEY_SETTLE_MS)
  await session.frame("after-left")
  if (!session.screen().includes(LIST_RETURN_HINT)) {
    throw new Error(`not the session list:\n${session.screen()}`)
  }
  const before = JSON.stringify([...model.requests])
  developers.release()
  await Bun.sleep(LIST_DWELL_MS)
  const after = JSON.stringify([...model.requests])
  process.stdout.write(`requests before the release: ${before}\nafter it: ${after}\n`)
  await session.frame("list-after-dwell")
  await session.kill()
  endSessionsIn(session.repo)
  await Bun.sleep(KEY_SETTLE_MS)
  await session.start()
  await session.frame("next-session")
  return finishRun(open, SETTLED_PHASES)
}

export { backgroundSession, escInAgentView, escInMainChat, holdingGate, waitFor }
