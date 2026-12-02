/**
 * An architect whose command deadlocks: its Bash call starts a process every thread of which waits for good on a
 * lock nothing will release. The host must find the deadlock while the architect's turn waits, kill the process,
 * tell the architect why in the command's own output, and land the plan, with no time bound ending anything. The
 * run loads this checkout's committed HEAD from a throwaway export, so the proof needs no deploy.
 */

import { rm } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { GUARD_PLUGIN_FOLDER } from "@makina/cli/claudeSettings.ts"
import { headCopy } from "./headCopy.ts"
import {
  ARCHITECT_PACKET,
  DEVELOPER_FAILURE,
  DEVELOPER_PACKET,
  developerReply,
  fenced,
  roleScripts,
  solutionSteps,
  taskOf,
} from "./roleScripts.ts"
import { finishRun, openRun, type Scenario } from "./scenarios.ts"
import type { ScriptChooser } from "./scriptedModel.ts"

const DEADLOCK_LABEL = "a command that deadlocks"

/** A Python lock its only thread takes twice: an untimed private futex wait no thread can end. */
const DEADLOCK_COMMAND =
  "python3 -c 'import threading; lock = threading.Lock(); lock.acquire(); lock.acquire()'; echo \"ended $?\""

/** Longer than two of the host's 30-second looks, so only the host's kill can end the call in time. */
const BASH_TIMEOUT_MS = 600_000

/** What the result of the deadlocked call must carry: the host's note and the shell's report of the kill. */
const WANTED = ["makina: the host killed process", "could never finish", "ended 137"]

/** How much of a result a report quotes. */
const SHOWN_CHARACTERS = 400

/** The task whose work an architect takes over; its developer has no shell, an architect has one. */
const TASK = "roman-numerals"

/**
 * The ordinary roles, except that the task's developer hands it to an architect, which runs the deadlocking
 * command before it writes the solution.
 */
function deadlockingArchitect(): ScriptChooser {
  const ordinary = roleScripts([])
  return (firstUserText) => {
    const developer = DEVELOPER_PACKET.exec(firstUserText)?.[1]
    if (developer !== undefined && taskOf(developer) === TASK) {
      return { role: `developer:${TASK}`, steps: [], reply: fenced(DEVELOPER_FAILURE) }
    }
    const architect = ARCHITECT_PACKET.exec(firstUserText)?.[1]
    if (architect !== undefined && taskOf(architect) === TASK) {
      const deadlock = {
        tool: "Bash",
        input: { command: DEADLOCK_COMMAND, description: DEADLOCK_LABEL, timeout: BASH_TIMEOUT_MS },
        label: DEADLOCK_LABEL,
      }
      return {
        role: `architect:${TASK}`,
        steps: [deadlock, ...solutionSteps(architect)],
        reply: developerReply(TASK),
      }
    }
    return ordinary(firstUserText)
  }
}

const deadlockKilled: Scenario = async (root) => {
  const copy = await headCopy(root)
  const open = await openRun(root, "deadlock", deadlockingArchitect(), {
    pluginDirectories: [copy, join(copy, GUARD_PLUGIN_FOLDER)],
  })
  const failures = await finishRun(open)
  const results = open.model.results.filter((result) => result.label === DEADLOCK_LABEL)
  if (results.length === 0) {
    failures.push("the architect's deadlocking command never came back")
  }
  for (const result of results) {
    const missing = WANTED.filter((text) => !result.text.includes(text))
    if (missing.length > 0) {
      failures.push(
        `${result.role}: its result lacks ${missing.join(", ")}: ${result.text.slice(0, SHOWN_CHARACTERS)}`,
      )
    } else {
      process.stdout.write(`ok   ${result.role}: ${result.text.slice(0, SHOWN_CHARACTERS)}\n`)
    }
  }
  await rm(copy, { recursive: true, force: true })
  return failures
}

export { deadlockKilled }
