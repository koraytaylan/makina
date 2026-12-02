import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { fixtureScratchRoot } from "@makina/core/execution.ts"
import { INVOKING_SESSION_ID_KEY } from "@makina/core/externalKeys.ts"
import { runFactory } from "@makina/core/factory.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { noop } from "@makina/core/noop.ts"
import { loadPlan } from "@makina/core/plan.ts"
import { initTestRepository } from "@makina/core/test/execution.ts"
import type { FactoryConfig } from "@makina/core/types.ts"
import { FakeApi } from "./factoryE2eFakeApi.ts"
import {
  PACKET_PROOF_LINE,
  PLAN_ARCHITECTURE,
  roots,
  TASK_0101,
  TASK_0102_INDEPENDENT,
  VERIFY_MATHMOD,
  VERIFY_MATHOPS,
} from "./factoryE2eFixtures.ts"
import type { Harness } from "./factoryE2eHarness.ts"
import { ACCEPT, DEVELOP } from "./factoryE2eScripts.ts"
import { neutralView } from "./neutralSession.ts"

/**
 * A plan whose PLAN.md declares a sibling dependency: the factory may not
 * start until that dependency is completed in both its own STATUS.md and the
 * roll-up board.
 */
export async function dependencyHarness(
  name: string,
  dependency: string | undefined,
): Promise<Harness> {
  const root = join(fixtureScratchRoot(), `makina-dep-${name}-${crypto.randomUUID()}`)
  roots.push(root)
  const planDir = join(root, "docs", "plans", "0001-add-math-module")
  await writeDependencyFixture(root, planDir, dependency)
  const api = new FakeApi({ develop: DEVELOP, review: ACCEPT })
  const config: FactoryConfig = parseFactoryConfig(
    await Bun.file(join(root, ".makina", "factory.toml")).text(),
  )
  const plan = await loadPlan(planDir)
  plan.relPath = join("docs", "plans", "0001-add-math-module")
  return {
    root,
    api,
    config,
    plan,
    logs: [],
    run: () =>
      runFactory({
        api: neutralView(api),
        root,
        plan,
        config,
        [INVOKING_SESSION_ID_KEY]: "fake-parent",
        toolCalling: "code-mode",
        log: noop,
      }),
  }
}

export async function writeDependencyFixture(
  root: string,
  planDir: string,
  dependency: string | undefined,
): Promise<void> {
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
    `base_branch = "main"\nconcurrency = 1\n\n[[gates]]\nname = "unit"\nscope = "task"\ncommand = "bun run checks/verify-mathmod.ts"\n`,
  )
  await writeFile(join(root, "checks", "verify-mathmod.ts"), VERIFY_MATHMOD)
  await writeFile(join(root, "checks", "verify-mathops.ts"), VERIFY_MATHOPS)
  let baseRow: "" | "| 0002 | Base | ✅ Complete | 1/1 | ok | [status](0002-base/STATUS.md) |\n"
  if (dependency === "0002-base") {
    baseRow = "| 0002 | Base | ✅ Complete | 1/1 | ok | [status](0002-base/STATUS.md) |\n"
  } else {
    baseRow = ""
  }
  await writeFile(
    join(root, "docs", "plans", "STATUS.md"),
    `# Plans — roll-up board\n\n| Plan | Title | Status | Tasks | Outcome | Status doc |\n|---|---|---|---|---|---|\n| 0001 | Add math | 📋 Planned | 0/2 | outcome | [status](0001-add-math-module/STATUS.md) |\n${baseRow}`,
  )
  let choice11: string
  if (dependency === undefined) {
    choice11 = "[]"
  } else {
    choice11 = `[${dependency}]`
  }
  const frontmatter = `---\ntoolchains: [bun, git]\nobjective: add a math module\ndepends_on: ${choice11}\nstatus: todo\nchecks: [{name: integration-whitespace, command: "git diff --check"}]\nexecution_checks: [{name: execution, tasks: [add-math-functions, add-negate-function], role: developer, operations: [edit], command: "git diff --check"}, {name: integration-execution, tasks: ["$integration"], role: architect, command: "git diff --check"}]\n---\n`
  await writeFile(join(planDir, "PLAN.md"), `${frontmatter}# Add a math module\n`)
  await writeFile(join(planDir, "ARCHITECTURE.md"), PLAN_ARCHITECTURE)
  await writeFile(join(planDir, "STATUS.md"), "---\nstatus: todo\n---\n# Plan 0001 — status\n")
  await writeFile(join(planDir, "tasks", "0101-add-math-functions.md"), TASK_0101)
  // The plan declares toolchains, so the command the packet's Done when names is one of its checks.
  await writeFile(
    join(planDir, "tasks", "0102-add-negate-function.md"),
    TASK_0102_INDEPENDENT.replace(
      PACKET_PROOF_LINE,
      'checks: [{name: whitespace, command: "git diff --check"}, {name: negate, command: "bun run checks/verify-mathops.ts"}]\n',
    ),
  )
  if (dependency === "0002-base") {
    const base = join(root, "docs", "plans", "0002-base")
    await mkdir(join(base, "tasks"), { recursive: true })
    await writeFile(join(base, "STATUS.md"), "---\nstatus: completed\n---\n# Plan 0002 — base\n")
  }
  await initTestRepository(root)
  await commitAll(root, "chore: test repo with a dependent plan")
}
