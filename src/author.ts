import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { isGitRepo, gitOk, revParse } from "./git.ts"
import { authorPacket, authorRules } from "./prompts.ts"
import { draftsDir, ensureDraftsDir, listDrafts } from "./drafts.ts"
import { validatePlan } from "./plan.ts"
import { promptAndExtract, spawnSession, type SessionApi } from "./sessions.ts"

export interface AuthorDeps {
  api: SessionApi
  permission: { rules(input: { sessionID: string; permissions: Array<{ action: string; resource: string; effect: string }> }): Promise<unknown> }
  root: string
  invokingSessionID: string
  objective: string
  /** `provider/model` for the authoring session; unset → inherit the default. */
  model?: string
  /** User-visible progress: a synthetic note in the invoking chat plus the server log. */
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
  const { api, permission, root, invokingSessionID, objective, note } = deps
  if (!(await isGitRepo(root))) {
    throw new Error(
      `refused: ${root} is not a git repository — /makina-plan authors plans that /makina-plan-approve publishes and /makina-implement lands inside git; run it inside a git repository`,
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
    model: deps.model,
  })
  note(
    `plan ${number}: authoring session ${sessionID} spawned — "${objective}" (four passes, an independent critic each; the draft is staged in ${staging}, outside the repository — nothing is written or committed in the repository until /makina-plan-approve) — the report arrives here when the draft is complete`,
  )

  const report = await promptAndExtract(
    api,
    sessionID,
    authorPacket({ root, objective, existingPlans: published, stagedDrafts: staged, nextNumber: number, draftsDir: staging }),
    { retries: 3, backoffMs: 500 },
  )
  return report
}

export interface ApproveDeps {
  root: string
  /** Draft number, name, or path; empty → the only staged draft. */
  arg: string
  log: (message: string) => void
}

/** Match an approval argument (number, name, or path) to a staged draft name. */
function matchDraft(drafts: string[], arg: string, staging: string): string | undefined {
  if (drafts.includes(arg)) return arg
  // A path argument pointing inside the staging area.
  for (const base of [resolve(staging, arg), resolve(arg)]) {
    if (dirname(base) === staging && drafts.includes(basename(base))) return basename(base)
  }
  if (/^\d+$/.test(arg)) {
    const padded = arg.padStart(4, "0")
    return drafts.find((name) => name.startsWith(`${arg}-`) || name.startsWith(`${padded}-`))
  }
  return undefined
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
    const match = matchDraft(drafts, arg, staging)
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
    `Run it with /makina-implement ${publishAs.slice(0, 4)}.`,
  ].join("\n")
}
