/** The repair command harness: a seeded repository, a published repair target and the plugin's repair command and tool. */

import { mock } from "bun:test"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { REPAIR_COMMAND_NAME } from "@makina/core/commandText.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { initTestRepository, removeFixtures } from "@makina/core/test/execution.ts"
import { required } from "@makina/core/test/required.ts"
import type { CommandInvocation } from "@opencode/plugin/promise/command"
import { setupMakina } from "../src/plugin.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"
import { modelInfo, type NativeSession, repairSessionHarness } from "./repairSessionHarness.ts"

interface Tool {
  name: string
  execute: (
    input: unknown,
    execution: { [SESSION_ID_FIELD]: string; signal: AbortSignal; progress: () => Promise<void> },
  ) => Promise<{ content: string }>
}
function repairRegistry(api: NativeSession) {
  const models = mock(() =>
    Promise.resolve({
      data: ["main", "developer", "reviewer", "architect"].map((id) => ({
        enabled: true,
        [PROVIDER_ID_KEY]: "test",
        id,
        variants: [{ id: "high" }, { id: "careful" }],
      })),
    }),
  )
  return { ...pluginRegistry<Tool>({ session: api, model: { list: models } }), models }
}

async function repairHarness(options: { git?: boolean; nested?: boolean } = {}) {
  await mkdir(fixtureScratchRoot(), { recursive: true })
  const root = await mkdtemp(join(fixtureScratchRoot(), "makina-repair-command-"))
  if (options.git !== false) {
    await seedRepairRepository(root)
    await seedRepairPlan(root)
  }
  const h = repairSessionHarness(root)
  if (options.nested) {
    await mkdir(join(root, "src"))
    h.setInfo(modelInfo(join(root, "src")))
  }
  const { context, models, commands, tools } = repairRegistry(h.native)
  const hooks = withPluginHooks(context)
  h.setProbe((sessionId) => hooks.shell(sessionId, 'printf "%s" "$TMPDIR"'))
  const dispose = await setupMakina(hooks.context)
  return {
    ...h,
    root,
    models,
    shellEnvironments: hooks.environments,
    shell: hooks.shell,
    dispose,
    close: async () => {
      await dispose()
      await removeFixtures([root])
    },
    configure: async (text: string) => {
      await mkdir(join(root, ".makina"), { recursive: true })
      await writeFile(join(root, ".makina/factory.toml"), `base_branch = "main"\n${text}`)
    },
    feedback: (sessionId = "invoking-session", signal = new AbortController().signal) =>
      required(tools.get("repair_feedback"), "tools get repair_feedback").execute(
        {},
        { [SESSION_ID_FIELD]: sessionId, signal, progress: () => Promise.resolve() },
      ),
    invoke: (text = "", delivery?: "steer" | "queue", attachments = {}) =>
      required(commands.get(REPAIR_COMMAND_NAME), "commands get REPAIR_COMMAND_NAME").execute({
        [SESSION_ID_FIELD]: "invoking-session",
        prompt: { text, ...attachments },
        delivery,
      } as CommandInvocation),
  }
}

/** A Git repository on `main` whose ignored `.makina/factory.toml` names that base branch. */
async function seedRepairRepository(root: string): Promise<void> {
  await initTestRepository(root)
  await mkdir(join(root, ".makina"))
  await writeFile(join(root, ".gitignore"), ".makina/\n")
  await writeFile(join(root, ".makina/factory.toml"), 'base_branch = "main"\n')
  await gitOk(root, ["add", "--", ".gitignore"])
  await gitOk(root, ["commit", "-qm", "chore: seed repository"])
}

/** A seeded repair repository in a fresh `scratch` directory, with the path of its factory settings. */
async function seededRepairRepository(
  scratch: () => Promise<string>,
): Promise<{ root: string; settings: string }> {
  const root = await scratch()
  await seedRepairRepository(root)
  return { root, settings: join(root, ".makina/factory.toml") }
}

async function seedRepairPlan(root: string): Promise<void> {
  const path = join(root, "docs/plans/0004-target")
  await mkdir(join(path, "tasks"), { recursive: true })
  await writeFile(
    join(path, "PLAN.md"),
    '---\ntoolchains: [bun, git]\nobjective: Repair target\nstatus: todo\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [proof], role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Scope\n',
  )
  await writeFile(join(path, "STATUS.md"), "---\nstatus: todo\n---\n")
  await writeFile(
    join(path, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone — no shared invariants.\n\n## State\n\nNone — no state.\n\n## Untrusted inputs\n\nNone — no input.\n",
  )
  await writeFile(
    join(path, "tasks/0101-proof.md"),
    "---\nid: proof\ntitle: Proof\nworkstream: '0100'\nkind: task\ndepends_on: []\ngated: false\ntouches: [src/proof.ts]\nstatus: todo\nmerged_as: ''\nchecks: [{name: focused, command: 'git diff --check'}]\n---\n# Proof\n\n**Steps:**\n1. Implement the proof.\n\n- **Done when:** `git diff --check` succeeds.\n",
  )
  await gitOk(root, ["add", "--", "docs/plans"])
  await gitOk(root, ["commit", "-qm", "test: seed published repair target"])
}

export { repairHarness, seededRepairRepository }
