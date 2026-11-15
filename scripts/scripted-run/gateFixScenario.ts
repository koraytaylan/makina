/**
 * A task gate no developer can satisfy by hand, with its approved fix: the host must apply the
 * fix itself, send no correction to a developer, and land the fixed work. The run loads this
 * checkout's committed HEAD from a throwaway export, so the proof needs no deploy.
 */

import { readFileSync } from "node:fs"
import { mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { GATE_CORRECTION_LEAD } from "../../src/prompts.ts"
import { run } from "./liveSession.ts"
import { finishRun, openRun, type Scenario } from "./scenarios.ts"

/** The closing line the gate requires of every file a task wrote under `src`. */
const FORMATTED = "// formatted"

/** The source file each task of the fixture plan delivers. */
const DELIVERED = ["src/roman.ts", "src/intervals.ts", "src/duration.ts"]

/** The files a task has written and not yet committed, as the gate and its fix list them. */
const WRITTEN = "$(git status --porcelain --untracked-files=all -- src | cut -c4-)"

/** The gate: every file the task wrote ends with the line. The fix appends it where it is missing. */
const SETTINGS = `concurrency = 3

[[gates]]
name = "style"
scope = "task"
command = 'for f in ${WRITTEN}; do [ "$(tail -n 1 "$f")" = "${FORMATTED}" ] || exit 1; done'
fix = 'for f in ${WRITTEN}; do [ "$(tail -n 1 "$f")" = "${FORMATTED}" ] || echo "${FORMATTED}" >> "$f"; done'
`

/** This checkout's committed HEAD as a plugin folder, with the checkout's dependencies linked. */
async function headCopy(root: string): Promise<string> {
  const checkout = fileURLToPath(new URL("../..", import.meta.url))
  const copy = join(root, "tmp", "head-plugin")
  await rm(copy, { recursive: true, force: true })
  await mkdir(copy, { recursive: true })
  run(["sh", "-c", `git archive HEAD | tar -x -C '${copy}'`], checkout)
  await symlink(join(checkout, "node_modules"), join(copy, "node_modules"), "dir")
  return copy
}

const gateFixApplied: Scenario = async (root) => {
  const copy = await headCopy(root)
  const open = await openRun(root, "gate-fix", [], {
    pluginDirectories: [copy, join(copy, "claude-guard")],
    configure: (repo) => writeFile(join(repo, ".makina", "factory.toml"), SETTINGS),
  })
  const { model, session } = open
  const failures = await finishRun(open)
  for (const file of DELIVERED) {
    const text = readFileSync(join(session.repo, file), "utf8")
    if (!text.endsWith(`${FORMATTED}\n`)) {
      failures.push(`${file} landed without the line the gate's fix appends`)
    }
  }
  const corrected = model.lastTexts.filter(({ text }) => text.includes(GATE_CORRECTION_LEAD))
  if (corrected.length > 0) {
    failures.push(`${corrected.length} gate correction(s) reached a role: ${corrected[0]?.role}`)
  }
  await rm(copy, { recursive: true, force: true })
  return failures
}

export { gateFixApplied }
