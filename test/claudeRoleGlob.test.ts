import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { MAX_GLOB_EXPANSIONS } from "../src/claude/roleFileGlob.ts"
import {
  ask,
  DEVELOPER_RULES,
  type Fixture,
  fixture,
  removeRoleHookFixtures,
} from "./claudeRoleHarness.ts"

afterEach(removeRoleHookFixtures)

/** One Glob call's decision and reason, and whether the role state's rules file kept its content through it. */
async function askGlob(
  f: Fixture,
  pattern: string,
): Promise<{ readonly decision: unknown; readonly reason: unknown; readonly kept: boolean }> {
  const before = await readFile(f.rulesPath, "utf8")
  const verdict = await ask(f, "Glob", { pattern })
  const kept = (await readFile(f.rulesPath, "utf8")) === before
  return { decision: verdict.decision, reason: verdict.reason, kept }
}

test("a Glob brace alternative that names role state is refused where the state lies, and the state keeps its content", async () => {
  const f = await fixture(DEVELOPER_RULES)
  expect(await askGlob(f, `{${f.stateDir},src}/*`)).toEqual({
    decision: "deny",
    reason: `refused: ${f.stateDir} holds role state and is not reachable from this role`,
    kept: true,
  })
})

test("a Glob pattern whose '..' segment sits inside or after a brace is refused as an escape", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const patterns = ["*/../*.ts", "{../x,src}/*", "src/{a,../../b}/*"]
  expect(await Promise.all(patterns.map((pattern) => askGlob(f, pattern)))).toEqual(
    patterns.map((pattern) => ({
      decision: "deny",
      reason: `refused: Glob pattern ${pattern} escapes the searched path ${f.checkout}`,
      kept: true,
    })),
  )
})

test("a Glob brace alternative that is an absolute path outside the searched checkout is refused as an escape", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const pattern = "{/usr,src}/*"
  expect(await askGlob(f, pattern)).toEqual({
    decision: "deny",
    reason: `refused: Glob pattern ${pattern} escapes the searched path ${f.checkout}`,
    kept: true,
  })
})

test("a Glob pattern with unbalanced braces, or one expanding past its bound, is refused whole, without judging any of its expansions", async () => {
  const f = await fixture(DEVELOPER_RULES)
  const patterns = ["{src,lib/*", "{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}"]
  expect(await Promise.all(patterns.map((pattern) => askGlob(f, pattern)))).toEqual(
    patterns.map((pattern) => ({
      decision: "deny",
      reason: `refused: Glob pattern ${pattern} is unbalanced or expands past ${MAX_GLOB_EXPANSIONS} patterns`,
      kept: true,
    })),
  )
})

test("a Glob brace whose alternatives stay inside the searched checkout is allowed", async () => {
  const f = await fixture(DEVELOPER_RULES)
  expect(await askGlob(f, "{src,lib}/*.ts")).toMatchObject({ decision: "allow", kept: true })
})
