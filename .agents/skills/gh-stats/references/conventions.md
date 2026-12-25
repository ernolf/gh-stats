<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# Conventions

The existing scripts are the reference. When this file and a script disagree, follow the script and mention the difference.

## A Bash tool

Order of a script in `bin/`:

1. Shebang `#!/usr/bin/env -S LC_CTYPE=C.UTF-8 LC_MESSAGES=C bash`. UTF-8 for data, English messages from every tool it calls, so the output can be parsed.
2. SPDX header:

   ```bash
   # SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
   # SPDX-License-Identifier: MIT
   ```

3. A header comment: `# <name> - <what it does>`, then the rules it keeps and the reasons, in full sentences. This is the primary documentation for developers; keep it true when the behaviour changes.
4. `# == Config ==` with every configurable value, for tools that read configuration (see below). Each value is `${VAR:-default}`, preceded by a comment that says what it is for.
5. `set -euo pipefail`, `die()`, `usage()`, option parsing, checks of required variables and binaries, then the work.

### Configuration

The examples in this file are indented with spaces for display; the scripts use tabs.

```bash
# == Config ==
# Optional site config shared with gh-stats and gh-release-sampler. If
# /etc/gh-stats/gh-stats.env exists it is sourced here, so its assignments feed
# the ${VAR:-default} reads below. Precedence is built-in default <
# gh-stats.env < environment. Point GH_STATS_ENV at another path to use a
# different file.
GH_STATS_ENV="${GH_STATS_ENV:-/etc/gh-stats/gh-stats.env}"
# shellcheck disable=SC1090 # the site config is a run-time path
if [ -r "$GH_STATS_ENV" ]; then
    _env_snapshot="$(export -p)"
    set -a; . "$GH_STATS_ENV"; set +a
    eval "$_env_snapshot"
    unset _env_snapshot
fi

STATE_DIR="${GH_STATS_DIR:-/var/lib/gh-stats}"
DB="${GH_STATS_DB:-${STATE_DIR}/downloads.sqlite}"
SQLITE="${SQLITE_BIN:-/usr/bin/sqlite3}"
```

* Defaults < env file < environment. The snapshot and restore make the environment win over the file.
* One anchor (`STATE_DIR`) and paths derived from it; no path literal outside the config block.
* Every external binary through a `*_BIN` variable, so tests and other systems can substitute it.
* Workflows set the same variables in `env:`; a tool never reads `vars.` or `secrets.` itself.

### Error handling and output

* `die() { echo "ERROR: $*" >&2; exit 1; }` for anything the run cannot continue from. The message names the thing that failed and, for a bad value, the variable.
* `usage()` prints a heredoc with synopsis, description, options and an `Environment:` section listing every variable with its default. `-h|--help` prints it and exits 0; an unknown option dies with `see --help`.
* A tool that runs in GitHub Actions for a long time (`gh-release-sampler`, `gh-stats-db`, `gh-nc-unlisted`) makes `die` and its warnings annotations when `GITHUB_ACTIONS` is set: `::error::` instead of `ERROR:`. Messages are escaped (`%` as `%25`).

### Calls to GitHub and other hosts

From `bin/gh-stats-label`:

```bash
# A connection to GitHub fails now and then where the next one gets through, so
# a read is tried again, after a pause that grows with each attempt. A create
# is not: after one that fails, the list of the labels tells whether it got
# through.
retry() {
    local i=""
    for ((i = 1; ; i++)); do
        "$@" && return 0
        [ "$i" -lt "$attempts" ] || return 1
        sleep $((i * 10))
    done
}
```

* Every call has a timeout (`timeout "$call_timeout" …`), so a hanging call ends the run with a message instead of hitting the job limit.
* Reads are retried with growing pauses; attempts and timeout are environment variables with defaults (`GH_STATS_LABEL_ATTEMPTS`, `SAMPLER_DB_CALL_TIMEOUT`, …).
* A file downloaded with `curl -fsSL` is retried by curl itself, everywhere with the same options: `--retry "$((RETRY_MAX - 1))" --retry-max-time "$RETRY_MAX_TIME" --retry-all-errors`. A workflow sets `RETRY_MAX` and `RETRY_MAX_TIME` from the Actions variables of the same names, with the defaults 30 and 600. A request whose 404 is an answer does not take `--retry-all-errors`.
* A call that changes state (create, upload, rename, delete) is not retried blindly. After a failure the tool reads the state again and decides: the call may have taken effect.
* Two workflows may do the same thing at once; code must accept that another run already did it.

### Style

* Tabs for indentation in Bash; YAML with two spaces.
* `local` for every function variable, initialised (`local i=""`).
* `.shellcheckrc` disables SC2015 (`a && b || c`) and SC2016 (single-quoted `$` in jq and SQL) on purpose. Other findings are fixed, or disabled on the line with a reason: `# shellcheck disable=SC1090 # the site config is a run-time path`.
* jq and SQL are inlined as single-quoted strings; values go in through `--arg`/`--argjson` or SQL parameters, not by pasting untrusted input into the program text.

## Comments

* English, plain, precise, in full sentences. A comment explains why the code is as it is, or which rule it keeps. It does not restate what the next line does.
* Function comments say what the function sets or returns: "Sets present to the names of the labels of the repository, in lower case."
* No speculation ("probably", "should work"), no history ("used to", "since the fix"), no issue numbers as the only explanation. State the fact that makes the code necessary.
* Workflow files carry the same kind of header comment as scripts, and a permission or concurrency setting carries a comment saying why.

## Workflows

* Source in `.ncmake/workflows/`, installed by ncmake; see the ncmake skill.
* Every action is pinned to a full commit SHA with the version as a comment: `uses: actions/deploy-pages@<sha> # v5.0.1`. Dependabot updates the pins; the ncmake workflow `actions-deps` merges a passing patch or minor update.
* Values from events, inputs or variables reach a `run:` script through `env:`, never as `${{ … }}` inside the script.
* `timeout-minutes` on every job and on steps that call the network.
* `--ref "$GITHUB_REF_NAME"` on every `gh workflow run` inside a workflow, so a run on a branch chains on that branch.

## Repository

* `REUSE.toml` covers files that cannot hold a comment (JSON, images); every other file has its own SPDX header. `make reuse` must pass.
* New scripts in `bin/` are committed with mode 100755 (`git update-index --chmod=+x` on systems without POSIX modes).
* Commit subject: Conventional Commits, one-word scope, under 72 characters, e.g. `fix(site): wait for config.json of this run`. Body: one bullet per line. `Signed-off-by` on every commit.
* The wiki (`ernolf/gh-stats.wiki.git`) follows its own style: each page starts with a `> [!TIP]` block holding a one-line TL;DR, then short bullet points; commands for a copy of the repository use `-R <owner>/gh-stats`. Plans and ideas go into issues, not into the wiki.
