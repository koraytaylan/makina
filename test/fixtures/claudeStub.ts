/**
 * Stub for the `claude` executable of a role process. It speaks the stream-json protocol the
 * engine relies on (initialize reply, one init per turn, result, interrupt, compaction) and reads
 * its scenario from environment variables, so role-process tests never reach a live model.
 * Run it through the launcher {@link writeClaudeLauncher} creates; importing this module does not
 * start the stub.
 */

import { mkdirSync } from "node:fs"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"
import {
  AUTHORIZATION_HEADER,
  BEARER_SCHEME,
  LOOPBACK_HOST,
} from "../../src/claude/bridgeProtocol.ts"
import type { RoleFlags, RoleSpec } from "../../src/claude/roleContract.ts"
import { CLAUDE_PROJECTS_DIRECTORY } from "../../src/claude/roleProcessStateFiles.ts"
import { CROSS_SESSION_INBOUND } from "../../src/claude/roleSettings.ts"
import { CLAUDE_HOME_DIRECTORY, ROLE_EXECUTABLE } from "../../src/roleHomeTrees.ts"
import { EXECUTABLE_MODE } from "../execution.ts"
import { runClaudeStub } from "./claudeStubTurns.ts"

if (import.meta.main) {
  runClaudeStub(process.argv.slice(2))
}

/** The variable naming the home directory a role's Claude process reads its transcripts from. */
export const HOME_VARIABLE = "HOME"

/**
 * Writes an executable launcher that runs this stub with the current Bun, and returns its path. `prelude`
 * is shell that runs before the stub replaces the launcher, such as a descendant that outlives it.
 */
export async function writeClaudeLauncher(directory: string, prelude = ""): Promise<string> {
  const launcher = join(directory, ROLE_EXECUTABLE)
  const stub = fileURLToPath(import.meta.url)
  await writeFile(launcher, `#!/bin/sh\n${prelude}exec '${process.execPath}' '${stub}' "$@"\n`)
  await chmod(launcher, EXECUTABLE_MODE)
  return launcher
}

/**
 * A spec whose state directory and checkout live under `root`; the checkout is `root/checkout`, which the stub reports as
 * the cwd. Its HOME is `root/home` and lies outside the checkout, as a real role's home does: an unconfined role's
 * checkout is its only writable tree, so a checkout that held the home would be refused at start. The transcripts a
 * start looks for are the test's own.
 */
export function stubSpec(
  root: string,
  sessionId: string,
  { env = {}, ...overrides }: Partial<RoleSpec> = {},
): RoleSpec {
  const checkout = join(root, "checkout")
  mkdirSync(checkout, { recursive: true })
  return {
    sessionId,
    title: "stub role",
    cwd: checkout,
    pin: { model: "haiku", effort: "low" },
    rules: [],
    env: { [HOME_VARIABLE]: join(root, "home"), ...env },
    stateDir: join(root, "state"),
    confinement: undefined,
    bridge: { url: `http://${LOOPBACK_HOST}:0/mcp`, token: "stub-token" },
    maskPaths: [],
    ...overrides,
  }
}

/** Flags for the stub: a makina MCP server configured, and Bash, WebFetch and WebSearch settled as the role rules say. */
export function stubFlags(): RoleFlags {
  return {
    allowedTools: ["Read", "Write"],
    disallowedTools: ["WebFetch", "WebSearch"],
    settings: { crossSessionInbound: CROSS_SESSION_INBOUND },
    rulesFile: { tools: ["Read", "Write"] },
    mcpConfig: {
      mcpServers: {
        makina: {
          type: "http",
          url: `http://${LOOPBACK_HOST}:0/mcp`,
          headers: { [AUTHORIZATION_HEADER]: `${BEARER_SCHEME} stub` },
        },
      },
    },
  }
}

/**
 * Writes the transcript Claude persists for a session under `home`, in one project directory, so a
 * restart finds it the way the real CLI would after its first turn was written.
 */
export async function persistTranscript(home: string, sessionId: string): Promise<void> {
  const project = join(home, CLAUDE_HOME_DIRECTORY, CLAUDE_PROJECTS_DIRECTORY, "-stub-project")
  await mkdir(project, { recursive: true })
  await writeFile(join(project, `${sessionId}.jsonl`), "")
}
