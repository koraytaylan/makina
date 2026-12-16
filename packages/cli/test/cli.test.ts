/** The command line: help, version, unknown commands, and the host an install or uninstall serves. */
import { expect, spyOn, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { CLAUDE_CODE_PLUGIN_DIRS_KEY } from "@makina/core/externalKeys.ts"
import { pathPresent, unlessMissing } from "@makina/core/fsPath.ts"
import { revParse } from "@makina/core/gitRepository.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { type CliContext, FAILURE_EXIT_CODE, runCommandLine } from "../src/cli.ts"
import { readCliManifest } from "../src/cliManifest.ts"
import type { DoctorProbes } from "../src/doctor.ts"
import { pointerPath } from "../src/pluginEntries.ts"
import { checkoutSource } from "../src/snapshotSource.ts"
import { COMPLETE_MARKER, type SnapshotPaths } from "../src/snapshotStore.ts"
import {
  checkout,
  commitRevision,
  deployLeftovers,
  pluginDirs,
  pluginEntries,
  SECOND_REVISION,
  writeSettings,
} from "./pluginSnapshotFixtures.ts"

const fixture = scratchDirectories("makina-cli-")

/** The host programs the fixture's search path holds: Claude Code's alone. */
const FOUND_PROGRAMS: Readonly<Record<string, string>> = { claude: "/bin/claude" }

/** Probes no command but the doctor reads; the doctor has its own suite. */
const UNUSED_PROBES: DoctorProbes = {
  platform: "linux",
  bunVersion: "9.9.9",
  gitVersion: () => Promise.resolve("git version 9"),
  sandbox: () => Promise.resolve({ plain: true, checkoutOnly: true }),
  find: () => Promise.resolve(undefined),
}

/** A context over `paths`, with a terminal that answers `answer` and records each question it is asked. */
async function context(
  paths: SnapshotPaths,
  answer: string | undefined,
): Promise<{ context: CliContext; asked: string[] }> {
  const asked: string[] = []
  return {
    asked,
    context: {
      paths,
      source: checkoutSource(paths.repository),
      terminal: answer !== undefined,
      ask: (question) => {
        asked.push(question)
        return Promise.resolve(answer ?? "")
      },
      find: (program) => Promise.resolve(FOUND_PROGRAMS[program]),
      manifest: await readCliManifest(),
      probes: UNUSED_PROBES,
      auth: { secret: () => Promise.reject(new Error("no secret is asked here")), environment: {} },
    },
  }
}

test("help, its flag and no command at all list the commands; version and its flag print the manifest's version", async () => {
  const { context: cli } = await context(await checkout(fixture), undefined)
  const help = await runCommandLine([], cli)
  expect(help.code).toBe(0)
  expect(help.stdout.join("\n")).toContain("makina install [claude|opencode|all]")
  expect(help.stdout.join("\n")).toContain("makina doctor")
  expect(help.stdout.join("\n")).toContain("makina update [claude|opencode|all]")
  expect(await runCommandLine(["help"], cli)).toEqual(help)
  expect(await runCommandLine(["--help"], cli)).toEqual(help)
  const { version } = await readCliManifest()
  expect(await runCommandLine(["version"], cli)).toEqual({ stdout: [version], stderr: [], code: 0 })
  expect(await runCommandLine(["--version"], cli)).toEqual({
    stdout: [version],
    stderr: [],
    code: 0,
  })
})

test("an unknown command is refused with the help", async () => {
  const { context: cli } = await context(await checkout(fixture), undefined)
  const outcome = await runCommandLine(["instal"], cli)
  expect(outcome.code).toBe(FAILURE_EXIT_CODE)
  expect(outcome.stderr[0]).toBe("refused: makina has no command instal.")
  expect(outcome.stderr.join("\n")).toContain("makina uninstall [claude|opencode|all]")
})

test("install with no host and no terminal, an unknown host or two hosts is refused naming the three forms, and changes nothing", async () => {
  const paths = await checkout(fixture)
  const { context: cli } = await context(paths, undefined)
  const forms = "run makina install claude, makina install opencode, makina install all"
  const refusals: [string[], string][] = [
    [
      ["install"],
      `refused: makina install needs a host when no terminal can answer for it; ${forms}`,
    ],
    [["install", "vscode"], `refused: vscode is not a host makina knows; ${forms}`],
    [["install", "claude", "opencode"], `refused: makina install takes at most one host; ${forms}`],
  ]
  const outcomes = await Promise.all(refusals.map(([argv]) => runCommandLine(argv, cli)))
  expect(outcomes).toEqual(
    refusals.map(([, refusal]) => ({ stdout: [], stderr: [refusal], code: FAILURE_EXIT_CODE })),
  )
  expect(await deployLeftovers(paths)).toEqual([])
})

test("install with no host asks once at a terminal, showing which host programs are on PATH, and installs the answer", async () => {
  const paths = await checkout(fixture)
  const { context: cli, asked } = await context(paths, " Both \n")
  const outcome = await runCommandLine(["install"], cli)
  expect(asked).toHaveLength(1)
  expect(asked[0]).toContain("claude    Claude Code (found at /bin/claude)")
  expect(asked[0]).toContain("opencode  OpenCode (opencode is not on PATH)")
  expect(outcome.code).toBe(0)
  const [installed = ""] = outcome.stdout
  const snapshot = installed.slice("Installed makina in ".length, -1)
  expect(await pluginDirs(paths.claudeSettings)).toEqual(pluginEntries(snapshot))
  expect(outcome.stdout).toContain(
    "OpenCode is not on PATH (no opencode program); it loads makina once it is installed.",
  )
  expect(outcome.stdout.at(-1)).toBe(
    "Next: start a new Claude Code session or restart OpenCode, then run /makina-init in a repository to set makina up there.",
  )
})

test("an answer that names no host is refused and installs nothing", async () => {
  const paths = await checkout(fixture)
  const { context: cli } = await context(paths, "everything")
  const outcome = await runCommandLine(["install"], cli)
  expect(outcome.stderr).toEqual([
    'refused: "everything" names no host, so nothing changed; run makina install claude, makina install opencode, makina install all',
  ])
  expect(await deployLeftovers(paths)).toEqual([])
})

test("install for one host reports that host alone; uninstall reports what it removed and what a running session keeps", async () => {
  const paths = await checkout(fixture)
  await writeSettings(paths, Object.fromEntries([[CLAUDE_CODE_PLUGIN_DIRS_KEY, "/other"]]))
  const { context: cli } = await context(paths, undefined)
  const installed = await runCommandLine(["install", "opencode"], cli)
  expect(installed.stdout.join("\n")).not.toContain("Claude Code:")
  expect(installed.stdout).toContain(
    `OpenCode: the plugin entries in ${paths.entryDir} load it when OpenCode starts.`,
  )
  const removed = await runCommandLine(["uninstall", "all"], cli)
  expect(removed.code).toBe(0)
  expect(removed.stdout[0]).toBe(
    `Claude Code: ${paths.claudeSettings} named no makina folder, so it is unchanged.`,
  )
  expect(removed.stdout[1]).toContain("a running OpenCode keeps it until then.")
  expect(await readFile(paths.claudeSettings, "utf8")).toContain("/other")
})

test("install with no host updates each host makina is installed for, without asking, with or without a terminal", async () => {
  const cases = [
    ["claude", "Claude Code", " To add the other host, run makina install all."],
    ["opencode", "OpenCode", " To add the other host, run makina install all."],
    ["all", "Claude Code and OpenCode", ""],
  ] as const
  await forEachSequentially(cases, async ([host, named, more]) => {
    const paths = await checkout(fixture)
    const first = await context(paths, undefined)
    expect((await runCommandLine(["install", host], first.context)).code).toBe(0)
    await commitRevision(paths.repository, SECOND_REVISION)
    await forEachSequentially([undefined, "opencode"], async (answer) => {
      const { context: cli, asked } = await context(paths, answer)
      const updated = await runCommandLine(["install"], cli)
      expect(updated.code).toBe(0)
      expect(asked).toEqual([])
      expect(updated.stdout[0]).toBe(
        `makina was already installed for ${named}, so this updates it there.${more}`,
      )
    })
    const snapshot = join(paths.snapshotHome, await revParse(paths.repository, "HEAD"))
    expect(await pathPresent(join(paths.entryDir, "index.ts"))).toBe(host !== "claude")
    const pointer = await unlessMissing(readFile(pointerPath(paths), "utf8"), "")
    expect(pointer.trim().endsWith(snapshot)).toBe(host !== "claude")
    const listed = await unlessMissing(pluginDirs(paths.claudeSettings), [])
    expect(listed).toEqual(pluginEntries(snapshot).filter(() => host !== "opencode"))
  })
})

test("install with no host where the Claude Code settings cannot be read is refused and changes nothing; a named host still installs", async () => {
  const paths = await checkout(fixture)
  await mkdir(dirname(paths.claudeSettings), { recursive: true })
  await writeFile(paths.claudeSettings, "not json")
  const { context: cli, asked } = await context(paths, "opencode")
  const outcome = await runCommandLine(["install"], cli)
  expect(outcome.code).toBe(FAILURE_EXIT_CODE)
  expect(outcome.stderr[0]).toContain(
    "makina cannot tell which hosts it is installed for, so nothing changed",
  )
  expect(asked).toEqual([])
  expect(await readFile(paths.claudeSettings, "utf8")).toBe("not json")
  expect(await deployLeftovers(paths)).toEqual([])
  expect((await runCommandLine(["install", "opencode"], cli)).code).toBe(0)
})

test("an unsupported Bun refuses install, update, uninstall, and auth while doctor still runs", async () => {
  const paths = await checkout(fixture)
  const { context: cli } = await context(paths, undefined)
  const oldBun = { ...cli, bunVersion: "1.0.0" }
  await forEachSequentially(
    [
      ["install", "opencode"],
      ["update", "opencode"],
      ["uninstall", "opencode"],
      ["auth", "login", "github"],
    ],
    async (words) => {
      const outcome = await runCommandLine(words, oldBun)
      expect(outcome.code).toBe(FAILURE_EXIT_CODE)
      expect(outcome.stderr[0]).toContain("makina runs on Bun")
    },
  )
  expect(await deployLeftovers(paths)).toEqual([])
  const doc = await runCommandLine(["doctor"], oldBun)
  expect(doc.stderr).toEqual([])
  expect(doc.stdout[0]).toContain("Platform:")
})

test("native Windows platform refuses install, update, uninstall, and auth while version/help still run", async () => {
  const paths = await checkout(fixture)
  const { context: cli } = await context(paths, undefined)
  const win = { ...cli, platform: "windows" as const }
  await forEachSequentially(
    [
      ["install", "opencode"],
      ["update", "opencode"],
      ["uninstall", "opencode"],
      ["auth", "login", "github"],
    ],
    async (words) => {
      const outcome = await runCommandLine(words, win)
      expect(outcome.code).toBe(FAILURE_EXIT_CODE)
      expect(outcome.stderr[0]).toContain("Windows")
    },
  )
  expect(await deployLeftovers(paths)).toEqual([])
  expect((await runCommandLine(["version"], win)).code).toBe(0)
})

test("failed snapshot cleanup warns after a successful install or uninstall and keeps the new host state", async () => {
  const paths = await checkout(fixture)
  const { context: cli } = await context(paths, undefined)
  const { length } = await revParse(paths.repository, "HEAD")
  const leftover = join(paths.snapshotHome, "a".repeat(length))
  await mkdir(leftover, { recursive: true })
  const files = await import("@makina/core/fsPath.ts")
  const original = files.lstatIfPresent
  const probe = spyOn(files, "lstatIfPresent").mockImplementation((path) => {
    if (path === join(leftover, COMPLETE_MARKER)) {
      return Promise.reject(new Error("cleanup probe failed"))
    }
    return original(path)
  })
  try {
    await forEachSequentially(["install", "uninstall"], async (command) => {
      const result = await runCommandLine([command, "opencode"], cli)
      expect(result.code).toBe(0)
      expect(result.stdout.join("\n")).toContain(
        `Could not clean up old snapshots in ${paths.snapshotHome} (cleanup probe failed)`,
      )
      expect(await pathPresent(pointerPath(paths))).toBe(command === "install")
      expect(await pathPresent(join(paths.entryDir, "index.ts"))).toBe(command === "install")
      expect(await pathPresent(leftover)).toBe(true)
    })
  } finally {
    probe.mockRestore()
  }
})
