/**
 * What keeps a remote command that is given a URL from acting on a configured remote. A remote's
 * remote-tracking refs are shared Git state, which every running gate and read-only reviewer reads,
 * so no fetch or push of the host may move one. Pure: the caller reads the remotes' names.
 */

/**
 * Refuse a URL that is empty, could be read as an option, or names one of the configured `remotes`:
 * Git would then use that remote and move its remote-tracking refs, which every running gate and
 * read-only reviewer reads as a change of shared Git state.
 */
function refuseUnusableUrl(url: string, remotes: readonly string[]): void {
  if (url === "" || url.startsWith("-")) {
    throw new Error('refused: the remote URL is empty or starts with "-"')
  }
  if (remotes.includes(url)) {
    throw new Error(`refused: ${url} names a configured remote, not a URL`)
  }
}

/**
 * Configuration that keeps a push by URL from being taken for a push to one of the configured
 * `remotes`. Git 2.56 matches the URL it is given against each remote's own (Git 2.54 does not) and
 * on a match moves that remote's remote-tracking ref, as a push by the remote's name does. With
 * every remote's URLs emptied for this one invocation none matches. Before Git 2.46 an empty value
 * adds an empty URL in place of clearing the list, which a push by URL never reads.
 * @throws when a remote's name holds `=`: Git splits a `-c` setting at its first `=`, so the
 * remote's URLs could not be emptied and its remote-tracking ref could move.
 */
function unmatchedRemotes(remotes: readonly string[]): string[] {
  const unnamed = remotes.find((name) => name.includes("="))
  if (unnamed !== undefined) {
    throw new Error(
      `refused: the remote named ${unnamed} has "=" in its name, so a push by URL cannot be kept from moving its remote-tracking refs; rename it (git remote rename)`,
    )
  }
  return remotes.flatMap((name) => ["-c", `remote.${name}.url=`, "-c", `remote.${name}.pushurl=`])
}

export { refuseUnusableUrl, unmatchedRemotes }
