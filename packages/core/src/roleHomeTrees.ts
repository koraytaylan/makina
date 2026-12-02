/**
 * Home-relative trees a checkout-only role's shell binds or hides: the containers that hold many tools'
 * data at once, the direct host's own directory, and the trees of the hosts themselves. Also the direct host's
 * launcher's name, which core confinement and the second host's adapter both spell.
 */
import {
  LOCAL_TREE,
  MAKINA_STATE_DIRECTORY,
  XDG_DATA_DEFAULT,
  XDG_STATE_DEFAULT,
} from "./stateHome.ts"

/** Home-relative trees that hold many tools' data at once; a toolchain inside one is bound alone. */
export const HOME_CONTAINERS: readonly (readonly string[])[] = [
  [],
  LOCAL_TREE,
  XDG_DATA_DEFAULT,
  XDG_STATE_DEFAULT,
  [".config"],
  [".cache"],
]

/** The direct host's configuration directory under the home directory, and the directory of its per-project transcripts. */
export const CLAUDE_HOME_DIRECTORY = ".claude"

/** The executable each role process starts, resolved on the engine's PATH. */
export const ROLE_EXECUTABLE = "claude"

/**
 * Home-relative trees of the hosts themselves (the Code Mode host, Makina, the direct host): their code, databases,
 * logs and state. No toolchain bind ever re-exposes one, nor a tree that holds one.
 */
export const HOST_TREES: readonly (readonly string[])[] = [
  [".opencode"],
  [CLAUDE_HOME_DIRECTORY],
  [".claude.json"],
  [...XDG_DATA_DEFAULT, "opencode"],
  [...XDG_DATA_DEFAULT, MAKINA_STATE_DIRECTORY],
  [...XDG_STATE_DEFAULT, "opencode"],
  [...XDG_STATE_DEFAULT, MAKINA_STATE_DIRECTORY],
  [".config", "opencode"],
  [".cache", "opencode"],
  [".makina"],
]
