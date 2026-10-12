import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isGitRepo, gitOk, revParse } from "./git.ts"
import { authorPacket, authorRules } from "./prompts.ts"
import { draftsDir, ensureDraftsDir, listDrafts, matchDraftName } from "./drafts.ts"
import { validatePlan } from "./plan.ts"
import { promptAndExtract, spawnSession, type SessionApi } from "./sessions.ts"

export interface AuthorDeps {
  api: SessionApi
  root: string
  invokingSessionID: string
  objective: string
  /** `provider/model` for the authoring session — the config's author role. */
  model?: string
  /**
   * The invoking session's active model as a `provider/model[#variant]` id —
   * the fallback when the author role is unset in `factory.toml`. When
   * neither exists, authoring refuses rather than spawning a model-less
   * session (the host would run it on an arbitrary catalog default).
   */
  invokingModel?: string
  /** One-way status line into the invoking chat (framed by the caller). */
  note: (message: string) => void
}

/** Existing plan directory names under docs/plans/. */
export async function existingPlans(root: string): Promise<string[]> {
  const plansDir = join(root, "docs", "plans")
  try {
    return (await readdir(plansDir)).filter((entry) => /^\d{4}-/.test(entry)).sort()
  } catch {
    return []
  }
}

/** The next free four-digit plan number for a repository. */
export function nextPlanNumber(plans: string[]): string {
  const numbers = plans.map((name) => Number.parseInt(name.slice(0, 4), 10)).filter((n) => Number.isFinite(n))
  const next = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1
  return String(next).padStart(4, "0")
}

/**
 * Author a plan in a standalone child session: the whole authoring protocol
 * rides in the prompt (no agent file), and the draft is staged outside the
 * repository — session permission rules deny every repository edit and every
 * git write, so nothing is created or committed in the repository until
 * /makina-plan-approve publishes the draft. Critics run as read-only explore
 * subagents the child spawns per the protocol. Returns the author's report.
 */
export async function runPlanAuthor(deps: AuthorDeps): Promise<string> {
  const { api, root, invokingSessionID, objective, note } = deps
  if (!(await isGitRepo(root))) {
    throw new Error(
      `refused: ${root} is not a git repository — /makina-plan authors plans that /makina-plan-approve publishes and /makina-implement lands inside git; run it inside a git repository`,
    )
  }
  const model = deps.model ?? deps.invokingModel
  if (model === undefined) {
    throw new Error(
      "refused: no model for the author role — set [models] author in .makina/factory.toml (via /makina-config or the makina_config tool), " +
        "or select a model in the invoking session for the authoring session to inherit; " +
        "the authoring session is never spawned model-less, because the host would otherwise run it on an arbitrary catalog default",
    )
  }
  const published = await existingPlans(root)
  const staged = await listDrafts(root)
  const number = nextPlanNumber([...published, ...staged])
  const staging = await ensureDraftsDir(root)

  const sessionID = await spawnSession(api, {
    parentID: invokingSessionID,
    title: `[makina] author plan ${number} — ${objective.slice(0, 40)}`,
    directory: root,
    agent: "build",
    permissions: authorRules(staging),
    model,
  })
  note(
    `plan ${number}: authoring session ${sessionID} started for "${objective}" — the draft is staged in ${staging} outside the repository, and nothing is written or committed in the repository until /makina-plan-approve. ` +
      `Live progress is visible in the authoring session's tab and the server log; this chat receives the author's report when the draft is complete.`,
  )

  return promptAndExtract(
    api,
    sessionID,
    authorPacket({ root, objective, existingPlans: published, stagedDrafts: staged, nextNumber: number, draftsDir: staging }),
    { retries: 3, backoffMs: 500 },
  )
}

export interface ApproveDeps {
  root: string
  /** Draft number, name, or path; empty → the only staged draft. */
  arg: string
  log: (message: string) => void
}

/** Replace every occurrence of the old plan name in the plan's markdown files. */
async function rewritePlanName(dir: string, from: string, to: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      await rewritePlanName(path, from, to)
      continue
    }
    if (!entry.name.endsWith(".md")) continue
    const text = await readFile(path, "utf8")
    if (text.includes(from)) await writeFile(path, text.split(from).join(to))
  }
}

/**
 * Approve a staged draft: validate it fail-closed, copy it into docs/plans/
 * (renumbering when its number was taken since drafting), and commit only the
 * plan directory. This is the only step of plan authoring that writes files
 * or commits in the repository. Returns the human-readable report.
 */
export async function approvePlan(deps: ApproveDeps): Promise<string> {
  const { root, arg, log } = deps
  if (!(await isGitRepo(root))) {
    throw new Error(
      `refused: ${root} is not a git repository — /makina-plan-approve publishes drafts into docs/plans/ and commits them; run it inside a git repository`,
    )
  }
  const staging = draftsDir(root)
  const drafts = await listDrafts(root)
  if (drafts.length === 0) {
    return `nothing to approve: no staged plan drafts for this repository (${staging}) — author one with /makina-plan <objective>`
  }
  let name: string
  if (arg === "") {
    if (drafts.length > 1) {
      return `several drafts are staged — approve one by number or name:\n${drafts.map((draft) => `- ${draft}`).join("\n")}\n\nUsage: /makina-plan-approve <N | name>`
    }
    name = drafts[0]
  } else {
    const match = matchDraftName(drafts, arg, staging)
    if (!match) {
      return `no staged draft matches '${arg}'. Staged drafts:\n${drafts.map((draft) => `- ${draft}`).join("\n")}`
    }
    name = match
  }

  const draftPath = join(staging, name)
  const { plan, issues } = await validatePlan(draftPath)
  if (!plan) {
    return `refused: draft ${name} does not satisfy the authoring contract — nothing was written to the repository:\n${issues.map((issue) => `- ${issue}`).join("\n")}`
  }

  const published = await existingPlans(root)
  let publishAs = name
  if (published.some((existing) => existing.slice(0, 4) === name.slice(0, 4))) {
    publishAs = `${nextPlanNumber(published)}-${name.slice(5)}`
    log(`draft ${name}'s number is taken by a published plan — publishing as ${publishAs}`)
  }
  const rel = join("docs", "plans", publishAs)
  const dest = join(root, rel)
  await mkdir(dirname(dest), { recursive: true })
  await cp(draftPath, dest, { recursive: true })
  if (publishAs !== name) await rewritePlanName(dest, name, publishAs)
  await gitOk(root, ["add", "--", rel])
  await gitOk(root, ["commit", "-m", `chore: author plan ${publishAs}`, "--", rel])
  const oid = await revParse(root, "HEAD")
  await rm(draftPath, { recursive: true, force: true })
  log(`approved: ${name} published as ${rel} (${oid.slice(0, 10)})`)

  return [
    `approved: plan ${publishAs} published at ${rel} and committed as ${oid.slice(0, 10)}`,
    ...(publishAs !== name ? [`(renumbered from draft ${name} — the number was taken by a published plan)`] : []),
    "",
    ...plan.tasks.map((task) => `- ${task.id}: ${task.title}`),
    "",
    "Approval only publishes and commits the plan; implementation was not started.",
  ].join("\n")
}
