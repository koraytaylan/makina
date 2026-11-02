/**
 * What a checkout-only role's sandboxed shell needs to sign the commits Git makes in its checkout
 * when Git there signs: a repair architect commits in the main working tree, and a hidden agent
 * socket or key would fail every one of those commits.
 */
import { join } from "node:path"
import process from "node:process"
import { existingCanonicalPaths } from "./existingPaths.ts"
import { git } from "./git.ts"
import { type Confinement, USER_RUNTIME_ROOT } from "./roleConfinement.ts"

/** A leading `~/` of a configured key path, which Git expands to the home directory. */
const LEADING_TILDE = /^~(?=\/)/u

/** The exit status `git config --get` gives for a key that is not set: the one absence it reports. */
const GIT_CONFIG_UNSET = 1

/**
 * One Git setting in `checkout`, or empty when it is unset. Any other failure, such as an unreadable or
 * malformed configuration file, is thrown: it is never taken for an unset setting, which would drop the
 * key material a signing checkout needs.
 */
async function gitSetting(checkout: string, args: string[]): Promise<string> {
  const result = await git(checkout, ["config", ...args])
  if (result.code === GIT_CONFIG_UNSET) {
    return ""
  }
  if (result.code !== 0) {
    throw new Error(
      `could not read Git setting ${args.join(" ")} in ${checkout}: ${result.stderr.trim()}`,
    )
  }
  return result.stdout.trim()
}

/** Whether Git in `checkout` signs the commits or tags it makes. */
async function signsCommits(checkout: string): Promise<boolean> {
  const settings = await Promise.all(
    ["commit.gpgsign", "tag.gpgsign"].map((key) =>
      gitSetting(checkout, ["--type=bool", "--get", key]),
    ),
  )
  return settings.includes("true")
}

/**
 * What signing a commit needs when Git in the role's checkout signs: the GnuPG home and the agent's
 * socket directory, writable, for OpenPGP; the ssh-agent socket and the signing key file, read-only,
 * for SSH. Nothing when it does not sign, so no key material is otherwise exposed.
 */
export async function signingTrees(
  confinement: Confinement,
  variables: Readonly<Record<string, string | undefined>>,
  home: string,
): Promise<{ writable: string[]; readable: string[] }> {
  if (!(await signsCommits(confinement.checkout))) {
    return { writable: [], readable: [] }
  }
  const [format, key] = await Promise.all(
    ["gpg.format", "user.signingkey"].map((setting) =>
      gitSetting(confinement.checkout, ["--get", setting]),
    ),
  )
  if (format === "ssh") {
    const keyFile = key.replace(LEADING_TILDE, () => home)
    const sockets = [variables.SSH_AUTH_SOCK ?? "", keyFile].filter((path) => path.startsWith("/"))
    return { writable: [], readable: await existingCanonicalPaths(sockets) }
  }
  const agent = join(USER_RUNTIME_ROOT, String(process.getuid?.() ?? ""), "gnupg")
  const gnupg = variables.GNUPGHOME || join(home, ".gnupg")
  return { writable: await existingCanonicalPaths([gnupg, agent]), readable: [] }
}
