import { afterEach, expect, test } from "bun:test"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const RUNNER_TIMEOUT_MS = 10_000
let root = ""
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

test("the coverage runner works in checkout paths containing spaces", async () => {
  root = await mkdtemp(join(tmpdir(), "makina runner with spaces "))
  await mkdir(join(root, "scripts"))
  await mkdir(join(root, "src"))
  await mkdir(join(root, "test"))
  await cp(new URL("../scripts/test.ts", import.meta.url), join(root, "scripts/test.ts"))
  await writeFile(
    join(root, "src/math.ts"),
    "export function add(a: number, b: number) { return a + b }\n",
  )
  await writeFile(
    join(root, "test/math.test.ts"),
    'import { expect, test } from "bun:test"\nimport { add } from "../src/math.ts"\ntest("add", () => expect(add(1, 1)).toBe(2))\n',
  )
  const result = Bun.spawnSync(["bun", "run", "scripts/test.ts"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: RUNNER_TIMEOUT_MS,
  })
  expect(result.success).toBe(true)
  expect(new TextDecoder().decode(result.stderr)).toContain("1 pass")
})
