import { expect, test } from "bun:test"
import { BASH_PROGRAM } from "../src/execution.ts"
import { HOST_CONFIGURATION_NAMES } from "../src/hostConfigurationPaths.ts"
import {
  bubblewrapCheckoutOnlyCommand,
  bubblewrapConfinedCommand,
} from "../src/roleSandboxBubblewrap.ts"

const CHECKOUT = "/repo/.makina/checkout"
/** A linked role: its checkout and its own Git directory are writable, the shared one is not. */
const CONFINEMENT = {
  checkout: CHECKOUT,
  repository: "/repo",
  gitDirectory: "/repo/.git/wt",
  commonDirectory: "/repo/.git",
}
const COMMAND = "true"
/** The main working tree's role of the same repository: it writes the shared Git directory from its shell. */
const MAIN_CONFINEMENT = {
  checkout: "/repo",
  repository: "/repo",
  gitDirectory: "/repo/.git",
  commonDirectory: "/repo/.git",
}

/** The quoted bubblewrap words binding `path` onto itself, writable. */
function bind(path: string): string {
  return `'--bind' '${path}' '${path}'`
}

/** The quoted bubblewrap words binding `path` onto itself, read-only. */
function readOnly(path: string): string {
  return `'--ro-bind' '${path}' '${path}'`
}

/** The quoted bubblewrap words binding `path` onto itself, read-only, when it exists. */
function readOnlyWherePresent(path: string): string {
  return `'--ro-bind-try' '${path}' '${path}'`
}

/** The words that end every view: each name of host configuration at the checkout's root, read-only where it exists. */
const HOST_CONFIGURATION = HOST_CONFIGURATION_NAMES.map((name) =>
  readOnlyWherePresent(`${CHECKOUT}/${name}`),
).join(" ")

/** The words that end a linked role's view before them: the files that decide its checkout's Git configuration, read-only, and its sparse patterns where they exist. */
const GIT_CONFIGURATION = [
  readOnly(`${CHECKOUT}/.git`),
  readOnly("/repo/.git/wt/commondir"),
  readOnly("/repo/.git/wt/config.worktree"),
  readOnlyWherePresent("/repo/.git/wt/info/sparse-checkout"),
].join(" ")

/** The directory above the sparse patterns file, bound onto itself where it exists, right after the Git directory's own bind. */
const PINNED_INFO = "'--bind-try' '/repo/.git/wt/info' '/repo/.git/wt/info'"

test("a directory inside a writable tree, above a read-only path or a mask, is bound onto itself after the tree and before the path", () => {
  const command = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
    writable: ["/build"],
    held: ["/build/tool/bin"],
    masks: [{ path: "/build/state/deep/inner", kind: "directory" }],
  })
  expect(command).toContain(
    [
      bind("/build"),
      bind("/build/state"),
      bind("/build/state/deep"),
      bind("/build/tool"),
      readOnly("/build/tool/bin"),
      "'--tmpfs' '/build/state/deep/inner'",
    ].join(" "),
  )
})

test("a protected path directly inside a writable tree, or outside every writable tree, pins nothing", () => {
  const scope = {
    writable: ["/build"],
    held: ["/build/bin"],
    masks: [{ path: "/state/role/token", kind: "file" as const }],
  }
  const expected = [
    bind(CHECKOUT),
    readOnly("/repo/.git"),
    bind("/repo/.git/wt"),
    PINNED_INFO,
    bind("/build"),
    readOnly("/build/bin"),
    "'--ro-bind' '/dev/null' '/state/role/token'",
  ].join(" ")
  expect(bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, scope)).toContain(
    `'--ro-bind' '/repo' '/repo' ${expected} ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --die-with-parent`,
  )
  expect(
    bubblewrapCheckoutOnlyCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
      ...scope,
      hidden: ["/home"],
    }),
  ).toContain(
    `'--tmpfs' '/home' ${expected} ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --die-with-parent`,
  )
})

test("the directories above a mask inside the checkout are pinned right after the checkout's bind, on either view", () => {
  const masks = [{ path: `${CHECKOUT}/a/b/secret`, kind: "file" as const }]
  const pinned = [
    bind(CHECKOUT),
    bind(`${CHECKOUT}/a`),
    bind(`${CHECKOUT}/a/b`),
    readOnly("/repo/.git"),
  ]
  const expected = pinned.join(" ")
  expect(
    bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, { writable: [], masks }),
  ).toContain(expected)
  expect(
    bubblewrapCheckoutOnlyCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
      writable: [],
      masks,
      hidden: ["/home"],
    }),
  ).toContain(expected)
})

test("a pin follows the last writable bind that holds it, since a later bind of a tree covers the mounts inside it", () => {
  const nested = `${CHECKOUT}/deep/build`
  const command = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
    writable: [nested],
    held: [`${nested}/x/bin`],
  })
  // The directory above the nested tree is pinned inside the checkout, the one inside it after its own bind.
  expect(command).toContain(
    `${bind(CHECKOUT)} ${bind(`${CHECKOUT}/deep`)} ${readOnly("/repo/.git")}`,
  )
  expect(command).toContain(`${bind(nested)} ${bind(`${nested}/x`)} ${readOnly(`${nested}/x/bin`)}`)
})

test("a writable tree or a protected path that is itself above another protected path is not bound a second time", () => {
  const command = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
    writable: ["/build"],
    held: ["/build/tool", "/build/tool/bin"],
  })
  expect(command).toContain(
    `${bind("/build")} ${readOnly("/build/tool")} ${readOnly("/build/tool/bin")} ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --die-with-parent`,
  )
})

test("a linked role's view ends with its checkout's Git entry, its commondir and its worktree configuration read-only, after every bind that could hold them", () => {
  const command = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT, {
    writable: ["/repo/.git/wt/build"],
    masks: [{ path: "/state/role/token", kind: "file" as const }],
  })
  expect(command).toContain(
    `${bind("/repo/.git/wt")} ${PINNED_INFO} ${bind("/repo/.git/wt/build")} '--ro-bind' '/dev/null' '/state/role/token' ${GIT_CONFIGURATION} ${HOST_CONFIGURATION} --die-with-parent`,
  )
})

test("a main working tree's role keeps the shared Git directory writable but its config read-only, and its commondir, worktree configuration and hooks where they exist, with the directory held in place", () => {
  const command = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, MAIN_CONFINEMENT)
  const held = ["commondir", "config.worktree", "hooks"]
    .map((name) => readOnlyWherePresent(`/repo/.git/${name}`))
    .join(" ")
  const names = HOST_CONFIGURATION.replaceAll(CHECKOUT, "/repo")
  expect(command).toContain(
    `${bind("/repo")} ${bind("/repo/.git")} ${readOnly("/repo/.git/config")} ${held} ${names} --die-with-parent`,
  )
  // A linked role's shared Git directory is read-only as a whole, so no path of it is held one by one;
  // what it holds is its own Git directory's sparse patterns, and a main working tree's role holds none.
  const linked = bubblewrapConfinedCommand(COMMAND, BASH_PROGRAM, CONFINEMENT)
  expect(linked.split("'--ro-bind-try' '/repo/.git/")).toHaveLength(2)
  expect(linked).toContain(readOnlyWherePresent("/repo/.git/wt/info/sparse-checkout"))
  expect(command).not.toContain("sparse-checkout")
})
