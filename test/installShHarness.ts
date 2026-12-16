/**
 * The harness of the `install.sh` suites: a mirror on disk laid out as the releases of a repository are, stub releases
 * published there, and a run of the script on a machine of its own. Every run has a `node_modules` above its temporary
 * directory, which turns Bun's auto-install off, so nothing it runs can load a dependency the release did not install.
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import process from "node:process"
import { INSTALL_SCRIPT } from "@makina/cli/releaseSource.ts"
import { writeFiles } from "@makina/cli/test/releaseFixtures.ts"
import { HOME_KEY, PATH_KEY, TMPDIR_KEY } from "@makina/core/externalKeys.ts"
import { gitOk } from "@makina/core/git.ts"
import { commitAll } from "@makina/core/gitTree.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { initTestRepository, scratchDirectories, sh } from "@makina/core/test/execution.ts"
import { RELEASE_CHECKSUM, RELEASE_TARBALL } from "../scripts/releaseAssets.ts"

/** Fixture directories of the `install.sh` suites, each removed after the test that made it. */
const fixture = scratchDirectories("makina-install-sh-")
/** The script under test. */
const SCRIPT = resolve(import.meta.dir, "..", INSTALL_SCRIPT)
/** Longest a run of the script, or a test of several, may take. */
const SCRIPT_TEST_MS = 30_000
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

/** The manifests every stub release ships: its own, and the workspace manifest its dependencies are installed from. */
const STUB_MANIFESTS: Readonly<Record<string, string>> = {
  "package.json": `${JSON.stringify({ name: "makina", version: "0.0.0" })}\n`,
  "makina-workspace.json": `${JSON.stringify({ name: "makina-workspace", private: true })}\n`,
}

/** How a stub release differs: a checksum in place of its tarball's own, and files beside its launcher and manifests. */
interface StubRelease {
  readonly checksum?: string
  readonly files?: Readonly<Record<string, string>>
}

/** Publishes the stub release `release` under `folder` of the mirror. */
async function publish(
  mirror: string,
  folder: string,
  release: string,
  { checksum, files = {} }: StubRelease = {},
) {
  const sources = await fixture()
  await writeFiles(sources, {
    ...STUB_MANIFESTS,
    "packages/cli/src/main.ts": stubLauncher(release),
    ...files,
  })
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
  await mkdir(join(home, "node_modules"))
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

export type { Run }
export {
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
}
