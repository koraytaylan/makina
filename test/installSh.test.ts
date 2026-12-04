/**
 * `install.sh`, run by the system's `sh` against a mirror on disk laid out as the releases of a repository are: which
 * release it takes, what it passes to the command line, that the command line can ask the person a question even
 * when the script arrives on standard input, and that a download it cannot trust runs nothing and every run leaves no
 * temporary folder behind.
 */
import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { writeFiles } from "@makina/cli/test/releaseFixtures.ts"
import { HOME_KEY, PATH_KEY, TMPDIR_KEY } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { initTestRepository, scratchDirectories, sh } from "@makina/core/test/execution.ts"
import { within } from "@makina/core/test/timing.ts"
import { INSTALL_SCRIPT, RELEASE_CHECKSUM, RELEASE_TARBALL } from "../scripts/releaseAssets.ts"

const fixture = scratchDirectories("makina-install-sh-")
const SCRIPT = resolve(import.meta.dir, "..", INSTALL_SCRIPT)
/** Longest a run of the script, or a test of several, may take. */
const SCRIPT_TEST_MS = 30_000
/** Longest the script may take to ask its question and end once answered. */
const ANSWER_TIMEOUT_MS = 15_000
/** How many hexadecimal digits a SHA-256 has. */
const SHA256_DIGITS = 64
/** The status the stub command line ends with when told to fail. */
const STUB_FAILURE = 3

/** What the stub command line asks when told to, and what a person at the terminal answers. */
const QUESTION = "which host? "
const ANSWER = "opencode"

/**
 * A stub of makina's launcher: it names its release, the words it was given and how full its directory is. Told to
 * `ask`, it asks a question as makina's command line does, where its input and output are a terminal.
 */
function stubLauncher(release: string): string {
  return `import { readdirSync } from "node:fs"
import process from "node:process"
import { createInterface } from "node:readline/promises"
const words = process.argv.slice(2)
if (words[0] === "ask") {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  const answered = await terminal.question(${JSON.stringify(QUESTION)})
  terminal.close()
  console.log(\`terminal \${Boolean(process.stdin.isTTY)}, answered \${answered}\`)
}
console.log(\`stub ${release}: \${words.join(" ")} (\${readdirSync(".").length} files beside it)\`)
process.exit(words[0] === "fail" ? ${STUB_FAILURE} : 0)
`
}

/** Publishes a stub release under `folder` of the mirror, with `checksum` in place of the tarball's own if given. */
async function publish(mirror: string, folder: string, release: string, checksum?: string) {
  const sources = await fixture()
  await writeFiles(sources, { "packages/cli/bin/makina.mjs": stubLauncher(release) })
  const assets = join(mirror, "releases", folder)
  await mkdir(assets, { recursive: true })
  const archived = await sh(sources, `tar -czf "${join(assets, RELEASE_TARBALL)}" .`)
  if (archived.code !== 0) {
    throw new Error(`could not archive the stub release: ${archived.output}`)
  }
  const digest = checksum ?? sha256Hex(await readFile(join(assets, RELEASE_TARBALL)))
  await writeFile(join(assets, RELEASE_CHECKSUM), `${digest}\n`)
}

/** A mirror that is also a Git repository holding `tags`, with a latest release and one for each tag. */
async function mirrorWith(tags: readonly string[]): Promise<string> {
  const mirror = await fixture()
  await publish(mirror, join("latest", "download"), "latest")
  await forEachSequentially(tags, (tag) => publish(mirror, join("download", tag), tag))
  await initTestRepository(mirror)
  await commitAll(mirror, "chore: mirror")
  await forEachSequentially(tags, (tag) => gitOk(mirror, ["tag", tag]))
  return mirror
}

interface Run {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
  /** What the run left in the temporary directory it was given. */
  readonly left: readonly string[]
}

interface RunOptions {
  readonly words?: readonly string[]
  readonly variables?: Readonly<Record<string, string>>
  /** The script's text fed to `sh` on standard input, as `curl | sh` feeds it. */
  readonly piped?: string
}

/** A home and a temporary directory of a run's own, and the environment that reaches `mirror` from them. */
async function machine(mirror: string) {
  const home = await fixture()
  const temporary = join(home, "tmp")
  await mkdir(temporary)
  const path = [dirname(process.execPath), hostEnvironment()[PATH_KEY] ?? ""].join(":")
  const env = Object.fromEntries([
    [PATH_KEY, path],
    [HOME_KEY, home],
    [TMPDIR_KEY, temporary],
    ["MAKINA_REPOSITORY", `file://${mirror}`],
  ])
  return { home, temporary, env }
}

/** The temporary folders the script left in `temporary`. */
async function leftIn(temporary: string): Promise<string[]> {
  return (await readdir(temporary)).filter((name) => name.startsWith("makina-install."))
}

/** Runs the install script against `mirror` on a machine of its own. */
async function install(mirror: string, options: RunOptions = {}): Promise<Run> {
  const { words = [], variables = {}, piped } = options
  const { home, temporary, env } = await machine(mirror)
  let command = ["/bin/sh", SCRIPT, ...words]
  if (piped !== undefined) {
    command = ["/bin/sh", "-s", "--", ...words]
  }
  const child = Bun.spawn(command, {
    cwd: home,
    env: { ...env, ...variables },
    stdin: new TextEncoder().encode(piped ?? ""),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code, left: await leftIn(temporary) }
}

/** The environment that asks the script for `version`. */
function wanting(version: string): Record<string, string> {
  return Object.fromEntries([["MAKINA_VERSION", version]])
}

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
    await publish(mirror, join("download", "v0.3.0"), "v0.3.0", "0".repeat(SHA256_DIGITS))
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
