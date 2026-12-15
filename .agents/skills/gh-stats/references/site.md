<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# The site

A static site on GitHub Pages without a server side. The browser downloads the site database and queries it with sql.js. The wiki pages `Web-interface`, `Start-page`, `App-page`, `Checks-and-findings` and `Site-build` describe what users see.

## Files

| File | Role |
|---|---|
| `site/index.html` | the page skeleton; loads the libraries from `lib/`, then `charts.js` and `app.js`, all with `defer` |
| `site/app.js` | the application: loading, queries, tables, app pages, findings |
| `site/charts.js` | the uPlot charts |
| `site/style.css` | styles |
| `site/tool-heads.json` | the title of every analyser whose results the site shows; `gh-stats-site-db` stops on a tool without an entry |
| `site/package.json`, `site/package-lock.json` | the four libraries and `jsdom` for their tests; not a build, nothing is bundled |
| `site/img/` | images; third-party logos are listed in `REUSE.toml` with their own licence |

Plain browser JavaScript, no framework, no bundler, no transpiler. The site runs what is in `site/` plus `lib/`, which the workflow fills.

## Loading

1. `config.json` is fetched with `cache: 'no-cache'`. It names the database path (`db/<run id>/gh-stats.sqlite`), its size, the library and tool versions for "Built with", and the result and issue links.
2. The database is downloaded whole, with a progress bar, and opened with sql.js. `tool-heads.json` is fetched beside it.
3. Findings (`findings/<run dir>.json.gz`), per-measurement tables (`tables/`) and per-project download samples (`samples/`) lie beside the database and are fetched on demand, inflated with `DecompressionStream('gzip')`.
4. Pages serves only the newest build. When a fetch beside the database fails, `siteRebuilt()` checks whether `config.json` now names another database, so the page can tell a rebuilt site from a real error.
5. The column "Security" appears only when the database has the table `security_runs`, which only the private copy of `gh-stats-security-site` adds. The public site must keep working without it.

Every new kind of data either goes into the database (small, needed on the start page) or beside it as gzipped JSON (large, needed per app or per measurement). The size budget is the deciding factor; see invariant 11 in `SKILL.md`.

## Libraries

sql.js, uPlot, marked and DOMPurify, at the versions in `site/package-lock.json`.

* The site workflow downloads each tarball from the npm registry and compares it with the integrity of the lock file before copying the needed files to `lib/`. Visitors load nothing from a third-party host.
* App descriptions come from the App Store and are untrusted. They are rendered with marked and always sanitised with DOMPurify before they reach the DOM. `tests/site-deps/dompurify.mjs` reads `const DESCRIPTION` from `app.js` and tests the configuration the site really uses; keep that constant where the test finds it.
* Dependabot opens one pull request per library; `site-deps-<library>.yml` runs `npm ci --ignore-scripts` and `node tests/site-deps/<library>.mjs` (with jsdom) and enables auto-merge for a passing patch or minor update. A major update waits for a human.
* A new library needs: an entry in `site/package.json`, the download and integrity check in the site workflow, a test `tests/site-deps/<library>.mjs` using `tests/site-deps/lib.mjs`, a `site-deps-<library>.yml`, and a Dependabot entry.

## Values that must match the build

* `ASSETS` in `site/app.js` equals `ASSETS` in `bin/gh-stats-site-db` and the default of `gh-stats --assets`: `zip`, `tar.bz2`, `tar.gz`, `tar.xz`, `tgz`.
* Every column `app.js` queries exists in `gh-stats-site-db`. Both change in the same pull request.

## Deployment

* Jobs `build` → `deploy` → `verify`, plus `report`.
* `deploy` uses `actions/deploy-pages`, pinned to a commit SHA, in up to three attempts with a timeout each.
* `deploy-pages` asks Pages for the status of the deployment named after the commit. Every build of one commit shares that name, so a deployment Pages never serves can report the success of an earlier one. `verify` therefore polls the public site until `config.json` names the database of this run, and logs each answer in the job summary.
* The build version passed to Pages must stay the commit SHA. A different value made Pages answer 404 for the site (#568, reverted in #569).
* The concurrency group `pages` replaces a queued build with a newer one and never cancels a running deployment.

## When the site does not update

Check in this order:

1. Did `gh-stats-site.yml` run after the change? It runs only when dispatched (sampler, measure, request, by hand).
2. Did `verify` pass? A green `deploy` alone proves nothing.
3. How large is the build? Above about 1.25 GB Pages stops serving while `deploy` reports success (#545). The `report` job and the size issue show the number.
4. Does the browser hold an old `config.json`? It is fetched with `no-cache`, but the database path changes with every run for exactly this reason.

The wiki page `Troubleshooting` lists further cases with their remedies.
