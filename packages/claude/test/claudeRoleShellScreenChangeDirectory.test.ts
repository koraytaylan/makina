import { afterEach, describe, expect, test } from "bun:test"
import { dirname, join, relative } from "node:path"
import { CDPATH_KEY, OLDPWD_KEY, PATH_KEY } from "@makina/core/externalKeys.ts"
import { scrubbedEnvironment } from "../src/roleEnv.ts"
import { fixture, removeRoleHookFixtures } from "./claudeRoleHarness.ts"
import { ALLOW_ALL, bash, ruleName } from "./claudeRoleShellScreenFixture.ts"

afterEach(removeRoleHookFixtures)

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

  test("cd and pushd outside command position do not add bases or overflow cd count", async () => {
    const f = await fixture(ALLOW_ALL)
    const verdict = await bash(f, "echo cd cd cd cd cd cd pushd && git diff cd pushd && ls")
    expect(verdict.decision).toBe("allow")
  })
})

test("cd behind if/while, command -p, or command substitution still resolves bases", async () => {
  const f = await fixture(ALLOW_ALL)
  const rel = relative(f.checkout, f.stateDir)
  const rule = ruleName(f)
  const commands = [
    `if cd ${rel}; then cat ${rule}; fi`,
    `while cd ${rel}; do cat ${rule}; break; done`,
    `command -p cd ${rel} && cat ${rule}`,
    `echo $(cd ${rel} && cat ${rule})`,
  ]
  const verdicts = await Promise.all(commands.map((command) => bash(f, command)))
  expect(verdicts.map((verdict) => verdict.decision)).toEqual(commands.map(() => "deny"))
})

test("normalized relative cd round-trips stay bounded while combinatorial cd branches fail closed", async () => {
  const f = await fixture(ALLOW_ALL)
  const stayDots = Array.from({ length: 10 }, () => "cd .").join(" && ")
  expect((await bash(f, `${stayDots} && ls`)).decision).toBe("allow")
  const roundTrip = Array.from({ length: 3 }, () => "cd sub && cd ..").join(" && ")
  expect((await bash(f, `${roundTrip} && ls`)).decision).toBe("allow")
  const branches = ["a", "b", "c", "d", "e", "f"].map((dir) => `cd ${dir}`).join(" && ")
  expect((await bash(f, `${branches} && ls`)).decision).toBe("deny")
})

test("a leading redirection before cd still tracks command-position directory changes", async () => {
  const f = await fixture(ALLOW_ALL)
  const rel = relative(f.checkout, f.stateDir)
  const verdict = await bash(f, `> out.txt cd ${rel} && cat ${ruleName(f)}`)
  expect(verdict.decision).toBe("deny")
})
