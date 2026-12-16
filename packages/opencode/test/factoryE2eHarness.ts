import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { INVOKING_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { runFactory } from "@makina/core/factory.ts"
import type { FactoryDeps } from "@makina/core/factoryTypes.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import type { HostLoad } from "@makina/core/hostLoad.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { initTestRepository, sh } from "@makina/core/test/execution.ts"
import type { FactoryConfig, Plan, ToolCalling } from "@makina/core/types.ts"
import { FakeApi } from "./factoryE2eFakeApi.ts"
import type { Script } from "./factoryE2eFakeSession.ts"
import {
  PACKET_PROOF_LINE,
  PLAN_ARCHITECTURE,
  roots,
  TASK_0101,
  TASK_0102,
  TASK_0102_INDEPENDENT,
  VERIFY_MATHMOD,
  VERIFY_MATHOPS,
} from "./factoryE2eFixtures.ts"
import { neutralView } from "./neutralSession.ts"

/** The machine the runs see: idle, so the task concurrency follows the settings, not the host's load. */
const IDLE_MACHINE: HostLoad = {
  load1: 0.1,
  load5: 0.1,
  cpuCount: 8,
  memoryAvailable: 0.9,
  swapUsed: 0,
}

/** The architecture row of the invariant only the second task proves. */
const SECOND_TASK_INVARIANT = /\| INV-2 [^\n]*\n/u

/**
 * The task ids the fixture plan's execution check names and its architecture: the first task alone, or with the
 * second task and the invariant it proves, and with a fan-out's third task.
 */
function plannedTasks(options: { fanout?: boolean; single?: boolean }): {
  ids: string[]
  architecture: string
} {
  if (options.single) {
    return {
      ids: ["add-math-functions"],
      architecture: PLAN_ARCHITECTURE.replace(SECOND_TASK_INVARIANT, ""),
    }
  }
  const ids = ["add-math-functions", "add-negate-function"]
  if (options.fanout) {
    ids.push("other")
  }
  return { ids, architecture: PLAN_ARCHITECTURE }
}

/** The third task of a fan-out repository, a copy of the second with its own verifier. */
export async function writeFanoutTask(root: string, planDir: string): Promise<void> {
  await writeFile(
    join(planDir, "tasks", "0103-other.md"),
    TASK_0102.replaceAll("add-negate-function", "other").replaceAll("mathops", "other"),
  )
  await writeFile(
    join(root, "checks/verify-other.ts"),
    VERIFY_MATHOPS.replaceAll("mathops", "other"),
  )
}

export async function buildRepo(
  name: string,
  gateCommand: string,
  options: {
    independent?: boolean
    fanout?: boolean
    packetProofs?: boolean
    /** Plan only the first task, for a scenario that never reaches a second one. */
    single?: boolean
  } = {},
): Promise<string> {
  const root = join(fixtureScratchRoot(), `makina-e2e-${name}-${crypto.randomUUID()}`)
  roots.push(root)
  const planDir = join(root, "docs", "plans", "0001-add-math-module")
  await mkdir(join(planDir, "tasks"), { recursive: true })
  await mkdir(join(root, ".makina"), { recursive: true })
  await mkdir(join(root, "checks"), { recursive: true })
  await writeFile(
    join(root, "README.md"),
    "# mathmod\n\n## Quality gates\n\n- `bun run checks/verify-mathmod.ts` must pass (exit 0).\n",
  )
  // The shared lockfile is the one file parallel tasks may both change, so conflicts stay reachable.
  await writeFile(join(root, "bun.lock"), "lock base\n")
  await writeFile(
    join(root, ".makina", "factory.toml"),
    `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "${(gateCommand === "true" && "git diff --check") || gateCommand}"\n`,
  )
  await writeFile(join(root, "checks", "verify-mathmod.ts"), VERIFY_MATHMOD)
  await writeFile(join(root, "checks", "verify-mathops.ts"), VERIFY_MATHOPS)
  const { ids, architecture } = plannedTasks(options)
  await writeFile(
    join(root, "docs", "plans", "STATUS.md"),
    `# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/${Math.min(ids.length, 2)} | outcome | [status](0001-add-math-module/STATUS.md) |\n`,
  )
  await writeFile(
    join(planDir, "PLAN.md"),
    `---\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: ${JSON.stringify(ids)}, role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n# Add a math module\n`,
  )
  await writeFile(join(planDir, "ARCHITECTURE.md"), architecture)
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Plan 0001 — status\n")
  const proofs = (packet: string) => {
    if (options.packetProofs === false) {
      return packet.replace(PACKET_PROOF_LINE, "")
    }
    return packet
  }
  await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), proofs(TASK_0101))
  if (!options.single) {
    await writeFile(
      join(planDir, "tasks", "0102-add-negate-function.md"),
      proofs((options.independent && TASK_0102_INDEPENDENT) || TASK_0102),
    )
  }
  if (options.fanout) {
    await writeFanoutTask(root, planDir)
  }
  await initTestRepository(root)
  await commitAll(root, "chore: test repo with mathmod plan")
  return root
}

export interface Harness {
  root: string
  api: FakeApi
  config: FactoryConfig
  /** The loaded plan the run executes; tests derive host catalogs from it. */
  plan: Plan
  logs: string[]
  run: (unattended?: boolean) => Promise<string>
}

export async function harness(
  name: string,
  gateCommand: string,
  script: Script,
  options: {
    configText?: string
    /**
     * Plan a second task that depends on the first. A scenario plans only the first task unless it reaches a
     * second one, since each planned task adds every stage's Git work to the run.
     */
    secondTask?: boolean
    independent?: boolean
    fanout?: boolean
    packetProofs?: boolean
    modelExists?: FactoryDeps["modelExists"]
    signal?: AbortSignal
    onTaskStage?: FactoryDeps["onTaskStage"]
    /** How the run's host calls the core tools; Code Mode unless a host says otherwise. */
    toolCalling?: ToolCalling
    /** Adjust the loaded plan in memory before the run sees it. */
    editPlan?: (plan: Plan) => void
    /** Change the built repository before its plan is loaded; what it changes is committed. */
    prepare?: (root: string) => Promise<void>
  } = {},
): Promise<Harness> {
  const root = await buildRepo(name, gateCommand, {
    independent: options.independent,
    fanout: options.fanout,
    packetProofs: options.packetProofs,
    single: !(options.secondTask || options.independent || options.fanout),
  })
  if (options.configText !== undefined) {
    await writeFile(join(root, ".makina", "factory.toml"), options.configText)
    await sh(root, "git add .makina/factory.toml && git commit -qm 'chore: configure test factory'")
  }
  if (options.prepare !== undefined) {
    await options.prepare(root)
    await commitAll(root, "chore: prepare the test repository")
  }
  const api = new FakeApi(script)
  const logs: string[] = []
  const config: FactoryConfig = parseFactoryConfig(
    await Bun.file(join(root, ".makina", "factory.toml")).text(),
  )
  // A role session's retry delays are real sleeps; the count of retries is what a run proves.
  config.agentRetryBackoffMs = 1
  const plan = await loadPlan(join(root, "docs", "plans", "0001-add-math-module"))
  plan.relPath = join("docs", "plans", "0001-add-math-module")
  options.editPlan?.(plan)
  return {
    root,
    api,
    config,
    plan,
    logs,
    run: (unattended?: boolean) =>
      runFactory({
        unattended,
        api: neutralView(api),
        root,
        plan,
        config,
        [INVOKING_SESSION_ID_KEY]: "fake-parent",
        toolCalling: options.toolCalling ?? "code-mode",
        log: (text) => logs.push(text),
        modelExists: options.modelExists,
        loadSample: () => IDLE_MACHINE,
        signal: options.signal,
        onTaskStage: options.onTaskStage,
      }),
  }
}
