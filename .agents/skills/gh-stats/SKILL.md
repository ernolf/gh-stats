---
name: gh-stats
description: Develop and maintain gh-stats, the tools and GitHub Actions pipeline behind the statistics site for Nextcloud apps. It covers the Bash tools in bin/ (gh-release-sampler, gh-stats, gh-nc-appsdiag, gh-stats-site-db and the others), the workflows in .ncmake/workflows/gh-stats-*.yml, the static site in site/, the branch data, the releases catalogue, sampler-db and security, and the deployment to GitHub Pages. Use this skill whenever you change, review, debug or explain code or behaviour of the gh-stats repository, for example a script under bin/, a workflow, the site JavaScript, the site database, the measurement of apps with ncmake, the alert issues and labels, or a failed, hanging or silent run. For questions on how to install the tools or query download numbers as a user, the gh-stats wiki is the better source.
---

<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# gh-stats

gh-stats collects facts about Nextcloud apps and publishes them as a static site on GitHub Pages:

* the download counters of their releases, as a change-only time series;
* stars, forks and watchers of their repositories;
* the results of building and checking every app version with [ncmake](https://github.com/ernolf/ncmake);
* the App Store catalogue, the apps the server ships, and the apps outside both.

The site is the product. Everything else exists to feed it. It shows every app the same way, so anyone can check how a figure came about; it is not a tool to promote particular apps.

## Sources of truth

Read these in this order when they disagree:

1. **The code** on `main`: `bin/`, `.ncmake/workflows/`, `site/`. Each script opens with a header comment that states its purpose and its rules; read it before changing the script.
2. **The wiki**, <https://github.com/ernolf/gh-stats/wiki>, clone `https://github.com/ernolf/gh-stats.wiki.git`. It is the as-built description and the user documentation. `Architecture` covers the whole pipeline, and every workflow and tool has a page of its own. Concrete values in it, such as cron minutes in examples, can be older than the code.
3. **The ncmake skill and wiki** for everything about ncmake itself: its targets, its analysers and the workflow manager.

This skill holds what neither says in one place: the invariants, the reasons behind them, and where a change has to go.

## Where things live

| Place | Holds | Written by |
|---|---|---|
| branch `main` | tools `bin/`, site `site/`, workflow sources `.ncmake/workflows/`, `etc/` samples, site library tests `tests/site-deps/` | maintainers, by pull request |
| branch `data` | `catalogue/releases.jsonl` (catalogue extract), `apps/` (measurement results), `requests/`, `tools.json` | workflows only |
| release `catalogue` | `apps.json`, `appapi_apps.json`, `categories.json` (each with an `.etag`), `platforms.json`, `shipped.json`, `sources.json`, `unlisted.json`, `unlisted-orgs.json.gz.enc` | workflows only |
| release `sampler-db` | `downloads.sqlite.zst`, `tools.json` | `gh-stats-db`, run by `gh-stats-sampler.yml` and `gh-stats-request.yml` |
| release `sampler-db-backup` | thinned backups of the sampler database | `gh-stats-db` |
| release `security` | `security-overdue.json` | `gh-stats-security.yml` |
| GitHub Pages | the site and its database, rebuilt by every run | `gh-stats-site.yml` |

The branch `data` shares no history with `main`. The download counters are only in the sampler database, never on the branch.

## The pipeline

```text
cron on an external host ──gh workflow run──► gh-stats-sampler.yml
  gh-stats-sampler.yml ──► gh-stats-catalogue.yml ──repository_dispatch measure──► gh-stats-measure.yml
                       └─► gh-stats-site.yml (after every database upload) ──► GitHub Pages
  gh-stats-catalogue.yml ──new master build of the server──► gh-stats-unlisted.yml
  gh-stats-measure.yml ──► gh-stats-site.yml, gh-stats-security.yml, follow-up measure dispatches (rest, retries)
  gh-stats-deps-recheck.yml ──► gh-stats-security.yml
cron on an external host ──► gh-stats-watch.yml, gh-stats-security.yml, gh-stats-deps-recheck.yml
issues opened by the site buttons ──► gh-stats-request.yml ──► measure dispatch, gh-stats-site.yml
```

`references/workflows.md` has triggers, permissions, concurrency and write paths of each workflow.

## Invariants

Each of these was introduced to fix a real failure or to close a real risk. Keep them unless the task is to change one, and then say so explicitly.

1. **Workflows are edited only in `.ncmake/workflows/<name>.yml`.** `.github/workflows/` holds copies that ncmake installs with `make workflows-update` (an existing workflow) or `make workflows-install W=<name>` (a new one), in the same commit as the change. Never edit the copy by hand. Details are in the ncmake skill, `references/workflows.md`.
2. **No `schedule` trigger is relied on.** GitHub starts a scheduled run hours late or not at all; the schedule of the sampler never started a run. An external cron dispatches the sampler, the security check, the deps recheck and the watch; the sampler dispatches the rest. `gh-stats-watch.yml` keeps a `schedule` only as a fallback for its cron; a `schedule` is never the fix for a run that does not happen. A new periodic job needs a dispatch from an existing workflow or a cron entry, plus an `INTERVAL_*` variable if `gh-stats-watch.yml` is to check its age.
3. **Only dispatches chain workflows.** Events caused by `GITHUB_TOKEN` (pushes, releases, issues) start no workflow. A follow-up workflow is started explicitly with `gh workflow run` or `repository_dispatch`, which needs `actions: write`.
4. **Measure jobs hold no secret and cannot write.** They run foreign composer and npm scripts. They get a read-only token, no secret, no persisted credentials, and pass results on as artifacts. Only the `collect` job, which runs no app code, writes. Never add a secret, a write permission or `persist-credentials: true` to a job that builds an app.
5. **Only `gh-stats-security.yml` holds the age identity**, through the environment `security`, which only jobs on `main` can use. It builds nothing and runs no app code. Security output exists in public only encrypted (`*.json.age`); the only public derivative is the list of overdue apps.
6. **The sampler database is a release asset and never starts empty.** `gh-stats-db store` writes the backup release first, then uploads to the main release under a second name, verifies the upload by downloading it back, and swaps it in by renames; the old asset is deleted last. It takes no lock, so every store runs under the concurrency group `sampler`; the site workflow only restores and never stores. A run that cannot restore an intact database stops: an empty database would replace the whole history.
7. **The branch `data` is one parentless commit.** Every writer commits a new root commit (`git commit-tree` without parent) and pushes with `--force-with-lease` against the commit it started from; catalogue and measure also prune old runs with `gh-stats-data-prune`. On a lost race it fetches, reapplies its change and retries. Writers touch disjoint paths, so reapplying never conflicts. `gh-stats-measure.yml` has no concurrency group on purpose: a replaced pending run would lose its versions.
8. **The sampler series are change-only.** A row is written only when a value changed; `runs` records every run, so a missing row means "unchanged". The first sample of an asset is a baseline holding everything before sampling began; it is never counted as a delta. All times are Unix epoch seconds, UTC.
9. **Never copy a live SQLite database with `cp`.** It runs in WAL mode; take a `.backup` copy and work on that.
10. **The site database lives under `db/<run id>/`**, and `config.json` points to it. Pages lets browsers cache files for 10 minutes, so a fixed name could pair a cached `config.json` with a different build.
11. **The site has a size ceiling that fails silently.** Pages stopped serving a build of about 1.25 GB while the deployment reported success (#545). Large per-measurement and per-project data therefore lies beside the database as gzipped JSON, fetched on demand and inflated with `DecompressionStream`. The `report` job of the site workflow raises the size issue before the limit.
12. **The `verify` job is the only proof of a deployment.** `deploy-pages` reports the status of the deployment named after `GITHUB_SHA`, which every build of one commit shares, so it can report the success of an earlier build. Do not replace the build version with anything that is not a commit SHA: Pages then answers 404 (#568, reverted by #569).
13. **Only the sampler asks the App Store**, conditionally with ETags, and follows the redirects of its load balancer (`curl -L`). The App Store bans an address for an hour when the catalogue is fetched too often, and the platform lists are limited more strictly. Every other workflow reads the copy in the release `catalogue`.
14. **GitHub platform limits shape the measure workflow:** 256 jobs per matrix (longer lists are dispatched as follow-up runs), `client_payload` below 64 KB (the list travels as the artifact `apps`), 6 hours per job (a measurement stops itself earlier so it still writes `summary.json`), 20 concurrent jobs on GitHub Free, shared by all workflows.
15. **Labels are created only through `gh-stats-label`**, right before a step sets one. A new label goes into its list. An existing label is never changed.
16. **Thresholds and intervals are Actions variables with a default**, never constants in a workflow. A value that cannot be parsed fails the run and names the variable.
17. **An alert issue must mean what it says.** `gh-stats-alert` counts nothing uncertain: no running run, no run cancelled by hand or by its concurrency group. A job cancelled by its own `timeout-minutes` counts as red.
18. **Every tool in `bin/` is executable (mode 100755)** and installed by `make install`. A new script must be added with that mode.

## Where a change goes

| To change | Edit | Also update |
|---|---|---|
| what the sampler records | `bin/gh-release-sampler` | wiki `Data-model`, `Sampler-workflow`; `bin/gh-stats-site-db` if the site reads it |
| a query or a chart of the command line | `bin/gh-stats` | wiki `Querying`, `Query-filters`, `Query-output`, `Time-series-and-charts` |
| which apps are measured | `bin/gh-nc-appslist`, `bin/gh-stats-measure-lines`, `.ncmake/workflows/gh-stats-catalogue.yml` | wiki `Catalogue-workflow`, `Measure-workflow` |
| how one app is measured | `bin/gh-nc-appsdiag` | wiki `App-diagnostics`, `Run-results`, `Diagnostic-targets` |
| what an analyser finds | ncmake, not this repository | the site picks up a new tool through `site/tool-heads.json` |
| a table or column of the site database | `bin/gh-stats-site-db`, then `site/app.js` | wiki `Site-build` |
| what a page of the site shows | `site/app.js`, `site/charts.js`, `site/index.html`, `site/style.css` | wiki `Start-page`, `App-page`, `Checks-and-findings`, `Web-interface` |
| a site library | `site/package.json` and `site/package-lock.json` (Dependabot keeps them current); the site workflow takes version and integrity from the lock file | `tests/site-deps/<library>.mjs`, its `site-deps-<library>.yml` |
| a workflow | `.ncmake/workflows/<name>.yml` (and its `.properties.json` for a new one) | wiki page of the workflow, `Architecture` tables |
| an Actions variable or secret | the workflow that reads it | wiki `Architecture#repository-variables` |
| a label | the list in `bin/gh-stats-label` | wiki `Architecture#labels` |
| an alert rule | `bin/gh-stats-alert` | wiki `Warnings-and-alarms` |
| security handling | `bin/gh-stats-security`, `bin/gh-stats-deps-recheck`, `bin/gh-stats-security-site` | wiki `Security-findings`, `Security-workflow`, `Private-site-copy` |

A change to behaviour that the wiki describes is not finished until the wiki says the same. The wiki is a separate repository; its change is a separate commit.

## Conventions

* **Language.** Code, comments, commit messages, issues and the wiki are in English. Prose is plain and precise: short sentences, no marketing, no speculation, no filler. A comment states *why*, never what the next line does.
* **Bash.** `#!/usr/bin/env -S LC_CTYPE=C.UTF-8 LC_MESSAGES=C bash`, then the SPDX header, then a header comment with purpose and rules, then a `# == Config ==` block, then `set -euo pipefail`. Indent with tabs. `die()` for fatal errors, `usage()` behind `-h|--help`. External binaries through overridable variables (`GH_BIN`, `JQ_BIN`, `SQLITE_BIN`). `references/conventions.md` has the full pattern.
* **Configuration.** Built-in default < `/etc/gh-stats/gh-stats.env` < environment. The env file is sourced between a snapshot and a restore of the environment; `GH_STATS_ENV` points to another file. No path literal outside the config block.
* **Network calls** go through the retry helper of the script, with a timeout per call. A create or write call is not blindly retried: after a failure, read the state and decide.
* **Licensing.** Every file that allows comments carries an SPDX header with the copyright and the licence MIT; JSON files are covered in `REUSE.toml`. `make reuse` must stay clean.
* **Commits.** Conventional Commits with a single-word scope (`feat(site): …`), subject under 72 characters, body as one bullet per line, `Signed-off-by` (DCO). A ruleset rejects commits that do not follow the format.
* **Pull requests.** The text starts with `Fixes #N` or `Closes #N` when it completes the issue, `Related #N` when it does not.
* **Checks.** Run the lint targets ncmake provides before handing over a change: `references/testing.md`.

## Reference files

Read the file that matches the task before you change code in that area.

| File | Read it for |
|---|---|
| `references/tools.md` | what each script in `bin/` does, its inputs, outputs and environment |
| `references/workflows.md` | each workflow: trigger, jobs, permissions, concurrency, what it reads and writes, how runs chain |
| `references/data.md` | the sampler schema, the branch `data`, the run directories, the release assets, the site database |
| `references/site.md` | the browser application, how it loads data, the libraries, the Pages deployment and its failure modes |
| `references/security.md` | the security targets, age encryption, finding stages, the private copy |
| `references/conventions.md` | the script template, configuration pattern, retry pattern and comment style in detail |
| `references/testing.md` | how to verify a change: lint targets, site library tests, local runs against copies of the data, what to leave to the site maintainer |
