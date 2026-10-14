import { cp, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { ensureDraftsDir, listDrafts, matchDraftName } from "./drafts.ts"
import { gitOk, isGitRepo, revParse } from "./git.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { validatePlan } from "./plan.ts"
import { authorPacket } from "./prompts.ts"
import {
  admitSessionPrompt,
  finishRoleSession,
  type SessionApi,
  selectedSessionModel,
  spawnSession,
  taskRoleApi,
} from "./sessions.ts"

const PLAN_NUMBER_WIDTH = 4
const PLAN_NUMBER_PREFIX_LENGTH = 4
const PLAN_NAME_SEPARATOR_LENGTH = 5
const DECIMAL_RADIX = 10

function authorPermissions(): Array<{ action: string; resource: string; effect: string }> {
  return [
    { action: "edit", resource: "*", effect: "allow" },
    { action: "makina_implement", resource: "*", effect: "deny" },
    ...[
      "add",
      "commit",
      "stash",
      "push",
      "rebase",
      "reset",
      "checkout",
      "switch",
      "merge",
      "branch",
      "worktree",
      "cherry-pick",
      "revert",
    ].map((command) => ({ action: "shell", resource: `git ${command}*`, effect: "deny" })),
  ]
}

/** Host capabilities and objective for starting an orchestrated plan draft. */
export interface AuthorDeps {
  api: SessionApi
  root: string
  invokingSessionID: string
  objective: string
  /** Delivery for the authoring handoff prompt — the command's own delivery. */
  delivery?: "steer" | "queue"
  log: (message: string) => void
}

/** Existing plan directory names under docs/plans/. */
export async function existingPlans(root: string): Promise<string[]> {
  const plansDir = join(root, "docs", "plans")
  try {
    return (await readdir(plansDir)).filter((entry) => planDirectoryPattern.test(entry)).sort()
  } catch {
    return []
  }
}

/** The next free four-digit plan number for a repository. */
export function nextPlanNumber(plans: string[]): string {
  const numbers = plans
    .map((name) => Number.parseInt(name.slice(0, PLAN_NUMBER_PREFIX_LENGTH), DECIMAL_RADIX))
    .filter((n) => Number.isFinite(n))
  const next = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1
  return String(next).padStart(PLAN_NUMBER_WIDTH, "0")
}

/**
 * Start a visible plan orchestrator child. It screens the request with a
 * reviewer before commissioning an architect to create the external draft;
 * approval remains a separate, fail-closed publish operation.
 */
export async function startPlanAuthor(deps: AuthorDeps): Promise<void> {
  const { root, invokingSessionID, objective, log } = deps
  // This command has no active parent model turn to drain informational inbox entries.
  const api = taskRoleApi(deps.api, invokingSessionID)
  if (!(await isGitRepo(root))) {
    throw new Error(
      `refused: ${root} is not a git repository — /makina-plan authors plans that /makina-plan-approve publishes and /makina-implement lands inside git; run it inside a git repository`,
    )
  }
  const published = await existingPlans(root)
  const staged = await listDrafts(root)
  const number = nextPlanNumber([...published, ...staged])
  const staging = await ensureDraftsDir(root)
  const model = await selectedSessionModel(api, invokingSessionID)
  const orchestratorId = await spawnSession(api, {
    parentID: invokingSessionID,
    title: `makina plan ${number}: preflight`,
    directory: root,
    agent: "build",
    model,
    permissions: authorPermissions(),
  })
  const authoring = authorPacket({
    root,
    objective,
    existingPlans: published,
    stagedDrafts: staged,
    nextNumber: number,
    draftsDir: staging,
  })
  try {
    await admitSessionPrompt(api, {
      sessionID: orchestratorId,
      text: `You are the host-managed Makina plan orchestrator for ${root}. The user asked: ${objective}

Do a short preflight before any plan authoring: inspect repository guidance and the relevant existing code/plans; ask a fresh read-only reviewer subagent whether this is feasible, already implemented or planned, sufficiently specified, and substantial enough to merit a plan rather than a small direct change. The reviewer must return exactly ACCEPT or REJECT first, then concise evidence and any conditions. If rejected, do not create a draft; report the reason to the user and stop. If accepted, spawn an architect subagent, give it the objective, repository and plan inventory, and all reviewer findings, and have it author the staged draft described below. The architect must perform the authoring and validation loop, fixing issues until the draft is publishable and independently reviewed. The orchestrator checks the final result, then reports it for user review; never approve, publish, implement, or commit.

${authoring}`,
      delivery: deps.delivery ?? "steer",
    })
  } catch (error) {
    await finishRoleSession(api, invokingSessionID, orchestratorId)
    throw error
  }
  log(
    `plan ${number}: orchestrator ${orchestratorId} admitted — preflight review precedes architecture and draft authoring; staging is outside the repository (${staging})`,
  )
}

/** Repository and draft selection for the explicit publish-and-commit approval step. */
export interface ApproveDeps {
  root: string
  /** Draft number, name, or path; empty → the only staged draft. */
  arg: string
  log: (message: string) => void
}

/** Replace every occurrence of the old plan name in the plan's markdown files. */
async function rewritePlanName(dir: string, from: string, to: string): Promise<void> {
  await Promise.all(
    (await readdir(dir, { withFileTypes: true })).map(async (entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        await rewritePlanName(path, from, to)
        return
      }
      if (!entry.name.endsWith(".md")) {
        return
      }
      const text = await readFile(path, "utf8")
      if (text.includes(from)) {
        await writeFile(path, text.split(from).join(to))
      }
    }),
  )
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
  const staging = await ensureDraftsDir(root)
  const drafts = await listDrafts(root)
  const selection = selectDraft(drafts, arg, staging)
  if (typeof selection !== "string") {
    return selection.message
  }
  const name = selection

  const draftPath = join(staging, name)
  const { plan, issues } = await validatePlan(draftPath)
  if (!plan) {
    return `refused: draft ${name} does not satisfy the authoring contract — nothing was written to the repository:\n${issues.map((issue) => `- ${issue}`).join("\n")}`
  }

  const publishAs = await publicationName(root, name, log)
  const rel = join("docs", "plans", publishAs)
  const dest = join(root, rel)
  await copyDraft(root, draftPath, dest)
  const copiedIssue = await copiedDraftIssue(dest, publishAs)
  if (copiedIssue) return copiedIssue
  if (publishAs !== name) {
    await rewritePlanName(dest, name, publishAs)
    const rewrittenIssue = await copiedDraftIssue(dest, publishAs)
    if (rewrittenIssue) return rewrittenIssue
  }
  await gitOk(root, ["add", "--", rel])
  await gitOk(root, ["commit", "-m", `chore: author plan ${publishAs}`, "--", rel])
  const oid = await revParse(root, "HEAD")
  await rm(draftPath, { recursive: true, force: true })
  log(`approved: ${name} published as ${rel} (${oid.slice(0, 10)})`)

  return [
    `approved: plan ${publishAs} published at ${rel} and committed as ${oid.slice(0, 10)}`,
    ...(publishAs === name
      ? []
      : [`(renumbered from draft ${name} — the number was taken by a published plan)`]),
    "",
    ...plan.tasks.map((task) => `- ${task.id}: ${task.title}`),
    "",
    "Approval only publishes and commits the plan; implementation was not started.",
  ].join("\n")
}

/** Remove a copied draft that fails validation so it cannot be committed as approved. */
async function copiedDraftIssue(dest: string, name: string): Promise<string | undefined> {
  const { plan, issues } = await validatePlan(dest)
  if (plan) return undefined
  await rm(dest, { recursive: true, force: true })
  return `refused: copied draft ${name} failed validation — nothing was committed: ${issues.join("; ")}`
}

/** Refuse an escaping parent path or an existing destination before copying a staged draft. */
async function copyDraft(root: string, draftPath: string, dest: string): Promise<void> {
  await mkdir(dirname(dest), { recursive: true })
  const parent = await realpath(dirname(dest))
  const parentRel = relative(await realpath(root), parent)
  if (parentRel === ".." || parentRel.startsWith("../")) {
    throw new Error("refused: docs/plans resolves outside the repository")
  }
  // Exclusive creation prevents a concurrent approval from overwriting this plan.
  await mkdir(dest)
  await Promise.all(
    (await readdir(draftPath)).map((entry) =>
      cp(join(draftPath, entry), join(dest, entry), {
        recursive: true,
        force: false,
        errorOnExist: true,
      }),
    ),
  )
}

function selectDraft(drafts: string[], arg: string, staging: string): string | { message: string } {
  if (drafts.length === 0) {
    return {
      message: `nothing to approve: no staged plan drafts for this repository (${staging}) — author one with /makina-plan <objective>`,
    }
  }
  if (arg === "") {
    if (drafts.length > 1) {
      return {
        message: `several drafts are staged — approve one by number or name:\n${drafts.map((draft) => `- ${draft}`).join("\n")}\n\nUsage: /makina-plan-approve <N | name>`,
      }
    }
    return drafts[0]
  }
  const match = matchDraftName(drafts, arg, staging)
  return (
    match ?? {
      message: `no staged draft matches '${arg}'. Staged drafts:\n${drafts.map((draft) => `- ${draft}`).join("\n")}`,
    }
  )
}

async function publicationName(
  root: string,
  name: string,
  log: (message: string) => void,
): Promise<string> {
  const published = await existingPlans(root)
  const numberIsTaken = published.some(
    (existing) =>
      existing.slice(0, PLAN_NUMBER_PREFIX_LENGTH) === name.slice(0, PLAN_NUMBER_PREFIX_LENGTH),
  )
  if (!numberIsTaken) {
    return name
  }
  const publishAs = `${nextPlanNumber(published)}-${name.slice(PLAN_NAME_SEPARATOR_LENGTH)}`
  log(`draft ${name}'s number is taken by a published plan — publishing as ${publishAs}`)
  return publishAs
}
