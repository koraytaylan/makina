import { afterAll, beforeAll } from "bun:test"
import { withEnv } from "./env.ts"

/**
 * Process Git settings pinning a test identity and disabling commit signing, for
 * repositories `/makina-init` creates itself, where no local config can be set first.
 * Global configuration stays visible, so hooks and other settings still apply.
 */
const HERMETIC_GIT_ENV = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
}

/**
 * Pin {@link HERMETIC_GIT_ENV} for every test in the calling file, restoring the
 * previous environment once the file finishes, so its commits never depend on the
 * developer's Git identity or signing setup.
 */
export function pinHermeticGitIdentity(): void {
  let release = (): void => undefined
  let pinned: Promise<void> = Promise.resolve()
  beforeAll(() => {
    // withEnv assigns synchronously, then holds the values until the release.
    pinned = withEnv(
      HERMETIC_GIT_ENV,
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
  })
  afterAll(async () => {
    release()
    await pinned
  })
}
