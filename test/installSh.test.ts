/**
 * `install.sh`, run by the system's `sh` against a mirror on disk laid out as the releases of a repository are: which
 * release it takes, what it passes to the command line, that the command line can ask the person a question even
 * when the script arrives on standard input, and that a download it cannot trust or install runs nothing and every run
 * leaves no temporary folder behind.
 */
import { expect, test } from "bun:test"
import { chmod, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { MAKINA_DOCTOR_DIRECTORY_KEY, PATH_KEY } from "@makina/core/externalKeys.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { within } from "@makina/core/test/timing.ts"
import { RELEASE_TARBALL } from "../scripts/releaseAssets.ts"
import {
  ANSWER,
  fixture,
  install,
  leftIn,
  machine,
  mirrorWith,
  publish,
  QUESTION,
  SCRIPT,
  SCRIPT_TEST_MS,
  STUB_FAILURE,
  wanting,
} from "./installShHarness.ts"

/** Longest the script may take to ask its question and end once answered. */
const ANSWER_TIMEOUT_MS = 15_000
/** How many hexadecimal digits a SHA-256 has. */
const SHA256_DIGITS = 64
const EXECUTABLE_MODE = 0o755

test(
  "with no words the script installs the latest release from an empty directory, and removes what it downloaded",
  async () => {
    const mirror = await mirrorWith([])
    const run = await install(mirror)
    expect(run.stdout).toContain(
      `makina: downloading file://${mirror}/releases/latest/download/${RELEASE_TARBALL}`,
    )
    expect(run.stdout).toContain("stub latest: install (0 files beside it)")
    expect({ code: run.code, left: run.left }).toEqual({ code: 0, left: [] })
  },
  SCRIPT_TEST_MS,
)

test(
  "fed to sh on standard input, the script passes its words to the command line and ends with its status",
  async () => {
    const mirror = await mirrorWith([])
    const piped = await readFile(SCRIPT, "utf8")
    const run = await install(mirror, { piped, words: ["uninstall", "all"] })
    expect(run.stdout).toContain("stub latest: uninstall all")
    expect(run.code).toBe(0)
    const failed = await install(mirror, { piped, words: ["fail"] })
    expect({ code: failed.code, left: failed.left }).toEqual({ code: STUB_FAILURE, left: [] })
  },
  SCRIPT_TEST_MS,
)

test(
  "fed to sh at a terminal, as `curl | sh` is, the command line asks its question and reads the person's answer",
  async () => {
    const { home, temporary, env } = await machine(await mirrorWith([]))
    const decoder = new TextDecoder()
    let shown = ""
    let answered = false
    const child = Bun.spawn(["/bin/sh", "-c", 'cat "$0" | /bin/sh -s -- ask', SCRIPT], {
      cwd: home,
      env,
      terminal: {
        data: (terminal, data) => {
          shown += decoder.decode(data, { stream: true })
          if (!answered && shown.includes(QUESTION)) {
            answered = true
            terminal.write(`${ANSWER}\r`)
          }
        },
      },
    })
    try {
      expect(await within(child.exited, "the script's end", ANSWER_TIMEOUT_MS)).toBe(0)
    } finally {
      child.kill()
      child.terminal?.close()
    }
    expect(shown).toContain(`terminal true, answered ${ANSWER}`)
    expect(await leftIn(temporary)).toEqual([])
  },
  SCRIPT_TEST_MS,
)

test(
  "a version, with or without its v, takes that release, and develop the newest pre-release by version order",
  async () => {
    const mirror = await mirrorWith(["v0.1.0", "v0.1.0-dev.9", "v0.1.0-dev.10", "v0.2.0"])
    const cases = [
      ["0.1.0", "stub v0.1.0:"],
      ["v0.2.0", "stub v0.2.0:"],
      ["develop", "stub v0.1.0-dev.10:"],
    ] as const
    await forEachSequentially(cases, async ([version, expected]) => {
      const run = await install(mirror, { variables: wanting(version) })
      expect(run.stdout).toContain(expected)
      expect(run.code).toBe(0)
    })
  },
  SCRIPT_TEST_MS,
)

test(
  "a release that is missing, mismatched or misnamed is refused, runs nothing and leaves no temporary folder",
  async () => {
    const mirror = await mirrorWith(["v0.1.0"])
    await publish(mirror, join("download", "v0.3.0"), "v0.3.0", {
      checksum: "0".repeat(SHA256_DIGITS),
    })
    const cases = [
      ["0.3.0", "the download does not match the release's checksum; nothing was changed."],
      ["9.9.9", `could not download file://${mirror}/releases/download/v9.9.9/${RELEASE_TARBALL}`],
      ["../latest", "MAKINA_VERSION is not latest, develop or a version"],
      ["develop", "has no pre-release of the development branch yet; nothing was changed."],
    ] as const
    await forEachSequentially(cases, async ([version, refusal]) => {
      const run = await install(mirror, { variables: wanting(version) })
      expect(run.stderr).toContain(refusal)
      expect(run.stdout).not.toContain("stub")
      expect(run.code).not.toBe(0)
      expect(run.left).toEqual([])
    })
    const unlisted = await install(await fixture(), { variables: wanting("develop") })
    expect(unlisted.stderr).toContain("could not list the releases of file://")
    expect(unlisted.code).not.toBe(0)
  },
  SCRIPT_TEST_MS,
)

test(
  "a release whose dependencies cannot be installed from its lockfile runs nothing and leaves no temporary folder",
  async () => {
    const mirror = await fixture()
    await publish(mirror, join("latest", "download"), "latest", { files: { "bun.lock": "{}\n" } })
    const run = await install(mirror)
    expect(run.stderr).toContain(
      "could not install makina's dependencies from the release's lockfile; nothing was changed.",
    )
    expect(run.stdout).not.toContain("stub")
    expect(run.code).not.toBe(0)
    expect(run.left).toEqual([])
  },
  SCRIPT_TEST_MS,
)

test(
  "without bun on PATH the script says where to get it, and a script cut short on its way runs nothing",
  async () => {
    const mirror = await mirrorWith([])
    const nowhere = Object.fromEntries([[PATH_KEY, await fixture()]])
    const without = await install(mirror, { variables: nowhere })
    expect(without.stderr).toBe(
      "makina: bun is needed and is not on PATH (install it from https://bun.sh); nothing was changed.\n",
    )
    expect(without.code).not.toBe(0)
    const script = await readFile(SCRIPT, "utf8")
    const call = script.lastIndexOf("{ main")
    await forEachSequentially([call, call + "{ main".length], async (cut) => {
      const run = await install(mirror, { piped: script.slice(0, cut) })
      expect(run.stdout).toBe("")
      expect(run.left).toEqual([])
    })
  },
  SCRIPT_TEST_MS,
)

test(
  "a release requiring a newer Bun stops before installing dependencies and leaves no temporary folder",
  async () => {
    const mirror = await fixture()
    await publish(mirror, join("latest", "download"), "latest", {
      files: {
        "package.json": `${JSON.stringify({ name: "makina", version: "9.9.9", engines: { bun: ">=99.0.0" } })}\n`,
        "bun.lock": "{}\n",
      },
    })
    const run = await install(mirror)
    expect(run.stderr).toContain("makina runs on Bun 99.0.0 or later")
    expect(run.stderr).not.toContain("lockfile")
    expect(run.stdout).not.toContain("stub")
    expect(run.code).not.toBe(0)
    expect(run.left).toEqual([])
  },
  SCRIPT_TEST_MS,
)

test(
  "install.sh allows doctor/version on older Bun, refuses native Windows, and preserves piped stdin when run as a file",
  async () => {
    const mirror = await fixture()
    await publish(mirror, join("latest", "download"), "latest", {
      files: {
        "package.json": `${JSON.stringify({ name: "makina", version: "9.9.9", engines: { bun: ">=99.0.0" } })}\n`,
        "packages/cli/src/main.ts":
          'import process from "node:process"\nconst body = process.argv[2] === "read-stdin" ? await new Response(Bun.stdin.stream()).text() : ""\nconsole.log(["stub", process.argv.slice(2).join(","), body].join(":"))\n',
      },
    })
    const doc = await install(mirror, { words: ["version"] })
    expect({ code: doc.code, stdout: doc.stdout.trim() }).toMatchObject({ code: 0 })
    expect(doc.stdout).toContain("stub:version:")

    const winBin = await fixture()
    const uname = join(winBin, "uname")
    await writeFile(uname, "#!/bin/sh\necho MINGW64_NT-10.0\n")
    await chmod(uname, EXECUTABLE_MODE)
    const win = await install(mirror, {
      variables: Object.fromEntries([[PATH_KEY, `${winBin}:${hostEnvironment()[PATH_KEY] ?? ""}`]]),
    })
    expect(win.code).not.toBe(0)
    expect(win.stderr).toContain("WSL 2")

    const stdinMirror = await fixture()
    await publish(stdinMirror, join("latest", "download"), "latest", {
      files: {
        "packages/cli/src/main.ts":
          'import process from "node:process"\nconst body = process.argv[2] === "read-stdin" ? await new Response(Bun.stdin.stream()).text() : ""\nconsole.log(["stub", process.argv.slice(2).join(","), body].join(":"))\n',
      },
    })
    const { env, temporary } = await machine(stdinMirror)
    const child = Bun.spawn(["/bin/sh", `./${SCRIPT.split("/").at(-1)}`, "read-stdin"], {
      cwd: dirname(SCRIPT),
      env,
      stdin: new TextEncoder().encode("piped-secret\n"),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    expect(code).toBe(0)
    expect(stdout).toContain("stub:read-stdin:piped-secret")
    expect(await leftIn(temporary)).toEqual([])
  },
  SCRIPT_TEST_MS,
)

test(
  "doctor receives the invoking directory while Bun starts in the empty run directory",
  async () => {
    const mirror = await fixture()
    await publish(mirror, join("latest", "download"), "latest", {
      files: {
        "packages/cli/src/main.ts": `import process from "node:process"
console.log(process.env.${MAKINA_DOCTOR_DIRECTORY_KEY} === process.env.HOME && process.cwd() !== process.env.HOME)
`,
      },
    })
    const run = await install(mirror, { words: ["doctor"] })
    expect(run.code).toBe(0)
    expect(run.stdout.trim().split("\n").at(-1)).toBe("true")
  },
  SCRIPT_TEST_MS,
)

test(
  "install.sh skips dependency installation for non-install subcommands such as doctor and version",
  async () => {
    const mirror = await fixture()
    await publish(mirror, join("latest", "download"), "latest", {
      files: { "bun.lock": "{}\n" },
    })
    await forEachSequentially(["doctor", "version", "help", "uninstall"], async (command) => {
      const run = await install(mirror, { words: [command] })
      expect(run.code).toBe(0)
      expect(run.stdout).toContain(`stub latest: ${command}`)
      expect(run.left).toEqual([])
    })
  },
  SCRIPT_TEST_MS,
)
