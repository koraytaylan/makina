/**
 * A plan-tier gate no task satisfies: the host must correct the combined plan tree in the run,
 * through an architect whose correction a fresh reviewer accepts, and land the plan with no
 * repair. The run loads this checkout's committed HEAD from a throwaway export.
 */

import { readFileSync } from "node:fs"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { GUARD_PLUGIN_FOLDER } from "@makina/cli/claudeSettings.ts"
import {
  PLAN_GATE_CORRECTION_LEAD,
  PLAN_GATE_CORRECTION_REVIEW_LEAD,
} from "@makina/core/promptsCorrection.ts"
import { headCopy } from "./headCopy.ts"
import { FILE_PATH_KEY, fenced, roleScripts } from "./roleScripts.ts"
import { finishRun, openRun, type Scenario } from "./scenarios.ts"
import type { ScriptChooser } from "./scriptedModel.ts"

/** The project file the plan-tier gate requires on the combined tree. */
const REQUIRED_FILE = "NOTICE"

/** The plan checkout a correction packet names. */
const PLAN_CHECKOUT = /plan checkout: (?<checkout>\S+?)\.?\s/u

const CORRECTION_ROLE = "correction-architect"
const CORRECTION_REVIEW_ROLE = "correction-reviewer"

/** The plan-tier gate: the combined tree holds the file. No task writes it. */
const SETTINGS = `concurrency = 3

[[gates]]
name = "notice"
command = 'test -s ${REQUIRED_FILE}'
`

/** The ordinary roles, an architect that writes the file the gate requires, and a reviewer that accepts it. */
function correctionRoles(): ScriptChooser {
  const ordinary = roleScripts([])
  return (text) => {
    const checkout = PLAN_CHECKOUT.exec(text)?.[1]
    if (text.includes(PLAN_GATE_CORRECTION_LEAD) && checkout !== undefined) {
      return {
        role: CORRECTION_ROLE,
        steps: [
          {
            tool: "Write",
            input: { [FILE_PATH_KEY]: join(checkout, REQUIRED_FILE), content: "notice\n" },
            label: REQUIRED_FILE,
          },
        ],
        reply: "Added the notice the gate requires.",
      }
    }
    if (text.includes(PLAN_GATE_CORRECTION_REVIEW_LEAD)) {
      return {
        role: CORRECTION_REVIEW_ROLE,
        steps: [],
        reply: fenced({ verdict: "ACCEPT", findings: [] }),
      }
    }
    return ordinary(text)
  }
}

const planGateCorrected: Scenario = async (root) => {
  const copy = await headCopy(root)
  const open = await openRun(root, "plan-gate-correction", correctionRoles(), {
    pluginDirectories: [copy, join(copy, GUARD_PLUGIN_FOLDER)],
    configure: (repo) => writeFile(join(repo, ".makina", "factory.toml"), SETTINGS),
  })
  const { model, session } = open
  const failures = await finishRun(open)
  for (const role of [CORRECTION_ROLE, CORRECTION_REVIEW_ROLE]) {
    if (!model.starts.has(role)) {
      failures.push(`no ${role} ran`)
    }
  }
  try {
    if (readFileSync(join(session.repo, REQUIRED_FILE), "utf8") !== "notice\n") {
      failures.push(`${REQUIRED_FILE} landed with other content than the correction wrote`)
    }
  } catch {
    failures.push(`${REQUIRED_FILE} did not land`)
  }
  await rm(copy, { recursive: true, force: true })
  return failures
}

export { planGateCorrected }
