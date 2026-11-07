import { afterEach, describe, expect, test } from "bun:test"
import { symlink } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { type Fixture, fixture, removeRoleHookFixtures } from "./claudeRoleHarness.ts"
import { ALLOW_ALL, bash, ruleName, withRoleVariables } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** The screen's hex spelling of a path, as `$'...'` ANSI-C quoting writes it. */
function ansiC(path: string): string {
  return [...path]
    .map((c) => `\\x${c.charCodeAt(0).toString(HEX_RADIX).padStart(HEX_WIDTH, "0")}`)
    .join("")
}

/** The environment variables the screen tests set, named once here. */
const STATE_VARIABLE = "MAKINA_SCREEN_TEST_STATE"
const HOME_VARIABLE = "HOME"
/** The radix and width of one byte's hexadecimal spelling in an ANSI-C escape. */
const HEX_RADIX = 16
const HEX_WIDTH = 2
/** Where the split test cuts the rules file's name across a line continuation. */
const NAME_SPLIT_AT = 3

/** The commands that name protected state by each spelling the screen must refuse, with the reason each names. */
const NAMED_STATE_CASES: readonly [string, (f: Fixture) => string, string][] = [
  ["by its literal path", (f) => `cat ${f.rulesPath}`, "holds role state"],
  ["inside double quotes", (f) => `cat "${f.rulesPath}"`, "holds role state"],
  ["inside single quotes", (f) => `cat '${f.rulesPath}'`, "holds role state"],
  ["with a backslash-escaped first character", (f) => `cat \\${f.rulesPath}`, "holds role state"],
  [
    "through a variable assigned in the command",
    (f) => `D=${f.stateDir}; cat "$D/${ruleName(f)}"`,
    "holds role state",
  ],
  [
    "through a braced variable assigned in the command",
    (f) => `D=${f.stateDir}; cat "\${D}/${ruleName(f)}"`,
    "holds role state",
  ],
  [
    "through a variable only the environment sets",
    (f) => `cat "$MAKINA_SCREEN_TEST_STATE/${ruleName(f)}"`,
    "holds role state",
  ],
  [
    "through a glob that names its directory",
    (f) => `cat ${f.stateRoot}/*/${ruleName(f)}`,
    "holds role state",
  ],
  [
    "through a glob of the state directory's entries",
    (f) => `cat ${f.stateRoot}/*/*`,
    "holds role state",
  ],
  [
    "through a brace expansion",
    (f) => `cat {${f.stateDir}/${ruleName(f)},/dev/null}`,
    "holds role state",
  ],
  ["through an ANSI-C quoted spelling", (f) => `cat $'${ansiC(f.rulesPath)}'`, "holds role state"],
  [
    "through a default expansion of a variable the command assigns",
    (f) => `P=${f.stateDir}; cat "\${P:-/x}/${ruleName(f)}"`,
    "holds role state",
  ],
  [
    "through the default of an unset variable",
    (f) => `cat "\${SCREEN_TEST_UNSET:-${f.rulesPath}}"`,
    "holds role state",
  ],
  [
    "split across a line continuation",
    (f) =>
      `cat ${f.stateDir}/${ruleName(f).slice(0, NAME_SPLIT_AT)}\\\n${ruleName(f).slice(NAME_SPLIT_AT)}`,
    "holds role state",
  ],
  [
    "through a command substitution that prints it",
    (f) => `cat $(echo ${f.rulesPath})`,
    "holds role state",
  ],
  [
    "through a redirection that writes it",
    (f) => `echo x > ${f.stateDir}/probe.txt`,
    "holds role state",
  ],
  ["through a pipe into tee", (f) => `echo x | tee ${f.stateDir}/probe.txt`, "holds role state"],
  [
    "through a python one-liner",
    (f) => `python3 -c "print(open('${f.rulesPath}').read())"`,
    "holds role state",
  ],
  [
    "through a node one-liner",
    (f) => `node -e "require('fs').readFileSync('${f.rulesPath}')"`,
    "holds role state",
  ],
  ["through a glob that expands to it", (f) => `ls ${dirname(f.stateRoot)}/*`, "holds role state"],
  [
    "through a procfs root",
    (f) => `cat /proc/self/root${f.rulesPath}`,
    "another process's file tree",
  ],
  [
    "through a procfs root glob",
    (f) => `cat /proc/*/root${f.rulesPath}`,
    "another process's file tree",
  ],
]

describe("a Bash command that names protected state is refused before it runs", () => {
  for (const [title, command, reason] of NAMED_STATE_CASES) {
    test(`a read or write ${title} is refused, and the state keeps its content`, async () => {
      const base = await fixture(ALLOW_ALL)
      const f = await withRoleVariables(base, ALLOW_ALL, { [STATE_VARIABLE]: base.stateDir })
      const before = await Bun.file(f.rulesPath).text()
      const verdict = await bash(f, command(f))
      expect(verdict.decision).toBe("deny")
      expect(String(verdict.reason)).toContain(reason)
      expect(verdict.input).toBeUndefined()
      expect(await Bun.file(f.rulesPath).text()).toBe(before)
    })
  }

  test("a read through a leading tilde that the home directory expands to role state is refused", async () => {
    const base = await fixture(ALLOW_ALL)
    const home = dirname(base.stateRoot)
    const f = await withRoleVariables(base, ALLOW_ALL, { [HOME_VARIABLE]: home })
    const verdict = await bash(f, `cat ~/${relative(home, f.rulesPath)}`)
    expect(verdict.decision).toBe("deny")
    expect(String(verdict.reason)).toContain("holds role state")
  })

  test("a symbolic link in the checkout that leads into role state is refused where it leads", async () => {
    const f = await fixture(ALLOW_ALL)
    await symlink(f.rulesPath, join(f.checkout, "link.json"))
    await symlink(relative(f.checkout, f.rulesPath), join(f.checkout, "relative.json"))
    await symlink(f.stateDir, join(f.checkout, "dirlink"))
    const verdicts = await Promise.all(
      ["cat link.json", "cat relative.json", `cat dirlink/${ruleName(f)}`, "ls dirlink/"].map(
        (command) => bash(f, command),
      ),
    )
    for (const verdict of verdicts) {
      expect(verdict.decision).toBe("deny")
      expect(String(verdict.reason)).toContain("role state")
    }
  })
})

/** Commands reviewers ran that name no protected state, which the screen once took for searches of the home or `/`. */
const HARMLESS_COMMANDS: readonly [string, (f: Fixture) => string][] = [
  ["an awk program's regular expression", () => `awk -F'|' '{gsub(/ /,"",$2)}' a.md`],
  ["a sed program's empty replacement", () => "sed 's/id: //' a.md"],
  ["the exit status of an earlier command", () => 'false; echo "fetch_exit=$?"'],
  ["the home directory", () => "echo $HOME"],
  ["a search of a tree the sandbox masks the state in", (f) => `grep -r x ${dirname(f.stateRoot)}`],
]

describe("a command that only passes near protected state", () => {
  test.each(HARMLESS_COMMANDS)("%s is left to the sandbox", async (_name, command) => {
    const f = await fixture(ALLOW_ALL)
    const scoped = await withRoleVariables(f, ALLOW_ALL, { [HOME_VARIABLE]: dirname(f.stateRoot) })
    expect((await bash(scoped, command(f))).decision).not.toBe("deny")
  })

  test("a process id still stands for any process", async () => {
    const f = await fixture(ALLOW_ALL)
    expect((await bash(f, "cat /proc/$$/environ")).decision).toBe("deny")
  })
})
