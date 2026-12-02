import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { BASH_PROGRAM, shellQuote } from "../src/execution.ts"
import {
  type Confinement,
  checkoutOnlyCommand,
  confinedCommand,
  roleConfinement,
} from "../src/roleConfinement.ts"
import { seatbeltConfinedCommand } from "../src/roleSandboxSeatbelt.ts"
import { runShell } from "../src/runShell.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"
import { SEATBELT } from "./sandboxMechanism.ts"

const scratch = scratchDirectories("makina-role-seatbelt-")

/** A repository and the confinement of a role working in its main tree. */
async function mainTreeRole(): Promise<{ repository: string; confinement: Confinement }> {
  const repository = await realpath(await scratch())
  await initTestRepository(repository)
  return { repository, confinement: await roleConfinement(repository) }
}

describe.skipIf(!SEATBELT)("a role's shell under Seatbelt", () => {
  test("a tree whose name holds a newline builds no command, on either view", async () => {
    const { confinement } = await mainTreeRole()
    const scope = { writable: ["/private/var/empty/a\nb"] }
    expect(() => confinedCommand("true", BASH_PROGRAM, confinement, scope)).toThrow(
      "cannot be named in a macOS sandbox profile",
    )
    expect(() =>
      checkoutOnlyCommand("true", BASH_PROGRAM, confinement, { ...scope, hidden: [] }),
    ).toThrow("cannot be named in a macOS sandbox profile")
  })

  test("it writes neither /tmp nor the home directory, and a tree named through /tmp is matched at its real path", async () => {
    const { repository, confinement } = await mainTreeRole()
    const name = `makina-seatbelt-${randomUUID()}`
    const run = await runShell(
      repository,
      seatbeltConfinedCommand(
        `(: > /tmp/${name}) 2>/dev/null && echo tmp-written || echo tmp-refused; (: > "$HOME/${name}") 2>/dev/null && echo home-written || echo home-refused; (: > /var/tmp/${name}) 2>/dev/null && echo var-written || echo var-refused`,
        BASH_PROGRAM,
        confinement,
      ),
    )
    expect(run.output).toContain("tmp-refused")
    expect(run.output).toContain("home-refused")
    expect(run.output).toContain("var-refused")
    // The same view with /tmp named as a writable tree writes it: the profile names /private/tmp.
    const allowed = await runShell(
      repository,
      seatbeltConfinedCommand(
        `: > /tmp/${name} && echo tmp-written; rm -f /tmp/${name}`,
        BASH_PROGRAM,
        confinement,
        { writable: ["/tmp"] },
      ),
    )
    expect(allowed.output).toContain("tmp-written")
  })
})

describe.skipIf(!SEATBELT)("a protected path inside a writable tree, under Seatbelt", () => {
  test("a directory above a mask or a read-only program is neither moved nor replaced, so neither is reached at another path", async () => {
    const { repository, confinement } = await mainTreeRole()
    const build = await realpath(await scratch())
    await mkdir(join(build, "state", "inner"), { recursive: true })
    await mkdir(join(build, "tool", "bin"), { recursive: true })
    await writeFile(join(build, "state", "inner", "token"), "a protected value\n")
    await writeFile(join(build, "tool", "bin", "program"), "original\n")
    const run = await runShell(
      repository,
      seatbeltConfinedCommand(
        [
          `cd ${shellQuote(build)}`,
          "mv state moved 2>/dev/null && cat moved/inner/token",
          "mv tool away 2>/dev/null && echo replaced > away/bin/program",
          `mv ${shellQuote(build)} ${shellQuote(join(repository, "taken"))} 2>/dev/null && echo root-moved`,
          "ln tool/bin/program linked 2>/dev/null && echo replaced > linked",
          "touch state/beside && mv state/beside state/renamed && rm state/renamed && echo siblings-work",
        ].join("; "),
        BASH_PROGRAM,
        confinement,
        {
          writable: [build],
          held: [join(build, "tool", "bin")],
          masks: [{ path: join(build, "state", "inner"), kind: "directory" }],
        },
      ),
    )
    expect(run.output).not.toContain("a protected value")
    expect(run.output).not.toContain("root-moved")
    // What lies beside a protected path is still created, renamed and removed.
    expect(run.output).toContain("siblings-work")
    expect(await readFile(join(build, "tool", "bin", "program"), "utf8")).toBe("original\n")
    expect(new Set(await readdir(build))).toEqual(new Set(["state", "tool"]))
    expect(await readdir(repository)).not.toContain("taken")
  })
})

describe.skipIf(!SEATBELT)("another process, seen from a role's shell under Seatbelt", () => {
  test("it cannot signal or list a process outside its sandbox, and still stops its own", async () => {
    const { repository, confinement } = await mainTreeRole()
    const other = Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore" })
    try {
      const run = await runShell(
        repository,
        confinedCommand(
          `kill -0 ${other.pid} 2>/dev/null && echo signalled || echo unreachable; kill -TERM ${other.pid} 2>/dev/null; /bin/ps -p ${other.pid} -o command= 2>/dev/null || echo unlisted; pgrep -x sleep 2>/dev/null || echo unsearchable; /bin/sleep 20 & kill $! && wait $!; echo own-status-$?`,
          BASH_PROGRAM,
          confinement,
        ),
      )
      expect(run.output).toContain("unreachable")
      expect(run.output).not.toContain("signalled")
      expect(run.output).toContain("unlisted")
      expect(run.output).toContain("unsearchable")
      expect(run.output).not.toContain("sleep 30")
      // Its own child took the signal: 143 is a process ended by SIGTERM.
      expect(run.output).toContain("own-status-143")
      expect(other.killed).toBe(false)
      expect(other.exitCode).toBeNull()
    } finally {
      other.kill()
      await other.exited
    }
  })
})

/** The password of the keychain a test makes, and the service its secret is stored under. Neither is a real credential. */
const KEYCHAIN_PASSWORD = "fixture-keychain-password"
const KEYCHAIN_SERVICE = "makina-seatbelt-fixture"

describe.skipIf(!SEATBELT)("the keychain under Seatbelt", () => {
  test("a secret a keychain of the test holds is read outside the sandbox and refused inside it", async () => {
    const { repository, confinement } = await mainTreeRole()
    // A keychain of this test alone, made under a home of its own: the login keychain is never touched.
    const home = await realpath(await scratch())
    const keychain = join(home, "fixture.keychain-db")
    const secret = `fixture-${randomUUID()}`
    const security = `HOME=${shellQuote(home)} /usr/bin/security`
    const made = await runShell(
      repository,
      [
        `${security} create-keychain -p ${KEYCHAIN_PASSWORD} ${shellQuote(keychain)}`,
        `${security} unlock-keychain -p ${KEYCHAIN_PASSWORD} ${shellQuote(keychain)}`,
        `${security} add-generic-password -a fixture -s ${KEYCHAIN_SERVICE} -w ${secret} -A ${shellQuote(keychain)}`,
      ].join(" && "),
    )
    expect(made.code).toBe(0)
    const read = `${security} find-generic-password -s ${KEYCHAIN_SERVICE} -w ${shellQuote(keychain)}`
    const outside = await runShell(repository, read)
    expect(outside.output.trim()).toBe(secret)
    const inside = await runShell(repository, confinedCommand(read, BASH_PROGRAM, confinement))
    expect(inside.code).not.toBe(0)
    expect(inside.output).not.toContain(secret)
  })

  test("the home's keychain directory is unreadable on the plain view, which reads the rest of the home", async () => {
    const { repository, confinement } = await mainTreeRole()
    const run = await runShell(
      repository,
      confinedCommand(
        'ls "$HOME/Library/Keychains" >/dev/null 2>&1 && echo keychains-listed || echo keychains-refused; ls "$HOME" >/dev/null 2>&1 && echo home-listed',
        BASH_PROGRAM,
        confinement,
      ),
    )
    expect(run.output).toContain("keychains-refused")
    expect(run.output).toContain("home-listed")
  })
})

describe.skipIf(!SEATBELT)("a checkout-only shell under Seatbelt", () => {
  test("the private roots are refused whole, while the checkout inside one stays readable and writable", async () => {
    const { repository, confinement } = await mainTreeRole()
    const outside = await realpath(await scratch())
    await writeFile(join(outside, "private.txt"), "a person's file\n")
    await mkdir(join(repository, "src"))
    const hidden = [
      "/Users",
      "/Volumes",
      "/private/tmp",
      "/private/var/tmp",
      "/private/var/folders",
    ]
    const run = await runShell(
      repository,
      checkoutOnlyCommand(
        `cat ${shellQuote(join(outside, "private.txt"))} 2>&1; ls /Users 2>&1; ls /private/tmp 2>&1; ls /Users/Shared 2>&1; pwd -P; printf kept > src/kept && cat src/kept; git status --short`,
        BASH_PROGRAM,
        confinement,
        { hidden, writable: [] },
      ),
    )
    expect(run.output).not.toContain("a person's file")
    expect(run.output.match(/Operation not permitted/gu)?.length).toBe(
      ["file", "/Users", "/private/tmp", "/Users/Shared"].length,
    )
    expect(run.output).toContain(repository)
    expect(run.output).toContain("kept")
    expect(run.output).toContain("?? src/")
    expect(await readdir(join(repository, "src"))).toEqual(["kept"])
  })
})
