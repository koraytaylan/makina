import { afterEach, expect, test } from "bun:test"
import { readFile, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseRoleRulesFile, rulesFileDigest } from "../src/claude/roleRules.ts"
import { roleFlags } from "../src/claude/roleSettings.ts"
import { readOnlyArchitectRules } from "../src/verification.ts"
import { ask, fixture, removeRoleHookFixtures, roleSpec } from "./claudeRoleHarness.ts"

afterEach(removeRoleHookFixtures)

test("a Bash call masks role state named through a symbolic link, and the confined command still runs", async () => {
  const base = await fixture(readOnlyArchitectRules())
  const link = join(base.root, "state-link")
  await symlink(base.stateRoot, link)
  // The rules name the state through the link, as a state home reached by a symlinked XDG path would.
  const rulesFile = parseRoleRulesFile(
    roleFlags(roleSpec(base, readOnlyArchitectRules())).rulesFile,
  )
  const linked = { ...rulesFile, protectedPaths: [link] }
  await writeFile(base.rulesPath, JSON.stringify(linked))
  const f = { ...base, digest: rulesFileDigest(linked) }
  const verdict = await ask(f, "Bash", { command: `cat ${f.rulesPath}; echo ran` })
  expect(verdict.decision).toBe("allow")
  const child = Bun.spawn(["/bin/bash", "-c", String(verdict.input?.command)], {
    cwd: f.checkout,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(await child.exited).toBe(0)
  expect(stdout).toBe("ran\n")
  expect(stderr).toContain("No such file")
  expect(await readFile(f.rulesPath, "utf8")).toBe(JSON.stringify(linked))
})

/** A host file outside every private root, which a checkout-only role's Bash must still not read. */
const HOST_FILE = "/etc/hostname"

test("a Bash call masks role state named through a symbolic link, and the confined command still runs", async () => {
  const base = await fixture(readOnlyArchitectRules())
  const link = join(base.root, "state-link")
  await symlink(base.stateRoot, link)
  // The rules name the state through the link, as a state home reached by a symlinked XDG path would.
  const rulesFile = parseRoleRulesFile(
    roleFlags(roleSpec(base, readOnlyArchitectRules())).rulesFile,
  )
  const linked = { ...rulesFile, protectedPaths: [link] }
  await writeFile(base.rulesPath, JSON.stringify(linked))
  const f = { ...base, digest: rulesFileDigest(linked) }
  const verdict = await ask(f, "Bash", { command: `cat ${f.rulesPath}; echo ran` })
  expect(verdict.decision).toBe("allow")
  const child = Bun.spawn(["/bin/bash", "-c", String(verdict.input?.command)], {
    cwd: f.checkout,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(await child.exited).toBe(0)
  expect(stdout).toBe("ran\n")
  expect(stderr).toContain("No such file")
  expect(await readFile(f.rulesPath, "utf8")).toBe(JSON.stringify(linked))
})

test("a checkout-only role's Bash masks protected state outside the hidden roots as well", async () => {
  const base = await fixture(readOnlyArchitectRules())
  const rulesFile = parseRoleRulesFile(
    roleFlags(roleSpec(base, readOnlyArchitectRules())).rulesFile,
  )
  const masked = { ...rulesFile, protectedPaths: [...rulesFile.protectedPaths, HOST_FILE] }
  await writeFile(base.rulesPath, JSON.stringify(masked))
  const f = { ...base, digest: rulesFileDigest(masked) }
  const verdict = await ask(f, "Bash", { command: `cat ${HOST_FILE}; echo ran` })
  expect(verdict.decision).toBe("allow")
  expect(String(verdict.input?.command)).toContain(`'--ro-bind' '/dev/null' '${HOST_FILE}'`)
  const child = Bun.spawn(["/bin/bash", "-c", String(verdict.input?.command)], {
    cwd: f.checkout,
    stdout: "pipe",
    stderr: "pipe",
  })
  const stdout = await new Response(child.stdout).text()
  expect(await child.exited).toBe(0)
  // The masked file reads as empty, so the only output is the echo.
  expect(stdout).toBe("ran\n")
})
