<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# Data

gh-stats keeps four kinds of data, each in the place whose limits suit it. The wiki pages `Data-model`, `Run-results` and `Site-build` describe them for users; this file adds what matters when changing code that writes or reads them.

## The sampler database

One SQLite file in WAL mode, kept as `downloads.sqlite.zst` in the release `sampler-db`. Created and extended only by `gh-release-sampler`; thinned only by `gh-stats-prune`.

```sql
samples(ts, host, owner, repo, tag, asset, downloads)       -- change-only download counters
releases(host, owner, repo, tag, published, prerelease, major)
runs(ts)                                                    -- one row per sampler run
repo_stats(ts, host, owner, repo, stars, forks, watchers)   -- change-only popularity
etags(path, etag, next)                                     -- bookkeeping for conditional requests
repos(host, owner, repo, name, seen)                        -- current name, last run as target
```

Rules a change must keep:

* **Change-only.** `samples` and `repo_stats` get a row only when a value differs from the last stored one. `runs` records every run, so a missing row means "unchanged". Code that reads a value at time X takes the last row at or before X.
* **Baseline.** The first sample of an asset holds every download before sampling began. It is never a delta; counting it would credit years of downloads to one interval.
* **Epoch UTC** in every `ts`; time buckets are UTC days and Monday-based weeks.
* **`host`** is `github.com` or the lower-case host of a Forgejo or Gitea instance. Every key includes it.
* **`watchers`** is GitHub's `subscribers_count`. `watchers_count` is an alias of the star count and is not stored.
* **`tag`** is the release title when GitHub reports a synthetic `untagged-<sha>` tag. `major` is the leading number of the tag after an optional `v`.
* **`releases` is written once** per release and never updated. A change that needs updated release metadata needs a new mechanism, not an `UPDATE`.
* **`etags` is written in the same transaction as the samples**, so a run that does not commit asks again. Emptying it costs one full-price run and nothing else.
* **Reading:** take `sqlite3 <db> ".backup <copy>"` and query the copy. Never `cp` the file and never open the original read-only while the sampler writes.
* **Storing:** `gh-stats-db store` refuses a database that lost rows the step did not declare with `-t`/`-r`; see `tools.md`.

## The branch `data`

A single parentless commit, replaced on every write. No history means removed results leave the repository and the clone stays small.

```text
catalogue/releases.jsonl         extract of the App Store catalogue, one release per line
apps/[<host>/]<owner>/<repo>[/<app-id>]/<version>/<timestamp>/   one run directory per measurement
requests/pinned.txt              versions a request pinned: kept whatever MEASURE_LINES says
requests/removed.txt             versions a request removed: not sent again until requested
tools.json                       Podman and ncmake versions of the newest results ("Built with")
```

* `<version>` is `server-<release>` for a shipped app measured as a server release ships it, `branch-<branch>` for a branch head.
* Writers and their paths: catalogue (`catalogue/`, pruning `apps/`), measure (`apps/`, `tools.json`), request (`requests/`), deps recheck (`deps-recheck.json.age` inside existing run directories). The paths are disjoint, so a writer that lost the push race reapplies its change on the new head without conflict. Keep it that way when adding a writer.
* Each writer runs `gh-stats-data-prune` before it commits: one run per version stays, and with `MEASURE_PRUNE_LINES` only recent release lines, except versions in `requests/pinned.txt`.
* The push is `git push --force-with-lease=refs/heads/data:<base>` where `<base>` is the commit the writer started from, retried a few times. Never push the branch without the lease.

### A run directory

What `gh-nc-appsdiag` writes and the measure workflow keeps:

* `summary.json`: what was measured and with what (version, tag, commit, ncmake ref, server ref or branch), and per target its exit code and duration.
* `<target>.json`: the machine-readable result of each analyser that has a `--json` form.
* `appinfo/info.xml` as the targets read it, the diff of `make dist` against the App Store tarball, the lock files the build wrote under `deps/`.
* `security.json.age`, `secrets-history.json.age` (master runs), `deps-recheck.json.age` (added later): encrypted, see `security.md`.
* A file above 1 MiB is stored as `<name>.gz` (encrypted files excepted). Readers must accept both forms.
* `console.log` and the build files of the app stay in the workflow artifact, not on the branch.

## The release `catalogue`

The copy of external sources every workflow but the sampler reads, so the App Store is asked only by the sampler.

| Asset | Written by | Content |
|---|---|---|
| `apps.json`, `appapi_apps.json`, `categories.json`, each with `.etag` | sampler | App Store catalogue as fetched |
| `platforms.json` | sampler (`gh-nc-platforms`) | ETag or sha256 of each platform list, majors per release |
| `shipped.json` | catalogue (`gh-nc-shipped`) | apps per server release, with `build` = server commit |
| `sources.json` | catalogue (`gh-nc-sources`) | repository and tag of non-asset releases, development repositories, forge types |
| `unlisted.json` | unlisted (`gh-nc-unlisted`) | apps outside App Store and server |
| `unlisted-orgs.json.gz.enc` | unlisted | organisation members found; encrypted with `UNLISTED_TOKEN`, never published |

An asset is replaced with `gh release upload --clobber`. `gh-nc-appstore-targets` keeps its cached copy when the App Store answers `304`, limits the rate or fails; `gh-nc-platforms` changes nothing for a list it cannot read.

## The site database

`gh-stats-site-db` builds it from a copy of the sampler database plus the catalogue assets and the results on the branch `data`. The workflow places it at `db/<run id>/gh-stats.sqlite` with `config.json` naming that path.

* Written without journal and vacuumed. The browser downloads the whole file (with a progress bar, size from `config.json`) and opens it in memory with sql.js, so every byte in it costs every visitor download time.
* Dropped: `etags`, `repos`. Emptied: `samples`, whose rows go into one gzipped JSON file per project under `samples/`.
* Added tables include `apps`, `platforms`, `projects`, `summary`, `measurements`, `targets`, `run_tables`, `fields`, `app_details`, `app_texts`, `app_releases`, `categories`, `shipped`, `shipped_since`, `unlisted`, `sources`, `developed`, `security_overdue`, `forges`; `releases` gains `vkey`, `pre_tag`, `store`, `pre`, `mismatch`. The `CREATE TABLE` statements in the script, each with a comment, are the schema.
* The findings are collected in a table `findings` while the database is built, then written out as `findings/<run dir>.json.gz` and dropped; per-measurement tables go to `tables/`. The page fetches both only when a measurement is opened.
* A column the site reads is added in `gh-stats-site-db` first and read in `site/app.js` second, in the same pull request. An old database never meets new JavaScript, because both are deployed together.
