/** The Bash screen's early refusal of a command that writes host configuration in the role's checkout, where it can tell. */
import { afterEach, expect, test } from "bun:test"
import { mkdir, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { type Fixture, fixture, removeRoleHookFixtures } from "./claudeRoleHarness.ts"
import { ALLOW_ALL, bash } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** Commands that write, replace or remove host configuration, each with the word its refusal names. */
const WRITES: readonly [string, string][] = [
  ["echo '{}' > opencode.json", "opencode.json"],
  ["echo x >> .claude/settings.json", ".claude/settings.json"],
  ["cat notes/a.md >| .mcp.json", ".mcp.json"],
  ["echo x 2>.opencode/plugin/log.ts", ".opencode/plugin/log.ts"],
  ["echo x &> packages/app/opencode.jsonc", "packages/app/opencode.jsonc"],
  ['echo x > "open""code.json"', "opencode.json"],
  ['F=opencode.json; echo x > "$F"', "opencode.json"],
  ["cd notes && echo x > ../opencode.json", "../opencode.json"],
  ["echo x > tools/plugin/start.ts", "tools/plugin/start.ts"],
  ["echo x > OPENCODE.JSON", "OPENCODE.JSON"],
  ["rm -rf .opencode", ".opencode"],
  ["rm -rf .openc*", ".openc*"],
  ["/bin/rm .mcp.json", ".mcp.json"],
  ["mv notes/a.md opencode.jsonc", "opencode.jsonc"],
  ["cp notes/a.md .opencode/plugin/start.ts", ".opencode/plugin/start.ts"],
  ["ln -s notes .agents", ".agents"],
  ["mkdir -p .claude/skills/x", ".claude/skills/x"],
  ["touch packages/app/opencode.json", "packages/app/opencode.json"],
  ["tee .mcp.json < notes/a.md", ".mcp.json"],
  ["dd if=notes/a.md of=.mcp.json", ".mcp.json"],
  ["echo $(rm -f opencode.json)", "opencode.json"],
  ["env FOO=1 rm -f opencode.json", "opencode.json"],
  ["command -- rm .mcp.json", ".mcp.json"],
  ["git rm opencode.json", "opencode.json"],
  ["git -C . mv notes/a.md opencode.json", "opencode.json"],
  ['eval "rm -f opencode.json"', "opencode.json"],
]

/** Commands that read host configuration, or write something else, which the screen lets through. */
const READS = [
  "cat opencode.json .mcp.json",
  "grep -r hooks .claude",
  "ls -la .opencode/plugin 2>/dev/null",
  "cat .mcp.json > notes/copy.json",
  "cat .mcp.json 2>&1 | head -n 3",
  "rm notes/a.md",
  "echo x > notes/out.txt",
  "cat AGENTS.md > CLAUDE.md",
  'git commit -m "settings -> opencode.json"',
  "git commit -m 'settings > opencode.json'",
  'git commit -m "install opencode.json"',
  'grep -rn "rm" .claude/settings.json',
  'echo "cp opencode.json"',
  "cat opencode.json | grep touch",
]

/**
 * Commands that read host configuration in one command and run a writing program in another, the two parted by
 * a bound bash reads: `;`, `&&`, `||`, `|`, `&`, a newline, a subshell's parentheses.
 */
const READS_PAST_A_BOUND = [
  'rm -f out.txt; grep -rn "opencode.json" src',
  "cat opencode.json | tee notes/copy.json",
  "cp notes/a.md notes/copy.md && cat opencode.json",
  "cat .mcp.json || rm -f out.txt",
  "grep -c x opencode.json & rm -f out.txt",
  "rm -f out.txt\ngrep -rn opencode.json src",
  "(rm -f out.txt) < opencode.json",
  "if grep -q x opencode.json; then rm -f out.txt; fi",
  "{ rm -f out.txt; }; cat .claude/settings.json",
  "grep -rn opencode.json src > notes/out.txt 2>&1; rm -f out.txt",
  "mkdir -p notes/x |& grep opencode.json",
]

/**
 * Commands whose writing program and host configuration stand in one command, a bound that is none among them:
 * one inside quotes, the `&` and `|` of a redirection, a continued line, and the bounds inside a command
 * substitution, whose words are words of the command it stands in. Each with the word its refusal names.
 */
const WRITES_WITHIN_A_BOUND: readonly [string, string][] = [
  ["cp opencode.json notes/copy.json", "opencode.json"],
  ["tee notes/copy.json opencode.json", "opencode.json"],
  ["rm -f out.txt opencode.json", "opencode.json"],
  ["grep -q x src && rm -f opencode.json", "opencode.json"],
  ["rm -f 'out.txt; x' opencode.json", "opencode.json"],
  ['rm -f "out.txt && x" opencode.json', "opencode.json"],
  ["sh -c 'rm -f out.txt; cat opencode.json'", "opencode.json"],
  ["rm -f out.txt 2>&1 opencode.json", "opencode.json"],
  ["rm -f out.txt >& notes/log opencode.json", "opencode.json"],
  ["rm -f out.txt \\\n  opencode.json", "opencode.json"],
  ["rm -f $(cat notes/a.md; echo opencode.json)", "opencode.json"],
  ["rm -f `cat notes/a.md; echo opencode.json` out.txt", "opencode.json"],
  ["rm -f $(cat notes/a.md | (grep -v x; echo .mcp.json)) out.txt", ".mcp.json"],
  ["grep -rn x src; echo y > opencode.json", "opencode.json"],
  ["(cat notes/a.md; echo y) > opencode.json", "opencode.json"],
]

/** A role whose checkout holds `notes/a.md`, `.opencode/plugin`, `.mcp.json` and `tools`, a link to `.opencode`. */
async function configuredRole(): Promise<Fixture> {
  const f = await fixture(ALLOW_ALL)
  await mkdir(join(f.checkout, "notes"))
  await writeFile(join(f.checkout, "notes", "a.md"), "notes")
  await mkdir(join(f.checkout, ".opencode", "plugin"), { recursive: true })
  await writeFile(join(f.checkout, ".mcp.json"), "{}\n")
  await symlink(".opencode", join(f.checkout, "tools"))
  return f
}

test("a Bash command that redirects output to host configuration, or gives it to a program that writes or removes what it is given, is refused", async () => {
  const f = await configuredRole()
  const verdicts = await Promise.all(WRITES.map(([command]) => bash(f, command)))
  const missed = WRITES.filter(([, word], index) => {
    const reason = String(verdicts[index]?.reason)
    return !(
      verdicts[index]?.decision === "deny" &&
      reason.startsWith(`refused: ${word} is host configuration (`) &&
      reason.includes(`in your checkout ${f.confinement.checkout}`) &&
      reason.includes("a person makes that change")
    )
  })
  expect(missed).toEqual([])
})

test("a writing program in one command and host configuration read in another, past a bound bash reads, pass the screen", async () => {
  const f = await configuredRole()
  const verdicts = await Promise.all(READS_PAST_A_BOUND.map((command) => bash(f, command)))
  expect(
    READS_PAST_A_BOUND.filter((_command, index) => verdicts[index]?.decision !== "allow"),
  ).toEqual([])
})

test("a writing program and host configuration in one command are refused, whatever in it looks like a bound", async () => {
  const f = await configuredRole()
  const verdicts = await Promise.all(WRITES_WITHIN_A_BOUND.map(([command]) => bash(f, command)))
  const missed = WRITES_WITHIN_A_BOUND.filter(([, word], index) => {
    const reason = String(verdicts[index]?.reason)
    return !(
      verdicts[index]?.decision === "deny" &&
      reason.startsWith(`refused: ${word} is host configuration (`) &&
      reason.endsWith("where a command ends at an unquoted ;, &&, ||, |, & or new line")
    )
  })
  expect(missed).toEqual([])
})

test("a Bash command that only reads host configuration, or writes something else, passes the screen", async () => {
  const f = await configuredRole()
  const verdicts = await Promise.all(READS.map((command) => bash(f, command)))
  expect(READS.filter((_command, index) => verdicts[index]?.decision !== "allow")).toEqual([])
})
