import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { registeredTask } from "@makina/core/checkpoint.ts"
import { planDirPath } from "@makina/core/planPaths.ts"

/** Length of a SHA-1 object id; a run fixture needs one but never reads the commit it names. */
const OID_LENGTH = 40

/** How long each fixture run has been going. */
export const RUN_SPAN_MS = 90_000

/** Publishes a plan with one task and starts its run: an integrating checkpoint held by a live run lock. */
export async function startIntegratingRun(root: string, slug: string): Promise<void> {
  const planDir = planDirPath(root, slug)
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await writeFile(join(planDir, "STATUS.md"), `# Plan 0001 — ${slug}\n`)
  await writeFile(
    join(planDir, "tasks", "0101-widget.md"),
    "---\nid: widget\ntitle: Build widget\nstatus: done\n---\n",
  )
  const runDir = join(root, ".makina", "factory", slug)
  await mkdir(runDir, { recursive: true })
  const now = Date.now()
  await writeFile(
    join(runDir, "state.json"),
    JSON.stringify({
      slug,
      planDir: `docs/plans/${slug}`,
      baseBranch: "develop",
      base: "c".repeat(OID_LENGTH),
      planBranch: `plan/${slug}`,
      integrationWorktree: join(root, "wt"),
      startedAt: now - RUN_SPAN_MS,
      updatedAt: now,
      phase: "integrating",
      tasks: { widget: { ...registeredTask(), stage: "done" } },
    }),
  )
  await writeFile(join(runDir, "run.lock"), "active\n")
}
