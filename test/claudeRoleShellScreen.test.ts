import { afterEach, describe, expect, test } from "bun:test"
import { symlink, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative } from "node:path"
import { scrubbedEnvironment } from "../src/claude/roleEnv.ts"
import { parseRoleRulesFile, rulesFileDigest } from "../src/claude/roleRules.ts"
import { roleFlags } from "../src/claude/roleSettings.ts"
import { CDPATH_KEY, OLDPWD_KEY, PATH_KEY } from "../src/externalKeys.ts"
import type { PermissionRule } from "../src/types.ts"
import {
  ask,
  DEVELOPER_RULES,
  type Fixture,
  fixture,
  removeRoleHookFixtures,
  roleSpec,
} from "./claudeRoleHarness.ts"
import { withEnv } from "./env.ts"

afterEach(removeRoleHookFixtures)

/** Rules that allow every tool, so a refusal can only come from the Bash screen or the confinement. */
const ALLOW_ALL: PermissionRule[] = [{ action: "*", resource: "*", effect: "allow" }]

/** The protected state's rules file name, which the role's own state directory holds. */
function ruleName(f: Fixture): string {
  return basename(f.rulesPath)
}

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
/** Where the interpreter test cuts the state root's name across two quoted strings. */
const STATE_NAME_SPLIT_AT = 5

/** The verdict the hook gives one Bash command in the fixture's checkout. */
function bash(f: Fixture, command: string) {
  return ask(f, "Bash", { command })
}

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
  [
    "through a search of the directory that holds it",
    (f) => `grep -r x ${dirname(f.stateRoot)}`,
    "contains role state",
  ],
  [
    "through a listing of the directory that holds it",
    (f) => `ls ${dirname(f.stateRoot)}/*`,
    "contains role state",
  ],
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
      const f = await fixture(ALLOW_ALL)
      const before = await Bun.file(f.rulesPath).text()
      const verdict = await withEnv({ [STATE_VARIABLE]: f.stateDir }, () => bash(f, command(f)))
      expect(verdict.decision).toBe("deny")
      expect(String(verdict.reason)).toContain(reason)
      expect(verdict.input).toBeUndefined()
      expect(await Bun.file(f.rulesPath).text()).toBe(before)
    })
  }

  test("a read through a leading tilde that the home directory expands to role state is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    const home = dirname(f.stateRoot)
    const verdict = await withEnv({ [HOME_VARIABLE]: home }, () =>
      bash(f, `cat ~/${relative(home, f.rulesPath)}`),
    )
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

describe("a link the command creates into role state, or a change directory into it, is judged", () => {
  test("a link the command creates into role state is refused when it is named", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(f, `ln -s ${f.rulesPath} made.json && cat made.json`)
    expect(verdict.decision).toBe("deny")
    expect(await Bun.file(join(f.checkout, "made.json")).exists()).toBe(false)
  })

  test("a later change directory into role state is judged, not hidden behind an earlier one", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(
      f,
      `cd ${f.checkout} && cd ${relative(f.checkout, f.stateDir)} && cat ${ruleName(f)}`,
    )
    expect(verdict.decision).toBe("deny")
  })

  test("a change directory with an option word before its target still judges that target", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(f, `cd -P ${relative(f.checkout, f.stateDir)} && cat ${ruleName(f)}`)
    expect(verdict.decision).toBe("deny")
  })
})

describe("the screen's change-directory handling is bounded and judged, and an ordinary change is allowed", () => {
  test("a role environment never carries a cd search path or the previous directory", () => {
    const env = scrubbedEnvironment({
      [PATH_KEY]: "/usr/bin",
      [CDPATH_KEY]: "/state",
      [OLDPWD_KEY]: "/state",
    })
    expect(env).not.toHaveProperty("CDPATH")
    expect(env).not.toHaveProperty("OLDPWD")
    expect(env.PATH).toBe("/usr/bin")
  })

  test("a combined change-directory option cluster still judges its target", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(
      f,
      `cd -LP ${relative(f.checkout, f.stateDir)} && cat ${ruleName(f)}`,
    )
    expect(verdict.decision).toBe("deny")
  })

  test("a change-directory sequence that overflows the screen's bases is refused, not partly judged", async () => {
    const f = await fixture(ALLOW_ALL)
    const steps = Array.from({ length: 6 }, () => "cd sub").join(" && ")
    const verdict = await bash(
      f,
      `${steps} && cat ../../${relative(f.checkout, f.stateDir)}/${ruleName(f)}`,
    )
    expect(verdict.decision).toBe("deny")
  })

  test("an ordinary change into a checkout subdirectory is still allowed", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(f, "cd sub && ls")
    expect(verdict.decision).toBe("allow")
  })

  test("a command that changes directory more times than the screen judges is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(f, Array.from({ length: 40 }, () => "cd .").join(" && "))
    expect(verdict.decision).toBe("deny")
  })

  test("a change directory into role state followed by a relative read is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(
      f,
      `cd ${dirname(f.stateRoot)} && cat ${relative(dirname(f.stateRoot), f.rulesPath)}`,
    )
    expect(verdict.decision).toBe("deny")
  })
})

describe("a Bash command that does not name protected state runs", () => {
  const ordinary = [
    "git status --short",
    "cat README.md",
    "echo own > out.txt",
    "bun test test/claudeRoleShellScreen.test.ts",
    "grep -rn protected src",
    'for f in *.ts; do echo "$f"; done',
    'echo "$SCREEN_TEST_UNSET_VARIABLE" && ls',
    "make check",
  ]
  for (const command of ordinary) {
    test(`\`${command}\` is allowed in the role's checkout`, async () => {
      const f = await fixture(ALLOW_ALL)
      expect((await bash(f, command)).decision).toBe("allow")
    })
  }

  test("a path inside the role's own checkout, named absolutely, is allowed", async () => {
    const f = await fixture(ALLOW_ALL)
    expect((await bash(f, `cat ${join(f.checkout, "README.md")}`)).decision).toBe("allow")
  })

  test("protected state that encloses the role's own checkout stays usable from that checkout only", async () => {
    const f = await fixture(ALLOW_ALL)
    const rules = parseRoleRulesFile(roleFlags(roleSpec(f, ALLOW_ALL)).rulesFile)
    const enclosing = { ...rules, protectedPaths: [f.root] }
    await writeFile(f.rulesPath, JSON.stringify(enclosing))
    const sealed = { ...f, digest: rulesFileDigest(enclosing) }
    expect((await bash(sealed, "cat README.md")).decision).toBe("allow")
    expect((await bash(sealed, `cat ${join(f.checkout, "README.md")}`)).decision).toBe("allow")
    const outside = await bash(sealed, `cat ${join(f.root, "README.md")}`)
    expect(outside.decision).toBe("deny")
    expect(String(outside.reason)).toContain("holds role state")
  })

  test("a developer's shell is still refused by its rules, before the screen runs", async () => {
    const f = await fixture(DEVELOPER_RULES)
    expect((await bash(f, `cat ${f.rulesPath}`)).reason).toBe(
      "refused: Bash is not allowed for this role",
    )
  })
})

describe("a Bash command reaches role state through a link or a split spelling the screen must close", () => {
  test("a glob that matches a link in the checkout into role state is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    await symlink(f.stateDir, join(f.checkout, "dirlink"))
    const verdicts = await Promise.all(
      [`cat *link/${ruleName(f)}`, `cat dir?ink/${ruleName(f)}`].map((command) => bash(f, command)),
    )
    for (const verdict of verdicts) {
      expect(verdict.decision).toBe("deny")
      expect(String(verdict.reason)).toContain("role state")
    }
  })

  test("a change directory through a glob that matches a link into role state is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    await symlink(f.stateDir, join(f.checkout, "dirlink"))
    const verdict = await bash(f, `cd dir* && cat ${ruleName(f)}`)
    expect(verdict.decision).toBe("deny")
    expect(String(verdict.reason)).toContain("role state")
  })

  test("a procfs root reached through a thread directory is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(f, `cat /proc/self/task/*/root${f.rulesPath}`)
    expect(verdict.decision).toBe("deny")
    expect(String(verdict.reason)).toContain("another process's file tree")
  })

  test("another process's environment or memory under procfs is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdicts = await Promise.all(
      ["cat /proc/*/environ", "cat /proc/1/environ", "cat /proc/self/task/*/mem"].map((command) =>
        bash(f, command),
      ),
    )
    for (const verdict of verdicts) {
      expect(verdict.decision).toBe("deny")
      expect(String(verdict.reason)).toContain("another process")
    }
  })

  test("a path split across quotes inside a nested shell's code is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    const command = `sh -c 'cat "${dirname(f.stateRoot)}"/"${basename(f.stateRoot)}"/r"o"le/${ruleName(f)}'`
    const verdict = await bash(f, command)
    expect(verdict.decision).toBe("deny")
    expect(String(verdict.reason)).toContain("Bash names")
  })

  test("a path split across quotes inside an interpreter's code is refused", async () => {
    const f = await fixture(ALLOW_ALL)
    const name = basename(f.stateRoot)
    const command = `python3 -c "open('${dirname(f.stateRoot)}/${name.slice(0, STATE_NAME_SPLIT_AT)}'+'${name.slice(STATE_NAME_SPLIT_AT)}/role/${ruleName(f)}')"`
    const verdict = await bash(f, command)
    expect(verdict.decision).toBe("deny")
    expect(String(verdict.reason)).toContain("Bash names")
  })
})
