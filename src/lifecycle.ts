import { errorMessage } from "./errorMessage.ts"
import { git } from "./git.ts"
import { revParse } from "./gitRepository.ts"
import { type CleanupFailure, withDisposableScratchCheckout } from "./gitWorktree.ts"

/** A scope name with its first letter upper-cased, opening a violation message. */
function capitalized(scope: string): string {
  return scope.charAt(0).toUpperCase() + scope.slice(1)
}

/** `git symbolic-ref -q` exit status meaning HEAD is detached. */
const DETACHED_HEAD = 1

/**
 * Report each failed cleanup step of a disposable checkout to `log`, naming
 * the checkout's `scope`, so a leaked checkout is observable; cleanup failures
 * are never thrown and never replace the checkout work's outcome.
 */
function logCheckoutCleanup(scope: string, log: (message: string) => void): CleanupFailure {
  return (step, error) => log(`${scope} checkout cleanup could not ${step}: ${errorMessage(error)}`)
}

/** Reporting options of {@link isolatedCheckout}. */
interface IsolatedCheckoutOptions {
  /** Receives each failed cleanup step; see {@link logCheckoutCleanup}. */
  onCleanupFailure: CleanupFailure
  /** Who used the checkout, naming the cause of a history or branch violation. */
  scope: string
}

/**
 * Host-owned disposable checkout of `ref`; no source checkout, index or branch
 * is changed. After `work` the checkout must still be detached at `ref`, and a
 * violation is reported under the caller's `scope` (such as "execution
 * witness" or "integration review"); when `work` itself fails, any violation
 * is appended to its error instead of replacing it. The checkout is
 * force-removed and pruned on every exit, and each failed cleanup step reaches
 * `onCleanupFailure` (see {@link logCheckoutCleanup}) instead of replacing the
 * work's result or error.
 */
async function isolatedCheckout<T>(
  root: string,
  ref: string,
  work: (directory: string) => Promise<T>,
  options: IsolatedCheckoutOptions,
): Promise<T> {
  const { onCleanupFailure, scope } = options
  const base = await revParse(root, ref)
  const label = capitalized(scope)
  // Hidden checkout hooks must not provision dependencies and conceal a missing approved setup route.
  // Unlike real task checkouts, witness checkouts never resume or reuse build output.
  return await withDisposableScratchCheckout(
    root,
    { ref: base, name: "lifecycle", onCleanupFailure },
    async (checkout) => {
      let result: T
      try {
        result = await work(checkout)
      } catch (error) {
        const violations = await checkoutViolations(checkout, base, label).catch(() => [])
        if (violations.length === 0) {
          throw error
        }
        throw new Error(`${errorMessage(error)}\n${violations.join("\n")}`, { cause: error })
      }
      const violations = await checkoutViolations(checkout, base, label)
      if (violations.length > 0) {
        throw new Error(violations.join("\n"))
      }
      return result
    },
  )
}

/**
 * Every way the disposable checkout left its pinned state, in check order:
 * new history first, then a HEAD that is no longer detached, since switching
 * onto a branch, even at the same commit, created or moved that branch in the
 * shared repository. Each read is independent, so one failed read cannot hide
 * the other violation.
 */
async function checkoutViolations(
  checkout: string,
  base: string,
  label: string,
): Promise<string[]> {
  const [head, symbolic] = await Promise.all([
    revParse(checkout, "HEAD").then(
      (oid) => {
        if (oid === base) {
          return
        }
        return `${label} changed Git history`
      },
      (error: unknown) => `${label} checkout history cannot be inspected: ${errorMessage(error)}`,
    ),
    git(checkout, ["symbolic-ref", "-q", "HEAD"]),
  ])
  let issues: string[]
  if (head === undefined) {
    issues = []
  } else {
    issues = [head]
  }
  if (symbolic.code === 0) {
    issues.push(`${label} checked out branch ${symbolic.stdout.trim()} in its disposable checkout`)
  } else if (symbolic.code !== DETACHED_HEAD) {
    issues.push(`${label} checkout HEAD cannot be inspected: ${symbolic.stderr.trim()}`)
  }
  return issues
}

export { capitalized, type IsolatedCheckoutOptions, isolatedCheckout, logCheckoutCleanup }
