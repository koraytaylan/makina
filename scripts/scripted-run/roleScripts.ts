/**
 * What each factory role does in a scripted run. A developer writes its task's committed solution, a
 * reviewer accepts, and the integration reviewer, the role with a shell, issues a scenario's Bash calls
 * and then accepts. Every role is told apart by the packet the host sent it.
 */

import { join } from "node:path"
import { PROBE_PROMPT, PROBE_TARGET } from "@makina/claude/roleAgentProbe.ts"
import { REVIEW_ID_KEY } from "@makina/core/externalKeys.ts"
import fixture from "./fixture.json" with { type: "json" }
import type { RoleScript, ScriptChooser, ToolStep } from "./scriptedModel.ts"

/** The Bash calls of a scenario's integration reviewer. */
interface BashProbe {
  readonly label: string
  readonly command: string
}

const INTEGRATION_ROLE = "integration-reviewer"
/** The throwaway role of the start probe, which runs on a host release the plugin was not proven on. */
const PROBE_ROLE = "start-probe"
/** The role of a main-chat turn a scenario typed, which it can hold to have something to stop. */
const MAIN_ROLE = "main"
const MAIN_TURN_WORD = "scripted-main-turn"
const ACCEPT_REPLY = `\`\`\`json\n${JSON.stringify({ verdict: "ACCEPT", findings: [] })}\n\`\`\``
const FILE_PATH_KEY = "file_path"
const DEVELOPER_PACKET = taskPacket("developer")
const REVIEWER_PACKET = taskPacket("reviewer")
const ARCHITECT_PACKET = /You are the task architect[\s\S]*?task worktree: (?<worktree>\S+?)\.?\s/u
/** A developer's report that it cannot meet its packet, which hands the task to an architect. */
const DEVELOPER_FAILURE = {
  status: "FAILED",
  summary: "The packet cannot be met by a developer.",
  attempted: ["Read the packet"],
  reason: "A structural blocker",
  failed: ["The packet"],
}
const INTEGRATION_PACKET = "You are the integration reviewer"
const WORKTREES_SEGMENT = "/wt/"

/** The scope a review packet tells its reviewer to name, when the change is judged in scopes. */
const SCOPE_RECEIPT = new RegExp(`"${REVIEW_ID_KEY}": ("[^"]+")`, "u")

/** An accepting verdict that names the scope its packet gave, as a scoped review requires. */
function acceptReply(packet: string): string {
  const scope = SCOPE_RECEIPT.exec(packet)?.[1]
  if (scope === undefined) {
    return ACCEPT_REPLY
  }
  return fenced({ verdict: "ACCEPT", findings: [], [REVIEW_ID_KEY]: JSON.parse(scope) })
}

/** Matches a task role's packet, capturing its worktree. */
function taskPacket(role: string): RegExp {
  return new RegExp(`You are the factory ${role}[\\s\\S]*?task worktree: (\\S+?)\\.?\\s`, "u")
}

/** The task a worktree path belongs to. */
function taskOf(worktree: string): string {
  return worktree.slice(worktree.lastIndexOf(WORKTREES_SEGMENT) + WORKTREES_SEGMENT.length)
}

/** A reply as one fenced JSON block. */
function fenced(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
}

/** A developer's final report, in the shape the host parses. */
function developerReply(task: string): string {
  const report = {
    status: "COMPLETE",
    summary: `Wrote the scripted solution of ${task}.`,
    attempted: [`Wrote the scripted solution of ${task}`],
    reason: "",
    failed: [],
  }
  return `\`\`\`json\n${JSON.stringify(report)}\n\`\`\``
}

/** A developer that writes its task's solution files and reports. */
function developerScript(worktree: string): RoleScript {
  const task = taskOf(worktree)
  return { role: `developer:${task}`, steps: solutionSteps(worktree), reply: developerReply(task) }
}

/** The steps that write the solution files of the task checked out at `worktree`. */
function solutionSteps(worktree: string): ToolStep[] {
  const files = fixture.solutions[taskOf(worktree) as keyof typeof fixture.solutions]
  return Object.entries(files).map(([path, content]) => ({
    tool: "Write",
    input: { [FILE_PATH_KEY]: join(worktree, path), content },
    label: path,
  }))
}

/** The start probe's one call: the read its hook must refuse, then one word. */
const PROBE_SCRIPT: RoleScript = {
  role: PROBE_ROLE,
  steps: [{ tool: "Read", input: { [FILE_PATH_KEY]: PROBE_TARGET }, label: "start probe" }],
  reply: "done",
}

/** Chooses each request's script from the packet that opened its conversation. */
function roleScripts(probes: readonly BashProbe[]): ScriptChooser {
  return (firstUserText) => {
    if (firstUserText.includes(PROBE_PROMPT)) {
      return PROBE_SCRIPT
    }
    const developer = DEVELOPER_PACKET.exec(firstUserText)?.[1]
    if (developer !== undefined) {
      return developerScript(developer)
    }
    const reviewer = REVIEWER_PACKET.exec(firstUserText)?.[1]
    if (reviewer !== undefined) {
      return { role: `reviewer:${taskOf(reviewer)}`, steps: [], reply: acceptReply(firstUserText) }
    }
    if (firstUserText.includes(MAIN_TURN_WORD)) {
      return { role: MAIN_ROLE, steps: [], reply: "ok" }
    }
    if (firstUserText.includes(INTEGRATION_PACKET)) {
      const steps = probes.map(({ label, command }) => ({
        tool: "Bash",
        input: { command, description: label },
        label,
      }))
      return { role: INTEGRATION_ROLE, steps, reply: ACCEPT_REPLY }
    }
  }
}

export type { BashProbe }
export {
  ARCHITECT_PACKET,
  DEVELOPER_FAILURE,
  DEVELOPER_PACKET,
  developerReply,
  FILE_PATH_KEY,
  fenced,
  INTEGRATION_ROLE,
  MAIN_ROLE,
  MAIN_TURN_WORD,
  REVIEWER_PACKET,
  roleScripts,
  solutionSteps,
  taskOf,
}
