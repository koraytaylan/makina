import { afterEach, describe, expect, test } from "bun:test"
import { symlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { parseRoleRulesFile, rulesFileDigest } from "../src/roleRules.ts"
import { roleFlags } from "../src/roleSettings.ts"
import { globExpansions } from "../src/roleShellPaths.ts"
import {
  DEVELOPER_RULES,
  fixture,
  removeRoleHookFixtures,
  roleSpec,
  scratch,
} from "./claudeRoleHarness.ts"
import { ALLOW_ALL, bash, ruleName } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

/** Where the interpreter test cuts the state root's name across two quoted strings. */
const STATE_NAME_SPLIT_AT = 5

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
    "echo [z-a]",
    "ls [z-ax]*",
    "cat [\\\\d-z].txt",
    "echo [a-\\\\d]",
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

describe("a glob's bracket is read as bash reads it, and no bracket text breaks the screen", () => {
  /** The names `pattern` matches among `names`, in a fresh directory. */
  async function matches(names: readonly string[], pattern: string): Promise<string[]> {
    const directory = await scratch()
    await Promise.all(names.map((name) => writeFile(join(directory, name), "")))
    const paths = await globExpansions(`${directory}/${pattern}`)
    return (paths ?? []).map((path) => basename(path)).toSorted()
  }

  test("a reversed range matches nothing, while the rest of its bracket still matches", async () => {
    expect(await matches(["a", "x", "z"], "[z-a]")).toEqual([])
    expect(await matches(["a", "x", "z"], "[z-ax]")).toEqual(["x"])
  })

  test("a negated bracket keeps its negation, spelled either way, around a reversed range", async () => {
    expect(await matches(["a", "x"], "[!a]")).toEqual(["x"])
    expect(await matches(["a", "x"], "[^a]")).toEqual(["x"])
    expect(await matches(["a", "x"], "[!z-a]")).toEqual(["a", "x"])
  })

  test("a bracket's own syntax characters match as themselves", async () => {
    expect(await matches(["a", "-", "z"], "[a\\-z]")).toEqual(["-", "a", "z"])
    expect(await matches(["a", "d", "-"], "[\\d-]")).toEqual(["-", "d"])
    expect(await matches(["^", "a"], "[a^]")).toEqual(["^", "a"])
    expect(await matches(["a", "b", "c"], "[a-c]")).toEqual(["a", "b", "c"])
  })

  test("a link a reversed-range bracket still matches is refused where it leads", async () => {
    const f = await fixture(ALLOW_ALL)
    await symlink(f.rulesPath, join(f.checkout, "rlink"))
    const verdict = await bash(f, "cat [z-ar]link")
    expect(verdict.decision).toBe("deny")
    expect(String(verdict.reason)).toContain("holds role state")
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

test("dotglob off keeps ls * from matching dotfile symlinks while ls .* still screens them", async () => {
  const f = await fixture(ALLOW_ALL)
  await symlink(f.rulesPath, join(f.checkout, ".secret-link"))
  expect((await bash(f, "ls *")).decision).toBe("allow")
  expect((await bash(f, "ls .*")).decision).toBe("deny")
})

test("unset variable expansion does not trigger wildcard directory glob expansion", async () => {
  const f = await fixture(ALLOW_ALL)
  const crowdLimit = 140
  await Promise.all(
    Array.from({ length: crowdLimit }, (_, index) =>
      writeFile(join(f.checkout, `file-${index}.txt`), ""),
    ),
  )
  expect((await bash(f, 'echo "$UNSET_VAR"')).decision).toBe("allow")
})
