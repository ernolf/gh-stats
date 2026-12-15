<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# Testing a change

gh-stats has no unit test suite for its Bash tools. A change is proven by the lint targets, by the tests of the site libraries, and by running the changed tool against real data outside production.

## Before every pull request

The repository carries the ncmake stub, so the lint targets run locally exactly as the lint workflows run them (see the ncmake skill, `references/lint.md`):

| Command | Checks |
|---|---|
| `make lint` | every lint the lint workflows run |
| `make lint-shell` | shellcheck over `bin/` with `.shellcheckrc` |
| `make lint-actions` | actionlint over the workflows |
| `make lint-actions-security` | the security lint over the workflows |
| `make lint-markdown` | Markdown files, without the files for coding agents |
| `make lint-agents` | the files for coding agents: this skill and its stub |
| `make lint-yaml` | YAML files |
| `make reuse` | an SPDX header or a `REUSE.toml` entry for every file |

A change to `.ncmake/workflows/` is linted where it is installed; follow the ncmake skill to install it in the same commit.

## Site libraries

```sh
cd site
npm ci --ignore-scripts --no-audit --no-fund
cd ..
node tests/site-deps/dompurify.mjs   # or marked.mjs, sqljs.mjs, uplot.mjs
```

Run the test of every library a change touches, and `dompurify.mjs` after any change to `DESCRIPTION` or to how `app.js` renders App Store text.

## Tools and the site against real data

* Never point a test at the production state. Fetch a copy of the sampler database with `gh-stats-db restore <scratch dir>/downloads.sqlite` (read access only) and set `GH_STATS_DIR` to that directory, or `GH_STATS_DB` to the file.
* Never run `gh-stats-db store` outside the sampler and request workflows: it writes the release every later run restores from.
* Work on a clone of the branch `data` for the measurement side, never on a checkout that a push could reach.
* `gh-stats-site-db` builds the site database from those copies. To look at the page, assemble the directory the way the `build` job of `gh-stats-site.yml` does (`site/`, `lib/`, `config.json`, the database below `db/`) and serve it with any static file server.
* A tool that calls GitHub can be tried read-only by giving it a `GH_REPO` of a fork or a test repository.

## On GitHub

* Workflows run on a branch when dispatched with `--ref <branch>`; every dispatch inside them carries the branch on (see `conventions.md`).
* Starting a measurement, a sampler or a site run, and re-running a failed job, consumes the shared Actions budget and changes public data. That is the decision of the site maintainer; propose the command, do not run it.
* After a merge that changes the site, the proof is a green `verify` job and the site serving the new `config.json`, not a green `deploy` (see `site.md`).
