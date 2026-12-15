<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# Workflows

Every workflow of gh-stats has its source in `.ncmake/workflows/<name>.yml` and a sidecar `<name>.properties.json`. ncmake copies them to `.github/workflows/`; see the ncmake skill, `references/workflows.md`, for how a workflow is added, updated or removed. Each workflow file opens with a header comment that states what it does and why; read it before you change the workflow. The wiki has one page per workflow.

## Overview

| Workflow | Started by | Concurrency group | Writes |
|---|---|---|---|
| `gh-stats-sampler.yml` | external cron | `sampler` | releases `sampler-db` (database, `tools.json`), `sampler-db-backup`, `catalogue` (App Store files with their ETags, `platforms.json`) |
| `gh-stats-catalogue.yml` | sampler | `catalogue` | branch `data` (`catalogue/`), release `catalogue` (`shipped.json`, `sources.json`), `measure` dispatches |
| `gh-stats-measure.yml` | `repository_dispatch` `measure`, by hand | none, on purpose | branch `data` (`apps/`), follow-up dispatches, the issue of versions without a result |
| `gh-stats-unlisted.yml` | catalogue, on a new daily build of master | `unlisted` | release `catalogue` (`unlisted.json`, `unlisted-orgs.json.gz.enc`) |
| `gh-stats-site.yml` | sampler, measure, request, by hand | `pages`, `cancel-in-progress: false` | GitHub Pages, the size issue, the issue of unreadable results |
| `gh-stats-security.yml` | external cron, measure, deps recheck | `security` | release `security` (`security-overdue.json`) |
| `gh-stats-deps-recheck.yml` | external cron | `deps-recheck` | branch `data` (`deps-recheck.json.age` in run directories) |
| `gh-stats-request.yml` | issues opened by the site buttons, the label `approved` | `request-<issue>`; its `remove` job `sampler` | branch `data` (`requests/`: pinned and removed versions), `measure` dispatch, the sampler database (removing a repository) |
| `gh-stats-watch.yml` | external cron; a `schedule` as fallback only | `watch` | the issue of failing workflows |
| `site-deps-<library>.yml` | Dependabot pull requests that change `site/package*.json` | none | nothing but auto-merge of a passing patch or minor update; the check must never become required |

The external cron entries are documented in the header comment of each workflow they dispatch. The cron minutes there are examples, not a contract.

## Chaining

* `GITHUB_TOKEN` events start no other workflow. Every link of the chain is an explicit `gh workflow run <name>.yml --ref "$GITHUB_REF_NAME"` or a `repository_dispatch`, and the job that sends it holds `actions: write` (or `contents: write` for `repository_dispatch`).
* The sampler dispatches the catalogue after every run, so the App Store is asked no more often than the sampler asks it. It dispatches the site after every database upload.
* The catalogue sends the versions that are new, or that never got a result, as `repository_dispatch` events of type `measure`, at most 256 versions per event. The list goes in `client_payload.versions`; a list that would exceed the 64 KB limit of `client_payload` is uploaded as the artifact `apps` and the event carries the run id (`apps_run`).
* Measure dispatches the next part of its list, and the versions that failed, as new `measure` events with an `attempt` counter. A version that still has no result after 3 attempts goes into the one open issue "App versions without a result" (label `appsdiag`), and the catalogue skips it while that issue is open.
* Measure and request dispatch the site when they wrote results.
* A request acts only for a user with write, maintain or admin permission: at once when the author has it, otherwise when such a user adds the label `approved`. The permission of the sender is asked on every run. An issue whose title does not match a request pattern exactly is left untouched.

## Measure in detail

* Three jobs: `plan` (decides the versions), `measure` (matrix, one job per version), `collect` (writes the branch `data`).
* `measure` runs `bin/gh-nc-appsdiag` under `timeout` with `MEASURE_LIMIT`, below the job limit of 6 hours, so an app that runs too long still leaves `summary.json` and its logs.
* `measure` has `contents: read`, no secret, and checks out with `persist-credentials: false`. It runs composer and npm scripts of foreign apps. Its results leave the job only as artifacts.
* `collect` downloads the artifacts, prunes with `gh-stats-data-prune`, writes a new root commit and pushes with `--force-with-lease`. A rejected push fetches, reapplies and retries.
* `STALE_FINDINGS` (`<tool>:<finding id>`, separated by spaces) marks findings of an analyser that has since changed; a version whose newest run has such a finding counts as not measured and is measured again.
* `MEASURE_LINES` (0 to 4) sets how many release lines before the newest are measured; `MEASURE_PRUNE_LINES=true` removes the results of older lines from the branch.
* Started by hand with a `scope` (`appstore`, `shipped`, `unlisted`, `all`) instead of versions, it measures the whole list of that scope.
* The server repository is measured once per server ref. The apps it ships take their REUSE result from that run.

## Site in detail

* Jobs: `build`, `deploy`, `verify`, `report`.
* `build` restores the sampler database, builds the site database with `gh-stats-site-db`, fetches the libraries from the npm registry and checks each tarball against the integrity in `site/package-lock.json`, then uploads the Pages artifact.
* `deploy` uses `actions/deploy-pages`, pinned to a commit SHA, with retries and a timeout per attempt.
* `verify` polls the public site until its `config.json` names the database of this run. It is the only reliable sign that this build is served (invariant 12 in `SKILL.md`).
* `report` keeps the size issue with `gh-stats-alert size` and the issue of unreadable results.
* The group `pages` replaces a queued build with a newer one but never cancels a deployment that has started.

## Permissions model

* Workflow-level `permissions` are `contents: read` or `{}`, except in the sampler, the catalogue and the unlisted workflow, which write releases or the branch `data` in their only job. A job that needs more asks for it itself, with a comment saying why.
* `SAMPLER_TOKEN` is a personal access token without scopes, used only for read requests of the sampler: `GITHUB_TOKEN` allows 1000 requests per hour, which one sampler run exceeds.
* `UNLISTED_TOKEN` (`read:org`) lets `gh-nc-unlisted` list the members of the organisations in `UNLISTED_ORGS`. Without it the workflow runs with `GITHUB_TOKEN` and skips the organisations.
* `SECURITY_AGE_IDENTITY` is a secret of the environment `security`, whose deployment rule admits only `main`. Only `gh-stats-security.yml` uses it.
* `lint-actions-security`, installed by ncmake, checks the workflows for injection and permission problems. Pass event values to a script through `env:`, never as a template expression inside `run:`; `gh-stats-request.yml` reads the issue title that way because anyone can open an issue.

## Repository variables

Each workflow reads its own `vars.` and passes them to the tools through `env:`. Every variable has a default in the workflow; an unset variable means the default, and a value that cannot be parsed fails the run and names the variable. The wiki page `Architecture`, section `Repository variables`, lists them with defaults and effect. `SECURITY_STAGES` belongs to the environment `security`, not to the repository.

A new variable gets a default in the workflow, a line in that wiki table and, if it is a threshold, parsing through `gh-stats-alert` so a bad value fails with its name.

## Adding a workflow

1. Write `.ncmake/workflows/gh-stats-<name>.yml` with the SPDX header and a header comment in the style of the others, and its `.properties.json`.
2. Install it with ncmake in the same commit (ncmake skill, `references/workflows.md`).
3. Decide how it is started: a dispatch from an existing workflow, or a cron entry documented in its header comment. Do not rely on `schedule`.
4. Give it a concurrency group unless losing a pending run would lose data.
5. If it runs periodically, add an `INTERVAL_<NAME>` variable and teach `gh-stats-watch.yml` and `gh-stats-alert` to check its age.
6. Write its wiki page and add it to the tables in `Architecture`.
