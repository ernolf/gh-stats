<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# Tools in `bin/`

Every tool is a Bash script, installed by `make install` into `/usr/local/bin/` and run unchanged by the workflows from the checkout. Each one documents itself twice: the header comment says why it exists and which rules it keeps, `<tool> -h` lists options and environment. Read both before changing a tool; this file only says which tool does what and how they connect.

## By stage of the pipeline

| Tool | Does | Reads | Writes | Run by |
|---|---|---|---|---|
| `gh-nc-appstore-targets` | fetches the App Store catalogue from `APPSTORE_API_URL` (the only network reader of it) and builds the target list of the sampler | `apps.json`, `appapi_apps.json` (`APPSTORE_SOURCE` = `download`, `appdata` or `ebtb`), `sources.json` | a `targets.d/*.json` drop-in, the cached catalogue with `.etag` | sampler fetches; catalogue, measure, request evaluate the cached copy |
| `gh-nc-platforms` | adds the releases only the platform lists name, marked `"platformOnly": true` | the catalogue, the platform lists of `APPSTORE_API_URL`, changed ones told by `CONDITIONAL_REQUEST_CHECK`: `header` (If-None-Match; versions from `platforms.json` and `shipped.json`) or `manifest` (sha256 in `manifest.json` of a mirror) | the catalogue file, `platforms.json` | sampler |
| `gh-release-sampler` | samples download counters, stars, forks and watchers | targets, the database | the database (change-only) | sampler |
| `gh-stats-db` | restores and stores the sampler database as a release asset | releases `sampler-db`, `sampler-db-backup` | the same, with verification | sampler, site, request |
| `gh-stats-prune` | thins the database to one value per series and hour, day or week | the database | a pruned copy or the database in place | by hand, under the lock of the sampler |
| `gh-nc-shipped` | lists the apps each server release ships, from the release zip by HTTP ranges | download server, maintenance schedule | `shipped.json` | catalogue |
| `gh-nc-sources` | finds repository and tag of releases that are no release asset, and the repository an app is developed in | catalogue, forge APIs | `sources.json` | catalogue |
| `gh-nc-unlisted` | finds Nextcloud apps outside the App Store and the server | owners of catalogue and `shipped.json`, code search, `UNLISTED_*` | `unlisted.json` and the private file of organisation members, which the workflow keeps encrypted as `unlisted-orgs.json.gz.enc` | unlisted |
| `gh-nc-appslist` | lists `owner/repo version` per app for measuring | catalogue, `sources.json` | a list file | catalogue, measure, request |
| `gh-stats-measure-lines` | lists the shipped apps, the server repository and the unlisted apps as measure lines | `shipped.json`, `unlisted.json` | lines for `gh-nc-appsdiag` | catalogue, measure |
| `gh-nc-appsdiag` | measures one app version with the ncmake targets | the app repository, the App Store tarball | one run directory with `console.log`, `summary.json`, analyser JSON | measure |
| `gh-stats-data-prune` | keeps only the newest run per version, optionally only recent release lines | `apps/` of the branch `data` | the same, in place | catalogue, measure |
| `gh-stats-deps-recheck` | runs `deps-audit` with current advisories on already measured releases, without building | run directories, kept lock files | `deps-recheck.json.age` | deps recheck |
| `gh-stats-security` | decrypts security results, keeps the finding stages, writes the overdue list | branch `data`, age identity, `SECURITY_STAGES` | stdout, `security-overdue.json`, an export | security workflow, maintainer |
| `gh-stats-security-site` | builds a private copy of the site with the security results | the newest Pages artifact, an export | a directory for a private web server | cron of the maintainer |
| `gh-stats-site-db` | turns the sampler database into the site database and its side files | database, catalogue, `shipped.json`, `unlisted.json`, `sources.json`, results of the branch `data` | the site database (`db/<run id>/gh-stats.sqlite` in the workflow), gzipped `samples/`, `findings/`, `tables/` | site |
| `gh-stats-alert` | keeps the size issue and the issue of failing workflows | the size of the site, the runs of the workflows | issues | site, watch |
| `gh-stats-label` | creates the labels a step is about to set | its own list | labels | every step that sets a label |
| `gh-stats` | command-line queries and charts over the sampler database | the database | stdout | users |

## Notes per tool

### `gh-release-sampler`

* Every request is conditional on the stored ETag; a `304` costs no rate limit. A run starts only when the remaining budget covers it.
* A repository on a Forgejo or Gitea host is a target `host/owner/repo` and is sampled through `https://<host>/api/v1`. Every table keys rows by `host`, `github.com` for GitHub. Forgejo source archive counters are stored as the assets `archive/<tag>.zip` and `archive/<tag>.tar.gz`.
* A repository that answers 404 in `UNREACHABLE_RUNS` runs in a row is unreachable until it answers again. A repository removed through a request keeps its row in `repos` as a mark and is never sampled again.
* A malformed target is reported and skipped; the run exits 1 after committing the others.

### `gh-stats-db`

* `store -t <table>` names tables the step thins (fewer rows allowed, no fewer series), `-r <table>` tables it removes rows from on purpose. Any other table with fewer rows than the restored copy stops the store. This is what keeps a broken run from overwriting the history: give a new step only the flags it needs.
* It takes no lock. A store belongs in the concurrency group `sampler`.

### `gh-nc-appsdiag`

* The largest script (over 2000 lines). Measures with the ncmake stub committed as `GNUmakefile` in a throwaway checkout; the app's own build files stay untouched.
* Run directory: `logs/[<host>/]<owner>/<repo>[/<app-id>]/<version>/<timestamp>/`, with `server-<release>` for a shipped app measured as a server release ships it and `branch-<branch>` for a branch head. Every line it prints itself starts with `appsdiag:`.
* `-s <release>` measures a shipped app at the server commit of that release; `-b <branch>` a branch head; `-a` answers every question with its default, `-l <file>` reads the apps from a list and implies `-a`.
* It compares what `make dist` stages with the tarball the App Store ships for that version.
* The output of the security targets is written only as `security.json.age`, encrypted to `NC_APPSDIAG_AGE_RECIPIENT` and padded to a multiple of `NC_APPSDIAG_SECURITY_PAD`, never as plain text.

### `gh-stats-site-db`

* `-o <file>` must not exist; `-r <dir>` is `apps/` of the branch `data`; `-u <file>` receives the results it could not read, which the site workflow reports in an issue.
* Every tool that has results needs an entry in `site/tool-heads.json`; a tool without one stops the build, so a new analyser in ncmake cannot appear on the site untitled.
* `ASSETS` (the asset extensions counted by default) must agree with `gh-stats --assets` and with `ASSETS` in `site/app.js`.

### `gh-stats-alert` and `gh-stats-label`

* Reads from GitHub are retried with growing pauses and a timeout per call; a create is not retried but followed by a read, because a call that failed after it took effect must not be repeated.
* `gh-stats-alert workflows` takes `<workflow>[:<interval>]`; `INTERVAL_<NAME>` overrides the interval, `<NAME>` being the file name without `gh-stats-` and `.yml`, upper case, `-` as `_`.

### `gh-stats`

* The user-facing query tool. The value at time X is the last sample at or before X; a release that did not exist at the start anchor counts from 0. The first sample of an asset is never a delta.
* `--stable=strict` also drops tags that look like pre-releases when the host flag is missing.
* Changes here are user-visible: update the wiki pages `Querying`, `Query-filters`, `Query-output` or `Time-series-and-charts`.
