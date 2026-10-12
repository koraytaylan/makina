import { dirname, join, relative } from "node:path"
import { access } from "node:fs/promises"
import type { Finding, Plan, Task } from "./types.ts"

export interface InstructionFiles {
  /** AGENTS.md / CONTRIBUTING.md paths to obey, absolute. */
  agreements: string[]
  /** README.md files on the ancestor path — named, not inlined. */
  readmes: string[]
}

const exists = (path: string) => access(path).then(() => true, () => false)

/**
 * Collect the instruction files on the ancestor path of the given repository
 * files, per the factory contract: AGENTS.md / CONTRIBUTING.md are read by the
 * workers; README.md files are named only.
 */
export async function collectInstructionFiles(root: string, paths: string[]): Promise<InstructionFiles> {
  const agreements = new Set<string>()
  const readmes = new Set<string>()
  const dirs = new Set<string>([root])
  for (const path of paths) {
    let dir = join(root, dirname(path))
    while (true) {
      dirs.add(dir)
      if (dir === root) break
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  for (const dir of dirs) {
    for (const name of ["AGENTS.md", "CONTRIBUTING.md"]) {
      const path = join(dir, name)
      if (await exists(path)) agreements.add(path)
    }
    const readme = join(dir, "README.md")
    if (dir !== root && (await exists(readme))) readmes.add(readme)
  }
  return { agreements: [...agreements].sort(), readmes: [...readmes].sort() }
}

export function instructionBlock(files: InstructionFiles, root: string): string {
  const show = (path: string) => relative(root, path) || path
  const lines: string[] = []
  if (files.agreements.length > 0) {
    lines.push(`Read and obey these instruction files (absolute paths):`)
    for (const path of files.agreements) lines.push(`- ${path}`)
  }
  if (files.readmes.length > 0) {
    lines.push(`These README.md files exist on the path (named for reference, do not read unless needed): ${files.readmes.map(show).join(", ")}`)
  }
  return lines.join("\n")
}

export interface PacketInput {
  plan: Plan
  task: Task
  worktree: string
  root: string
  gates: { name: string; command: string }[]
  instructions: InstructionFiles
  briefing?: string
}

export function developPacket(input: PacketInput): string {
  return `You are the factory developer for exactly one task of plan ${input.plan.slug}. Work in this repository checkout: ${input.worktree}

${instructionBlock(input.instructions, input.root)}

# Task ${input.task.file} — ${input.task.title}

${input.task.body.trim()}

# Rules
- The \`touches\` list is a hint, not a limit; stay within the task's intent.
- Make the Done when pass. Run it yourself before reporting.
- Do NOT run any git command that writes (add, commit, stash, branch, checkout, merge, rebase, reset, worktree) — they are denied; the host commits.
- Reply with: files changed, what you did, and the Done when command with its actual output.${input.briefing ? `\n\n# Prior attempt feedback\n${input.briefing}` : ""}`
}

export function reviewPacket(input: {
  task: Task
  diff: string
  instructions: InstructionFiles
  root: string
  briefing?: string
}): string {
  return `You are the factory reviewer for one task packet. Judge, do not build: you cannot modify the working tree (edit is denied). You may read anything and run commands.

${instructionBlock(input.instructions, input.root)}

# Task ${input.task.file} — ${input.task.title}
Done when (run it verbatim): ${input.task.doneWhen}

# Diff under review
\`\`\`diff
${input.diff}
\`\`\`

Verify: the change is what the packet asked, instruction conventions hold, no collateral edits, and the Done when passes when run verbatim. A failing Done when is a REJECT. No stylistic findings.

Reply with ONLY a fenced json block, no other text:
\`\`\`json
{"verdict": "ACCEPT" | "REJECT", "findings": [{"title": "...", "severity": "blocker|major|minor", "file": "path:line", "note": "evidence", "fix": "what would close it"}]}
\`\`\`${input.briefing ? `\n\n# Prior review feedback to consider\n${input.briefing}` : ""}`
}

export function verdictRetryPacket(): string {
  return `Your reply was not a valid verdict object. Reply with ONLY the fenced json block in the shape {"verdict": "ACCEPT" | "REJECT", "findings": [...]}. No prose before or after.`
}

export function developFeedbackPacket(feedback: string): string {
  return `The prior attempt did not pass. Fix it and report again.

${feedback}

Run the Done when again yourself and include its output.`
}

export function resolveConflictPacket(files: string[]): string {
  return `Landing this task onto the plan branch conflicted in these files:
${files.map((f) => `- ${f}`).join("\n")}

Resolve the conflict markers by editing the files to the correct merged content. Do NOT run git commands; the host completes the merge once the files are resolved. Reply with the files you resolved.`
}

export function integrationPacket(input: {
  plan: Plan
  root: string
  worktree: string
  base: string
  head: string
  instructions: InstructionFiles
  gatesOutput: string
}): string {
  const doneWhens = input.plan.tasks
    .map((task) => `- ${task.file} (${task.id}): ${task.doneWhen}`)
    .join("\n")
  return `You are the integration reviewer for plan ${input.plan.slug}. Judge, do not build: you cannot modify the working tree. Work in this checkout: ${input.worktree}

${instructionBlock(input.instructions, input.root)}

# Plan documents (read them)
- ${join(input.worktree, input.plan.relPath, "SCOPE.md")}
- ${join(input.worktree, input.plan.relPath, "ARCHITECTURE.md")}

# Every task's Done when (run each verbatim when it names a command)
${doneWhens}

# Range under review
base..head = ${input.base}..${input.head}
Review with: git -C ${input.worktree} diff ${input.base}..${input.head} (and search the codebase, not only the diff). Tool lockfile hunks are omitted from diffs.

# Gate results on the plan branch
${input.gatesOutput}

Check: every invariant at every construction and consumer site, state scope and teardown, fail-closed absent cases, untrusted-input bounds, shared-parser compatibility, and that every Done when passes verbatim.

Reply with ONLY a fenced json block:
\`\`\`json
{"verdict": "ACCEPT" | "REJECT", "findings": [{"title": "...", "severity": "blocker|major|minor", "file": "path:line", "note": "evidence", "fix": "what would close it"}]}
\`\`\``
}

export function integrationFixPacket(findings: Finding[], round: number): string {
  const list = findings
    .map((f) => `- [${f.severity ?? "major"}] ${f.title}${f.file ? ` (${f.file})` : ""}${f.fix ? ` — fix: ${f.fix}` : ""}${f.note ? ` — note: ${f.note}` : ""}`)
    .join("\n")
  return `Integration review round ${round} rejected the plan branch with these findings. Fix each one, then report the files changed and re-run the relevant gates yourself:

${list}

Do NOT run git commands that write; the host commits.`
}

export function reviewerFixPacket(findings: Finding[]): string {
  const list = findings
    .map((f) => `- [${f.severity ?? "major"}] ${f.title}${f.file ? ` (${f.file})` : ""}${f.fix ? ` — fix: ${f.fix}` : ""}${f.note ? ` — note: ${f.note}` : ""}`)
    .join("\n")
  return `The review retry cap is exhausted. You have one edit pass: apply these fixes yourself now (the host has granted edit for this pass only), then report the files changed and the Done when command with its output:

${list}`
}