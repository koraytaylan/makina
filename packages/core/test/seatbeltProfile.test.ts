import { expect, test } from "bun:test"
import { BASH_PROGRAM, shellQuote } from "../src/execution.ts"
import { hostConfigurationPattern } from "../src/hostConfigurationPaths.ts"
import {
  checkoutOnlyProbeCommand,
  checkoutOnlySandboxProbeCommand,
} from "../src/roleCheckoutOnly.ts"
import { type Confinement, plainProbeCommand, sandboxMechanism } from "../src/roleConfinement.ts"
import { plainSandboxProbeCommand } from "../src/roleSandboxBubblewrap.ts"
import {
  roleSeatbeltProfile,
  SEATBELT_PROGRAM,
  seatbeltProbeCommand,
  seatbeltShell,
} from "../src/roleSandboxSeatbelt.ts"
import {
  ENVIRONMENT_LOADER,
  environmentArguments,
  environmentFileContent,
} from "../src/roleShellEnvironment.ts"
import { seatbeltProfile } from "../src/seatbeltProfile.ts"

/** A linked role: its checkout inside the repository, its own Git directory inside the shared one. */
const LINKED: Confinement = {
  checkout: "/repo/.makina/checkout",
  repository: "/repo",
  gitDirectory: "/repo/.git/wt",
  commonDirectory: "/repo/.git",
}

/** The rules every profile starts with, before a view's own: what no role shell reaches on any view. */
const FIXED_RULES = seatbeltProfile({ hidden: [], exposed: [], writes: [], masks: [] })

test("a profile denies processes, the keychain, the pasteboard, the person's preferences, opening applications and terminals on every view", () => {
  expect(FIXED_RULES.startsWith("(version 1) (allow default) (deny signal) ")).toBe(true)
  for (const rule of [
    "(allow signal (target same-sandbox))",
    "(deny process-info*) (allow process-info* (target same-sandbox))",
    '(deny sysctl-read (sysctl-name-prefix "kern.proc"))',
    '(global-name "com.apple.sysmond")',
    '(global-name "com.apple.SecurityServer")',
    '(global-name "com.apple.pasteboard.1")',
    "(deny lsopen)",
    "(deny appleevent-send)",
    "(deny user-preference-read)",
    "(deny user-preference-write)",
    '(deny file-read-data file-write-data file-ioctl (regex #"^/dev/tty"))',
  ]) {
    expect(FIXED_RULES).toContain(rule)
  }
  // Nothing is writable but the device nodes, and the network is left as it is.
  expect(
    FIXED_RULES.endsWith(
      '(deny file-write*) (allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$"))',
    ),
  ).toBe(true)
  expect(FIXED_RULES).not.toContain("(deny network")
  expect(FIXED_RULES).not.toContain("trustd")
})

test("a view's rules come in the order that decides them: hidden roots, what is shown again, writes, the pinned directories, the host configuration names, then masks", () => {
  const profile = seatbeltProfile({
    hidden: ["/Users"],
    exposed: ["/Users/u/repo/checkout"],
    writes: [
      { path: "/Users/u/repo/checkout", writable: true },
      { path: "/Users/u/repo/checkout/bin", writable: false },
    ],
    masks: ["/Users/u/repo/checkout/state"],
  })
  expect(
    profile.slice(
      FIXED_RULES.length -
        '(deny file-write*) (allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$"))'
          .length,
    ),
  ).toBe(
    [
      '(deny file-read* process-exec* (subpath "/Users"))',
      '(deny network-outbound (remote unix-socket (subpath "/Users")))',
      '(allow file-read* (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db"))',
      '(allow file-read-metadata (literal "/Users/u/repo") (literal "/Users/u") (literal "/Users"))',
      '(allow file-read* process-exec* (subpath "/Users/u/repo/checkout"))',
      '(allow network-outbound (remote unix-socket (subpath "/Users/u/repo/checkout")))',
      '(deny file-write*) (allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (regex #"^/dev/fd/[0-9]+$"))',
      '(allow file-write* (subpath "/Users/u/repo/checkout"))',
      '(deny file-write* (subpath "/Users/u/repo/checkout/bin"))',
      '(deny file-write-unlink (literal "/Users/u/repo/checkout"))',
      `(deny file-write* (regex #"${hostConfigurationPattern("/Users/u/repo/checkout")}"))`,
      '(deny file-read* file-write* process-exec* (subpath "/Users/u/repo/checkout/state"))',
      '(deny network-outbound (remote unix-socket (subpath "/Users/u/repo/checkout/state")))',
    ].join(" "),
  )
})

test("every writable root, and every directory inside one above a read-only path or a mask, is pinned in place", () => {
  const profile = seatbeltProfile({
    hidden: [],
    exposed: [],
    writes: [
      { path: "/build", writable: true },
      { path: "/tools", writable: true },
      { path: "/tools/install/cache", writable: false },
      { path: "/outside/held", writable: false },
    ],
    masks: ["/build/a/b/state", "/elsewhere/state"],
  })
  // Renaming one of these would carry a protected path out from under the rule that names it.
  expect(profile).toContain(
    '(deny file-write-unlink (literal "/build") (literal "/tools") (literal "/tools/install") (literal "/build/a/b") (literal "/build/a")) (deny file-write* (regex',
  )
  // Nothing outside a writable tree needs a pin: no rename there is allowed in the first place.
  expect(profile).not.toContain('(literal "/outside")')
  expect(profile).not.toContain('(literal "/elsewhere")')
  expect(
    seatbeltProfile({ hidden: [], exposed: [], writes: [], masks: ["/elsewhere/state"] }),
  ).not.toContain("file-write-unlink")
})

test("a path a profile cannot name safely is refused, and no profile is built", () => {
  const view = (path: string) => () =>
    seatbeltProfile({ hidden: [], exposed: [], writes: [{ path, writable: true }], masks: [] })
  for (const path of ["/repo/a\nb", "/repo/a\u0000b", "/repo/a\u007fb", "relative/tree"]) {
    expect(view(path)).toThrow("cannot be named in a macOS sandbox profile")
    expect(view(path)).toThrow("no sandboxed shell was built")
  }
  // A quote and a backslash are named, escaped.
  expect(view('/repo/a"b\\c')()).toContain('(allow file-write* (subpath "/repo/a\\"b\\\\c"))')
})

test("a linked role's profile keeps the shared Git directory read-only, and a mask holding the checkout leaves the checkout reachable", () => {
  const profile = roleSeatbeltProfile(
    LINKED,
    {
      hidden: [],
      writable: ["/build"],
      held: ["/build/bin"],
      scratch: "/build/tmp",
      masks: [
        { path: "/repo", kind: "directory" },
        { path: "/build/state", kind: "directory" },
      ],
    },
    "/Users/u",
  )
  // The mask that holds the checkout is a hidden root, with the role's own trees shown again inside it.
  expect(profile).toContain('(deny file-read* process-exec* (subpath "/repo"))')
  expect(profile).toContain(
    '(allow file-read* process-exec* (subpath "/repo/.git") (subpath "/repo/.makina/checkout") (subpath "/repo/.git/wt") (subpath "/build") (subpath "/build/bin") (subpath "/build/tmp"))',
  )
  expect(profile).toContain(
    '(allow file-write* (subpath "/repo/.makina/checkout")) (deny file-write* (subpath "/repo/.git")) (allow file-write* (subpath "/repo/.git/wt")) (allow file-write* (subpath "/build")) (deny file-write* (subpath "/build/bin")) (allow file-write* (subpath "/build/tmp"))',
  )
  // Every other mask, and the home's keychains, are denied last.
  expect(
    profile.endsWith(
      '(deny file-read* file-write* process-exec* (subpath "/build/state") (subpath "/Users/u/Library/Keychains")) (deny network-outbound (remote unix-socket (subpath "/build/state") (subpath "/Users/u/Library/Keychains")))',
    ),
  ).toBe(true)
})

test("the environment reaches a Seatbelt shell through an inherited descriptor: no value is in the command", () => {
  const environment = Object.fromEntries([
    ["ROLE_MARK", "a secret value"],
    ["EMPTY", ""],
  ])
  expect(environmentFileContent(environment, "macos")).toBe("ROLE_MARK\0a secret value\0EMPTY\0\0")
  expect(environmentFileContent(environment, "linux")).toBe(environmentArguments(environment))
  expect(environmentFileContent(environment, "wsl")).toBe(environmentArguments(environment))
  const command = seatbeltShell("(version 1)", BASH_PROGRAM, "echo hi", "/state/shell-environment")
  expect(command).toBe(
    `${SEATBELT_PROGRAM} -p '(version 1)' /usr/bin/env -i '${BASH_PROGRAM}' -c ${shellQuote(ENVIRONMENT_LOADER)} makina-shell '${BASH_PROGRAM}' 'echo hi' 9< '/state/shell-environment'; exit $?`,
  )
  expect(command).not.toContain("a secret value")
  expect(seatbeltShell("(version 1)", BASH_PROGRAM, "echo hi", undefined)).toBe(
    `${SEATBELT_PROGRAM} -p '(version 1)' '${BASH_PROGRAM}' -c 'echo hi'; exit $?`,
  )
})

test("each platform's probes and messages name its own mechanism", () => {
  expect(plainProbeCommand(["--clearenv"], "linux")).toBe(plainSandboxProbeCommand(["--clearenv"]))
  expect(checkoutOnlyProbeCommand(["--clearenv"], "wsl")).toBe(
    checkoutOnlySandboxProbeCommand(["--clearenv"]),
  )
  expect(plainProbeCommand(["--clearenv"], "macos")).toBe(seatbeltProbeCommand())
  expect(checkoutOnlyProbeCommand([], "macos")).toBe(seatbeltProbeCommand())
  expect(
    seatbeltProbeCommand().startsWith(`${SEATBELT_PROGRAM} -p '(version 1) (allow default) `),
  ).toBe(true)
  expect(seatbeltProbeCommand().endsWith(" /usr/bin/true")).toBe(true)
  // The probe's profile holds every kind of rule a role's profile can, the pin among them.
  expect(seatbeltProbeCommand()).toContain("(deny file-write-unlink (literal ")
  expect(seatbeltProbeCommand()).toContain(
    "(deny user-preference-read) (deny user-preference-write)",
  )
  expect(sandboxMechanism("linux")).toBe("bubblewrap")
  expect(sandboxMechanism("macos")).toBe("Seatbelt")
})
