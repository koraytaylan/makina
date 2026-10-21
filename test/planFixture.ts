import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { gitOk } from "../src/git.ts"

/** ARCHITECTURE.md of the one-task integer-addition plan the planning tests author. */
export const MATH_ARCHITECTURE =
  "# Architecture\n\n## Invariants\n\n| id | invariant | guards | enforced at |\n|---|---|---|---|\n| INV-1 | Addition is exact | `export function add(` | checks/math.ts |\n\n## Feasibility\n\n| task | constraints and sources | compatibility witness | preflight check |\n|---|---|---|---|\n| addition | Integer addition with no shared state | Existing TypeScript arithmetic supports a plus b | baseline |\n\n## State\n\nNone — pure functions.\n\n## Untrusted inputs\n\nNone — integer inputs only.\n"

/** The `addition` task packet of that plan, proved by the fixture's `checks/math.ts`. */
export const MATH_TASK_PACKET =
  "---\nid: addition\ntitle: Add integer addition\nworkstream: '0001'\nkind: task\ndepends_on: []\ngated: false\ntouches:\n  - src/math.ts\nstatus: todo\nmerged_as: ''\nchecks: [{name: addition, command: 'bun run checks/math.ts'}]\n---\n# Addition\n\n**Steps:**\n1. Create `src/math.ts` exporting `add(a, b)`.\n\n- **Done when:** `bun run checks/math.ts` exits 0 proving `add(2, 3) === 5`. [INV-1]\n"

/**
 * Commit, on `main` in the empty directory `root`, a README, the `checks/math.ts`
 * addition probe that fails until `src/math.ts` exists, and `factoryToml` as
 * `.makina/factory.toml`. Callers own the directory's creation and cleanup.
 */
export async function mathRepository(root: string, factoryToml: string): Promise<void> {
  await mkdir(join(root, ".makina"))
  await mkdir(join(root, "checks"))
  await writeFile(join(root, "README.md"), "# Fixture\n")
  await writeFile(
    join(root, "checks/math.ts"),
    'import { add } from "../src/math.ts"; if (add(2, 3) !== 5) throw new Error("addition is incorrect");\n',
  )
  await writeFile(join(root, ".makina", "factory.toml"), factoryToml)
  await gitOk(root, ["init", "-q", "-b", "main"])
  await gitOk(root, ["config", "user.email", "test@example.invalid"])
  await gitOk(root, ["config", "user.name", "Test"])
  await gitOk(root, ["add", "README.md", ".makina/factory.toml", "checks/math.ts"])
  await gitOk(root, ["commit", "-qm", "chore: fixture"])
}
