<!--
  - SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
  - SPDX-License-Identifier: MIT
-->

# Security results

Some ncmake targets find where an app can be attacked, or a secret in its history. Publishing such a finding before the maintainer of the app could fix it would harm the users of that app. gh-stats therefore measures them, keeps them encrypted, and publishes only one derived fact: which apps have a finding that was reported and is overdue. The wiki pages `Security-findings`, `Security-workflow` and `Private-site-copy` describe the process.

## What is encrypted where

All encryption uses [age](https://age-encryption.org) to the recipient in the Actions variable `SECURITY_AGE_RECIPIENT`. The identity (private key) exists only with the site maintainer and as the secret `SECURITY_AGE_IDENTITY` of the environment `security`.

| File or value | Written by | Holds |
|---|---|---|
| `security.json.age` in a run directory | measure (`gh-nc-appsdiag`, security targets) | the output of the security targets |
| `secrets-history.json.age` in a master run | measure | the scan of the whole history by `secrets-audit`; the next master run continues from it |
| `deps-recheck.json.age` in a run directory | deps recheck (`gh-stats-deps-recheck`) | `deps-audit` with the advisories of a later day |
| variable `SECURITY_STAGES` (environment `security`) | the site maintainer with `gh-stats-security` | the stages of each finding: confirmed, reported (date, channel), deadline |
| `security-overdue.json` in the release `security` | `gh-stats-security.yml` | the only public part: overdue apps and the day of the report |

The plain text is padded before encryption (`NC_APPSDIAG_SECURITY_PAD`, `GH_STATS_RECHECK_PAD`), so the size of a file does not reveal how much was found.

## Rules

* **Nothing decrypted is written** to a log, an artifact, the branch `data` or the public site. `gh-stats-security` prints to its terminal and writes files only with `--export` or `--overdue`.
* **Only `gh-stats-security.yml` holds the identity.** It runs no code of the measured apps and checks out only `summary.json` and the encrypted files of the branch `data`. Do not give the identity to any other workflow or job, and do not add steps to this workflow that run third-party code.
* **Fixed and overdue are computed, never stored.** A finding is fixed when the newest measured release of the app no longer has it, and overdue when its deadline passed without such a release. Measure dispatches the security workflow after it pushed results, so a fixing release counts at once.
* **The public site names no finding.** It marks an overdue app and shows the day of the report, nothing else.
* **The private copy** (`gh-stats-security-site`) contains everything in plain text. It belongs on a server that only the site maintainer reaches; its documentation and defaults must never suggest a public host.

## Working on this area

* Test with a throwaway age key pair and a copy of the branch `data` re-encrypted to it, never with the real identity.
* A new security target in ncmake reaches the site through the same path: run by `gh-nc-appsdiag` among the security targets (`NC_APPSDIAG_SECURITY_TARGETS`), encrypted into `security.json.age`, decrypted by `gh-stats-security`. Its title goes into `site/tool-heads.json`.
* Finding identifiers are `<target>:<id>[:<file>]`. The stage commands of `gh-stats-security` take them in this form, so keep it stable.
