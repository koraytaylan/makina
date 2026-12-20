#!/bin/sh
# Installs, updates or removes makina from a GitHub release:
#
#   curl -fsSL https://github.com/koraytaylan/makina/releases/latest/download/install.sh | sh
#   curl -fsSL <the same> | sh -s -- install all    # or any other makina command
#
# It downloads the release's tarball into a temporary folder, checks it against the release's checksum, installs the
# release's dependencies there from the lockfile it ships, runs the makina command line from it, and removes the
# folder. With no words it runs `makina install`.
#
# MAKINA_VERSION     `latest` (the default: the newest release), `develop` (the newest pre-release of the
#                    development branch), or a version such as 0.1.0 or v0.1.0
# MAKINA_REPOSITORY  the repository that holds the releases, for a fork or a mirror
set -eu

default_repository=https://github.com/koraytaylan/makina
tarball=makina.tar.gz
connect_seconds=20
download_seconds=600
download_retries=2
release_list_seconds=60
dependency_install_seconds=600

say() {
  printf 'makina: %s\n' "$1"
}

fail() {
  printf 'makina: %s\n' "$1" >&2
  exit 1
}

require() {
  command -v "$1" >/dev/null 2>&1 || fail "$1 is needed and is not on PATH$2; nothing was changed."
}

# Direct installs have no host process runner. Bun is already required, and creating a process group works on
# both macOS and Linux. The installed CLI's updater already owns the deadline and the entire process group.
bounded_command() {
  seconds=$1
  shift
  if [ "$supervised_update" = 1 ]; then
    "$@" </dev/null
    return
  fi
  bun --no-install --env-file=/dev/null --config=/dev/null -e '
    import { spawn } from "node:child_process"
    const [seconds, command, ...args] = process.argv.slice(1)
    const reapGraceMs = 1000
    let stopped
    function killGroup() {
      if (child.pid === undefined) return true
      try {
        process.kill(-child.pid, "SIGKILL")
        return true
      } catch (error) {
        if (error.code === "ESRCH") return true
        console.error(`${command}: could not kill its process group: ${error.message}`)
        return false
      }
    }
    function stop(code, message) {
      if (stopped !== undefined) return
      stopped = code
      console.error(message)
      killGroup()
      // The exit event normally reaps the direct child. A process stuck in the kernel must not delay failure.
      setTimeout(() => process.exit(code), reapGraceMs)
    }
    const timer = setTimeout(() => stop(124, `${command} timed out after ${seconds} seconds`), Number(seconds) * 1000)
    for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) {
      process.on(signal, () => stop(code, `${command} interrupted by ${signal}`))
    }
    // An interrupt can arrive as soon as the detached command starts. Register cleanup before spawning it.
    const child = spawn(command, args, { detached: true, stdio: ["ignore", "inherit", "inherit"] })
    child.once("error", error => {
      console.error(`${command}: ${error.message}`)
      process.exit(1)
    })
    child.once("exit", (code, signal) => {
      clearTimeout(timer)
      const cleaned = killGroup()
      if (signal && stopped === undefined) console.error(`${command} ended with ${signal}`)
      process.exit(stopped ?? (cleaned ? code ?? 1 : 1))
    })
  ' "$seconds" "$@"
}

# The tag of the newest pre-release of the development branch, by version order.
newest_develop_tag() {
  require git ""
  say "listing pre-releases of the development branch" >&2
  GIT_TERMINAL_PROMPT=0 bounded_command "$release_list_seconds" git ls-remote --refs --tags --sort=-v:refname "$1" 'v*-dev.*' > "$work/tags" ||
    fail "could not list the releases of $1; nothing was changed."
  newest=$(sed -n '1{s|.*refs/tags/||p;q;}' "$work/tags")
  [ -n "$newest" ] || fail "$1 has no pre-release of the development branch yet; nothing was changed."
  printf '%s\n' "$newest"
}

# Where the assets of the release MAKINA_VERSION names are downloaded from.
release_url() {
  wanted=${MAKINA_VERSION:-latest}
  case $wanted in
    *[!0-9A-Za-z.+-]*) fail "MAKINA_VERSION is not latest, develop or a version; nothing was changed." ;;
    latest) printf '%s\n' "$1/releases/latest/download" ;;
    develop)
      tag=$(newest_develop_tag "$1") || exit 1
      printf '%s\n' "$1/releases/download/$tag"
      ;;
    v*) printf '%s\n' "$1/releases/download/$wanted" ;;
    *) printf '%s\n' "$1/releases/download/v$wanted" ;;
  esac
}

download() {
  curl -fsSL --connect-timeout "$connect_seconds" --max-time "$download_seconds" \
    --retry "$download_retries" -o "$2" "$1" || fail "could not download $1; nothing was changed."
}

# Refuses a tarball whose SHA-256 is not the one the release states.
check_download() {
  expected=$(cat "$2")
  actual=$(MAKINA_DOWNLOADED=$1 bun -e 'const hash = new Bun.CryptoHasher("sha256")
hash.update(await Bun.file(process.env.MAKINA_DOWNLOADED).arrayBuffer())
console.log(hash.digest("hex"))') || fail "could not check the download; nothing was changed."
  [ "$actual" = "$expected" ] ||
    fail "the download does not match the release's checksum; nothing was changed. Run the command again."
}

# Installs the dependencies of the unpacked release in $1 inside it, from the lockfile it ships, as an install does for
# a snapshot: Bun reads the release's workspace manifest, which the lockfile was made from, in place of the release's
# own manifest, which goes back once the install is done.
install_dependencies() {
  # Wait in the shell that owns the cleanup trap. A subshell can exit on Ctrl-C before Bun finishes cleanup.
  mv "$1/package.json" "$1/release-package.json" &&
    cp "$1/makina-workspace.json" "$1/package.json" &&
    cd "$1" &&
    bounded_command "$dependency_install_seconds" bun install --frozen-lockfile --production --ignore-scripts --backend copyfile &&
    cd "$work/run" &&
    printf 'ok\n' > "$1/node_modules/.makina-installed" &&
    mv "$1/release-package.json" "$1/package.json" ||
    fail "could not install makina's dependencies from the release's lockfile; nothing was changed."
}

# Returns 0 when the unpacked release declares non-workspace npm dependencies that must be installed before running any command.
needs_dependencies() {
  MAKINA_RELEASE_DIR=$1 bun -e '
    import { join } from "node:path"
    for (const rel of ["packages/cli/package.json", "packages/core/package.json"]) {
      const file = Bun.file(join(process.env.MAKINA_RELEASE_DIR ?? "", rel))
      if (!(await file.exists())) continue
      const manifest = await file.json()
      const deps = manifest?.dependencies ?? {}
      for (const value of Object.values(deps)) {
        if (typeof value === "string" && !value.startsWith("workspace:")) process.exit(0)
      }
    }
    process.exit(1)
  '
}

# Refuses an unpacked release whose manifest declares an engines.bun minimum newer than the bun on PATH.
check_bun_version() {
  minimum=$(sed -n 's/.*"bun"[[:space:]]*:[[:space:]]*">=[[:space:]]*\([0-9][0-9.]*\)".*/\1/p' "$1/package.json" | head -n 1)
  [ -n "$minimum" ] || return 0
  have=$(bun --version 2>/dev/null) || fail "could not read bun --version; nothing was changed."
  have_base=${have%%-*}
  if ! awk -v have="$have_base" -v need="$minimum" 'BEGIN {
    nh = split(have, h, ".")
    nn = split(need, n, ".")
    m = (nh > nn) ? nh : nn
    for (i = 1; i <= m; i++) {
      hv = (i <= nh && h[i] != "") ? h[i] + 0 : 0
      nv = (i <= nn && n[i] != "") ? n[i] + 0 : 0
      if (hv < nv) exit 1
      if (hv > nv) exit 0
    }
    exit 0
  }'; then
    fail "makina runs on Bun $minimum or later, and the bun on PATH is $have; upgrade it (bun upgrade, or see https://bun.sh); nothing was changed."
  fi
}

# The local command is a link to the script inside a completed release snapshot.
# Keep Bun away from a calling project's .env, bunfig and automatic dependency downloads.
local_command() {
  script=$(readlink "$0") || fail "could not locate the installed snapshot; run install.sh again."
  snapshot=${script%/*}
  name=${snapshot##*/}
  marker=$snapshot/.makina-snapshot-complete
  [ -f "$marker" ] && [ ! -L "$marker" ] && printf '%s\n' "$name" | cmp -s - "$marker" ||
    fail "the snapshot at $snapshot has no matching completion marker; run install.sh again."
  export MAKINA_SNAPSHOT_HOME="${snapshot%/*}"
  if [ "${1:-}" = doctor ]; then
    export MAKINA_DOCTOR_DIRECTORY="$PWD"
  fi
  cd /
  exec bun --no-install "$snapshot/packages/cli/src/main.ts" "$@"
}

main() {
  case "$(uname -s 2>/dev/null || true)" in
    MINGW*|MSYS*|CYGWIN*) fail "makina does not run on Windows itself; install WSL 2 and run makina inside its Linux; nothing was changed." ;;
  esac
  require bun " (install it from https://bun.sh)"
  if [ "${0##*/}" = makina ] && [ -L "$0" ]; then
    local_command "$@"
  fi
  supervised_update=0
  if [ "${1:-}" = --supervised-update ]; then
    supervised_update=1
    shift
  fi
  if [ "${1:-}" = update ]; then
    shift
    set -- install "$@"
  fi
  require curl ""
  require tar ""
  [ $# -gt 0 ] || set -- install
  is_piped_script=0
  if [ -f "$0" ]; then
    case ${0##*/} in
      sh|-sh|bash|-bash|dash|-dash|zsh|-zsh|ksh|-ksh|ash|-ash) ;;
      *) is_piped_script=1 ;;
    esac
  fi
  work=$(mktemp -d "${TMPDIR:-/tmp}/makina-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  url=$(release_url "${MAKINA_REPOSITORY:-$default_repository}") || exit 1
  mkdir "$work/release" "$work/run"
  if [ "$1" = doctor ]; then
    export MAKINA_DOCTOR_DIRECTORY="$PWD"
  fi
  # Bun reads settings and `.env` files from the directory it starts in, so it starts in an empty one.
  cd "$work/run"

  say "downloading $url/$tarball"
  download "$url/$tarball" "$work/$tarball"
  download "$url/$tarball.sha256" "$work/$tarball.sha256"
  check_download "$work/$tarball" "$work/$tarball.sha256"
  tar -xzf "$work/$tarball" -C "$work/release" || fail "could not unpack the download; nothing was changed."
  case "$1" in
    doctor|version|--version|help|--help) ;;
    *) check_bun_version "$work/release" ;;
  esac
  if [ "$1" = install ] || needs_dependencies "$work/release"; then
    say "installing makina's dependencies from the release's lockfile"
    install_dependencies "$work/release"
  fi

  say "running makina $*"
  launcher=$work/release/packages/cli/src/main.ts
  status=0
  if [ -t 0 ] || [ "$is_piped_script" = 1 ]; then
    bun "$launcher" "$@" || status=$?
  elif [ -t 1 ]; then
    # Under `curl | sh` standard input is this script, so answers come from the terminal standard output writes to.
    # Never from `/dev/tty`, which Bun cannot watch on macOS: it would hang at the first question.
    bun "$launcher" "$@" <&1 || status=$?
  else
    bun "$launcher" "$@" </dev/null || status=$?
  fi
  exit "$status"
}

# The only command, and last: a script cut short on its way runs nothing.
{ main "$@"; }
