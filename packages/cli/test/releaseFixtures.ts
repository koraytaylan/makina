/**
 * Fixtures of the release suites: an unpacked release laid out as a packed one is, with both plugin manifests and the
 * OpenCode package's entry modules, install locations beside it, and a dependency install that records where it ran.
 */
import { constants } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { PLUGIN_MANIFEST } from "../src/claudeSettings.ts"
import { INSTALL_SCRIPT } from "../src/releaseSource.ts"
import { NODE_MODULES } from "../src/snapshotDependencies.ts"
import type { SnapshotPaths } from "../src/snapshotStore.ts"

/** The version the fixture release declares. */
const RELEASE_VERSION = "1.2.3"
/** The workspace manifest the fixture release ships, which each snapshot gets back as its `package.json`. */
const WORKSPACE_MANIFEST_TEXT = `${JSON.stringify({ name: "makina-workspace", private: true, workspaces: ["packages/*"] })}\n`

/** The files of the fixture release, by path. */
const CLAUDE_FILES: Readonly<Record<string, string>> = {
  [PLUGIN_MANIFEST]: `${JSON.stringify({ name: "makina" })}\n`,
  "hooks/hooks.json": `${JSON.stringify({ modules: [] })}\n`,
  "packages/claude/src/register.ts": "export {}",
  "packages/claude/src/server.ts": "export {}",
  "packages/claude/src/attach.ts": "export {}",
  "packages/claude/src/relay.ts": "export {}",
  "packages/claude-guard/hooks/hooks.json": "{}",
  "packages/claude-guard/hooks/guardRegister.ts": "export {}",
  [join("packages/claude-guard", PLUGIN_MANIFEST)]: `${JSON.stringify({ name: "makina-guard" })}\n`,
}

const RELEASE_FILES: Readonly<Record<string, string>> = {
  ...CLAUDE_FILES,
  [INSTALL_SCRIPT]: "#!/bin/sh\n",
  "packages/cli/package.json": JSON.stringify({
    name: "@makina/cli",
    version: RELEASE_VERSION,
    engines: { bun: ">=1.4.5" },
  }),
  "packages/cli/src/main.ts": "export {}\n",
  "package.json": `${JSON.stringify({ name: "makina", version: RELEASE_VERSION })}\n`,
  "makina-workspace.json": WORKSPACE_MANIFEST_TEXT,
  "bunfig.toml": '[install]\nlinker = "hoisted"\n',
  "bun.lock": "{}\n",
  "tsconfig.json": "{}\n",
  "packages/opencode/package.json": `${JSON.stringify({ name: "@makina/opencode" })}\n`,
  "packages/opencode/index.ts": "export default 1\n",
  "packages/opencode/tui.ts": "export default 2\n",
}

/** Writes `files` under `root`, each by its relative path. */
async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  await forEachSequentially(Object.entries(files), async ([path, text]) => {
    await mkdir(dirname(join(root, path)), { recursive: true })
    let mode: number | undefined
    if (path === INSTALL_SCRIPT) {
      mode = constants.S_IRWXU
    }
    await writeFile(join(root, path), text, { mode })
  })
}

/**
 * An unpacked release in a directory from `fixture`, with install locations beside it whose `repository` is the
 * release, and a load check that passes (the fixture holds no plugin Claude Code could load).
 */
async function unpackedRelease(fixture: () => Promise<string>): Promise<SnapshotPaths> {
  const scratch = await fixture()
  const release = join(scratch, "release")
  await writeFiles(release, RELEASE_FILES)
  return {
    repository: release,
    snapshotHome: join(scratch, "snapshot"),
    entryDir: join(scratch, "entries"),
    claudeSettings: join(scratch, "claude", "settings.json"),
    validatePlugin: () => Promise.resolve([]),
  }
}

/**
 * A dependency install that writes one installed package and records the directory it ran in, in place of Bun's,
 * so no test reaches the network.
 */
function recordingInstaller(): {
  installs: string[]
  install: (snapshot: string) => Promise<void>
} {
  const installs: string[] = []
  return {
    installs,
    install: async (snapshot) => {
      installs.push(snapshot)
      await writeFiles(snapshot, {
        [join(NODE_MODULES, "@makina/core/package.json")]: "{}",
        [join(NODE_MODULES, "dependency", "index.js")]: "export {}\n",
      })
    },
  }
}

export {
  CLAUDE_FILES,
  RELEASE_VERSION,
  recordingInstaller,
  unpackedRelease,
  WORKSPACE_MANIFEST_TEXT,
  writeFiles,
}
