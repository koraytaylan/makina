/** `makina doctor`: each finding marked and worded, and success only when nothing blocks a run. */
import { expect, test } from "bun:test"
import { link, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { readFactoryConfigText, writeFactoryConfigText } from "@makina/core/config.ts"
import {
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY,
  CLAUDE_CODE_PLUGIN_DIRS_KEY,
  MAKINA_ROLE_RUNTIME_KEY,
} from "@makina/core/externalKeys.ts"
import { ROLE_RUNTIME_PROCESS } from "@makina/core/roleRuntimeSetting.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { GUARD_PLUGIN_FOLDER } from "../src/claudeSettings.ts"
import { readCliManifest, versionAtLeast } from "../src/cliManifest.ts"
import { type DoctorProbes, runDoctor } from "../src/doctor.ts"
import { installedHosts } from "../src/installedHosts.ts"
import { pointerPath } from "../src/pluginEntries.ts"
import { installSnapshot } from "../src/snapshotInstall.ts"
import { checkout, writeSettings } from "./pluginSnapshotFixtures.ts"

const fixture = scratchDirectories("makina-doctor-")

/** How many lines open a report: the platform, Bun and Git. */
const MACHINE_LINES = 3
/** Where the Git line stands in a report. */
const GIT_LINE = 2
/** Where the role sandbox line stands in a report. */
const SANDBOX_LINE = 3
/** A version of three numbers. */
const DOTTED_VERSION = /^\d+\.\d+\.\d+$/u
/** The oldest Bun these reports judge against. */
const MINIMUM_BUN = "1.4.5"

/** A machine where everything works and both host programs are on PATH; each test changes what it judges. */
function healthy(changes: Partial<DoctorProbes> = {}): DoctorProbes {
  return {
    platform: "linux",
    bunVersion: "1.4.5",
    gitVersion: () => Promise.resolve("git version 2.50.0"),
    sandbox: () => Promise.resolve({ plain: true, checkoutOnly: true }),
    find: (program) => Promise.resolve(`/usr/bin/${program}`),
    ...changes,
  }
}

test("a machine where makina is installed for both hosts reports each finding ok and nothing to fix", async () => {
  const paths = await checkout(fixture)
  const snapshot = await installSnapshot(paths)
  const report = await runDoctor(paths, MINIMUM_BUN, healthy())
  expect(report.ok).toBe(true)
  expect(report.lines).toEqual([
    "ok    Platform: Linux.",
    "ok    Bun: 1.4.5.",
    "ok    Git: git version 2.50.0.",
    "ok    Role sandbox: role shells are sandboxed here.",
    `ok    Claude Code (claude at /usr/bin/claude) loads makina from ${snapshot}, ${snapshot}/packages/claude-guard, named in CLAUDE_CODE_PLUGIN_DIRS of ${paths.claudeSettings}.`,
    `ok    OpenCode (opencode at /usr/bin/opencode) loads makina from ${snapshot}, through the entries in ${paths.entryDir}.`,
    "Nothing blocks a run: start a session in a repository and run /makina-init.",
  ])
})

test("doctor shows effective settings from the invoking checkout without printing gate commands", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const probes = healthy({ invocationDirectory: join(paths.repository, "packages") })
  await writeFactoryConfigText(
    paths.repository,
    `concurrency = 4
[github]
token_env = "GITHUB_TOKEN"
[delivery]
kind = "pull_request"
[models]
developer = "custom"
[[gates]]
name = "lint"
command = "echo private-command"
scope = "task"
[[gates]]
name = "build"
command = "bun run build"`,
  )
  const report = await runDoctor(paths, MINIMUM_BUN, probes)
  expect(report.ok).toBe(true)
  const text = report.lines.join("\n")
  expect(text).toContain("pull_request via origin")
  expect(text).toContain("concurrency 4")
  expect(text).toContain("architect inherit, developer custom, reviewer inherit")
  expect(text).toContain("lint (task), build (integration)")
  expect(text).not.toContain("private-command")
  expect(text).not.toContain("GITHUB_TOKEN")
})

test("doctor reports Claude Code capacity separately and respects an increased subagent limit", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const probes = healthy({ invocationDirectory: paths.repository })
  const settings = "concurrency = 4\n"
  await writeFactoryConfigText(paths.repository, settings)
  const check = (limit: string, runtime?: string) =>
    withEnv(
      {
        [CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY]: limit,
        [MAKINA_ROLE_RUNTIME_KEY]: runtime,
      },
      () => runDoctor(paths, MINIMUM_BUN, probes),
    )
  const blocked = await check("3")
  expect(blocked.ok).toBe(false)
  expect(blocked.lines.join("\n")).toContain("fix   Claude Code allows 3 concurrent roles")
  expect(blocked.lines.join("\n")).toContain("ok    OpenCode")
  expect((await check("4")).ok).toBe(true)
  expect((await check("3", ROLE_RUNTIME_PROCESS)).ok).toBe(true)
  const invalid = await check("4", "unknown")
  expect(invalid.ok).toBe(false)
  expect(invalid.lines.join("\n")).toContain(MAKINA_ROLE_RUNTIME_KEY)
  expect(await readFactoryConfigText(paths.repository)).toBe(settings)
})

test("Claude Code limits never block an OpenCode-only install", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths, { host: "opencode" })
  const settings = "concurrency = 4\n"
  await writeFactoryConfigText(paths.repository, settings)
  const report = await withEnv({ [CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS_KEY]: "3" }, () =>
    runDoctor(paths, MINIMUM_BUN, healthy({ invocationDirectory: paths.repository })),
  )
  expect(report.ok).toBe(true)
  expect(await readFactoryConfigText(paths.repository)).toBe(settings)
})

test("doctor refuses invalid factory settings without changing them", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const probes = healthy({ invocationDirectory: paths.repository })
  const invalid = '[delivry]\nkind = "pull_request"\n'
  await writeFactoryConfigText(paths.repository, invalid)
  const report = await runDoctor(paths, MINIMUM_BUN, probes)
  expect(report.ok).toBe(false)
  expect(report.lines.join("\n")).toContain("delivry is not a setting")
  expect(await readFactoryConfigText(paths.repository)).toBe(invalid)
})

test("native Windows, an old Bun and a Git that does not run each block a run and say what to do", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const report = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({
      platform: "windows",
      bunVersion: "1.3.9",
      gitVersion: () => Promise.reject(new Error("spawn git ENOENT")),
    }),
  )
  expect(report.ok).toBe(false)
  expect(report.lines.slice(0, MACHINE_LINES)).toEqual([
    "fix   Platform: Windows. makina does not run on Windows itself; install WSL 2 and run makina inside its Linux.",
    "fix   Bun: 1.3.9, older than the 1.4.5 makina needs; run bun upgrade (see https://bun.sh).",
    "fix   Git: it did not run (spawn git ENOENT); install Git and run makina doctor again.",
  ])
  expect(report.lines.at(-1)).toBe(
    "makina cannot run here yet: fix each line marked fix, then run makina doctor again.",
  )
})

test("a Git older than makina needs blocks a run, and a version line that names no version is only noted", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const old = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({ gitVersion: () => Promise.resolve("git version 2.34.1 (Apple Git-137)") }),
  )
  expect(old.ok).toBe(false)
  expect(old.lines[GIT_LINE]).toBe(
    "fix   Git: 2.34.1, older than the 2.39 makina needs; upgrade Git and run makina doctor again.",
  )
  const oldest = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({ gitVersion: () => Promise.resolve("git version 2.39.5") }),
  )
  expect(oldest.lines[GIT_LINE]).toBe("ok    Git: git version 2.39.5.")
  const unnamed = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({ gitVersion: () => Promise.resolve("git from a vendor") }),
  )
  expect(unnamed.ok).toBe(true)
  expect(unnamed.lines[GIT_LINE]).toBe(
    "note  Git: git from a vendor. Its version could not be read; makina needs Git 2.39 or later.",
  )
})

test("with no role sandbox Claude Code cannot run, but OpenCode still can, so the doctor notes it and passes", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const report = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({ sandbox: () => Promise.resolve({ plain: false, checkoutOnly: false }) }),
  )
  expect(report.ok).toBe(true)
  expect(report.lines[SANDBOX_LINE]).toBe(
    "note  Role sandbox: a role's checkout-only sandbox cannot be made here, so Claude Code roles do not start; OpenCode role shells run with plain write confinement. On Linux, install bubblewrap and allow unprivileged user namespaces.",
  )
  expect(report.lines[4]).toEndWith("but its roles cannot start without the role sandbox.")
})

test("on macOS a role sandbox that cannot be made names Seatbelt's cause, never bubblewrap", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const report = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({
      platform: "macos",
      sandbox: () => Promise.resolve({ plain: false, checkoutOnly: false }),
    }),
  )
  expect(report.ok).toBe(true)
  expect(report.lines[SANDBOX_LINE]).toBe(
    "note  Role sandbox: a role's checkout-only sandbox cannot be made here, so Claude Code roles do not start; OpenCode role shells run with plain write confinement. On macOS a sandbox cannot be created inside another one: run makina outside any sandbox, and check that /usr/bin/sandbox-exec runs.",
  )
})

test("no host with makina installed, a host missing from PATH, a probe that could not tell and unreadable settings block a run", async () => {
  const paths = await checkout(fixture)
  const snapshot = await installSnapshot(paths, { host: "opencode" })
  await writeSettings(paths, {})
  await writeFile(paths.claudeSettings, "not json")
  const report = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({
      sandbox: () => Promise.reject(new Error("the probe timed out")),
      find: () => Promise.resolve(undefined),
    }),
  )
  expect(report.ok).toBe(false)
  expect(report.lines.slice(MACHINE_LINES)).toEqual([
    "note  Role sandbox: the probe could not tell whether role shells can be sandboxed (the probe timed out); run makina doctor again.",
    `note  Claude Code (no claude program on PATH): ${paths.claudeSettings} is not a JSON object; makina left it unchanged.`,
    `note  OpenCode (no opencode program on PATH) loads makina from ${snapshot}, through the entries in ${paths.entryDir}; install OpenCode to use it.`,
    "fix   No host can run makina here yet: run makina install for a host on PATH, installing Claude Code or OpenCode first if neither is.",
    "makina cannot run here yet: fix each line marked fix, then run makina doctor again.",
  ])
})

/** Where the Claude Code and OpenCode lines stand in a report. */
const CLAUDE_LINE = 4
const OPENCODE_LINE = 5

test("a snapshot that no longer exists blocks a run on each host that names it and says to install again", async () => {
  const paths = await checkout(fixture)
  const snapshot = await installSnapshot(paths)
  await rm(snapshot, { recursive: true })
  const report = await runDoctor(paths, MINIMUM_BUN, healthy())
  expect(report.ok).toBe(false)
  expect(report.lines.slice(CLAUDE_LINE, OPENCODE_LINE + 1)).toEqual([
    `fix   Claude Code (claude at /usr/bin/claude): ${CLAUDE_CODE_PLUGIN_DIRS_KEY} of ${paths.claudeSettings} names makina folders that no longer exist (${snapshot}, ${join(snapshot, GUARD_PLUGIN_FOLDER)}); run makina install claude.`,
    `fix   OpenCode (opencode at /usr/bin/opencode): the entries in ${paths.entryDir} name no makina snapshot that exists; run makina install opencode.`,
  ])
})

test("OpenCode entries whose pointer is gone block a run and say to install again", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths, { host: "opencode" })
  await rm(pointerPath(paths))
  const report = await runDoctor(paths, MINIMUM_BUN, healthy())
  expect(report.ok).toBe(false)
  expect(report.lines[OPENCODE_LINE]).toBe(
    `fix   OpenCode (opencode at /usr/bin/opencode): the entries in ${paths.entryDir} name no makina snapshot that exists; run makina install opencode.`,
  )
})

test("sandboxAdvice reports WSL 2 on Windows and platform guidance on other systems", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  const win = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({
      platform: "windows",
      sandbox: () => Promise.resolve({ plain: false, checkoutOnly: false }),
    }),
  )
  expect(win.lines[SANDBOX_LINE]).toContain("WSL 2")
  const other = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({
      platform: "other",
      sandbox: () => Promise.resolve({ plain: false, checkoutOnly: false }),
    }),
  )
  expect(other.lines[SANDBOX_LINE]).toContain("Linux (with bubblewrap) or macOS (with Seatbelt)")
})

test("settings an install would refuse to rewrite, such as a hard-linked file, are still read for what Claude Code loads", async () => {
  const paths = await checkout(fixture)
  const snapshot = await installSnapshot(paths, { host: "claude" })
  await link(paths.claudeSettings, join(paths.claudeSettings, "..", "settings.backup.json"))
  const report = await runDoctor(paths, MINIMUM_BUN, healthy())
  expect(report.ok).toBe(true)
  expect(report.lines[CLAUDE_LINE]).toBe(
    `ok    Claude Code (claude at /usr/bin/claude) loads makina from ${snapshot}, ${join(snapshot, GUARD_PLUGIN_FOLDER)}, named in ${CLAUDE_CODE_PLUGIN_DIRS_KEY} of ${paths.claudeSettings}.`,
  )
})

test("versions compare number by number, a pre-release tag aside, and the manifest names the oldest Bun", async () => {
  expect(versionAtLeast("1.4.5", "1.4.5")).toBe(true)
  expect(versionAtLeast("1.10.0", "1.4.5")).toBe(true)
  expect(versionAtLeast("2.0", "1.4.5")).toBe(true)
  expect(versionAtLeast("1.4.6-canary.1", "1.4.5")).toBe(true)
  expect(versionAtLeast("1.4.4", "1.4.5")).toBe(false)
  expect(versionAtLeast("1.3.99", "1.4.5")).toBe(false)
  expect((await readCliManifest()).minimumBun).toMatch(DOTTED_VERSION)
})

test("a command line manifest with no version or no engines.bun of the form >=x.y.z is refused", async () => {
  const scratch = await fixture()
  const manifest = `${scratch}/package.json`
  await writeFile(manifest, JSON.stringify({ version: "1.0.0", engines: { bun: "^1.4.5" } }))
  await expect(readCliManifest(manifest)).rejects.toThrow(
    `refused: ${manifest} declares no version or no engines.bun of the form >=x.y.z; reinstall makina`,
  )
})

test("runDoctor overlaps sandbox and host find probes concurrently", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  let releaseSandbox!: () => void
  let releaseFind!: () => void
  let arrived = 0
  const bump = (): void => {
    arrived += 1
    if (arrived === 2) {
      releaseSandbox()
      releaseFind()
    }
  }
  const report = await runDoctor(
    paths,
    MINIMUM_BUN,
    healthy({
      sandbox: async () => {
        await new Promise<void>((resolve) => {
          releaseSandbox = resolve
          bump()
        })
        return { plain: true, checkoutOnly: true }
      },
      find: async (program) => {
        if (program === "opencode") {
          await new Promise<void>((resolve) => {
            releaseFind = resolve
            bump()
          })
        }
        return `/usr/bin/${program}`
      },
    }),
  )
  expect(report.ok).toBe(true)
})

test("incomplete plugin pairs, gone live guard entries, and partial OpenCode entries are caught", async () => {
  const paths = await checkout(fixture)
  await installSnapshot(paths)
  await rm(join(paths.entryDir, "tui.ts"))
  expect(await installedHosts(paths)).toBe("all")
  const partialOpenCode = await runDoctor(paths, MINIMUM_BUN, healthy())
  expect(partialOpenCode.ok).toBe(false)
  expect(partialOpenCode.lines[OPENCODE_LINE]).toContain("incomplete or mixed (tui.ts)")

  const pairOnly = await checkout(fixture)
  const pairSnapshot = await installSnapshot(pairOnly, { host: "claude" })
  await writeSettings(pairOnly, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, pairSnapshot]]))
  const incomplete = await runDoctor(pairOnly, MINIMUM_BUN, healthy())
  expect(incomplete.ok).toBe(false)
  expect(incomplete.lines[CLAUDE_LINE]).toContain("plugin pair")

  const liveBroken = await checkout(fixture)
  await rm(join(liveBroken.repository, GUARD_PLUGIN_FOLDER), { recursive: true })
  await writeSettings(
    liveBroken,
    Object.fromEntries([
      [
        CLAUDE_CODE_PLUGIN_DIRS_KEY,
        [liveBroken.repository, join(liveBroken.repository, GUARD_PLUGIN_FOLDER)].join(":"),
      ],
    ]),
  )
  const missingLiveGuard = await runDoctor(liveBroken, MINIMUM_BUN, healthy())
  expect(missingLiveGuard.ok).toBe(false)
  expect(missingLiveGuard.lines[CLAUDE_LINE]).toContain("no longer exist")
})

test.each([
  ["packages/opencode/index.ts", OPENCODE_LINE],
  ["packages/opencode/tui.ts", OPENCODE_LINE],
  ["packages/claude-guard/.claude-plugin/plugin.json", CLAUDE_LINE],
  ["packages/claude/src/register.ts", CLAUDE_LINE],
  ["packages/claude/src/server.ts", CLAUDE_LINE],
  ["packages/claude/src/attach.ts", CLAUDE_LINE],
  ["node_modules/@makina/core", OPENCODE_LINE],
] as const)(
  "doctor detects a missing %s despite the marker and reinstall repairs it",
  async (file, line) => {
    const paths = await checkout(fixture)
    const snapshot = await installSnapshot(paths)
    await rm(join(snapshot, file))
    const broken = await runDoctor(paths, MINIMUM_BUN, healthy())
    expect(broken.ok).toBe(false)
    expect(broken.lines[line]).toContain(file)
    expect(await installSnapshot(paths)).toBe(snapshot)
    expect((await runDoctor(paths, MINIMUM_BUN, healthy())).ok).toBe(true)
  },
)
