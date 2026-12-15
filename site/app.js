// SPDX-FileCopyrightText: 2026 [ernolf] Raphael Gradenwitz <raphael.gradenwitz@googlemail.com>
// SPDX-License-Identifier: MIT

'use strict'

// The asset extensions gh-stats counts by default; gh-stats-site-db builds the
// summary from the same list, so a comparison counts what the summary counts.
const ASSETS = ['zip', 'tar.bz2', 'tar.gz', 'tar.xz', 'tgz']
const PERIODS = [1, 7, 30]
const DAY = 86400

const assetFilter = ASSETS.map((e) => `asset GLOB '*.${e}'`).join(' OR ')

let db
let now
let results
let issues
let measured
let measuredLines
let measuredShipped
let measuredServer
let shipped
let security
// The repository and tag of each App Store release that is no release asset,
// by app id.
let sources
// The forge of each host, by which the source tree of a tag is linked.
let forges
// Whether the database holds the security results, which only a private copy
// of the site has.
let securityResults = false
// The database the page loaded, and the directories of the findings of its
// measurements and of the samples of its projects beside it.
let loadedDb
let findingsBase
let samplesBase
let tablesBase
// By tool, the head its section opens with: the commands that produce its
// findings in a checkout, the project they come from and its wiki page.
let toolHeads = {}
// The samples of each project are fetched the first time a chart or a
// comparison needs them: by project, the fetch while it runs and true once
// its rows are in the table.
const samplesLoaded = new Map()
// The line rows of each project and the project of each app, for the app pages.
const projectLines = new Map()
let appProjects
// The project of nextcloud/server, whose lines the server page shows.
let serverProject = null
// The app of each run whose checkout named none, by run directory.
let orphanApps = new Map()
// What the start page had ticked and where it was scrolled to, while an app
// page is open.
let startTicks = null
let startScroll = 0

// == Loading ==

// The database is fetched whole: Pages serves it gzip-compressed, which the
// browser undoes on the fly, while a byte range would count compressed bytes.
// The buffer is allocated once at the uncompressed size config.json announces,
// so the database is never held twice while it arrives.
async function fetchDatabase(url, bytes, onProgress) {
	const res = await fetch(url)
	if (!res.ok) {
		throw new Error(`${url}: HTTP ${res.status}`)
	}
	const buf = new Uint8Array(bytes)
	const reader = res.body.getReader()
	let at = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) {
			break
		}
		if (at + value.length > bytes) {
			throw new Error(`${url} is larger than the ${bytes} bytes announced`)
		}
		buf.set(value, at)
		at += value.length
		onProgress(at)
	}
	if (at !== bytes) {
		throw new Error(`${url} ended after ${at} of ${bytes} bytes`)
	}
	return buf
}

// The files beside the database are gzip-compressed, which keeps the site within
// the size Pages deploys. Pages serves a .gz file as application/gzip without a
// Content-Encoding, so the browser hands it over compressed.
function inflatedJson(res) {
	return new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).json()
}

function megabytes(n) {
	return (n / 1048576).toFixed(1) + ' MB'
}

// Fills the versions of the "Built with" list. A library missing from versions
// keeps its entry without one.
function showVersions(versions) {
	for (const el of document.querySelectorAll('[data-lib]')) {
		const v = versions[el.dataset.lib]
		if (v) {
			el.textContent = v
		}
	}
}

// When the build on the page was made, and on the private copy when the
// security results were added, so that a copy no longer rebuilt shows its age.
function showBuilt(config) {
	if (!config.built) {
		return
	}
	const line = document.getElementById('built')
	const at = (iso) => `${new Date(iso).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'long' })}, ${ago(iso)}`
	const update = () => {
		line.textContent = `Built ${at(config.built)}`
			+ (config.security_built ? `; security results added ${at(config.security_built)}` : '')
	}
	update()
	setInterval(update, 60000)
	line.hidden = false
}

function ago(iso) {
	const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000))
	if (minutes < 1) {
		return 'just now'
	}
	if (minutes < 60) {
		return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
	}
	const hours = Math.floor(minutes / 60)
	if (hours < 48) {
		return `${hours} hour${hours === 1 ? '' : 's'} ago`
	}
	return `${Math.floor(hours / 24)} days ago`
}

async function load() {
	const progress = document.getElementById('progress')
	const text = document.getElementById('progress-text')
	try {
		// A new build replaces the database the old config pointed to.
		const res = await fetch('config.json', { cache: 'no-cache' })
		if (!res.ok) {
			throw new Error(`config.json: HTTP ${res.status}`)
		}
		const config = await res.json()
		results = config.results
		issues = config.issues
		loadedDb = config.db
		findingsBase = config.db.replace(/[^/]*$/, 'findings/')
		samplesBase = config.db.replace(/[^/]*$/, 'samples/')
		tablesBase = config.db.replace(/[^/]*$/, 'tables/')
		showVersions(config.lib ?? {})
		showBuilt(config)
		progress.max = config.bytes
		const [SQL, bytes, heads] = await Promise.all([
			initSqlJs({ locateFile: (file) => `lib/sql.js/${file}` }),
			fetchDatabase(config.db, config.bytes, (at) => {
				progress.value = at
				text.textContent = `${megabytes(at)} of ${megabytes(config.bytes)}`
			}),
			fetch('tool-heads.json', { cache: 'no-cache' }).then((r) => {
				if (!r.ok) {
					throw new Error(`tool-heads.json: HTTP ${r.status}`)
				}
				return r.json()
			}),
		])
		db = new SQL.Database(bytes)
		toolHeads = heads
	} catch (e) {
		text.textContent = `The database could not be loaded (${e.message}). Reload the page to try again.`
		return
	}
	securityResults = query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'security_runs'")[0].n > 0
	if (securityResults) {
		const head = el('th', { 'data-sort': 'sec', class: 'num check-col', title: 'security findings the security targets found in the release shown, a secret in the history in the newest release it was found in only' }, 'Security')
		document.querySelector('#overview th[data-sort="warn"]').before(head)
	}
	// The SQLite that sql.js compiled in, as the engine itself reports it.
	showVersions({ SQLite: query('SELECT sqlite_version() AS v')[0].v })
	now = query('SELECT max(ts) AS t FROM runs')[0].t
	const asof = document.getElementById('asof')
	asof.textContent = `Data as of ${date(now, true)} UTC`
	asof.hidden = false
	document.getElementById('loading').hidden = true
	document.getElementById('overview').hidden = false
	initOverview()
}

// == Queries ==

function query(sql, params = {}) {
	const stmt = db.prepare(sql)
	const rows = []
	try {
		stmt.bind(params)
		while (stmt.step()) {
			rows.push(stmt.getAsObject())
		}
	} finally {
		stmt.free()
	}
	return rows
}

// A release the App Store lists as stable counts as stable, as there, even when
// its host flags it as a pre-release or its tag names one; the site shows that
// mismatch. The expression aggregates over releases r of one project and tag.
const MISMATCH = 'max(r.mismatch)'
const MISMATCH_TEXT = 'a pre-release by the flag of its host or by its tag, listed as stable in the App Store'

// One row per project and release line, the newest line of a project first.
function summaryRows() {
	return query(`
		SELECT project, line, host, owner, repo, tag, published, nc, total, d1, d7, d30, stars, forks, watchers,
		       (SELECT ${MISMATCH} FROM releases r JOIN projects j ON j.host = r.host AND j.owner = r.owner AND j.repo = r.repo
		         WHERE j.project = summary.project AND r.tag = summary.tag) AS mismatch
		  FROM summary ORDER BY project, line DESC`)
}

function projectRepos() {
	return query('SELECT project, host, owner, repo, since FROM projects ORDER BY project, host, owner, repo')
}

// The apps.owner and apps.repo columns compare without case, as the hosts do;
// they stand on the left so their collation applies.
function projectApps() {
	return query(`
		SELECT DISTINCT j.project, a.id, a.name, d.exapp, d.categories FROM apps a
		  JOIN projects j ON a.host = j.host AND a.owner = j.owner AND a.repo = j.repo
		  JOIN app_details d ON d.id = a.id
		 ORDER BY j.project, a.name`)
}

// Every catalogue app with its newest release, the newest stable one where it
// has one, else the newest that is no nightly; an app without a release, as
// the App Store lists an integration, comes without.
function catalogueApps() {
	return query(`
		SELECT d.id, d.exapp, d.categories, coalesce((SELECT t.name FROM app_texts t WHERE t.id = d.id AND t.lang = 'en'), d.id) AS name,
		       r.version, CAST(strftime('%s', r.created) AS INTEGER) AS published, r.platform, r.nightly, r.host, r.asset
		  FROM app_details d LEFT JOIN app_releases r ON r.id = d.id AND r.version = (
		       SELECT x.version FROM app_releases x WHERE x.id = d.id ORDER BY x.stable DESC, x.nightly ASC, x.created DESC LIMIT 1)
		 ORDER BY d.id`)
}

// The ranges of every catalogue release, which name every Nextcloud major an
// app has required so far.
function catalogueSpecs() {
	return query('SELECT DISTINCT platform FROM app_releases').map((r) => r.platform)
}

// The apps the server ships, by the server release whose archive ships them,
// the newest major first and in it master, then the newest release; with an id
// only those of that app.
function shippedApps(id = null) {
	return query(`
		SELECT s.id, s.name, s.server, s.major, s.ref, s.latest, s.version, s.repo, s.path, s.app_ref, s.enabled, s.restrictable,
		       CAST(strftime('%s', s.published) AS INTEGER) AS published, d.categories
		  FROM shipped s LEFT JOIN app_details d ON d.id = s.id
		 WHERE $id IS NULL OR s.id = $id`, { $id: id })
		.sort((a, b) => b.major - a.major || (b.ref === 'master') - (a.ref === 'master')
			|| compareVersions(b.ref.slice(1), a.ref.slice(1)))
}

// The apps that are neither in the catalogue nor shipped by the server and
// publish no release tarball, which gh-stats measures from a build ncmake makes;
// with an id only that app.
function unlistedApps(id = null) {
	return query(`
		SELECT id, name, version, platform, exapp, tool, host, repo, path, tags, branches, CAST(strftime('%s', pushed) AS INTEGER) AS pushed
		  FROM unlisted WHERE NOT tarball AND ($id IS NULL OR id = $id) ORDER BY id`, { $id: id })
}

// The templates and developer tools, with or without a release tarball, keyed
// by their repository as host/owner/repo in lower case.
function unlistedTools() {
	return Map.groupBy(query('SELECT id, name, exapp, host, repo, tarball FROM unlisted WHERE tool ORDER BY name'),
		(u) => `${u.host}/${u.repo}`.toLowerCase())
}

// The version a tag names, read from its first digit on, as gh-nc-appsdiag
// reads it; empty for a tag without a digit.
function tagVersion(tag) {
	return tag.replace(/^[^0-9]*/, '')
}

// The version gh-stats-catalogue.yml measures an unlisted app as: that of its
// newest tag with a version, or, without any tag, the one its default branch
// declares. null where its tags name no version, which leaves it unmeasured.
function unlistedVersion(u) {
	const tags = JSON.parse(u.tags)
	return tags.length ? tags.map(tagVersion).find(Boolean) ?? null : u.version
}

// The repository of an unlisted app, its directory below the root appended.
function unlistedSource(u) {
	const slug = u.host === 'github.com' ? u.repo : `${u.host}/${u.repo}`
	return slugLink(`https://${u.host}/${u.repo}`, u.path ? `${slug}/${u.path}` : slug)
}

const UNLISTED_TEXT = 'no release of its repository carries a tarball, so ncmake builds the app from its newest tag, or from the default branch where it has none, and checks that build'
const EXAPP_TEXT = 'an AppAPI app, which runs in a container of its own; ncmake does not build it, so it is not measured'

function exappMark(u) {
	return u.exapp ? [el('span', { class: 'exapp', title: EXAPP_TEXT }, 'ExApp')] : []
}

const PLACEHOLDER_TEXT = 'its id is a placeholder that a generator fills in, so its info.xml is that of a template, not of an app, and it is not measured'

// gh-stats-measure-lines leaves out an app whose id has a character other than
// a letter, a digit, - and _, as the braces of {{app_id}}; the runs it got
// before stay in the data, so they are not shown.
function placeholderId(u) {
	return /[^A-Za-z0-9_-]/.test(u.id)
}

function tagSources() {
	return Map.groupBy(query('SELECT id, version, host, repo, tag FROM sources'), (r) => r.id)
}

function hostForges() {
	return new Map(query('SELECT host, forge FROM forges').map((r) => [r.host, r.forge]))
}

// The path of the source tree at a ref, by forge. A host whose forge the
// database does not name gets no link rather than a wrong one.
const TREE_PATHS = { github: 'tree', gitea: 'src/tag', gitlab: '-/tree', bitbucket: 'src' }

function treeUrl(r, tag) {
	const path = TREE_PATHS[forges.get(r.host)]
	return path ? `${repoUrl(r)}/${path}/${encodeURIComponent(tag)}${r.subdir ? `/${r.subdir}` : ''}` : null
}

function sourceOf(id, version) {
	return sources.get(id)?.find((s) => s.version === version)
}

const SOURCE_TEXT = 'the App Store names no repository for this release; gh-stats builds and checks the tag of the repository that the download, the issue tracker or the website points to, and holds it against the tarball the App Store delivers; the downloads stay empty, as no release asset counts them'

function sourceMark(s) {
	if (!s) {
		return []
	}
	const slug = s.host === 'github.com' ? s.repo : `${s.host}/${s.repo}`
	return [el('a', { class: 'source', href: `https://${s.host}/${s.repo}`, title: SOURCE_TEXT }, `from ${slug}, tag ${s.tag}`)]
}

// The Nextcloud major each shipped app is shipped since.
function shippedSince() {
	return new Map(query('SELECT id, major FROM shipped_since').map((r) => [r.id, r.major]))
}

// The App Store categories by name, as its sidebar lists them.
function categories() {
	return new Map(query('SELECT id, name FROM categories ORDER BY name COLLATE NOCASE').map((r) => [r.id, r.name]))
}

// warn, style, sec, sec_other, abandoned, endpoints, loader and unreferenced
// are the counts gh-stats-site-db and gh-stats-security-site take from the
// findings.
const MEASUREMENT = `m.dir, m.host, m.owner, m.repo, m.subdir, m.app_id, m.version, m.restrictable, m.server, m.branch, m.tag, m.stamp, m.tarball, m.signed, m.diff, m.info_xml,
	m.declared, m.shipped_version, m.source, m.warn, m.style, m.sec, m.sec_other, m.abandoned, m.endpoints, m.loader, m.unreferenced,
	(SELECT s.repo FROM shipped s WHERE s.ref = m.server AND s.id = m.app_id) AS shipped_repo,
	(SELECT s.path FROM shipped s WHERE s.ref = m.server AND s.id = m.app_id) AS shipped_path,
	(SELECT s.app_ref FROM shipped s WHERE s.ref = m.server AND s.id = m.app_id) AS shipped_ref`

// The measurements of each release, keyed by project and tag; a repository that
// holds several apps has one per app. A measurement belongs to the project of
// the repository it measured and to those of the repositories the catalogue
// links for its app, which may be others. The measurements and apps owner and
// repo columns compare without case and stand on the left. Each carries the
// version key and pre-release flag of its release in the project. The run of a
// server release measures the app as that release ships it, not a release of
// the project, even where it names the tag of one.
function measurementsByRelease() {
	const rows = query(`
		SELECT p.project, ${MEASUREMENT},
		       (SELECT max(r.vkey) FROM releases r JOIN projects k ON k.host = r.host AND k.owner = r.owner AND k.repo = r.repo
		         WHERE k.project = p.project AND r.tag = m.tag) AS vkey,
		       (SELECT max(r.pre) FROM releases r JOIN projects k ON k.host = r.host AND k.owner = r.owner AND k.repo = r.repo
		         WHERE k.project = p.project AND r.tag = m.tag) AS pre
		  FROM measurements m JOIN (
		       SELECT m.dir, j.project FROM measurements m
		         JOIN projects j ON m.host = j.host AND m.owner = j.owner AND m.repo = j.repo
		       UNION
		       SELECT m.dir, j.project FROM measurements m JOIN apps a ON a.id = m.app_id
		         JOIN projects j ON a.host = j.host AND a.owner = j.owner AND a.repo = j.repo) p ON p.dir = m.dir
		 WHERE m.tag IS NOT NULL AND m.server IS NULL ORDER BY m.subdir, m.app_id`)
	return Map.groupBy(rows, (r) => `${r.project}\n${r.tag}`)
}

// The measurements of the newest measured stable release of each line, keyed
// by project and line: the host may have a newer release of the line than the
// App Store ships, and that one is not measured yet.
function measurementsByLine(byRelease) {
	const lines = new Map()
	for (const runs of byRelease.values()) {
		const { project, vkey, pre } = runs[0]
		if (vkey === null || pre) {
			continue
		}
		const key = `${project}\n${vkey.slice(0, 12)}`
		if (!lines.has(key) || vkey > lines.get(key)[0].vkey) {
			lines.set(key, runs)
		}
	}
	return lines
}

// The measurements of one app, keyed by the version of the release they
// measured, as the App Store ships it. A tag the App Store lists under several
// versions is measured once, under the newest of them; the others share that
// measurement.
function measurementsByVersion(id) {
	const runs = Map.groupBy(runsOfApp(id).filter((m) => !m.server), runVersion)
	const tagged = sources.get(id) ?? []
	for (const s of tagged) {
		const same = runs.has(s.version) ? undefined
			: tagged.find((t) => runs.has(t.version) && t.host === s.host && t.repo === s.repo && t.tag === s.tag)
		if (same) {
			runs.set(s.version, runs.get(same.version))
		}
	}
	return runs
}

// The measurements of the shipped apps, keyed by app id and the tag of the
// server release, or master, as the shipped table names it.
function measurementsByServer() {
	return Map.groupBy(query(`SELECT ${MEASUREMENT} FROM measurements m WHERE m.server IS NOT NULL
		AND NOT (m.owner = 'nextcloud' AND m.repo = 'server' AND m.subdir IS NULL)`),
		(r) => `${r.app_id}\n${r.server}`)
}

// The measurements of nextcloud/server itself, keyed by the tag of the server
// release, or master.
function measurementsOfServer() {
	return Map.groupBy(query(`SELECT ${MEASUREMENT} FROM measurements m WHERE m.server IS NOT NULL
		AND m.owner = 'nextcloud' AND m.repo = 'server' AND m.subdir IS NULL`),
		(r) => r.server)
}

function isServerRun(m) {
	return m.host === 'github.com' && `${m.owner}/${m.repo}` === SERVER_REPO && m.subdir === null
}

// A run whose checkout has no appinfo/info.xml, or that stopped before reading
// it, names no app. It belongs to the app the App Store lists for the
// repository at its version, else to the only app the App Store lists for the
// repository, else to the app outside the App Store kept for the repository
// and its directory, else to the only app of the project of the repository.
const ORPHAN_APPS = `
	SELECT m.dir, coalesce(
	  (SELECT min(s.id) FROM sources s WHERE s.host = m.host AND lower(s.repo) = lower(m.owner || '/' || m.repo) AND s.version = m.version),
	  (SELECT CASE WHEN count(DISTINCT s.id) = 1 THEN min(s.id) END FROM sources s WHERE s.host = m.host AND lower(s.repo) = lower(m.owner || '/' || m.repo)),
	  (SELECT CASE WHEN count(*) = 1 THEN min(a.id) END FROM apps a WHERE a.host = m.host AND lower(a.owner) = lower(m.owner) AND lower(a.repo) = lower(m.repo)),
	  (SELECT min(u.id) FROM unlisted u WHERE u.host = m.host AND lower(u.repo) = lower(m.owner || '/' || m.repo) AND coalesce(u.path, '') = coalesce(m.subdir, '')),
	  (SELECT CASE WHEN count(DISTINCT a.id) = 1 THEN min(a.id) END FROM projects j JOIN projects k ON k.project = j.project
	     JOIN apps a ON a.host = k.host AND lower(a.owner) = lower(k.owner) AND lower(a.repo) = lower(k.repo)
	    WHERE j.host = m.host AND lower(j.owner) = lower(m.owner) AND lower(j.repo) = lower(m.repo))) AS app
	  FROM measurements m WHERE m.app_id IS NULL AND m.server IS NULL`

function initOrphans() {
	db.run(`CREATE TEMP TABLE orphan_apps AS ${ORPHAN_APPS}`)
	orphanApps = new Map(query('SELECT dir, app FROM orphan_apps WHERE app IS NOT NULL').map((r) => [r.dir, r.app]))
}

function appOf(m) {
	return m.app_id ?? orphanApps.get(m.dir) ?? null
}

// The release line of a server ref: master, or the major of a tag such as v32.0.15.
function serverLine(ref) {
	return ref === 'master' ? 'master' : ref.replace(/^v/, '').split('.')[0]
}

// The version a run measured, which names its tab on the page of its app: the
// release line for nextcloud/server, server-<ref> for an app as a server
// release ships it, branch-<branch> for the head of a branch, else the version
// of the release, or the directory the run is kept under where it read none.
function runVersion(m) {
	if (isServerRun(m)) {
		return serverLine(m.server)
	}
	if (m.server) {
		return `server-${m.server.replace(/^v/, '')}`
	}
	if (m.branch) {
		return `branch-${m.branch}`
	}
	return m.version ?? m.dir.split('/').at(-2)
}

// A branch is named with the version its head declares.
function versionLabel(v, runs) {
	if (v.startsWith('branch-')) {
		const declared = runs.map((m) => m.version).find(Boolean)
		return declared ? `${v.slice(7)} (${declared})` : v.slice(7)
	}
	return v.startsWith('server-') ? `Nextcloud ${v.slice(7)}` : v
}

// The page that shows a run, null for a run of no known app.
function pageOf(m) {
	if (isServerRun(m)) {
		return `#server/${serverLine(m.server)}`
	}
	const id = appOf(m)
	return id === null ? null : `#app/${encodeURIComponent(id)}/${encodeURIComponent(runVersion(m))}`
}

// The link from a figure of the overview to the tab of the page that shows the
// runs it counts; runs of several apps link each page, named by its app, one
// beneath the other, so a release that ships many apps keeps its column narrow.
function detailLink(runs, tab, attrs, ...text) {
	const pages = [...new Map(runs.map((m) => [pageOf(m), m]))].filter(([p]) => p)
	const link = (p, a, ...content) => el('a', { ...a, class: `detail ${a.class ?? ''}`.trim(), href: `${p}${tab ? `/${tab}` : ''}` }, ...content)
	if (pages.length === 1) {
		return [link(pages[0][0], attrs, ...text)]
	}
	const name = (m) => (isServerRun(m) ? 'server' : appOf(m))
	return [el('span', attrs, ...text),
		el('span', { class: 'check-pages' }, ...pages.map(([p, m]) => link(p, { class: 'check-of', title: `The page of ${name(m)}` }, name(m))))]
}

// The findings of a run, by tool, from the file beside the database, and where
// the database has security results for it, those of the security targets
// after them.
async function findingsOf(m) {
	const path = m.dir.split('/').map(encodeURIComponent).join('/')
	const urls = [`${findingsBase}${path}.json.gz`, ...(m.sec !== null ? [`security/${path}/findings.json`] : [])]
	const lists = await Promise.all(urls.map(async (url) => {
		const res = await fetch(url)
		if (!res.ok) {
			throw new Error(`${url}: HTTP ${res.status}`)
		}
		return url.endsWith('.gz') ? inflatedJson(res) : res.json()
	}))
	return lists.flat()
}

// Pages serves only the newest build, so the files beside the database of an
// older one are gone once config.json names another.
async function siteRebuilt() {
	try {
		const res = await fetch('config.json', { cache: 'no-cache' })
		return res.ok && (await res.json()).db !== loadedDb
	} catch {
		return false
	}
}

// Says in status that what was asked for could not be loaded, with a way to
// try again. When the site has been rebuilt since, the page reloads by itself
// and opens again what was open; only when it did so a moment ago, and the
// files of the new build are still missing, it asks instead of reloading again.
async function loadFailed(status, what, e, retry) {
	if (await siteRebuilt()) {
		const reload = () => {
			carryOver(status)
			location.reload()
		}
		if (Date.now() - reopenedAt > REOPEN_PAUSE) {
			status.replaceChildren('The site has been rebuilt since this page was loaded. Reloading.')
			reload()
			return
		}
		const button = el('button', { type: 'button', class: 'quiet' }, 'Reload')
		button.addEventListener('click', reload)
		status.replaceChildren('The site has been rebuilt since this page was loaded. ', button)
		return
	}
	const again = el('button', { type: 'button', class: 'quiet' }, 'Try again')
	again.addEventListener('click', retry)
	status.replaceChildren(`${what} could not be loaded (${e.message}). `, again)
}

// == Reload ==

// What is open outlasts the reload a rebuilt site needs: older lines and
// comparisons, the ticked rows, and where the part that asked for the reload
// sits in the window. The tab keeps it in sessionStorage for the one load that
// follows; without storage the page reloads with all closed. The page of an
// app reopens by its address.
const REOPEN_KEY = 'gh-stats.reopen'
const REOPEN_PAUSE = 60000
let reopenedAt = 0

function reopenRow(key) {
	return [...document.querySelectorAll('tr.compare[data-reopen]')].find((tr) => tr.dataset.reopen === key)
}

function carryOver(status) {
	const anchor = status.closest('tr.compare[data-reopen]')
	const s = {
		at: Date.now(),
		older: [...document.querySelectorAll('button.toggle[data-reopen][aria-expanded="true"]')].map((b) => b.dataset.reopen),
		compare: [...document.querySelectorAll('tr.compare[data-reopen]:not([hidden])')].map((tr) => [tr.dataset.reopen, tr.dataset.tag]),
		ticks: (startTicks ?? [...picked.values()]).map((r) => `${r.project}\n${r.line}`),
		anchor: anchor?.dataset.reopen ?? null,
		top: (anchor ?? status.closest('.run') ?? document.getElementById('charts')).getBoundingClientRect().top,
	}
	try {
		sessionStorage.setItem(REOPEN_KEY, JSON.stringify(s))
	} catch {
		// Without storage the page reloads with all closed.
	}
}

// A part the rebuilt site no longer has stays closed.
function reopenCarried() {
	let s
	try {
		s = JSON.parse(sessionStorage.getItem(REOPEN_KEY))
		sessionStorage.removeItem(REOPEN_KEY)
	} catch {
		return
	}
	if (!s || typeof s !== 'object') {
		return
	}
	reopenedAt = s.at
	const lines = new Map([...projectLines.values()].flat().map((r) => [`${r.project}\n${r.line}`, r]))
	const ticked = s.ticks.map((k) => lines.get(k)).filter(Boolean)
	// The page of an app charts the lines of its app; the start page gets the
	// ticks back when it closes.
	if (startTicks) {
		startTicks = ticked
	} else {
		swapPicks(ticked)
	}
	const toggles = [...document.querySelectorAll('button.toggle[data-reopen]')]
	for (const key of s.older ?? []) {
		toggles.find((b) => b.dataset.reopen === key)?.reopen()
	}
	for (const [key, tag] of s.compare ?? []) {
		reopenRow(key)?.reopen(tag)
	}
	if (startTicks) {
		return
	}
	const anchor = s.anchor ? reopenRow(s.anchor) : document.getElementById('charts')
	if (anchor) {
		scrollBy(0, anchor.getBoundingClientRect().top - s.top)
	}
}

// The samples of a project, from the file beside the database, into the table,
// which the database brings empty.
async function fetchSamples(project) {
	const url = `${samplesBase}${project.split('/').map(encodeURIComponent).join('/')}.json.gz`
	const res = await fetch(url)
	if (!res.ok) {
		throw new Error(`${url}: HTTP ${res.status}`)
	}
	const assets = await inflatedJson(res)
	const stmt = db.prepare('INSERT INTO samples (ts, host, owner, repo, tag, asset, downloads) VALUES (?, ?, ?, ?, ?, ?, ?)')
	db.run('BEGIN')
	try {
		for (const [host, owner, repo, tag, asset, points] of assets) {
			for (const [ts, downloads] of points) {
				stmt.run([ts, host, owner, repo, tag, asset, downloads])
			}
		}
		db.run('COMMIT')
	} catch (e) {
		db.run('ROLLBACK')
		throw e
	} finally {
		stmt.free()
	}
}

// null when the samples of all projects given are in the table, otherwise a
// promise that settles once they are. A project whose fetch failed is fetched
// again by the next call.
function samplesOf(projects) {
	const pending = []
	for (const project of new Set(projects)) {
		let loading = samplesLoaded.get(project)
		if (loading === true) {
			continue
		}
		if (!loading) {
			loading = fetchSamples(project).then(() => {
				samplesLoaded.set(project, true)
			}, (e) => {
				samplesLoaded.delete(project)
				throw e
			})
			samplesLoaded.set(project, loading)
		}
		pending.push(loading)
	}
	return pending.length ? Promise.all(pending) : null
}

// The kept fields of the analyser results of a run, keyed by tool/name.
function fieldsOf(dir) {
	return new Map(query('SELECT tool, name, value FROM fields WHERE dir = $dir', { $dir: dir })
		.map((r) => [`${r.tool}/${r.name}`, JSON.parse(r.value)]))
}

// A release of a project is a tag of any of its repositories.
function otherReleases(project, tag) {
	return query(`
		SELECT r.tag, min(r.published) AS published, max(r.vkey) AS vkey,
		       max(r.pre) AS pre, ${MISMATCH} AS mismatch,
		       (SELECT f.spec FROM platforms f JOIN projects k ON f.host = k.host AND f.owner = k.owner AND f.repo = k.repo
		         WHERE k.project = $project AND f.tag = r.tag LIMIT 1) AS nc
		  FROM releases r JOIN projects j ON j.host = r.host AND j.owner = r.owner AND j.repo = r.repo
		 WHERE j.project = $project AND r.tag <> $tag
		 GROUP BY r.tag ORDER BY vkey DESC, published DESC`, { $project: project, $tag: tag })
}

// The same figures gh-stats-site-db writes to the summary, for any release: the
// value of an asset at a time is its last sample at or before it, an asset
// without one did not exist yet, the assets of all repositories of the project
// add up, and a period is left out when the release or the sampling of a
// repository with its assets is younger than it.
function releaseFigures(project, tag) {
	const p = { $project: project, $tag: tag }
	const at = {}
	for (const r of query(`
		WITH assets AS (
		  SELECT DISTINCT s.host, s.owner, s.repo, s.asset FROM samples s
		    JOIN projects j ON s.host = j.host AND s.owner = j.owner AND s.repo = j.repo
		   WHERE j.project = $project AND s.tag = $tag AND (${assetFilter})
		), k(d) AS (VALUES (0), (1), (7), (30))
		SELECT k.d, sum(coalesce((
		         SELECT s.downloads FROM samples s
		          WHERE s.host = a.host AND s.owner = a.owner AND s.repo = a.repo AND s.tag = $tag AND s.asset = a.asset
		            AND s.ts <= $now - k.d * ${DAY}
		          ORDER BY s.ts DESC LIMIT 1), 0)) AS v
		  FROM assets a, k GROUP BY k.d`, { ...p, $now: now })) {
		at[r.d] = r.v
	}
	const repos = query(`
		SELECT j.host, j.owner, j.repo, j.first,
		       EXISTS (SELECT 1 FROM samples s WHERE s.host = j.host AND s.owner = j.owner AND s.repo = j.repo
		                  AND s.tag = $tag AND (${assetFilter})) AS has,
		       EXISTS (SELECT 1 FROM releases r WHERE j.host = r.host AND j.owner = r.owner AND j.repo = r.repo
		                  AND r.tag = $tag) AS tagged
		  FROM projects j WHERE j.project = $project ORDER BY j.host, j.owner, j.repo`, p)
	const { published, mismatch, nc } = query(`
		SELECT (SELECT min(r.published) FROM releases r JOIN projects j ON j.host = r.host AND j.owner = r.owner AND j.repo = r.repo
		         WHERE j.project = $project AND r.tag = $tag) AS published,
		       (SELECT ${MISMATCH} FROM releases r JOIN projects j ON j.host = r.host AND j.owner = r.owner AND j.repo = r.repo
		         WHERE j.project = $project AND r.tag = $tag) AS mismatch,
		       (SELECT f.spec FROM platforms f JOIN projects j ON f.host = j.host AND f.owner = j.owner AND f.repo = j.repo
		         WHERE j.project = $project AND f.tag = $tag LIMIT 1) AS nc`, p)[0]
	// Like max() and min() in SQL, these skip a repository that was never sampled.
	const sampled = (rows) => rows.map((r) => r.first).filter((f) => f !== null)
	const withAssets = sampled(repos.filter((r) => r.has))
	const all = sampled(repos)
	const first = repos.some((r) => r.has)
		? (withAssets.length ? Math.max(...withAssets) : null)
		: (all.length ? Math.min(...all) : null)
	const home = repos.filter((r) => r.tagged).sort((a, b) => b.has - a.has)[0]
	const total = at[0] ?? 0
	const fig = { host: home.host, owner: home.owner, repo: home.repo, tag, published, mismatch, nc, total }
	for (const d of PERIODS) {
		fig['d' + d] = first !== null && Math.max(published, first) <= now - d * DAY ? total - (at[d] ?? 0) : null
	}
	return fig
}

// == Overview ==

function date(ts, withTime = false) {
	const iso = new Date(ts * 1000).toISOString()
	return withTime ? iso.slice(0, 16).replace('T', ' ') : iso.slice(0, 10)
}

// A line key is the first two six-digit components of the version key.
function lineLabel(line) {
	return `${Number(line.slice(0, 6))}.${Number(line.slice(6, 12))}`
}

// A date, 2026-01-15 or 15.01.2026, or a period back from the time of the
// data: 30 days, 2 weeks, 6 months, 1 year, or short 30d, 2w, 6m, 1y. Empty
// text gives 0, text that is neither gives null.
function sinceTime(text) {
	const s = text.trim().toLowerCase()
	if (!s) {
		return 0
	}
	const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
	const dotted = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s)
	if (iso || dotted) {
		const [y, m, d] = (iso ? iso.slice(1) : dotted.slice(1).reverse()).map(Number)
		const t = new Date(Date.UTC(y, m - 1, d))
		// Date.UTC rolls 31.02. over into March.
		return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.getTime() / 1000 : null
	}
	const period = /^(\d+)\s*(d|days?|w|weeks?|m|months?|y|years?)$/.exec(s)
	if (!period) {
		return null
	}
	const n = Number(period[1])
	const t = new Date(now * 1000)
	if (period[2][0] === 'y') {
		t.setUTCFullYear(t.getUTCFullYear() - n)
	} else if (period[2][0] === 'm') {
		t.setUTCMonth(t.getUTCMonth() - n)
	} else {
		t.setUTCDate(t.getUTCDate() - n * (period[2][0] === 'w' ? 7 : 1))
	}
	return t.getTime() / 1000
}

// The steps of the slider beside Released since; one past the last is no limit.
const SINCE_STEPS = ['1d', '1w', '2w', '1m', '3m', '6m', '1y', '2y', '3y']

// The steps grow about geometrically, so the nearest one to a time is the one
// whose period differs from its age by the smallest factor.
function sinceStep(t) {
	if (!t) {
		return SINCE_STEPS.length
	}
	const off = (s) => Math.abs(Math.log(Math.max(now - t, 1) / (now - sinceTime(s))))
	return SINCE_STEPS.reduce((best, s, i) => (off(s) < off(SINCE_STEPS[best]) ? i : best), 0)
}

// The catalogue writes the range as ">=32 <=34".
const NC_SPEC = /^>=\s*([\d.]+)(?:\s+<=\s*([\d.]+))?$/

function ncRange(spec) {
	if (!spec) {
		return ''
	}
	const m = NC_SPEC.exec(spec.trim())
	if (!m) {
		return spec
	}
	if (m[2] === undefined) {
		return `${m[1]}+`
	}
	return m[1] === m[2] ? m[1] : `${m[1]}–${m[2]}`
}

// The first and last major of a range, compared by major as the App Store
// does: <=33 covers every 33.x, a range without an upper bound every later major.
function ncMajors(spec) {
	const m = spec ? NC_SPEC.exec(spec.trim()) : null
	return m && [parseInt(m[1]), m[2] === undefined ? Infinity : parseInt(m[2])]
}

// A link that leaves the page opens in a new tab, so the view keeps its open
// rows and its scroll position. A link within the page, #app/<id> and the like,
// is a view of its own and stays in the tab.
function newTab(a) {
	const href = a.getAttribute('href')
	if (href !== null && !href.startsWith('#')) {
		a.target = '_blank'
		a.rel = 'noopener'
	}
}

function el(tag, attrs = {}, ...children) {
	const e = document.createElement(tag)
	for (const [k, v] of Object.entries(attrs)) {
		if (k === 'class') {
			e.className = v
		} else {
			e.setAttribute(k, v)
		}
	}
	if (tag === 'a') {
		newTab(e)
	}
	e.append(...children)
	return e
}

// The link to a repository, which wraps after a slash before it breaks a name.
function slugLink(href, text) {
	return el('a', { class: 'slug', href }, ...text.split('/').flatMap((part, i) => (i ? ['/', el('wbr'), part] : [part])))
}

// Forgejo and Gitea name a repository and its releases with the paths GitHub uses.
function repoUrl(r) {
	return `https://${r.host}/${r.owner}/${r.repo}`
}

// A repository on GitHub is named owner/repo, one on another host host/owner/repo.
function slugOf(r) {
	return r.host === 'github.com' ? `${r.owner}/${r.repo}` : `${r.host}/${r.owner}/${r.repo}`
}

const UNREACHABLE_TEXT = 'the repository has answered 404 since then; its figures are the last ones it answered'

// since is the run of the first 404 of a repository the sampler counts as
// unreachable, NULL for any other.
function unreachableMark(r) {
	return r.since === null ? [] : [el('span', { class: 'unreachable', title: UNREACHABLE_TEXT }, `unreachable since ${date(r.since)}`)]
}

const SERVER_REPO = 'nextcloud/server'
// The server publishes its releases here, so the project of the server is the
// one of this repository.
const SERVER_RELEASES_REPO = 'nextcloud-releases/server'

function isServerProject(r) {
	return r.host === 'github.com' && `${r.owner}/${r.repo}` === SERVER_RELEASES_REPO
}

const SHIPPED_TEXT = 'the first Nextcloud major whose core/shipped.json lists the app; the file exists since Nextcloud 9'

function shippedMark(id) {
	return shipped.has(id) ? [el('span', { class: 'shipped', title: SHIPPED_TEXT }, `shipped since Nextcloud ${shipped.get(id)}`)] : []
}

// The apps with a security finding that was reported to their maintainer and
// is not fixed by its deadline, by the day it was reported. The site names
// nothing of the finding itself.
function securityOverdue() {
	return new Map(query("SELECT id, CAST(strftime('%s', reported) AS INTEGER) AS reported FROM security_overdue")
		.map((r) => [r.id, r.reported]))
}

function securityText(id) {
	return `Known security issue, reported to the maintainer on ${date(security.get(id))} and not fixed. Consider disabling this app until a fixed release is available.`
}

function securityMark(id) {
	return security.has(id) ? [el('span', { class: 'security-issue', title: securityText(id) }, 'Known security issue')] : []
}

function securityNotice(id) {
	return security.has(id) ? [el('p', { class: 'security-notice' }, securityText(id))] : []
}

// What the core/shipped.json of a server release says of an app: always
// enabled, part of the server, or one that can be disabled, which a new
// installation enables or not.
const ENABLED = {
	always: ['always enabled', 'the server release enables the app always; it cannot be disabled'],
	default: ['enabled by default', 'a new installation of the server release enables the app; it can be disabled'],
	optional: ['disabled by default', 'a new installation of the server release leaves the app disabled; it can be enabled'],
}
// The choices of the filter that are not a single value.
const ENABLED_FILTER = { switchable: ['default', 'optional'] }
// The column Enabled of the tab Shipped Apps is narrow, so it gives a letter,
// explained once above the table.
const ENABLED_CODE = { always: 'A', default: 'E', optional: 'D' }

function enabledMark(s) {
	return s.enabled ? [el('span', { class: 'enabled', title: ENABLED[s.enabled][1] }, ENABLED[s.enabled][0])] : []
}

const RESTRICTION_TEXT = 'the server cannot restrict the app to groups: the <types> in its appinfo/info.xml hold filesystem, '
	+ 'prelogin, authentication, logging or prevent_group_restriction'

// Only an app that cannot be restricted to groups is marked; the info.xml of a
// release is read when the release is measured or the server ships it. Of a
// repository with several apps, the title names those it applies to.
function restrictionMark(apps) {
	const ids = apps.filter((a) => a.restrictable === 0).map((a) => a.app_id ?? a.id)
	if (!ids.length) {
		return []
	}
	const title = apps.length > 1 ? `${ids.join(', ')}: ${RESTRICTION_TEXT}` : RESTRICTION_TEXT
	return [el('span', { class: 'restriction', title }, 'cannot be restricted to groups')]
}

// An app of the server tree has its directory there, any other its own
// repository, each at the tag or branch of the server release.
function shippedSource(s) {
	return `https://github.com/${s.repo}/tree/${encodeURIComponent(s.app_ref)}${s.path ? `/${s.path}` : ''}`
}

// version.php of master names a release not yet out, such as 36.0.0 dev, and
// the branch name tells it from the release of that version.
function serverLink(s) {
	return el('a', { href: `https://github.com/${SERVER_REPO}/tree/${encodeURIComponent(s.ref)}` },
		s.ref === 'master' ? `master ${s.server}` : s.server)
}

function releaseLink(fig) {
	return el('a', { href: `${repoUrl(fig)}/releases/tag/${encodeURIComponent(fig.tag)}` }, fig.tag)
}

function mismatchMark() {
	return el('span', { class: 'mismatch', role: 'img', 'aria-label': MISMATCH_TEXT, title: MISMATCH_TEXT }, '⚠')
}

function releaseCells(fig, runs = []) {
	return [
		el('td', { class: 'tag' }, releaseLink(fig), ...(fig.mismatch ? [mismatchMark()] : []), ...restrictionMark(runs)),
		el('td', {}, ncRange(fig.nc)),
		...figureCells(fig),
	]
}

// When a release was published, and its downloads in total and in each period.
function figureCells(fig) {
	return [
		el('td', {}, date(fig.published)),
		...['total', ...PERIODS.map((d) => 'd' + d)].map((k) => fig[k] === null
			? el('td', { class: 'num na', title: 'the release or its sampling is younger than this period' })
			: el('td', { class: 'num' }, fig[k].toLocaleString('en'))),
	]
}

// The stars of the repositories of a project, as the sampler last saw them,
// with forks and watchers in the tooltip. They belong to the project, so only
// its row shows them; a project without a snapshot shows nothing.
function starsCell(p) {
	return p.stars === null
		? el('td', { class: 'num' })
		: el('td', { class: 'num', title: `${p.forks.toLocaleString('en')} forks, ${p.watchers.toLocaleString('en')} watchers` }, p.stars.toLocaleString('en'))
}

// The compare drop-down is filled on first use: all releases of every project
// at once would be tens of thousands of options. The releases of the row's own
// line come first, the other lines follow from the newest.
function compareSelect(row) {
	const select = el('select', { class: 'compare-select', 'aria-label': `Compare ${row.tag} with` },
		el('option', { value: '' }, 'none'))
	let filled = false
	const fill = () => {
		if (filled) {
			return
		}
		filled = true
		const lines = new Map()
		for (const r of otherReleases(row.project, row.tag)) {
			const line = r.vkey.slice(0, 12)
			if (!lines.has(line)) {
				lines.set(line, el('optgroup', { label: `line ${lineLabel(line)}` }))
			}
			const notes = [date(r.published), r.nc && `Nextcloud ${ncRange(r.nc)}`, r.pre && 'pre-release',
				r.mismatch && `⚠ ${MISMATCH_TEXT}`]
			lines.get(line).append(el('option', { value: r.tag }, `${r.tag} (${notes.filter(Boolean).join(', ')})`))
		}
		if (lines.has(row.line)) {
			select.append(lines.get(row.line))
		}
		for (const [line, group] of lines) {
			if (line !== row.line) {
				select.append(group)
			}
		}
	}
	select.addEventListener('focus', fill)
	select.addEventListener('pointerdown', fill)
	select.addEventListener('change', () => {
		row.compare.replaceChildren()
		row.compare.hidden = !select.value
		row.compare.dataset.tag = select.value
		const runs = select.value && measured.get(`${row.project}\n${select.value}`)
		const [checks, sec] = checksCell(runs || undefined)
		if (select.value) {
			// The figures take the place of this cell once the samples are there.
			const figures = el('td', { class: 'hint', colspan: String(4 + PERIODS.length) })
			const tag = select.value
			const show = () => {
				const loading = samplesOf([row.project])
				if (!loading) {
					figures.replaceWith(...releaseCells(releaseFigures(row.project, tag), runs))
					return
				}
				figures.replaceChildren('Loading the downloads.')
				loading.then(show, (e) => loadFailed(figures, 'The downloads of this project', e, show))
			}
			row.compare.append(el('td'), el('td', { class: 'compare-label' }, 'compared with'),
				figures, el('td', { class: 'num' }), abandonedCell(abandoned(runs), null, runs), ...codeCells(setCode({}, runs), null, runs), ...sec, checks, el('td'))
			show()
			opened.compare.add(none)
		} else {
			opened.compare.delete(none)
		}
	})
	const none = () => {
		select.value = ''
		select.dispatchEvent(new Event('change'))
	}
	// A release the rebuilt site no longer offers leaves the comparison closed.
	row.compare.dataset.reopen = `${row.project}\n${row.line}`
	row.compare.reopen = (tag) => {
		fill()
		select.value = tag
		if (select.value) {
			select.dispatchEvent(new Event('change'))
		}
	}
	return select
}

// == Badges ==

// The findings of install-test about the PHPUnit suite it runs after the
// install, phpunit and phpunit-<what went wrong>.
const isPhpunit = (id) => id === 'phpunit' || id.startsWith('phpunit-')

// The row above the findings of a run is a positive list: a badge stands for
// something the run found the app to have or to do right, and a run without
// it shows nothing in its place, so a missing badge says nothing bad by itself.
// Each entry returns a badge, a list of them or null for a run, read through
// runView(); a new badge is one more entry, at the place it takes in the row.
// A badge is { label, value, title, logo, brand, items }, all but the label
// optional; items, the packages behind it, make it unfold into their list. An
// entry marked fact shows a property that is no merit, such as the bundler, in
// the colours of its brand instead of those of a pass.
const BADGES = [
	{ id: 'bundler', fact: true, of: (run) => {
		const t = run.field('build-audit', 'toolchain')
		return (t?.built.length ? t.built : t?.kinds ?? []).filter((k) => BUNDLERS[k]).map((k) => {
			const b = BUNDLERS[k]
			const pkg = b.packages.find((p) => t.declared[p])
			return {
				label: b.label, logo: b.logo, brand: k,
				value: pkg && (pkg === b.packages[0] ? t.declared[pkg] : `${pkg} ${t.declared[pkg]}`),
				title: `Built with ${b.label}${pkg ? `; package.json declares ${pkg} ${t.declared[pkg]}` : ''}.`,
			}
		})
	} },
	// The framework the delivered packages are written against, by its major
	// version, and every other delivered library, each unfolding into the
	// packages with the versions the build used. A run measured before
	// build-audit named them has neither.
	{ id: 'frameworks', fact: true, of: (run) => (run.field('build-audit', 'frameworks') ?? []).map((f) => {
		const k = FRAMEWORKS[f.pkg] ?? {}
		const major = f.version?.match(/^\d+/)?.[0]
		const name = (typeof k.label === 'function' ? k.label(major) : k.label) ?? f.pkg
		return {
			label: major ? `${name} ${major}` : name, logo: k.logo, brand: k.brand ?? 'framework', value: f.version, items: f.family,
			title: `Written against ${f.pkg}${f.version ? ` ${f.version}` : ''}; ${f.family.length} delivered `
				+ `package${f.family.length === 1 ? '' : 's'} belong to it.`,
		}
	}) },
	{ id: 'libraries', fact: true, of: (run) => {
		const l = run.field('build-audit', 'libraries')
		return l?.length
			? { label: 'Libraries', value: String(l.length), brand: 'libraries', items: l,
				title: `${l.length} further delivered package${l.length === 1 ? '' : 's'}, written against no framework.` }
			: null
	} },
	{ id: 'reproducible', of: (run) => run.pass('build-verify', 'reproduced', 'Reproducible') },
	{ id: 'clean-build', of: (run) => run.pass('build-verify', 'pristine-build', 'Clean build') },
	{ id: 'reuse', of: (run) => run.pass('reuse', 'compliance', 'REUSE compliant') },
	{ id: 'php', of: (run) => {
		const r = run.field('php-compat', 'range')
		return run.pass('php-compat', 'php-compat', 'PHP', r && (r.floor === r.ceiling ? r.floor : `${r.floor}–${r.ceiling}`))
	} },
	{ id: 'php-next', of: (run) => {
		const next = run.field('php-compat', 'next')?.version?.match(/^\d+\.\d+/)?.[0]
		return next ? run.pass('php-compat', 'php-next', `PHP ${next} ready`) : null
	} },
	{ id: 'changelog', of: (run) => run.pass('changelog-lint', 'changelog-section', 'Changelog') },
	// Installed and used on real servers: a badge only where no server of the
	// run warns, since each server reports its own ok. The PHPUnit suite, which
	// install-test runs after the install, has a badge of its own.
	{ id: 'installs', of: (run) => (run.warns('install-test', (id) => !isPhpunit(id)) || run.warns('install-test-tarball') ? null : run.pass('install-test', 'install', 'Installs')) },
	{ id: 'tests', of: (run) => (run.warns('install-test', isPhpunit) ? null : run.pass('install-test', 'phpunit', 'Tests pass')) },
	{ id: 'runtime', of: (run) => (run.warns('runtime-audit') ? null : run.pass('runtime-audit', 'runtime', 'Runs clean')) },
	// The class map of the Composer loader at level 1, where php-audit read the
	// app and none of its class loading findings warns.
	{ id: 'class-map', of: (run) => (run.field('php-audit', 'endpoints') === null || run.warns('php-audit', (id) => id.startsWith('autoloader-') || id === 'psr-0')
		? null
		: { label: 'Class map', title: 'composer/autoload.php loads the classes of the app from an optimized class map, and php-audit found nothing to change in the class loading.' }) },
	// The versions agree only where lint-version, which compares the same files,
	// finds nothing either.
	{ id: 'versions-agree', of: (run) => (run.warns('lint-version') ? null : run.pass('consistency-audit', 'versions-agree', 'Versions agree')) },
	// The app icon as the app list of Nextcloud 34 and later inlines it; a run
	// whose range reaches no such major has no finding and shows nothing.
	{ id: 'app-icon', of: (run) => run.pass('consistency-audit', 'app-icon-inline', 'App icon') },
	{ id: 'lean-bundle', of: (run) => run.passAll('bundle-report', ['no-duplicated-modules', 'no-stale-files'], 'Lean bundle') },
	// A signature that holds, issued by the code signing root of the server; a
	// release that carries none, or one with errors, shows nothing here.
	{ id: 'signed', of: (run) => {
		if (run.field('integrity-check', 'state') !== 'valid') return null
		const files = run.field('integrity-check', 'files')
		return { label: 'Signed', title: `appinfo/signature.json holds for ${files?.signed ?? 'all'} files; `
			+ `the certificate CN=${run.field('integrity-check', 'certificate')} was issued by the code signing root of the server.` }
	} },
	// Set up for the Nextcloud translation sync: translated once l10n/ holds the
	// languages it brought, ready while none has arrived and l10n-lint found no
	// source string the translation team rejects.
	{ id: 'transifex', of: (run) => {
		const tx = run.field('summary', 'transifex')
		if (!tx?.config) return null
		const n = tx.languages.length
		if (n) {
			return { label: 'Transifex', value: 'translated',
				title: `.tx/config sets the app up for the Nextcloud translation sync, and l10n/ holds ${n} language${n === 1 ? '' : 's'}.` }
		}
		if (run.field('l10n-lint', 'strings') === null || run.warns('l10n-lint')) return null
		return { label: 'Transifex', value: 'ready',
			title: '.tx/config sets the app up for the Nextcloud translation sync, and l10n-lint found no source string the translation team rejects; no translation has arrived yet.' }
	} },
]

// The bundlers build-audit names, with the package whose version stands for
// that of the bundler first, then the Nextcloud config that wraps it.
const BUNDLERS = {
	vite: { label: 'Vite', logo: 'img/brands/vite.svg', packages: ['vite', '@nextcloud/vite-config'] },
	webpack: { label: 'webpack', logo: 'img/brands/webpack.svg', packages: ['webpack', '@nextcloud/webpack-vue-config'] },
	rspack: { label: 'Rspack', packages: ['@rspack/core', '@rspack/cli'] },
}

// The frameworks with a name of their own; any other is shown by its package.
// AngularJS is the angular package below 2, Angular the @angular packages.
const FRAMEWORKS = {
	vue: { label: 'Vue', logo: 'img/brands/vue.svg', brand: 'vue' },
	react: { label: 'React', logo: 'img/brands/react.svg', brand: 'react' },
	preact: { label: 'Preact' },
	angular: { label: (major) => (major === '1' ? 'AngularJS' : 'Angular') },
	'@angular/core': { label: 'Angular' },
	svelte: { label: 'Svelte' },
	lit: { label: 'Lit' },
}

// What a badge reads of a run. A finding counts as passed where its analyser
// reported it ok and no finding of the same id warns; the badge then carries
// the text of the finding as its tooltip.
function runView(fs, fields) {
	const passed = (tool, id) => {
		const hits = fs.filter((f) => f.tool === tool && f.id === id)
		return hits.some((f) => f.level === 'warn') ? null : hits.find((f) => f.level === 'ok') ?? null
	}
	return {
		field: (tool, name) => fields.get(`${tool}/${name}`) ?? null,
		pass: (tool, id, label, value = null) => {
			const f = passed(tool, id)
			return f && { label, value, title: f.text }
		},
		passAll: (tool, ids, label) => {
			const hits = ids.map((id) => passed(tool, id))
			return hits.every(Boolean) ? { label, title: hits.map((f) => f.text).join('\n') } : null
		},
		warns: (tool, id = () => true) => fs.some((f) => f.tool === tool && f.level === 'warn' && id(f.id)),
	}
}

function badgeRow(fs, fields) {
	const run = runView(fs, fields)
	const badges = BADGES.flatMap((b) => [b.of(run) ?? []].flat().map((x) => badge(x, b.fact)))
	return badges.length ? [el('div', { class: 'badges' }, ...badges)] : []
}

function badge(b, fact) {
	const cls = fact ? `badge fact brand-${b.brand ?? ''}` : 'badge pass'
	const face = [
		el('span', { class: 'badge-name' }, ...(b.logo ? [el('img', { src: b.logo, alt: '', width: 14, height: 14 })] : []), b.label),
		...(b.value ? [el('span', { class: 'badge-version' }, b.value)] : []),
	]
	if (!b.items) return el('span', { class: cls, title: b.title ?? '' }, ...face)
	// The list opens below the badge and over what follows, so the row keeps its
	// place; the bytes are those of the page that loads the most of a package, and
	// none for a package that only a .license file names.
	return el('details', { class: 'badge-fold' },
		el('summary', { class: cls, title: b.title ?? '' }, ...face, el('span', { class: 'badge-more' }, '▾')),
		el('div', { class: 'badge-items' }, el('table', {},
			el('thead', {}, el('tr', {}, el('th', {}, 'Package'), el('th', {}, 'Version'), el('th', { class: 'num' }, 'Bytes'))),
			el('tbody', {}, ...b.items.map((x) => el('tr', {},
				el('td', {}, x.pkg), el('td', {}, x.version ?? ''), el('td', { class: 'num' }, x.bytes?.toLocaleString('en') ?? '')))))))
}

// == Checks ==

// A finding that groups files ends in their paths, as many as it counts, which
// fold away beneath its text; where the analyser folds the entries behind a
// finding, those after the first ones fold away where it says. A note on it
// follows its text. The findings of other targets it covers fold beneath it,
// by target.
function finding(f, under = new Map(), notes = new Map()) {
	const text = foldedText(f)
	const covered = under.get(f) ?? []
	const more = covered.length
		? [el('details', { class: 'covered' }, el('summary', {}, `Also reported by ${[...new Set(covered.map((c) => c.tool))].join(', ')}`),
			...[...Map.groupBy(covered, (c) => c.tool)].flatMap(([tool, xs]) => [el('h6', {}, tool), ...findingEntries(tool, xs)]))]
		: []
	return el('div', { class: `finding ${f.level ?? ''}` },
		el('span', { class: 'level' }, f.level ?? ''), ' ', el('code', {}, f.id ?? ''), ...text, ...(notes.get(f) ?? []), ...more)
}

// The text of a finding with its folds closed: a fold of the analyser opens
// on the number of entries it holds, a fold of files on the number of files.
// A finding shorter than FOLD_FROM lines shows whole, as the section it is in
// has been opened already.
const FOLD_FROM = 200

function foldedText(f) {
	const lines = f.text.split('\n')
	const folds = lines.length < FOLD_FROM ? [] : f.folds ?? (f.count ? [{ at: lines.length - f.count, count: f.count, files: true }] : [])
	const out = []
	let at = 0
	for (const fold of folds) {
		if (fold.at > at) {
			out.push(el('pre', {}, lines.slice(at, fold.at).join('\n')))
		}
		out.push(el('details', {}, el('summary', {}, `${fold.count} ${fold.files ? 'files' : 'more'}`),
			el('pre', {}, lines.slice(fold.at, fold.at + fold.count).join('\n'))))
		at = fold.at + fold.count
	}
	if (at < lines.length || !out.length) {
		out.push(el('pre', {}, lines.slice(at).join('\n')))
	}
	return out
}

// Which findings of a run another finding covers: one that names the target,
// or the target and the id, of a finding of another target in its covers, and
// is of the same level or a higher one. Each covered finding goes under the
// first finding that covers it.
function coverage(fs) {
	const LEVELS = { ok: 0, info: 1, warn: 2 }
	const under = new Map()
	const covered = new Set()
	for (const c of fs.filter((x) => x.covers?.length)) {
		const xs = fs.filter((f) => f.tool !== c.tool && !covered.has(f) && LEVELS[c.level] >= LEVELS[f.level]
			&& c.covers.some((k) => k === f.tool || k === `${f.tool}/${f.id}`))
		if (xs.length) {
			xs.forEach((f) => covered.add(f))
			under.set(c, xs)
		}
	}
	return { under, covered }
}

// The release diff compares the tarball the App Store ships, or the directory
// of the app in the server archive, with the tree the build stages, by kind of
// difference and class of file, and names the version its info.xml declares.
function diffText(m) {
	const archive = m.server ? `apps/${m.app_id}/ of the server archive ${m.tarball}` : `Release tarball ${m.tarball}`
	const declares = m.shipped_version ? ` Its appinfo/info.xml declares ${m.shipped_version}.` : ''
	if (m.source === 'tarball') {
		return `${archive}: measured as shipped, the release has no tag, so no build to compare it with.${declares}`
	}
	if (m.diff === null) {
		return m.tarball ? `${archive} not compared.${declares}` : m.server ? 'No server archive.' : 'No release tarball.'
	}
	const kinds = Object.entries(JSON.parse(m.diff)).map(([kind, classes]) => {
		const n = Object.values(classes).reduce((a, b) => a + b, 0)
		return `${kind} ${n} (${Object.entries(classes).map(([c, k]) => `${c} ${k}`).join(', ')})`
	})
	return `${archive}${m.signed ? ', signed' : ''}: ${kinds.join(', ') || 'no entries'}.${declares}`
}

// The checks read the info.xml of the tag, the servers that of the tarball. A
// tarball that declares the release while the tag does not was not packaged
// from the tag as it stands, which version-drift cannot tell from a forgotten
// bump; a tarball that does not declare the release ships a wrong version. The
// note stands beneath the version-drift finding of the run.
function shippedVersionNote(m) {
	if (m.server || !m.shipped_version || !m.version) {
		return []
	}
	if (m.shipped_version !== m.version) {
		return [el('p', { class: 'hint' }, `The tarball declares ${m.shipped_version} in its appinfo/info.xml, not ${m.version}: this release ships a wrong version.`)]
	}
	if (m.declared === null || m.declared === m.version) {
		return []
	}
	return [el('p', { class: 'hint' }, `The tarball declares ${m.version}, the appinfo/info.xml of the tag ${m.declared}: the tarball was not packaged from the tag as it stands, `
		+ `the version is set when the release is packaged or the tarball comes from another commit. Either way the tag does not hold the source that ships: `
		+ `a build from the tag declares ${m.declared}, and the tag cannot be compared with the tarball file by file. `
		+ 'What version-drift finds in the other files of the tag stands as it is.')]
}

// The findings of php-audit on a use of the public API over the majors, whose
// uses name the majors that have it and those without it. A run from before
// php-audit wrote them shows the text alone.
const OCP_USES = new Set(['ocp-missing', 'ocp-since-above-min', 'ocp-removed-soon'])

function ocpUsesNote(uses, m) {
	const range = ([a, b]) => (a === b ? String(a) : `${a} to ${b}`)
	return [auditTable(['Use', 'Place', 'Nextcloud with it', 'Missing in'], uses.map((u) => el('tr', {},
		cell(code(u.symbol)), cell(declaredIn(u.place, m)), cell(range(u.majors)), cell(majorRuns(u.missing), 'fail'))))]
}

// Majors as runs: 31 to 33, or 30, 31, 33 where they are not one.
function majorRuns(majors) {
	const runs = []
	for (const n of majors) {
		const last = runs.at(-1)
		if (last && n === last[1] + 1) {
			last[1] = n
		} else {
			runs.push([n, n])
		}
	}
	return runs.map(([a, b]) => (a === b ? String(a) : b === a + 1 ? `${a}, ${b}` : `${a} to ${b}`)).join(', ')
}

// The shipped packages by licence as they state it, most packages first, as
// deps-audit counted them; nothing for a run without its JSON.
function licenceText(fields) {
	const licences = fields.get('deps-audit/licence-summary/licences')
	return licences
		? [el('p', {}, `Shipped packages by licence: ${Object.entries(licences).map(([l, n]) => `${l} ${n}`).join(', ')}.`)]
		: []
}

// A known defect of the toolchain that leaves the source maps of the build
// short, as a note for the maintainer: build-audit then reads the frameworks and
// libraries from the .license files, and its proof build in a copy says whether
// the versions that fix the defect fix it here. The sizes of the run are those
// of the app's own build.
function defectNotes(fields) {
	const versions = (xs) => xs.map((x) => `${x.pkg} ${x.version}`).join(', ')
	const ratio = (c) => `the map of ${c.file} names ${c.listed - c.missing} of the ${c.listed} `
		+ `package${c.listed === 1 ? '' : 's'} its .license file names`
	return (fields.get('build-audit/defects') ?? []).map((d) => {
		const p = d.proof
		const built = p && `A build with ${versions(d.prove.filter((x) => p.set?.includes(x.pkg)))}`
			+ `${p.resolved?.length ? `, which resolves ${d.package} ${p.resolved.join(', ')},` : ''}`
		const proof = !p ? `No build with ${versions(d.prove)} ran to show whether they fix it here.`
			: p.outcome === 'fixed' ? `${built} succeeds, and the defect is gone: ${ratio(p.chunks[0])}.`
				: p.outcome === 'not-fixed' ? `${built} succeeds, but the defect stays: ${ratio(p.chunks[0])}.`
					: p.outcome === 'no-build' ? `${built} fails: ${p.step} ended with "${p.reason}".`
						: p.outcome === 'unchecked' ? `${built} succeeds, but writes no chunk with both a map and a .license file, `
							+ 'so it shows nothing of the defect.'
							: p.outcome === 'undeclared' ? `package.json declares none of ${d.prove.map((x) => x.pkg).join(', ')}, `
								+ 'so there is no version a build could set.'
								: `No build with ${versions(d.prove)} could run: ${p.reason}.`
		const more = d.chunks.length - 1
		return el('p', { class: 'hint defect-note' }, 'For the maintainer: ',
			`${d.package} ${d.locked.join(', ')} in ${d.lock}${d.condition ? `, where ${d.condition},` : ''} ${d.says}. `
			+ `Here ${ratio(d.chunks[0])}${more ? `, and ${more} further chunk${more === 1 ? ' shows' : 's show'} the same` : ''}. `
			+ 'The app runs as built; the frameworks and libraries are read from the .license files, '
			+ 'and the sizes are those of this build. ',
			`Fixed in ${d.package} ${d.fixed}: `, el('a', { href: d.upstream }, d.upstream), `. ${proof}`)
	})
}

// The findings of a lint or security target with a file come as one entry per
// file, level, whether they are security findings and the release they count
// in, which opens into its messages, numbered; the first line of a message
// drops the file the entry names already. A secret in the history names the
// releases it was found in where it counts, and the release it counts in where
// it does not. Other findings stay as they are.
function findingEntries(tool, fs, under = new Map(), notes = new Map()) {
	const security = tool.startsWith('security/')
	if (!security && !baseTool(tool).startsWith('lint-')) {
		return fs.map((f) => finding(f, under, notes))
	}
	return [...Map.groupBy(fs, (f) => (f.file === null ? f : `${f.level}\n${f.security === true}\n${f.counted_in ?? ''}\n${f.file}`)).values()].map((group) => {
		const f = group[0]
		if (f.file === null) {
			return finding(f, under, notes)
		}
		const noun = security ? `${f.security === true ? 'security ' : ''}finding` : 'message'
		const level = f.style ? 'style' : f.level ?? ''
		return el('details', { class: `finding ${level}` },
			el('summary', {}, el('span', { class: 'level' }, level), ' ', el('code', {}, f.file),
				` ${group.length} ${noun}${group.length === 1 ? '' : 's'}`, f.counted_in ? `, counted in ${f.counted_in}` : ''),
			el('ol', {}, ...group.map((g) => el('li', {}, el('pre', {}, g.text.startsWith(`${g.file}:`) ? g.text.slice(g.file.length + 1) : g.text),
				...(g.found_in ? [el('p', { class: 'hint' }, `Found in ${g.found_in.join(', ')}.`)] : [])))))
	})
}

// A security target is named as the analyser it runs.
function baseTool(tool) {
	return tool.replace(/^security\//, '')
}

// The security targets of a run, each with its exit code and its output.
function securityTargets(m) {
	const targets = query('SELECT name, exit FROM security_targets WHERE dir = $dir ORDER BY name', { $dir: m.dir })
	if (!targets.length) {
		return []
	}
	return [el('p', { class: 'security-targets' }, 'Security targets: ', ...targets.flatMap((t, i) => [i ? ', ' : '',
		el('code', {}, t.name), ` exit ${t.exit ?? '?'} `,
		el('a', { href: `security/${m.dir}/${encodeURIComponent(t.name)}.log` }, 'log')]))]
}

// The warnings of a lint target are one warning, folded: its summary counts
// the messages, the files and the rules they are in, and it opens into the
// notes on its warnings and one entry per rule, the most frequent first, which
// counts its places and opens into the entries per file; those of
// lint-actions-security are its workflows. The findings of a style lint are no
// warnings and fold apart the same way, under the level style.
function lintFold(tool, warns, notes = new Map(), level = 'warn') {
	const noun = tool.startsWith('security/') ? 'finding' : 'message'
	const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
	const filesOf = (fs) => new Set(fs.filter((f) => f.file !== null).map((f) => f.file)).size
	const rules = [...Map.groupBy(warns, (f) => f.id ?? '').values()].sort((a, b) => b.length - a.length)
	const files = filesOf(warns)
	return el('details', { class: `finding ${level}` },
		el('summary', {}, el('span', { class: 'level' }, level), ' ', count(warns.length, noun),
			files ? ` in ${count(files, 'file')}` : '', `, ${count(rules.length, 'rule')}`),
		...warns.flatMap((f) => notes.get(f) ?? []),
		...rules.map((group) => {
			const n = filesOf(group)
			return el('details', { class: `finding ${level}` },
				el('summary', {}, el('span', { class: 'level' }, level), ' ', group[0].id === null ? 'no rule' : el('code', {}, group[0].id),
					` ${count(group.length, noun)}`, n ? ` in ${count(n, 'file')}` : ''),
				...findingEntries(tool, group))
		}))
}

// The head of the section of a tool: the commands that produce its findings in
// a checkout of the release, named as those of the project that has them so
// they are not taken for targets of the app, the workflow of the same name
// where one keeps them away, and a link to the wiki page that explains them.
function toolHead(tool) {
	const head = toolHeads[baseTool(tool)]
	const project = el('a', { href: `https://github.com/ernolf/${head.with}` }, head.with)
	return el('div', { class: 'tool-head' },
		el('p', {}, project, ': ', ...head.run.flatMap((c, i) => [i ? ' then ' : '', el('code', {}, c)]),
			...(head.workflow ? ['; ', el('code', {}, `make workflows-install W=${head.workflow}`), ' installs the workflow that runs it on every pull request'] : []),
			' ', el('a', { class: 'wiki', href: head.wiki, title: `What ${baseTool(tool)} checks` }, 'wiki')))
}

// When the run started, from the stamp of its directory, which is UTC, in the
// time zone of the reader, so that after a recheck the head tells whether the
// measurement is already the new run.
function runStarted(m) {
	const hit = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(m.stamp ?? '')
	if (!hit) {
		return []
	}
	const iso = `${hit[1]}-${hit[2]}-${hit[3]}T${hit[4]}:${hit[5]}:${hit[6]}Z`
	return [' ', el('time', { datetime: iso, title: 'When this run started' },
		new Date(iso).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'long' }))]
}

// The info.xml the analysers read: the copy the run kept, else, for a run from
// before such copies, the file at the ref it measured. That of master is the
// branch, which may have moved on since the build the run measured.
function infoXmlLink(m) {
	let href = null
	let title = 'The appinfo/info.xml the checks of this run read'
	if (m.info_xml) {
		href = `${results}/${m.dir}/info.xml`
	} else if (m.shipped_repo) {
		href = `https://github.com/${m.shipped_repo}/blob/${encodeURIComponent(m.shipped_ref)}/${m.shipped_path ? `${m.shipped_path}/` : ''}appinfo/info.xml`
		title = `appinfo/info.xml at ${m.shipped_ref} of ${m.shipped_repo}`
	} else if (m.tag && m.host === 'github.com') {
		href = `${repoUrl(m)}/blob/${encodeURIComponent(m.tag)}/${m.subdir ? `${m.subdir}/` : ''}appinfo/info.xml`
		title = `appinfo/info.xml at ${m.tag} of ${m.owner}/${m.repo}`
	}
	return href ? [' ', el('a', { href, title }, 'info.xml')] : []
}

// The runs of runtime-audit and install-test and the endpoints of php-audit,
// from the file gh-stats-site-db writes beside the database for a measurement
// with any of them, as tables: one block per server the run went to, with
// every route, command, job and step and what each answered, and one with the
// endpoints the source declares. A measurement with none of them has no file,
// and the page does not ask for one.
async function tablesOf(m) {
	if (!query('SELECT 1 FROM run_tables WHERE dir = $dir', { $dir: m.dir }).length) {
		return {}
	}
	const url = `${tablesBase}${m.dir.split('/').map(encodeURIComponent).join('/')}.json.gz`
	const res = await fetch(url)
	if (!res.ok) {
		throw new Error(`${url}: HTTP ${res.status}`)
	}
	return inflatedJson(res)
}

// The levels of the Nextcloud log, by number.
const LOG_LEVELS = ['debug', 'info', 'warning', 'error', 'fatal']

function auditTable(heads, rows) {
	return el('div', { class: 'audit-scroll' }, el('table', { class: 'audit' },
		el('thead', {}, el('tr', {}, ...heads.map((h) => el('th', {}, h)))),
		el('tbody', {}, ...rows)))
}

function cell(content, cls) {
	return el('td', cls ? { class: cls } : {}, ...[content ?? ''].flat())
}

function code(text) {
	return el('code', {}, text ?? '')
}

// The log lines of a request or a step open in place: level, URL, message
// and, where the log names one, the frame that threw.
function logCell(entries) {
	if (!entries?.length) {
		return cell('')
	}
	return cell(el('details', {}, el('summary', {}, `${entries.length} log line${entries.length === 1 ? '' : 's'}`),
		...entries.map((e) => el('pre', { class: e.level >= 3 ? 'fail' : '' },
			[`[${LOG_LEVELS[e.level] ?? e.level}]`, e.url && e.url !== '--' ? e.url : '', e.message, e.frame ? `\n  at ${e.frame}` : '']
				.filter(Boolean).join(' ')))))
}

// A 5xx status is a failure. Of a route that is no public page the status
// without credentials is not public, since a 2xx there says the route is open
// to anyone.
function statusCell(status) {
	if (status === null || status === undefined) {
		return cell('–', 'muted')
	}
	return cell(String(status), status >= 500 ? 'fail' : '')
}

function yesNo(b, noIsBad = true) {
	return b === null || b === undefined ? cell('–', 'muted') : cell(b ? 'yes' : 'no', !b && noIsBad ? 'open' : '')
}

// A step whose result is an HTTP status failed with 5xx, any other with an
// exit code other than 0; the setup checks exit with 1 for a warning of any
// check of the server, so their exit code marks nothing.
const HTTP_STEPS = new Set(['settings', 'capabilities', 'dav'])

function stepRow(s) {
	const n = Number(s.result)
	const failed = HTTP_STEPS.has(s.kind) ? n >= 500 : s.kind !== 'setupchecks' && n !== 0
	return el('tr', {}, cell(s.kind), cell(code(s.name)), cell(s.result, failed ? 'fail' : ''),
		logCell(s.log), cell(s.foreign ? String(s.foreign) : '', 'muted'))
}

function stepTable(steps) {
	return auditTable(['Step', 'Name', 'Result', 'Log of the app', 'Other log lines'], steps.map(stepRow))
}

function namedList(label, items) {
	return items?.length ? [el('p', {}, `${label}: `, ...items.flatMap((x, i) => [i ? ', ' : '', code(x)]))] : []
}

function runHead(run) {
	return `Nextcloud ${run.server ?? run.tag}, PHP ${run.php ?? '?'}`
		+ `${run.failed !== null && run.failed !== undefined ? `, failed with ${run.failed}` : ''}${run.stopped ? `, stopped: ${run.stopped}` : ''}`
}

function runtimeAuditTables(data) {
	return data.runs.map((run) => el('details', { class: 'audit-run' },
		el('summary', {}, `${runHead(run)}: ${run.commands.length} commands, ${run.jobs.length} jobs, ${run.settings.length} settings forms`),
		...(run.commands.length ? [el('h6', {}, 'Commands, occ <command> --help'), stepTable(run.commands)] : []),
		...namedList('New commands', run.newCommands),
		...(run.jobs.length ? [el('h6', {}, 'Background jobs, occ background-job:execute --force-execute'), stepTable(run.jobs)] : []),
		...(run.settings.length ? [el('h6', {}, 'Settings forms'), stepTable(run.settings)] : []),
		...(run.settingsRead ? [] : [el('p', { class: 'muted' }, 'The settings forms of the server were not read.')]),
		...namedList('New settings', run.newSettings),
		el('h6', {}, 'Steps'),
		stepTable([run.enable, run.upgrade, ...run.repair, run.setupChecks, run.capabilities, run.dav].filter(Boolean)),
		...namedList('New capabilities', run.newCapabilities),
		...(run.enableOutput.length ? [el('h6', {}, 'occ app:enable'), el('pre', {}, run.enableOutput.join('\n'))] : []),
		...(run.upgradeOutput.length ? [el('h6', {}, 'occ upgrade'), el('pre', {}, run.upgradeOutput.join('\n'))] : [])))
}

// The PHPUnit suite of a server, where the run asked for it: an app without a
// PHPUnit configuration has no suite, which is no failure; a suite that ran has
// the counts of its JUnit log, or none where PHPUnit wrote no log.
function phpunitHead(u) {
	if (u?.state === 'none') {
		return 'no PHPUnit suite'
	}
	if (u?.state !== 'ran') {
		return 'PHPUnit did not run'
	}
	const t = u.totals
	return `PHPUnit ${u.rc === 0 ? 'passes' : 'fails'}${t ? `: ${plural(t.tests, 'test')}${t.failures ? `, ${t.failures} failed` : ''}${t.errors ? `, ${t.errors} with an error` : ''}` : ''}`
}

const PHPUNIT_NOT_RUN = {
	none: 'No suite: the app has no PHPUnit configuration.',
	nobin: 'Not run: the app has a PHPUnit configuration, and composer install brought no PHPUnit.',
	copy: 'Not run: the checkout could not be copied into the server.',
}

function phpunitTable(u) {
	if (u?.state !== 'ran') {
		return el('p', { class: u?.state === 'none' ? 'muted' : '' }, PHPUNIT_NOT_RUN[u?.state] ?? 'Not run: the server stopped before it.')
	}
	const t = u.totals
	const n = (v, bad = false) => (t ? cell(String(v), bad && v ? 'fail' : '') : cell('–', 'muted'))
	return auditTable(['Configuration', 'Exit code', 'Tests', 'Assertions', 'Failures', 'Errors', 'Skipped'], [el('tr', {},
		cell(code(u.config)), cell(String(u.rc ?? '–'), u.rc === 0 ? '' : 'fail'),
		n(t?.tests), n(t?.assertions), n(t?.failures, true), n(t?.errors, true), n(t?.skipped))])
}

function installTestTables(data) {
	return data.runs.map((run) => el('details', { class: 'audit-run' },
		el('summary', {}, `${runHead(run)}: ${run.enabled ? 'enabled' : 'not enabled'}, ${run.requests.length} requests, ${run.log.entries.length} log lines`
			+ `${data.phpunit ? `, ${phpunitHead(run.phpunit)}` : ''}`),
		el('h6', {}, 'Requests'),
		auditTable(['Name', 'Path', 'Status'], run.requests.map((r) => el('tr', {}, cell(r.name), cell(code(r.path)), statusCell(r.status)))),
		el('h6', {}, 'Steps'),
		auditTable(['Step', 'Exit code', 'Output'], [['occ app:enable', run.enable], ['cron.php', run.cron]].filter(([, s]) => s)
			.map(([name, s]) => el('tr', {}, cell(name), cell(String(s.rc), s.rc ? 'fail' : ''), cell(el('pre', {}, (s.output ?? []).join('\n')))))),
		el('h6', {}, `Log${run.log.unread ? `, ${run.log.unread} lines not read` : ''}`),
		run.log.entries.length
			? auditTable(['Level', 'App', 'URL', 'Message', 'Names the app'], run.log.entries.map((e) => el('tr', {},
				cell(LOG_LEVELS[e.level] ?? String(e.level), e.level >= 3 ? 'fail' : ''), cell(e.app ?? ''), cell(e.url ?? ''),
				cell(el('pre', {}, e.message ?? '')), yesNo(e.namesApp, false))))
			: el('p', { class: 'muted' }, 'No log lines.'),
		...(data.phpunit ? [el('h6', {}, 'PHPUnit'), phpunitTable(run.phpunit)] : [])))
}

// The place php-audit names for an endpoint or a use of the public API,
// file:line with the key of routes.php or the overriding method after it, or a
// file alone, linked to that line at the ref the run measured where the
// repository is on GitHub. A run from before endpoints carried their place has
// none.
function declaredIn(source, m) {
	if (!source) {
		return ''
	}
	const hit = /^(.+?):(\d+)(?: |$)/.exec(source)
	const [file, line] = hit ? [hit[1], hit[2]] : [source, null]
	let base = null
	if (m.shipped_repo) {
		base = `https://github.com/${m.shipped_repo}/blob/${encodeURIComponent(m.shipped_ref)}/${m.shipped_path ? `${m.shipped_path}/` : ''}`
	} else if (m.tag && m.host === 'github.com') {
		base = `${repoUrl(m)}/blob/${encodeURIComponent(m.tag)}/${m.subdir ? `${m.subdir}/` : ''}`
	}
	return base ? el('a', { href: `${base}${file}${line ? `#L${line}` : ''}` }, code(source)) : code(source)
}

// == Endpoints ==

// An endpoint is the same in the inventory of php-audit and in the requests of
// runtime-audit by its verb and its path.
function endpointKey(e) {
	return `${e.verb ?? ''}\n${e.path}`
}

const ENDPOINT_KINDS = { route: ['route', 'routes'], OCS: ['OCS route', 'OCS routes'], DAV: ['DAV plugin', 'DAV plugins'], capability: ['capability', 'capabilities'] }

function plural(n, one, many = `${one}s`) {
	return `${n} ${n === 1 ? one : many}`
}

// The terms of the table, for a reader who does not write Nextcloud apps.
const ENDPOINT_TERMS = [
	['Route', 'a URL of the app under index.php/apps/<app id>/, a page or an API of its own, declared in appinfo/routes.php or by a route attribute of its controller method.'],
	['OCS route', 'a route under ocs/v2.php/apps/<app id>/, the API Nextcloud offers its clients, which answers in the OCS envelope.'],
	['OpenAPI scope', 'the part of the OpenAPI description of the Nextcloud API the endpoint is in, set by the #[OpenAPI] attribute of its controller method: default, administration or federation, and ignore for one left out of it; an OCS route without the attribute is in default.'],
	['Registered', 'whether the server, with the app enabled, lists the route.'],
	['Reached', 'whether the request reached the route, by the route occ router:match finds for it: yes, the route that comes first for the path instead, or no route, where the server answers 404 or 405 itself. The status of a request that misses its route is not that of the route.'],
	['Signed in, Anonymous', 'the HTTP status of the route to a request with credentials and to one without; a status of 500 or more is a server error.'],
]

// The servers runtime-audit ran on, each with its requests by endpoint and the
// endpoints it does not register. reach marks a server whose requests say
// whether they reached their route; a run from before runtime-audit asked occ
// router:match, or a server before Nextcloud 31, says it of none.
function auditServers(audit) {
	return (audit?.runs ?? []).map((run) => ({
		run,
		requests: new Map(run.requests.map((r) => [endpointKey(r), r])),
		missing: new Set(run.notRegistered.map(endpointKey)),
		reach: run.requests.some((r) => r.reached === true || r.reached === false),
	}))
}

// The columns of a server in the table, Reached only where it named routes.
function serverHeads(s) {
	return ['Registered', ...(s.reach ? ['Reached'] : []), 'Signed in', 'Anonymous', 'Log']
}

// yes, the route the request reached instead, or no route; – where the server
// did not say.
function reachedCell(r) {
	if (r.reached === true) {
		return cell('yes')
	}
	if (r.reached !== false) {
		return cell('–', 'muted')
	}
	const td = r.matched ? cell(code(r.matched), 'open') : cell('no route', 'open')
	td.title = r.matched ? 'the server matched the request to this route, which comes first for the path' : 'no route matches the path, so the server answered 404 or 405 itself'
	return td
}

// One row per endpoint: what the source declares, as php-audit reads it, and
// what each server runtime-audit ran on answered. An endpoint runtime-audit
// knows and php-audit does not list gets a row without the source half.
function endpointRows(declared, audit) {
	const rows = new Map(declared.map((e) => [endpointKey(e), e]))
	for (const r of [...(audit?.skipped ?? []), ...(audit?.runs ?? []).flatMap((run) => [...run.requests, ...run.notRegistered])]) {
		if (!rows.has(endpointKey(r))) {
			rows.set(endpointKey(r), { verb: r.verb, path: r.path, target: r.target, kind: null, openapi: [], source: null })
		}
	}
	return [...rows.values()]
}

// A route the server lists is registered, unless it is among those runtime-audit
// names as not registered; whether a DAV plugin or a capability is there, the
// listing does not say.
function serverCells(s, skipped, e) {
	const key = endpointKey(e)
	const r = s.requests.get(key)
	const registered = r ? yesNo(r.registered)
		: s.missing.has(key) ? yesNo(false)
			: s.run.routesListed && (e.kind === 'route' || e.kind === 'OCS' || e.kind === null) ? yesNo(true)
				: cell('–', 'muted')
	if (r) {
		const missed = r.reached === false ? `; the answer of ${r.matched ?? 'the server'}, not of this route` : ''
		const status = (n, title) => {
			const td = statusCell(n)
			td.title = title + missed
			return td
		}
		return [registered, ...(s.reach ? [reachedCell(r)] : []), status(r.auth, `requested as ${r.as}`),
			status(r.anon, r.public ? 'without credentials; a public page, which answers anyone' : 'without credentials'), logCell(r.log)]
	}
	const skip = skipped.get(key)
	const span = String(serverHeads(s).length - 1)
	return [registered, skip
		? el('td', { colspan: span, class: 'muted' }, 'not called: no value for ', ...skip.missing.flatMap((x, i) => [i ? ', ' : '', code(x)]))
		: el('td', { colspan: span, class: 'muted' }, '–')]
}

function endpointHeadline(rows, servers, skipped) {
	const kinds = Map.groupBy(rows.filter((e) => e.kind), (e) => e.kind)
	const declared = rows.length - (kinds.get(null)?.length ?? 0)
	const parts = [...kinds].filter(([k]) => k !== null).map(([k, xs]) => plural(xs.length, ...(ENDPOINT_KINDS[k] ?? [k])))
	const extra = rows.filter((e) => e.kind === null).length
	return [
		el('p', {}, declared ? `The source declares ${plural(declared, 'endpoint')}: ${parts.join(', ')}.` : 'php-audit lists no endpoint of this run.',
			extra ? ` ${plural(extra, 'more endpoint')} runtime-audit knows and php-audit does not list.` : ''),
		...servers.map(({ run, requests, missing }) => {
			// A request that missed its route tells nothing about that route, so,
			// as in route-server-error of runtime-audit, its status does not count.
			const unreached = [...requests.values()].filter((r) => r.reached === false).length
			const failed = [...requests.values()].filter((r) => r.reached !== false && (r.auth >= 500 || r.anon >= 500)).length
			return el('p', {}, `On Nextcloud ${run.server ?? run.tag}, runtime-audit called ${plural(requests.size, 'route')}, signed in and without credentials, `
				+ `and could not call ${plural(skipped.size, 'route')} for lack of a value of a path parameter. `
				+ `${run.routesListed ? `${plural(missing.size, 'route')} not registered` : 'The server listed no routes, so whether it registers each one is not known'}`
				+ `${unreached ? `, ${plural(unreached, 'request')} did not reach ${unreached === 1 ? 'its route' : 'their routes'}` : ''}`
				+ `${failed ? `, ${plural(failed, 'route')} answered with a server error` : ''}.`)
		}),
	]
}

// The Endpoints tab opens with the one table of the endpoints of a run, ahead
// of the findings of php-audit and runtime-audit on them.
function endpointLead(m, d) {
	const declared = d.tables['php-audit']?.endpoints ?? []
	const audit = d.tables['runtime-audit']
	if (!declared.length && !audit) {
		return [el('p', { class: 'hint' }, 'php-audit listed no endpoints in this run, and runtime-audit did not run.')]
	}
	const rows = endpointRows(declared, audit)
	const servers = auditServers(audit)
	const skipped = new Map((audit?.skipped ?? []).map((s) => [endpointKey(s), s]))
	const wiki = (tool) => (toolHeads[tool] ? [' ', el('a', { class: 'wiki', href: toolHeads[tool].wiki, title: `What ${tool} checks` }, 'wiki')] : [])
	return [
		...endpointHeadline(rows, servers, skipped),
		el('dl', { class: 'facts terms' }, ...ENDPOINT_TERMS.filter(([k]) => k !== 'Reached' || servers.some((s) => s.reach))
			.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
		el('div', { class: 'tool-head' }, el('p', {}, 'The source half is what ', code('php-audit'), ...wiki('php-audit'),
			' reads, each server half what ', code('runtime-audit'), ...wiki('runtime-audit'), ' saw; their findings on the endpoints follow the table.')),
		el('div', { class: 'audit-scroll' }, el('table', { class: 'audit endpoints' },
			el('thead', {},
				el('tr', {}, el('th', { colspan: '6' }, 'Source'), ...servers.map((s) => el('th', { colspan: String(serverHeads(s).length), class: 'server' }, `Nextcloud ${s.run.server ?? s.run.tag}`))),
				el('tr', {}, ...['Verb', 'Path', 'Kind', 'Controller', 'OpenAPI scope', 'Declared in'].map((h) => el('th', {}, h)),
					...servers.flatMap((s) => serverHeads(s).map((h, i) => el('th', i ? {} : { class: 'server' }, h))))),
			el('tbody', {}, ...rows.map((e) => el('tr', e.kind === null ? { class: 'skipped' } : {},
				cell(e.verb ?? '–'), cell(code(e.path)), cell(e.kind ?? '–', e.kind ? '' : 'muted'), cell(code(e.target)),
				cell((e.openapi ?? []).join(', ')), cell(declaredIn(e.source, m)),
				...servers.flatMap((s) => serverCells(s, skipped, e))))))),
	]
}

// == Detail tabs ==

// The findings php-audit and runtime-audit make on the endpoints; route-open
// is a security finding.
const ENDPOINT_FINDINGS = {
	'php-audit': new Set(['route-target-missing', 'route-duplicate', 'route-unreferenced', 'cors-unreferenced', 'ocs-unreferenced',
		'frontend-url-without-route', 'controller-method-unrouted', 'csrf-off-state-changing', 'public-without-rate-limit',
		'annotations-only', 'openapi-drift', 'openapi-missing', 'routes-unreadable']),
	'runtime-audit': new Set(['route-not-registered', 'route-unreached', 'route-server-error', 'controller-not-built', 'route-parameter-missing', 'routes-skipped']),
}

// The findings on licences besides those of reuse: the licences of the
// packages that ship and the licence the files of the checkout state.
const LICENCE_FINDINGS = {
	'deps-audit': new Set(['licence-incompatible', 'licence-non-free', 'licence-missing', 'licence-unknown', 'licence-summary']),
	'consistency-audit': new Set(['license-drift']),
}

// The tabs of a measured version, in the order they show. A finding goes to
// the tab of the lowest rank that takes it, so a security finding of php-audit
// is in Security, and Checks takes the rest. A tab may put something of its
// own ahead of the findings of a run, head and lead, and show the tables of a
// tool, which then has its section there with no finding in the tab as well.
// A further tab is one more entry.
const DETAIL_TABS = [
	{
		id: 'endpoints', label: 'Endpoints', rank: 3,
		takes: (f) => ENDPOINT_FINDINGS[baseTool(f.tool)]?.has(f.id) ?? false,
		lead: endpointLead,
	},
	{
		id: 'l10n', label: 'L10N', rank: 2,
		takes: (f) => ['l10n-lint', 'l10n-check'].includes(baseTool(f.tool)),
	},
	{
		id: 'style', label: 'Style', rank: 1,
		takes: (f) => f.style === true,
	},
	{
		id: 'security', label: 'Security', rank: 0,
		takes: (f) => f.tool.startsWith('security/') || baseTool(f.tool) === 'secrets-audit' || f.security === true || f.id === 'route-open',
		head: (m) => (securityResults ? securityTargets(m) : []),
	},
	{
		id: 'licenses', label: 'Licenses', rank: 4,
		takes: (f) => baseTool(f.tool) === 'reuse' || (LICENCE_FINDINGS[baseTool(f.tool)]?.has(f.id) ?? false),
		head: (m, d) => licenceText(d.fields),
	},
	{
		id: 'agents', label: 'Agents', rank: 5,
		takes: (f) => baseTool(f.tool) === 'lint-agents',
	},
	{
		id: 'checks', label: 'Checks', rank: 9,
		takes: () => true,
		tables: { 'runtime-audit': runtimeAuditTables, 'install-test': installTestTables, 'install-test-tarball': installTestTables },
	},
]

// The tab a version opens on without one in the address, when no tab has a
// warning.
const DEFAULT_TAB = 'checks'

function tabOf(f) {
	return DETAIL_TABS.filter((t) => t.takes(f)).sort((a, b) => a.rank - b.rank)[0].id
}

// The findings, tables and fields of a run, each fetched once per load of the
// page; a fetch that failed is tried again on the next ask. A finding that
// another one covers shows beneath that one only, in its tab.
const runData = new Map()

function loadRun(m) {
	if (!runData.has(m.dir)) {
		const loading = Promise.all([findingsOf(m), tablesOf(m)]).then(([fs, tables]) => {
			const { under, covered } = coverage(fs)
			const shown = fs.filter((f) => !covered.has(f))
			return { fs, tables, fields: fieldsOf(m.dir), under, tabs: Map.groupBy(shown, tabOf) }
		})
		loading.catch(() => runData.delete(m.dir))
		runData.set(m.dir, loading)
	}
	return runData.get(m.dir)
}

function runName(m) {
	return isServerRun(m) ? `${SERVER_REPO} ${m.server}` : `${appOf(m) ?? m.dir} ${m.version ?? ''}`
}

// The source tree a run measured: an app the server ships at the ref of that
// server release, any other at its tag. A run of a tarball alone names none.
function sourceRef(m) {
	if (m.shipped_repo) {
		return { href: shippedSource({ repo: m.shipped_repo, app_ref: m.shipped_ref, path: m.shipped_path }), title: `${m.shipped_ref} of ${m.shipped_repo}` }
	}
	const href = m.tag && m.host ? treeUrl(m, m.tag) : null
	return href ? { href, title: `${m.tag} of ${slugOf(m)}` } : null
}

function runTitle(m) {
	const ref = sourceRef(m)
	const started = runStarted(m)
	return el('h4', {}, ref ? el('a', { class: 'run-name', href: ref.href, title: ref.title }, runName(m)) : runName(m),
		!isServerRun(m) && m.server ? ` as Nextcloud ${m.server.replace(/^v/, '')} ships it` : '', ' ',
		el('a', { href: `${results}/${m.dir}` }, 'run directory'), ...(isServerRun(m) ? [] : infoXmlLink(m)),
		...(started.length ? [' ', el('span', { class: 'checked' }, 'Checked: ', started[1])] : []))
}

// A tool section: its findings in the tab, the security findings first, ok and
// info only as counts that open on demand, the style findings folded apart,
// and the tables of its runs where the tab shows them. A security target names
// how many of its warnings are security findings, counted as its column
// counts them, without a secret in the history that counts in another release.
function toolSection(tab, tool, fs, m, d, notes) {
	const warns = fs.filter((f) => f.level === 'warn' && !f.style).sort((a, b) => Number(b.security === true) - Number(a.security === true))
	const style = fs.filter((f) => f.level === 'warn' && f.style)
	const rest = fs.filter((f) => f.level !== 'warn')
	const counts = ['ok', 'info'].map((l) => [l, rest.filter((f) => f.level === l).length]).filter(([, n]) => n)
	const elsewhere = warns.filter((f) => f.counted_in).length
	const split = tool.startsWith('security/') && warns.length
		? [' ', el('span', { class: 'check-of' },
			`${counted(tool, warns.filter((f) => f.security && !f.counted_in))} security, ${counted(tool, warns.filter((f) => !f.security && !f.counted_in))} other`,
			elsewhere ? `, ${elsewhere} counted in another release` : '')]
		: []
	const tables = tab.tables?.[tool] && d.tables[tool] ? tab.tables[tool](d.tables[tool], m) : []
	return el('div', { class: tool.startsWith('security/') ? 'tool security' : 'tool' },
		el('h5', {}, toolHeads[baseTool(tool)]?.title ?? tool, ' ', el('code', { class: 'target' }, tool), ...split), toolHead(tool),
		...tables,
		...(warns.length && baseTool(tool).startsWith('lint-') ? [lintFold(tool, warns, notes)] : findingEntries(tool, warns, d.under, notes)),
		...(style.length ? [lintFold(tool, style, notes, 'style')] : []),
		...(rest.length
			? [el('details', {}, el('summary', {}, counts.map(([l, n]) => `${n} ${l}`).join(', ')), ...findingEntries(tool, rest, d.under, notes))]
			: []))
}

// The name of a run and when it started, which tells the runs of a version
// apart in a tab; the full title stands above the tabs.
function runLabel(m) {
	return el('h4', {}, runName(m), ...runStarted(m))
}

// A run in a tab: what the tab puts ahead and the sections of the tools, the
// security targets first, those with a security finding before the others,
// then the tools with warnings. Of a version with several runs each opens with
// its label, which stays in view while its findings scroll beneath it, with
// the way back to its start once it sticks; a single run needs none.
function runSection(tab, m, d, several) {
	const rank = ([tool, fs]) => (tool.startsWith('security/') ? 4 : 0) + (fs.some((f) => f.level === 'warn' && f.security && !f.counted_in) ? 2 : 0)
		+ (fs.some((f) => f.level === 'warn' && !f.style) ? 1 : 0)
	const fs = d.tabs.get(tab.id) ?? []
	const notes = new Map()
	const drift = fs.find((f) => f.id === 'version-drift' && f.level === 'warn')
	if (drift) {
		notes.set(drift, shippedVersionNote(m))
	}
	for (const f of fs.filter((x) => x.tool === 'php-audit' && OCP_USES.has(x.id))) {
		const uses = d.fields.get(`php-audit/${f.id}/uses`)
		if (uses) {
			notes.set(f, ocpUsesNote(uses, m))
		}
	}
	const tools = [...Map.groupBy(fs, (f) => f.tool)]
	for (const tool of Object.keys(tab.tables ?? {})) {
		if (d.tables[tool] && !tools.some(([t]) => t === tool)) {
			tools.push([tool, []])
		}
	}
	tools.sort((a, b) => rank(b) - rank(a))
	const run = el('section', { class: 'run' })
	if (several) {
		const start = el('button', { type: 'button', class: 'quiet', title: 'Back to the start of this run', hidden: '' }, '↑ Start')
		const head = el('div', { class: 'run-head' }, el('div', { class: 'run-actions' }, start), runLabel(m))
		start.addEventListener('click', () => {
			scrollBy(0, run.getBoundingClientRect().top - parseFloat(getComputedStyle(head).top))
		})
		run.append(head)
	}
	const ahead = [...(tab.head?.(m, d) ?? []), ...(tab.lead?.(m, d) ?? [])]
	run.append(...ahead, ...tools.map(([tool, xs]) => toolSection(tab, tool, xs, m, d, notes)),
		...(tools.length || ahead.length ? [] : [el('p', { class: 'hint' }, `No ${tab.label} findings in this run.`)]))
	return run
}

// What a run says of the release as a whole, ahead of the tabs of its
// findings: the badges, the defects of the toolchain and the release diff. Of
// several runs each says it under its label.
function runSummary(m, d, several) {
	return el('div', { class: 'run-summary' }, ...(several ? [runLabel(m)] : []),
		...badgeRow(d.fs, d.fields), ...defectNotes(d.fields), ...(isServerRun(m) ? [] : [el('p', {}, diffText(m))]))
}

// A measured version: the titles of its runs, what they say of the release,
// then the tabs of its findings, each counting its warnings, and beneath them
// its runs, the newest first. The titles and the tabs stay at the top of the
// window while the rest scrolls beneath them; the heads of the runs stick
// below them, at the heights app.js keeps in --version-head and --version-top.
// The runs load once the version is opened; a tab is built the first time it
// shows.
function versionPanel(base, runs) {
	const sorted = [...runs].sort((a, b) => (b.stamp ?? '').localeCompare(a.stamp ?? ''))
	const head = el('div', { class: 'version-head' }, ...sorted.map(runTitle))
	const summary = el('div')
	const nav = el('nav', { class: 'detail-tabs', 'aria-label': 'Findings by kind' })
	const status = el('p', { class: 'hint' })
	const body = el('div')
	const panel = el('div', { class: 'version-panel' }, head, summary, nav, status, body)
	const heights = new ResizeObserver(() => {
		panel.style.setProperty('--version-head', `${head.offsetHeight}px`)
		panel.style.setProperty('--version-top', `${head.offsetHeight + nav.offsetHeight}px`)
	})
	heights.observe(head)
	heights.observe(nav)
	const built = new Map()
	let loaded = null
	let wanted = null
	const select = () => {
		if (!loaded) {
			return
		}
		const tab = DETAIL_TABS.find((t) => t.id === wanted)
			?? DETAIL_TABS.find((t) => loaded.counts.get(t.id)) ?? DETAIL_TABS.find((t) => t.id === DEFAULT_TAB)
		for (const a of nav.children) {
			if (a.dataset.tab === tab.id) {
				a.setAttribute('aria-current', 'page')
			} else {
				a.removeAttribute('aria-current')
			}
		}
		if (!built.has(tab.id)) {
			built.set(tab.id, el('div', {}, ...sorted.map((m, i) => runSection(tab, m, loaded.data[i], sorted.length > 1))))
		}
		body.replaceChildren(built.get(tab.id))
	}
	panel.show = (tab) => {
		wanted = tab
		select()
	}
	const load = () => {
		status.hidden = false
		status.replaceChildren(`Loading the findings of ${sorted.length === 1 ? 'this run' : `these ${sorted.length} runs`}.`)
		Promise.all(sorted.map(loadRun)).then((data) => {
			const counts = new Map(DETAIL_TABS.map((t) => [t.id, data.reduce((n, d) => n + (d.tabs.get(t.id) ?? []).filter((f) => f.level === 'warn').length, 0)]))
			loaded = { data, counts }
			summary.replaceChildren(...sorted.map((m, i) => runSummary(m, data[i], sorted.length > 1)))
			nav.replaceChildren(...DETAIL_TABS.map((t) => {
				const n = counts.get(t.id)
				return el('a', { href: `${base}/${t.id}`, class: 'detail-tab', 'data-tab': t.id, title: plural(n, 'warning') },
					t.label, ...(n ? [' ', el('span', { class: 'tab-count' }, `⚠ ${n}`)] : []))
			}))
			status.hidden = true
			select()
		}, (e) => loadFailed(status, 'The findings of this version', e, load))
	}
	load()
	return panel
}

// A head sticks once it has left the top of its run; only then does the way
// back to that start show.
function markStuck() {
	for (const head of document.querySelectorAll('#app .run-head')) {
		head.querySelector('.run-actions button').hidden = head.getBoundingClientRect().top - head.parentElement.getBoundingClientRect().top < 1
	}
}

// The older lines and comparisons open now, each by the function that closes
// it, so Reset and Collapse reach those of rows the filters hide.
const opened = { older: new Set(), compare: new Set() }

function closeOpened(kinds) {
	for (const kind of kinds) {
		for (const close of [...opened[kind]]) {
			close()
		}
	}
}

// The cell counts the warnings of the measurements of a release and links the
// Checks of the version on the page of its app. A version given names
// the release measured when it is another than the one the row shows. The
// cell of the style column and, where the database has the security results,
// that of their column come second, to go before the cell, and link their
// tabs.
function checksCell(runs, version = null) {
	if (!runs) {
		return [el('td', { class: 'check-col', title: 'not measured' }),
			[el('td', { class: 'num check-col', title: 'not measured' }), ...(securityResults ? [el('td', { class: 'num check-col', title: 'not measured' })] : [])]]
	}
	const warn = warnings(runs)
	const title = `${plural(warn, 'warning')} of the ncmake analysers in ${plural(runs.length, 'measurement')}${version ? ` of ${version}` : ''}`
	return [el('td', { class: 'check-col' }, ...detailLink(runs, 'checks', { class: warn ? 'check-count warn' : 'check-count', title }, warn ? `⚠ ${warn}` : '✓'),
		...(version ? [' ', el('span', { class: 'check-of' }, version)] : [])),
	[styleCell(runs, version), ...(securityResults ? [securityCell(runs, version)] : [])]]
}

// The cell of the style column counts the rules of the style lints that the
// measurements break, each once however many places break it.
function styleCell(runs, version) {
	const n = styleRules(runs)
	return el('td', { class: 'num check-col' }, ...detailLink(runs, 'style', {
		class: 'check-count',
		title: `${plural(n, 'rule')} of the style lints broken${version ? ` in ${version}` : ''}: markdownlint, yamllint and Stylelint`,
	}, n ? String(n) : '✓'))
}

// The cell of the security column counts the security findings; the other
// warnings of the security targets follow it as a number of their own.
function securityCell(runs, version) {
	const n = securityWarnings(runs)
	if (n === null) {
		return el('td', { class: 'num check-col', title: 'no security results' })
	}
	const other = securityWarnings(runs, 'sec_other')
	return el('td', { class: 'num check-col' }, ...detailLink(runs, 'security', {
		class: n ? 'check-count warn' : 'check-count',
		title: `${plural(n, 'security finding')} and ${plural(other, 'other warning')} of the security targets${version ? ` in ${version}` : ''}`,
	}, n ? `⚠ ${n}` : '✓'),
	...(other ? [' ', el('span', { class: 'check-of', title: `${plural(other, 'warning')} of the security targets that ${other === 1 ? 'is no security finding' : 'are no security findings'}` }, `+${other}`)] : []))
}

// The warnings of the measurements of a release, null when it has none, so an
// unmeasured row sorts like an empty period.
function warnings(runs) {
	return runs ? runs.reduce((n, m) => n + m.warn, 0) : null
}

// The rules of the style lints the measurements of a release break, null when
// it has none.
function styleRules(runs) {
	return runs ? runs.reduce((n, m) => n + m.style, 0) : null
}

// The security findings of the measurements of a release, or with sec_other
// the other warnings of the security targets, null when none of them has
// security results.
function securityWarnings(runs, count = 'sec') {
	const known = (runs ?? []).filter((m) => m.sec !== null)
	return known.length ? known.reduce((n, m) => n + (m[count] ?? 0), 0) : null
}

// The warnings of a tool as its counts have them: those of a lint target as
// one.
function counted(tool, fs) {
	return baseTool(tool).startsWith('lint-') ? Math.min(fs.length, 1) : fs.length
}

// The column head of the style lints.
function styleHead() {
	return el('th', { class: 'num', title: 'rules of the style lints broken: markdownlint, yamllint and Stylelint, each once however many places break it' }, 'Style')
}

// The column head of the security results, where the database has them.
function securityHead() {
	return securityResults ? [el('th', { class: 'num', title: 'security findings the security targets found in the release shown, a secret in the history in the newest release it was found in only' }, 'Security')] : []
}

// The abandoned packages deps-audit found in the measurements of a release,
// null when none of them ran it.
function abandoned(runs) {
	const known = (runs ?? []).filter((m) => m.abandoned !== null)
	return known.length ? known.reduce((n, m) => n + m.abandoned, 0) : null
}

// A version given names the release measured when it is another than the one
// the row shows; runs given link the figure to the Checks of their page.
function abandonedCell(n, version = null, runs = null) {
	if (n === null) {
		return el('td', { class: 'num check-col', title: 'deps-audit did not run' })
	}
	return el('td', {
		class: 'num check-col',
		title: `${n} abandoned package${n === 1 ? '' : 's'} that the release ships, as deps-audit names them${version ? `, in ${version}` : ''}`,
	}, ...figure(runs, 'checks', String(n)))
}

// A figure links the tab of the page that shows the runs it counts, where it
// has runs.
function figure(runs, tab, text) {
	return runs ? detailLink(runs, tab, {}, text) : [text]
}

// The figures of php-audit over the measurements of a release, kept on the row
// to sort by: the endpoints and the unreferenced routes added up, and loader 1
// where every measurement found the class loading optimized, 0 where one made
// a class loading finding, whose ids loaderIds names; all null where no
// measurement counted the endpoints, and unreferenced null as well where none
// could read all routes. The row keeps the rules of the style lints broken as
// well, as style.
function setCode(row, runs) {
	row.style = styleRules(runs)
	const known = (runs ?? []).filter((m) => m.endpoints !== null)
	const ids = [...new Set(known.flatMap((m) => (m.loader === 'optimized' ? [] : m.loader.split(','))))]
	row.endpoints = known.length ? known.reduce((n, m) => n + m.endpoints, 0) : null
	const read = known.filter((m) => m.unreferenced !== null)
	row.unreferenced = read.length ? read.reduce((n, m) => n + m.unreferenced, 0) : null
	row.loader = known.length ? (ids.length ? 0 : 1) : null
	row.loaderIds = ids
	return row
}

// A version given names the release measured when it is another than the one
// the row shows; runs given link the figures to the Endpoints of their page.
function codeCells(row, version = null, runs = null) {
	const where = version ? `, in ${version}` : ''
	if (row.endpoints === null) {
		return [1, 2, 3].map(() => el('td', { class: 'num check-col', title: 'php-audit did not count the endpoints' }))
	}
	const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
	return [
		el('td', { class: 'num check-col', title: `${plural(row.endpoints, 'endpoint')} the release offers: routes, OCS routes, DAV plugins and capabilities, as php-audit counts them${where}` }, ...figure(runs, 'endpoints', String(row.endpoints))),
		row.loader
			? el('td', { class: 'mark check-col', title: `the class loading is optimized: no class loading finding of php-audit${where}` }, '✓')
			: el('td', { class: 'mark check-col', title: `class loading findings of php-audit${where}: ${row.loaderIds.join(', ')}` }, '[!]'),
		row.unreferenced === null
			? el('td', { class: 'num check-col', title: `php-audit could not read every route${where}, as some are no constants` })
			: el('td', { class: 'num check-col', title: `${plural(row.unreferenced, 'route')} outside OCS that nothing in the release calls, as php-audit names them${where}` }, ...figure(runs, 'endpoints', String(row.unreferenced))),
	]
}

// The checks of a line row: those of the release it shows, else those of the
// newest measured release of its line, with that release's version. The row
// keeps the counts of the cells to sort by. The server is measured in
// nextcloud/server at the newest release of each major, so its line takes
// the run of that release.
function lineChecks(row) {
	if (isServerProject(row)) {
		return serverLineChecks(row)
	}
	const own = measured.get(`${row.project}\n${row.tag}`)
	if (own) {
		row.warn = warnings(own)
		row.sec = securityWarnings(own)
		row.abandoned = abandoned(own)
		setCode(row, own)
		return [[abandonedCell(row.abandoned, null, own), ...codeCells(row, null, own)], ...checksCell(own)]
	}
	const runs = measuredLines.get(`${row.project}\n${row.line}`)
	const version = runs?.[0].version ?? runs?.[0].tag
	row.warn = warnings(runs)
	row.sec = securityWarnings(runs)
	row.abandoned = abandoned(runs)
	setCode(row, runs)
	return [[abandonedCell(row.abandoned, version, runs), ...codeCells(row, version, runs)], ...checksCell(runs, version)]
}

function serverLineChecks(row) {
	const prefix = `v${lineLabel(row.line)}.`
	const ref = measuredServer.has(row.tag) ? row.tag
		: [...measuredServer.keys()].filter((r) => r.startsWith(prefix))
			.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0]
	const runs = ref && measuredServer.get(ref)
	const version = ref === row.tag ? null : ref
	row.warn = warnings(runs)
	row.sec = securityWarnings(runs)
	row.abandoned = abandoned(runs)
	setCode(row, runs)
	return [[abandonedCell(row.abandoned, version, runs), ...codeCells(row, version, runs)], ...checksCell(runs, version)]
}

// The run of nextcloud/server at master, below the row of its newest release,
// at the commit of the daily build the apps of master are measured at.
function serverMasterRows() {
	const runs = measuredServer.get('master')
	if (!runs) {
		return []
	}
	const [checks, sec] = checksCell(runs)
	const tr = el('tr', {}, el('td', { class: 'pick' }), el('td', { class: 'line-label' }, 'master'),
		el('td', { class: 'tag' }, el('a', { href: `https://github.com/${SERVER_REPO}/tree/master` }, 'master')),
		el('td'), el('td'), ...['total', ...PERIODS, 'stars'].map(() => el('td', { class: 'num' })),
		abandonedCell(abandoned(runs), null, runs), ...codeCells(setCode({}, runs), null, runs), ...sec, checks, el('td'))
	return [tr]
}

// The tick puts the release the row shows into the charts, never its whole
// line: the downloads of several releases add up every update of the same users.
function lineRows(row, first, stars = el('td', { class: 'num' })) {
	row.pick = el('input', { type: 'checkbox', 'aria-label': `Chart ${row.name} ${row.tag}` })
	row.pick.addEventListener('change', () => pickRow(row, row.pick.checked))
	const [abandonedTd, checks, sec] = lineChecks(row)
	row.tr = el('tr', {}, el('td', { class: 'pick' }, row.pick), first, ...releaseCells(row, measured.get(`${row.project}\n${row.tag}`)), stars, ...abandonedTd, ...sec, checks, el('td'))
	row.compare = el('tr', { class: 'compare', hidden: '' })
	row.tr.lastChild.append(compareSelect(row))
	return [row.tr, row.compare]
}

// A project whose apps are all ExApps goes to their tab, one with any other app
// to the apps, and one without an app to the rest.
function projectTab(apps) {
	if (!apps.length) {
		return 'other'
	}
	return apps.every((a) => a.exapp) ? 'exapps' : 'apps'
}

// Why the downloads of a catalogue row stay empty, by the download of the
// release it shows, as a label and a sentence. A release asset on GitHub is left
// out only for its age, gh-nc-appstore-targets keeping a repository while its
// newest release is recent; one on another host also while the host does not
// answer as Forgejo or Gitea.
function downloadReason(a) {
	if (a.version === null) {
		return ['no release', 'the App Store lists no release of this app']
	}
	if (a.host === null) {
		return ['no download', 'the App Store names no download for this release']
	}
	if (a.host !== 'github.com') {
		return [a.host, a.asset
			? `downloaded from a release on ${a.host}, which gh-stats does not sample: the host does not answer as Forgejo or Gitea, or the newest release of the repository is too old`
			: `downloaded from ${a.host}, not from a release on GitHub, Forgejo or Gitea`]
	}
	return a.asset
		? ['too old', 'the newest release of its repository is too old for gh-stats to sample or measure']
		: ['no release asset', 'downloaded from a file on GitHub that is no release asset']
}

// A catalogue app no project row shows has the row of what the App Store lists:
// its releases are downloaded from elsewhere than a release of GitHub, Forgejo or
// Gitea or not sampled, or it
// has none. Its download columns stay empty, so there is nothing to chart or
// compare, and say why; so does an unmeasured Checks cell, the measurement
// taking no nightly.
function catalogueRow(a) {
	const released = a.version !== null
	const p = {
		tab: !released ? 'other' : a.exapp ? 'exapps' : 'apps', listed: true,
		name: a.name, tag: a.version, published: a.published, nc: a.platform,
		total: null, d1: null, d7: null, d30: null, stars: null, lines: [],
		search: `${a.name} ${a.id}`.toLowerCase(), categories: new Set(JSON.parse(a.categories)),
	}
	const runs = p.tab === 'apps' ? measurementsByVersion(a.id).get(a.version) : undefined
	p.warn = warnings(runs)
	p.sec = securityWarnings(runs)
	p.abandoned = abandoned(runs)
	setCode(p, runs)
	const [label, reason] = downloadReason(a)
	const [checks, sec] = checksCell(runs)
	if (!runs) {
		const [why, title] = released && a.nightly
			? ['nightly only', 'the App Store lists only nightlies of this app, and no nightly is measured']
			: [label, reason]
		checks.title = title
		checks.append(el('span', { class: 'check-why' }, why))
	}
	const empty = { class: released ? 'num na' : 'num', title: reason }
	p.main = el('tbody', {}, el('tr', {},
		el('td', { class: 'pick' }),
		el('td', {}, el('span', { class: 'name' }, el('a', { href: `#app/${encodeURIComponent(a.id)}` }, a.name)), ...securityMark(a.id), ...shippedMark(a.id),
			...sourceMark(sourceOf(a.id, a.version))),
		el('td', { class: 'tag' }, a.version ?? '', ...restrictionMark(runs ?? [])),
		el('td', {}, ncRange(a.platform)),
		el('td', {}, a.published === null ? '' : date(a.published)),
		...['total', ...PERIODS].map(() => el('td', empty)), el('td', { class: 'num' }),
		abandonedCell(p.abandoned, null, runs), ...codeCells(p, null, runs), ...sec, checks, el('td')))
	p.older = el('tbody', { class: 'older', hidden: '' })
	p.toggle = el('button', { type: 'button', class: 'toggle', hidden: '' })
	return p
}

// An app outside the App Store and the server has the row of its newest tag,
// or of its default branch, and a tool without a tag a line below it for each
// stable branch gh-nc-unlisted read. Nobody downloads it from a release gh-stats
// samples, so its download columns stay empty and say why. A template or
// developer tool goes to their tab, an ExApp among them marked as such, any
// other ExApp to the ExApps; no ExApp is measured, and no app whose id is a
// placeholder.
function unlistedRow(u) {
	const version = unlistedVersion(u)
	const placeholder = placeholderId(u)
	const empty = { class: 'num na', title: u.exapp || placeholder ? 'no release of its repository carries a tarball' : UNLISTED_TEXT }
	const branches = u.exapp || placeholder ? [] : JSON.parse(u.branches)
	const byBranch = branches.length ? measurementsByVersion(u.id) : null
	const line = (b) => {
		const runs = byBranch.get(`branch-${b.branch}`)
		const [checks, sec] = checksCell(runs)
		if (!runs) {
			checks.title = `ncmake builds the app from the head of ${b.branch} and checks that build; it has no result yet`
			checks.append(el('span', { class: 'check-why' }, 'not measured yet'))
		}
		const r = {
			published: null, nc: b.platform, warn: warnings(runs), sec: securityWarnings(runs), abandoned: abandoned(runs), ...setCode({}, runs),
			compare: el('tr', { class: 'compare', hidden: '' }),
		}
		r.tr = el('tr', {}, el('td', { class: 'pick' }), el('td', { class: 'line-label' }, b.branch),
			el('td', { class: 'tag' }, b.version ?? '', ...restrictionMark(runs ?? [])),
			el('td', {}, ncRange(b.platform)),
			el('td'),
			...['total', ...PERIODS].map(() => el('td', empty)), el('td', { class: 'num' }),
			abandonedCell(r.abandoned, null, runs), ...codeCells(r, null, runs), ...sec, checks, el('td'))
		return r
	}
	const p = {
		tab: u.tool ? 'tools' : u.exapp ? 'exapps' : 'apps', listed: false, name: u.name, tag: version, published: null, nc: u.platform,
		total: null, d1: null, d7: null, d30: null, stars: null, lines: branches.map(line),
		search: `${u.name} ${u.id} ${u.repo}`.toLowerCase(), categories: new Set(),
	}
	const runs = version === null || u.exapp || placeholder ? undefined : measurementsByVersion(u.id).get(version)
	p.warn = warnings(runs)
	p.sec = securityWarnings(runs)
	p.abandoned = abandoned(runs)
	setCode(p, runs)
	const [checks, sec] = checksCell(runs)
	if (!runs) {
		const [why, title] = u.exapp
			? ['ExApp', EXAPP_TEXT]
			: placeholder
				? ['placeholder id', PLACEHOLDER_TEXT]
				: version === null
					? ['no versioned tag', 'no tag of its repository names a version, so the app is not measured']
					: ['not measured yet', `${UNLISTED_TEXT}; that build has no result yet`]
		checks.title = title
		checks.append(el('span', { class: 'check-why' }, why))
	}
	const head = el('td', {}, el('span', { class: 'name' }, el('a', { href: `#app/${encodeURIComponent(u.id)}` }, u.name)), ...securityMark(u.id), unlistedSource(u), ...exappMark(u))
	p.main = el('tbody', {}, el('tr', {},
		el('td', { class: 'pick' }),
		head,
		el('td', { class: 'tag' }, version ?? '', ...restrictionMark(runs ?? [])),
		el('td', {}, ncRange(u.platform)),
		el('td'),
		...['total', ...PERIODS].map(() => el('td', empty)), el('td', { class: 'num' }),
		abandonedCell(p.abandoned, null, runs), ...codeCells(p, null, runs), ...sec, checks, el('td')))
	p.older = el('tbody', { class: 'older', hidden: '' })
	if (p.lines.length) {
		p.toggle = olderToggle(p, `unlisted\n${u.id}`)
		head.append(p.toggle)
	} else {
		p.toggle = el('button', { type: 'button', class: 'toggle', hidden: '' })
	}
	return p
}

// The button opens and closes the lines below the row of a project; key names
// the project across a reload.
function olderToggle(p, key) {
	const toggle = el('button', { type: 'button', class: 'toggle', 'aria-expanded': 'false', 'data-reopen': key })
	const show = (open) => {
		p.older.hidden = !open
		toggle.setAttribute('aria-expanded', String(open))
		if (open) {
			opened.older.add(close)
		} else {
			opened.older.delete(close)
		}
	}
	const close = () => show(false)
	toggle.addEventListener('click', () => show(p.older.hidden))
	toggle.reopen = () => show(true)
	return toggle
}

// A shipped app has a line for the newest release of each server major whose
// archive ships it, for the newest pre-release of a major without a release,
// and for master, master on its row and the other majors below, each with the
// checks of the app as that release ships it. An app master no longer ships
// has its newest major on the row.
// Nobody downloads the archives from a host gh-stats samples, so the tab has no
// download columns and nothing to chart or compare. In their place each line
// says how its server release ships the app, and the row since which major.
function shippedRow(releases) {
	const main = releases.find((s) => s.ref === 'master') ?? releases[0]
	const line = (s, first, since = null) => {
		const runs = measuredShipped.get(`${s.id}\n${s.ref}`)
		const [checks, sec] = checksCell(runs)
		const r = {
			published: s.published, nc: `>=${s.major} <=${s.major}`, warn: warnings(runs), sec: securityWarnings(runs), abandoned: abandoned(runs), ...setCode({}, runs),
			compare: el('tr', { class: 'compare', hidden: '' }),
		}
		r.tr = el('tr', {}, el('td', { class: 'pick' }), first,
			el('td', { class: 'tag' }, el('a', { href: shippedSource(s) }, s.version)),
			el('td', {}, serverLink(s)),
			el('td', {}, s.published === null ? '' : date(s.published)),
			el('td', { class: 'num' }, since ?? ''),
			s.enabled ? el('td', { class: 'mark', title: ENABLED[s.enabled][0] }, ENABLED_CODE[s.enabled]) : el('td'),
			el('td', { class: 'mark' }, s.restrictable === 0 ? 'X' : ''),
			el('td', { class: 'mark' }, s.repo === SERVER_REPO ? 'X' : ''),
			abandonedCell(r.abandoned, null, runs), ...codeCells(r, null, runs), ...sec, checks)
		return r
	}
	const head = el('td', {}, el('span', { class: 'name' }, el('a', { href: `#app/${encodeURIComponent(main.id)}` }, main.name)),
		...securityMark(main.id), main.repo === SERVER_REPO
			? slugLink(shippedSource(main), `${main.repo}/${main.path}`)
			: slugLink(`https://github.com/${main.repo}`, main.repo))
	const since = shipped.get(main.id) ?? null
	const row = line(main, head, since)
	const p = {
		tab: 'shipped', name: main.name, tag: main.version, published: main.published, nc: row.nc, enabled: main.enabled, tree: main.repo === SERVER_REPO,
		total: null, d1: null, d7: null, d30: null, stars: null, since, warn: row.warn, style: row.style, sec: row.sec, abandoned: row.abandoned, endpoints: row.endpoints, loader: row.loader, loaderIds: row.loaderIds, unreferenced: row.unreferenced,
		lines: releases.filter((s) => s !== main)
			.map((s) => line(s, el('td', { class: 'line-label' }, `Nextcloud ${s.major}`))),
		search: `${main.name} ${main.id} ${main.repo}`.toLowerCase(), categories: new Set(JSON.parse(main.categories ?? '[]')),
	}
	p.main = el('tbody', {}, row.tr)
	p.older = el('tbody', { class: 'older', hidden: '' })
	p.toggle = olderToggle(p, `shipped\n${main.id}`)
	head.append(p.toggle)
	return p
}

function initOverview() {
	initOrphans()
	initCharts()
	measured = measurementsByRelease()
	measuredLines = measurementsByLine(measured)
	measuredShipped = measurementsByServer()
	measuredServer = measurementsOfServer()
	shipped = shippedSince()
	security = securityOverdue()
	sources = tagSources()
	forges = hostForges()
	const repos = Map.groupBy(projectRepos(), (r) => r.project)
	const apps = Map.groupBy(projectApps(), (r) => r.project)
	appProjects = new Map([...apps.values()].flat().map((a) => [a.id, a.project]))
	const tools = unlistedTools()
	const toolIds = new Set()
	const projects = [...Map.groupBy(summaryRows(), (r) => r.project)].map(([project, lines]) => {
		const [main, ...older] = lines
		const members = repos.get(project)
		const own = apps.get(project) ?? []
		// A project of a template or developer tool goes to their tab and takes
		// the place of its row there.
		const tooled = members.flatMap((r) => tools.get(`${r.host}/${r.owner}/${r.repo}`.toLowerCase()) ?? [])
		for (const u of tooled) {
			toolIds.add(u.id)
		}
		const p = { project, tab: tooled.length ? 'tools' : projectTab(own), listed: own.length > 0, name: [...own, ...tooled].map((a) => a.name).join(', ') || main.repo, ...main, lines: older }
		for (const r of lines) {
			r.name = p.name
		}
		projectLines.set(project, lines)
		// The id is searched as on the rows of the catalogue: an app's name
		// and repository need not contain it.
		p.search = `${p.name} ${[...own, ...tooled].map((a) => a.id).join(' ')} ${members.map(slugOf).join(' ')}`.toLowerCase()
		p.categories = new Set(own.flatMap((a) => JSON.parse(a.categories)))

		// Each app links its page, one per line; a project that is no App Store
		// app has none, unless it is a tool without a release tarball, whose
		// tags have it.
		const links = [...own, ...tooled].flatMap((a, i) => [i ? el('br') : '',
			a.tarball ? a.name : el('a', { href: `#app/${encodeURIComponent(a.id)}` }, a.name)])
		// nextcloud/server has a page of its own.
		const server = members.some(isServerProject)
		if (server) {
			serverProject = project
		}
		const head = el('td', {}, el('span', { class: 'name' }, ...(links.length ? links : [server ? el('a', { href: '#server' }, p.name) : p.name])),
			...[...own, ...tooled].flatMap((a) => securityMark(a.id)),
			...members.flatMap((r) => [slugLink(repoUrl(r), slugOf(r)), ...unreachableMark(r)]),
			...own.flatMap((a) => shippedMark(a.id)), ...tooled.flatMap(exappMark))
		p.main = el('tbody', {}, ...lineRows(main, head, starsCell(main)),
			...(server ? serverMasterRows() : []))
		p.warn = main.warn
		p.style = main.style
		p.sec = main.sec
		p.abandoned = main.abandoned
		p.endpoints = main.endpoints
		p.loader = main.loader
		p.loaderIds = main.loaderIds
		p.unreferenced = main.unreferenced
		p.older = el('tbody', { class: 'older', hidden: '' },
			...older.flatMap((r) => lineRows(r, el('td', { class: 'line-label' }, `line ${lineLabel(r.line)}`))))
		p.toggle = olderToggle(p, project)
		head.append(p.toggle)
		return p
	})
	const shown = new Set(projects.flatMap((p) => (apps.get(p.project) ?? []).map((a) => a.id)))
	projects.push(...catalogueApps().filter((a) => !shown.has(a.id)).map(catalogueRow))
	projects.push(...unlistedApps().filter((u) => !toolIds.has(u.id)).map(unlistedRow))
	projects.push(...[...Map.groupBy(shippedApps().filter((s) => s.latest), (s) => s.id).values()].map(shippedRow))

	const table = document.querySelector('#overview table')
	const tabs = document.querySelectorAll('#tabs button')
	const nameHead = document.querySelector('th[data-sort="name"]')
	let tab = 'apps'
	// Each tab keeps its own ticks, so the charts show the rows of the tab shown.
	const ticks = new Map()
	const filter = document.getElementById('filter')
	const invert = document.getElementById('invert')
	const since = document.getElementById('since')
	const sinceDate = document.getElementById('since-date')
	const sinceRange = document.getElementById('since-range')
	const sinceHelp = document.getElementById('since-help')
	const sinceHelpToggle = document.getElementById('since-help-toggle')
	const appFilters = document.getElementById('app-filters')
	const nc = document.getElementById('nc')
	const ncNewer = document.getElementById('nc-newer')
	const category = document.getElementById('category')
	const store = document.getElementById('store')
	const enabled = document.getElementById('enabled')
	const source = document.getElementById('source')
	const enabledCodes = document.getElementById('enabled-codes')
	enabledCodes.append(el('span', {}, 'Enabled: ', ...Object.entries(ENABLED_CODE).flatMap(([k, code], i) =>
		[i ? ', ' : '', el('b', {}, code), ` ${ENABLED[k][0]}`])))
	const reset = document.getElementById('reset')
	const collapse = document.getElementById('collapse')
	let sortKey = 'total'
	let sortDesc = true

	// The tab and the order are kept with the controls, each only while it
	// differs from the start.
	const save = () => {
		const s = controlSettings()
		if (tab !== 'apps') {
			s.tab = tab
		}
		if (sortKey !== 'total' || !sortDesc) {
			s.sort = { key: sortKey, desc: sortDesc }
		}
		writeSettings(s)
	}

	const render = () => {
		const f = filter.value.trim().toLowerCase()
		const t = sinceTime(since.value)
		since.setAttribute('aria-invalid', String(t === null))
		sinceDate.value = t ? `from ${date(t)}` : ''
		sinceRange.setAttribute('aria-valuetext', SINCE_STEPS[Number(sinceRange.value)] ?? 'no limit')
		// A line counts by the release it shows; a project stays while any of
		// its lines does, with the row of its newest line.
		const from = t ?? 0
		// The Other tab has no Nextcloud versions to compare. With and newer, a
		// release that needs a later major counts as well.
		const major = Number(nc.value)
		const newer = ncNewer.checked
		const counts = (r) => {
			if (r.published < from) {
				return false
			}
			if (!major || tab === 'other') {
				return true
			}
			const m = ncMajors(r.nc)
			return m !== null && (newer || m[0] <= major) && m[1] >= major
		}
		// Empty periods sort last in either direction, as do the rows of the
		// other tabs, which lack the columns of the tab Shipped Apps.
		projects.sort((a, b) => {
			const x = a[sortKey] ?? null
			const y = b[sortKey] ?? null
			if (x === null || y === null) {
				return (x === null) - (y === null)
			}
			const c = typeof x === 'string' ? x.localeCompare(y) : x - y
			return sortDesc ? -c : c
		})
		for (const tbody of table.querySelectorAll('tbody')) {
			tbody.remove()
		}
		// Only the tabs Apps and ExApps hold apps outside the App Store, which
		// carry no category, as do the projects of the Other tab and the tools.
		const listed = storeTab() && store.value ? store.value === 'listed' : null
		const c = tab === 'other' || tab === 'tools' || listed === false ? '' : category.value
		// Only a shipped app is enabled or not by the server.
		const e = tab === 'shipped' && enabled.value ? ENABLED_FILTER[enabled.value] ?? [enabled.value] : null
		const tree = tab === 'shipped' && source.value ? source.value === 'tree' : null
		const frag = document.createDocumentFragment()
		for (const p of projects) {
			const older = p.lines.filter(counts)
			if (p.tab !== tab || (f && p.search.includes(f) === invert.checked) || (c && !p.categories.has(c)) || (listed !== null && p.listed !== listed) || (e && !e.includes(p.enabled)) || (tree !== null && p.tree !== tree) || (!counts(p) && !older.length)) {
				continue
			}
			p.older.replaceChildren(...older.flatMap((r) => [r.tr, r.compare]))
			p.toggle.hidden = !older.length
			p.toggle.textContent = `${older.length} older line${older.length > 1 ? 's' : ''}`
			frag.append(p.main, p.older)
		}
		table.append(frag)
		for (const th of document.querySelectorAll('th[data-sort]')) {
			th.setAttribute('aria-sort', th.dataset.sort === sortKey ? (sortDesc ? 'descending' : 'ascending') : 'none')
		}
		save()
	}

	const storeTab = () => tab === 'apps' || tab === 'exapps'
	// The category stays hidden while only apps outside the App Store are shown.
	const showFilters = () => {
		appFilters.hidden = tab === 'other'
		store.hidden = !storeTab()
		category.hidden = !names.size || tab === 'tools' || (storeTab() && store.value === 'unlisted')
		enabled.hidden = tab !== 'shipped'
		source.hidden = tab !== 'shipped'
		enabledCodes.hidden = tab !== 'shipped'
	}

	// Only the apps, the shipped apps, the tools and nextcloud/server are built
	// or measured, so only their tabs have the checks.
	const showTab = (next) => {
		if (next === tab) {
			return
		}
		ticks.set(tab, swapPicks(ticks.get(next) ?? []))
		tab = next
		table.dataset.tab = tab
		nameHead.textContent = { apps: 'App', exapps: 'ExApp', shipped: 'App', tools: 'Tool', other: 'Project' }[tab]
		showFilters()
		for (const b of tabs) {
			b.setAttribute('aria-pressed', String(b.dataset.tab === tab))
		}
		render()
	}
	for (const b of tabs) {
		b.addEventListener('click', () => showTab(b.dataset.tab))
	}

	// A catalogue built without the names of the categories has no choice of them.
	const names = categories()
	category.append(...[...names].map(([id, name]) => el('option', { value: id }, name)))
	category.hidden = !names.size
	category.addEventListener('change', render)
	store.addEventListener('change', () => {
		showFilters()
		render()
	})
	enabled.addEventListener('change', render)
	source.addEventListener('change', render)

	for (const th of document.querySelectorAll('th[data-sort]')) {
		th.tabIndex = 0
		const sort = () => {
			const key = th.dataset.sort
			// Numbers start with the largest, text with A.
			sortDesc = key === sortKey ? !sortDesc : !['name', 'tag'].includes(key)
			sortKey = key
			render()
		}
		th.addEventListener('click', sort)
		th.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault()
				sort()
			}
		})
	}
	// The field and the slider set each other. Text that is neither a date nor
	// a period leaves the slider where it is.
	const syncRange = () => {
		const t = sinceTime(since.value)
		if (t !== null) {
			sinceRange.value = sinceStep(t)
		}
	}
	sinceRange.max = SINCE_STEPS.length
	filter.addEventListener('input', render)
	invert.addEventListener('change', render)
	since.addEventListener('input', () => {
		syncRange()
		render()
	})
	sinceRange.addEventListener('input', () => {
		since.value = SINCE_STEPS[Number(sinceRange.value)] ?? ''
		render()
	})
	// The select offers the majors from the highest to the lowest min-version:
	// an upper bound may name a major far beyond any release, such as <=99.
	const firsts = catalogueSpecs().map(ncMajors).filter(Boolean).map((m) => m[0])
	for (let v = Math.max(...firsts); v >= Math.min(...firsts); v--) {
		nc.append(el('option', { value: v }, String(v)))
	}
	// and newer has nothing to extend while any is picked.
	const syncNewer = () => {
		ncNewer.disabled = !nc.value
	}
	nc.addEventListener('change', () => {
		syncNewer()
		render()
	})
	ncNewer.addEventListener('change', render)
	sinceHelpToggle.addEventListener('click', () => {
		sinceHelp.hidden = !sinceHelp.hidden
		sinceHelpToggle.setAttribute('aria-expanded', String(!sinceHelp.hidden))
	})

	// Restored after the selects have their options, so a stored choice can be
	// checked against them. A stored tab or order the page no longer has
	// leaves the start.
	const restore = (s) => {
		restoreControls(s)
		showFilters()
		syncRange()
		syncNewer()
		const keys = [...document.querySelectorAll('th[data-sort]')].map((th) => th.dataset.sort)
		const sorted = keys.includes(s.sort?.key) && typeof s.sort.desc === 'boolean'
		sortKey = sorted ? s.sort.key : 'total'
		sortDesc = sorted ? s.sort.desc : true
		showTab([...tabs].some((b) => b.dataset.tab === s.tab) ? s.tab : 'apps')
		drawCharts()
	}
	for (const id of CHART_SETTINGS) {
		document.getElementById(id).addEventListener('change', save)
	}
	// The defaults keep nothing, so the render after a reset removes the key.
	// What was opened in the table closes as well, and the page loads anew, so
	// a build published since shows without a reload by hand. The reload starts
	// on the start page: a reload keeps the fragment, which would open the page
	// of the app again.
	reset.addEventListener('click', () => {
		closeOpened(['older', 'compare'])
		sinceHelp.hidden = true
		sinceHelpToggle.setAttribute('aria-expanded', 'false')
		restore({})
		render()
		history.replaceState(null, '', location.pathname + location.search)
		reloadFresh()
	})
	reset.hidden = false
	collapse.addEventListener('click', () => {
		closeOpened(['older'])
	})
	restore(readSettings())
	render()
	addEventListener('hashchange', route)
	route()
	reopenCarried()
}

// A plain reload may take the page, its scripts and its styles from the cache
// of the browser. Fetched with cache: 'reload' first, each of them replaces its
// entry there, so the reload loads what the site serves now; the database and
// config.json are fetched without the cache anyway.
async function reloadFresh() {
	const urls = [location.href.replace(/#.*$/, ''),
		...[...document.querySelectorAll('script[src]')].map((s) => s.src),
		...[...document.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.href)]
	await Promise.allSettled(urls.map((u) => fetch(u, { cache: 'reload' })))
	location.reload()
}

// == Scrolling ==

// The column headings stick below the bar, so they follow its height, which
// changes when the filters wrap or the help of Released since opens; the heads
// of the measurements stick below the headings. Back to top shows once the
// page header is out of view.
function initScrolling() {
	const overview = document.getElementById('overview')
	const bar = document.getElementById('listing-bar')
	const headings = overview.querySelector('thead')
	const heights = new ResizeObserver(() => {
		overview.style.setProperty('--bar-height', `${bar.offsetHeight}px`)
		overview.style.setProperty('--head-height', `${headings.offsetHeight}px`)
	})
	heights.observe(bar)
	heights.observe(headings)
	addEventListener('scroll', markStuck, { passive: true })
	const toTop = document.getElementById('to-top')
	new IntersectionObserver(([entry]) => {
		toTop.hidden = entry.isIntersecting
	}).observe(document.querySelector('header'))
	toTop.addEventListener('click', () => scrollTo(0, 0))
}

// == Settings ==

// The controls of the start page outlast a reload: the browser keeps what
// differs from the defaults under one key. Without storage, in a private
// window or with the site data blocked, the page starts from the defaults.
const SETTINGS_KEY = 'gh-stats.settings'
const OVERVIEW_SETTINGS = ['filter', 'invert', 'since', 'category', 'nc', 'nc-newer', 'store', 'enabled', 'source']
const CHART_SETTINGS = ['split', 'share-figure', 'measure', 'bucket', 'range', 'style', 'log']

// The defaults are those the page is written with.
function controlDefault(c) {
	if (c.type === 'checkbox') {
		return c.defaultChecked
	}
	if (c.tagName === 'SELECT') {
		return ([...c.options].find((o) => o.defaultSelected) ?? c.options[0]).value
	}
	return c.defaultValue
}

function controlSettings() {
	const s = {}
	for (const id of [...OVERVIEW_SETTINGS, ...CHART_SETTINGS]) {
		const c = document.getElementById(id)
		const v = c.type === 'checkbox' ? c.checked : c.value
		if (v !== controlDefault(c)) {
			s[id] = v
		}
	}
	return s
}

// A value the page no longer offers, such as a category the catalogue has
// dropped, leaves the default.
function restoreControls(s) {
	for (const id of [...OVERVIEW_SETTINGS, ...CHART_SETTINGS]) {
		const c = document.getElementById(id)
		const v = s[id]
		if (c.type === 'checkbox') {
			c.checked = typeof v === 'boolean' ? v : c.defaultChecked
		} else if (c.tagName === 'SELECT') {
			c.value = [...c.options].some((o) => o.value === v) ? v : controlDefault(c)
		} else {
			c.value = typeof v === 'string' ? v : c.defaultValue
		}
	}
}

function readSettings() {
	try {
		const s = JSON.parse(localStorage.getItem(SETTINGS_KEY))
		if (!s || typeof s !== 'object') {
			return {}
		}
		// One Nextcloud major replaced the pair from and to, of which it takes
		// the lower side, or the upper one alone.
		if (!('nc' in s) && (s['nc-min'] || s['nc-max'])) {
			s.nc = s['nc-min'] || s['nc-max']
		}
		return s
	} catch {
		return {}
	}
}

function writeSettings(s) {
	try {
		if (Object.keys(s).length) {
			localStorage.setItem(SETTINGS_KEY, JSON.stringify(s))
		} else {
			localStorage.removeItem(SETTINGS_KEY)
		}
	} catch {
		// Without storage the settings last as long as the page.
	}
}

// == App page ==

// The page shown, by its address without version and tab, and how it shows
// one of its tabs.
let shownPage = null

// The page of an app is #app/<id>/<version>/<tab>, that of the server
// #server/<line>/<tab>, each part after the first optional, so a page opens
// without loading the database again and the browser's back button returns
// to the start page. Another tab of the page open switches in place.
function route() {
	const [kind, ...parts] = location.hash.slice(1).split('/')
	const decode = (s) => {
		if (!s) {
			return null
		}
		try {
			return decodeURIComponent(s)
		} catch {
			// A malformed escape names nothing; the page says so.
			return s
		}
	}
	const [id, version, tab] = (kind === 'server' ? [null, ...parts] : parts).map(decode)
	if (kind !== 'server' && !(kind === 'app' && id !== null)) {
		if (startTicks) {
			closeApp()
		}
		return
	}
	const base = kind === 'server' ? '#server' : `#app/${encodeURIComponent(id)}`
	if (shownPage?.base !== base) {
		openPage(base, id)
	}
	shownPage.show(version, tab)
}

// The charts move into the page and chart the newest release of each line of
// the project of the app, or of the server; the start page gets its charts and
// ticks back when the page closes. The page of an app ticks its releases in its
// own table, so it needs no Clear to take them out.
function openPage(base, id) {
	const charts = document.getElementById('charts')
	document.getElementById('overview').prepend(charts)
	if (!startTicks) {
		startScroll = scrollY
		startTicks = swapPicks([])
	}
	const lines = projectLines.get(id === null ? serverProject : appProjects.get(id))
	const body = document.getElementById('app-body')
	shownPage = pageView(base, id === null ? serverPage(lines) : appPage(id, lines), id === null ? serverVersions() : appVersions(id))
	body.replaceChildren(...shownPage.nodes)
	const holder = document.getElementById('app-charts')
	document.getElementById('unpick').hidden = Boolean(holder?.ticks)
	if (lines && holder) {
		holder.append(charts)
		swapPicks(holder.ticks ?? lines)
	} else {
		swapPicks([])
	}
	document.title = `${body.querySelector('h2').textContent} · gh-stats`
	document.getElementById('overview').hidden = true
	document.getElementById('app').hidden = false
	scrollTo(0, 0)
}

function closeApp() {
	document.getElementById('overview').prepend(document.getElementById('charts'))
	document.getElementById('unpick').hidden = false
	swapPicks(startTicks)
	startTicks = null
	shownPage = null
	document.getElementById('app').hidden = true
	document.getElementById('app-body').replaceChildren()
	document.getElementById('overview').hidden = false
	document.title = 'gh-stats'
	scrollTo(0, startScroll)
}

// The name of the page, then its tabs: the overview, and one per measured
// version, each a list of [version, label, runs]. A version opens the first
// time it shows and stays built; one the page does not have shows the
// overview. The panels stay in the page while hidden, so the charts in the
// overview keep their size.
function pageView(base, overview, versions) {
	const first = el('div', { class: 'page-panel' }, ...overview)
	const name = first.querySelector('h2')
	const nav = el('nav', { class: 'page-tabs', 'aria-label': 'Overview and measured versions' },
		el('a', { href: base, 'data-version': '' }, 'Overview'),
		...versions.map(([v, label, runs]) => el('a', { href: `${base}/${encodeURIComponent(v)}`, 'data-version': v, title: plural(runs.length, 'run') }, label)))
	const holder = el('div', {}, first)
	const panels = new Map()
	const show = (version, tab) => {
		const hit = versions.find(([v]) => v === version)
		const v = hit ? version : ''
		for (const a of nav.children) {
			if (a.dataset.version === v) {
				a.setAttribute('aria-current', 'page')
			} else {
				a.removeAttribute('aria-current')
			}
		}
		if (hit && !panels.has(v)) {
			const panel = versionPanel(`${base}/${encodeURIComponent(v)}`, hit[2])
			panels.set(v, panel)
			holder.append(panel)
		}
		first.hidden = Boolean(hit)
		for (const [k, panel] of panels) {
			panel.hidden = k !== v
		}
		if (hit) {
			panels.get(v).show(tab)
		}
	}
	return { base, nodes: [...(name ? [name] : []), nav, holder], show }
}

// The measurements of an app, those of its releases and those of the server
// releases that ship it, with the runs that named no app and belong to it.
// A run that ended because the repository has no tag for the version it was
// asked for, a version the App Store does not list either, measured a version
// that does not exist and is left out. A release the App Store lists without a
// tag stays: gh-nc-appsdiag measures it from its tarball, and one that ended
// on no tag all the same shows under that release.
function runsOfApp(id) {
	return query(`SELECT ${MEASUREMENT} FROM measurements m
		WHERE NOT (m.host = 'github.com' AND m.owner = 'nextcloud' AND m.repo = 'server' AND m.subdir IS NULL)
		AND (m.app_id = $id OR m.dir IN (SELECT dir FROM orphan_apps WHERE app = $id))
		AND NOT (m.status = 'aborted' AND m.tag IS NULL AND m.reason LIKE 'no tag for %'
		  AND NOT EXISTS (SELECT 1 FROM app_releases r WHERE r.id = $id AND r.version = m.version))`, { $id: id })
}

// The versions of an app: its releases, the newest first, then the server
// releases that ship it, then its branches, then what the runs of no release
// are kept under.
function appVersions(id) {
	const group = (v) => (v.startsWith('server-') ? 1 : v.startsWith('branch-') ? 2 : /^\d/.test(v) ? 0 : 3)
	const bare = (v) => v.replace(/^(server|branch)-/, '')
	return [...Map.groupBy(runsOfApp(id), runVersion)]
		.sort(([a], [b]) => group(a) - group(b) || bare(b).localeCompare(bare(a), 'en', { numeric: true }))
		.map(([v, runs]) => [v, versionLabel(v, runs), runs])
}

// The versions of the server are its release lines, master first, each with
// the runs of all its releases.
function serverVersions() {
	return [...Map.groupBy([...measuredServer.values()].flat(), (m) => serverLine(m.server))]
		.sort(([a], [b]) => (b === 'master') - (a === 'master') || Number(b) - Number(a))
		.map(([l, runs]) => [l, l === 'master' ? 'master' : `Nextcloud ${l}`, runs])
}

// The catalogue names a language in lower case with its region or script
// after a hyphen (pt-br, zh-hant). The first language of the browser the app
// has wins, else its base language, else English.
function pickLang(langs) {
	const have = new Set(langs)
	for (const l of navigator.languages ?? [navigator.language]) {
		const k = l.toLowerCase()
		if (have.has(k)) {
			return k
		}
		if (have.has(k.split('-')[0])) {
			return k.split('-')[0]
		}
	}
	return have.has('en') ? 'en' : langs[0]
}

function webLink(url, text) {
	return /^https?:\/\//i.test(url ?? '') ? el('a', { href: url }, text) : null
}

// An image from the host the author names, without a referrer: the policy is
// set before the source, which starts the fetch. Outside a link it links to
// itself; inside one it cannot, since a link cannot hold another.
function remoteImage(src, alt, linked) {
	const img = el('img', { referrerpolicy: 'no-referrer', loading: 'lazy', alt, src })
	return linked ? el('a', { href: src }, img) : img
}

// Descriptions are Markdown with HTML allowed. What stays of it is text,
// structure, links and images: no style, class or id that could reach into
// the page, and no element that loads anything by itself.
const DESCRIPTION = {
	ALLOWED_TAGS: ['a', 'b', 'blockquote', 'br', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em',
		'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'kbd', 'li', 'ol', 'p', 'pre', 's', 'span',
		'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul'],
	ALLOWED_ATTR: ['align', 'alt', 'colspan', 'href', 'rowspan', 'src', 'start', 'title'],
	ALLOW_DATA_ATTR: false,
}

// A document of DOMParser has no browsing context, so its images do not load
// while they are replaced.
function description(md) {
	const doc = new DOMParser().parseFromString(DOMPurify.sanitize(marked.parse(md), DESCRIPTION), 'text/html')
	for (const img of doc.querySelectorAll('img')) {
		const src = img.getAttribute('src') ?? ''
		const alt = img.getAttribute('alt') ?? ''
		img.replaceWith(/^https?:\/\//i.test(src) ? remoteImage(src, alt, !img.closest('a')) : alt)
	}
	doc.querySelectorAll('a').forEach(newTab)
	return [...doc.body.childNodes]
}

// The catalogue rates from 0 to 1 and gives 0.5 to an app nobody rated.
function rating(value, count) {
	return count ? `${Math.round(value * 100)} % from ${count.toLocaleString('en')} rating${count === 1 ? '' : 's'}` : 'no ratings'
}

// A database or PHP extension with the versions the release requires; the
// catalogue writes * for any.
function specList(json) {
	return JSON.parse(json).map((s) => (s.spec && s.spec !== '*' ? `${s.id} ${s.spec}` : s.id)).join(', ')
}

// A version as gh-stats-request.yml accepts it: a stable release, numbers only,
// or the newest pre-release of an app without one.
const STABLE = /^[0-9]+(\.[0-9]+)*$/
const PRERELEASE = /^[0-9]+(\.[0-9]+)*-[0-9A-Za-z.-]+$/

function compareVersions(a, b) {
	const x = a.split('.').map(Number)
	const y = b.split('.').map(Number)
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0)
		if (d) {
			return d
		}
	}
	return 0
}

// The site is static, so a request is a new issue with the title gh-stats-request.yml
// reads; submitting it is what asks for the request.
function requestLink(text, title, help, label = 'appsdiag') {
	const body = `${help}\n\nSubmitting this issue asks for it. A request of a user without write access to this repository waits until a maintainer approves it.`
	const params = [['title', title], ['labels', label], ['body', body]]
		.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
	return el('a', { class: 'request', href: `${issues}?${params}`, title: help }, text)
}

// The newest stable version keeps its check, so it has no button to remove it;
// so does the newest pre-release of an app without a stable version, the only
// one of its versions that is measured.
function requestCell(id, r, runs, newest) {
	const links = []
	if ((r.stable && !r.nightly && STABLE.test(r.version)) || r.version === newest) {
		links.push(requestLink(runs ? 'recheck' : 'check', `Measure ${id} ${r.version}`,
			`Builds and checks ${id} ${r.version} with ncmake${runs ? ' again' : ''} and keeps its result.`))
		if (runs && r.version !== newest) {
			links.push(' ', requestLink('remove check', `Remove the check of ${id} ${r.version}`,
				`Removes the results of ${id} ${r.version} and keeps the version from being measured again.`))
		}
	}
	return el('td', { class: 'request-col' }, ...links)
}

// The repositories of the app's project. Only an unreachable one can be removed
// from the database, together with its whole history.
function appRepos(project) {
	return query('SELECT host, owner, repo, since FROM projects WHERE project = $project ORDER BY host, owner, repo', { $project: project })
		.map((r) => el('div', {}, el('a', { href: repoUrl(r) }, slugOf(r)), ...unreachableMark(r),
			...(r.since !== null && issues
				? [requestLink('remove', `Remove ${r.host}/${r.owner}/${r.repo} from the database`,
					`Removes ${slugOf(r)} and its whole history from the database, and keeps the sampler from asking it again.`, 'sampler')]
				: [])))
}

function appStoreReleases(id) {
	return query(`
		SELECT version, created, nightly, stable, mismatch, licenses, platform, php, databases, php_extensions
		  FROM app_releases WHERE id = $id ORDER BY created DESC`, { $id: id })
}

// The licence of an app rarely changes. Where it did, each licence is named
// with the releases it covers, in the order of their versions.
function licenceLines(releases) {
	const spans = []
	const ordered = [...releases].sort((a, b) => compareVersions(a.version.split('-')[0], b.version.split('-')[0])
		|| (a.created ?? '').localeCompare(b.created ?? ''))
	for (const r of ordered) {
		const licence = JSON.parse(r.licenses).join(', ')
		if (!licence) {
			continue
		}
		if (spans.at(-1)?.licence === licence) {
			spans.at(-1).last = r.version
		} else {
			spans.push({ licence, first: r.version, last: r.version })
		}
	}
	if (spans.length < 2) {
		return spans.map((s) => s.licence)
	}
	return spans.map((s, i) => el('div', {}, i === 0
		? `${s.licence} until ${s.last}`
		: i === spans.length - 1 ? `${s.licence} since ${s.first}` : `${s.licence} from ${s.first} until ${s.last}`))
}

// The version key gh-stats-site-db sorts tags by, of a version the App Store
// lists: from the first digit on, without a -prerelease suffix, the first four
// components zero-padded to six digits each.
function versionKey(version) {
	const parts = tagVersion(version).split('-')[0].split('.')
	return [0, 1, 2, 3].map((i) => String(parseInt(parts[i], 10) || 0).padStart(6, '0').slice(-6)).join('')
}

// The releases of an app, a row each: its release in the App Store and the tag
// of its repository, joined by the version the tag names, else by the version
// key the catalogue links the tag under, as v.387 for 3.87.0, beside the
// downloads gh-stats sampled. The rows group by release line, the newest
// release of a line on its row and the older ones folded below. Every tag has
// a tick and is a series of its own: the downloads of a line add up every
// update of the same users, which says nothing. The tick of a line with
// downloads ticks the releases of the line with the most downloads, as many as
// the chart shows, and clears the others; once they are all ticked, it clears
// them. It shows partly ticked when other releases of the line are ticked. The
// tick of the newest release of each line is returned, for the page to open
// with those, and sync brings the ticks of the lines in step with those of the
// releases. Requests are offered for the apps that are measured, which no
// ExApp is.
function appReleases(id, releases, requests, lines) {
	const runs = measurementsByVersion(id)
	const asks = Boolean(requests && issues)
	const newest = releases.filter((r) => r.stable && !r.nightly && STABLE.test(r.version))
		.map((r) => r.version).sort(compareVersions).at(-1)
		?? releases.filter((r) => !r.nightly && PRERELEASE.test(r.version))
			.sort((a, b) => compareVersions(a.version.split('-')[0], b.version.split('-')[0]) || a.created.localeCompare(b.created))
			.at(-1)?.version
	const sampled = Boolean(lines)
	const project = lines?.[0].project
	const name = lines?.[0].name
	// No tag is empty, so this gives every tag of the project.
	const tags = sampled ? otherReleases(project, '') : []
	const free = new Set(tags)
	const rows = releases.map((s) => ({ store: s, key: versionKey(s.version), time: s.created ? Date.parse(s.created) / 1000 : 0 }))
	for (const match of [(r, t) => tagVersion(t.tag) === r.store.version, (r, t) => t.vkey === r.key]) {
		for (const r of rows.filter((x) => !x.tag)) {
			r.tag = tags.find((t) => free.has(t) && match(r, t))
			free.delete(r.tag)
		}
	}
	rows.push(...[...free].map((t) => ({ tag: t, key: t.vkey, time: t.published })))
	rows.sort((a, b) => b.key.localeCompare(a.key) || b.time - a.time)

	const shown = new Map((lines ?? []).map((l) => [l.line, l]))
	const known = new Map((lines ?? []).map((l) => [l.tag, l]))
	// The figures of the release a line row of the start page shows come with
	// the database; those of any other tag need the samples of the project.
	const fill = (r) => {
		if (!r.figures || r.filled) {
			return
		}
		r.filled = true
		const show = () => {
			const fig = known.get(r.tag.tag)
			const loading = fig ? null : samplesOf([project])
			if (loading) {
				r.figures.replaceChildren('Loading the downloads.')
				loading.then(show, (e) => loadFailed(r.figures, 'The downloads of this project', e, show))
				return
			}
			const f = fig ?? releaseFigures(project, r.tag.tag)
			r.tagCell.replaceChildren(releaseLink(f), ...(!r.store && f.mismatch ? [mismatchMark()] : []), ...r.marks)
			r.figures.replaceWith(...figureCells(f))
		}
		show()
	}
	// A tag the App Store does not list carries the marks of its measurement.
	const rowOf = (r, first) => {
		const s = r.store
		const t = r.tag
		const own = s ? runs.get(s.version) : measured.get(`${project}\n${t.tag}`)
		const [checks, sec] = checksCell(own)
		const pick = el('td', { class: 'pick' })
		if (t) {
			const box = el('input', { type: 'checkbox', 'aria-label': `Chart ${name} ${t.tag}` })
			r.tick = { project, line: r.key.slice(0, 12), tag: t.tag, name, release: true, pick: box }
			box.addEventListener('change', () => pickRow(r.tick, box.checked))
			pick.append(box)
			r.marks = s ? [] : restrictionMark(own ?? [])
			r.tagCell = el('td', { class: 'tag' }, t.tag, ...r.marks)
			r.figures = el('td', { class: 'hint', colspan: String(2 + PERIODS.length) })
		}
		return el('tr', {}, ...first, ...(sampled ? [pick] : []),
			el('td', {}, ...(s ? [s.version, ...restrictionMark(own ?? []), ...sourceMark(sourceOf(id, s.version))] : [])),
			el('td', {}, (s?.created ?? '').slice(0, 10)),
			el('td', {}, ...(s ? [s.nightly ? 'nightly' : s.stable ? 'stable' : 'pre-release', ...(s.mismatch ? [mismatchMark()] : [])] : [])),
			el('td', {}, ncRange(s ? s.platform : t.nc)),
			el('td', {}, s?.php ?? ''),
			el('td', { class: 'wrap' }, s ? specList(s.databases) : ''),
			el('td', { class: 'wrap' }, s ? specList(s.php_extensions) : ''),
			...(sampled ? (t ? [r.tagCell, r.figures] : Array.from({ length: 3 + PERIODS.length }, () => el('td'))) : []),
			abandonedCell(abandoned(own), null, own), ...codeCells(setCode({}, own), null, own), ...sec, checks,
			...(asks ? [s ? requestCell(id, s, own, newest) : el('td', { class: 'request-col' })] : []))
	}

	const ticks = []
	const syncs = []
	const bodies = [...Map.groupBy(rows, (r) => r.key.slice(0, 12))].flatMap(([line, group]) => {
		const label = el('td', {}, lineLabel(line))
		const pick = el('td', { class: 'pick' })
		const [head, ...older] = group
		const p = {
			main: el('tbody', {}, rowOf(head, sampled ? [pick, label] : [label])),
			older: el('tbody', { class: 'older', hidden: '' },
				...older.map((r) => rowOf(r, sampled ? [el('td', { class: 'pick' }), el('td')] : [el('td')]))),
		}
		const own = group.flatMap((r) => (r.tick ? [r.tick] : []))
		ticks.push(...own.slice(0, 1))
		const l = shown.get(line)
		if (l && own.length) {
			const box = el('input', { type: 'checkbox', 'aria-label': `Chart the releases of ${l.name} line ${lineLabel(line)} with the most downloads` })
			// Ranking needs the samples of the project, so a line with no more
			// releases than the chart shows takes them all without it.
			let chosen = own.length > MAX_SERIES ? null : new Set(own)
			const full = () => Boolean(chosen) && own.every((t) => t.pick.checked === chosen.has(t))
			const sync = () => {
				box.checked = full()
				box.indeterminate = !box.checked && own.some((t) => t.pick.checked)
			}
			const apply = () => {
				chosen ??= new Set(own.map((t) => [t, releaseFigures(project, t.tag).total])
					.sort((a, b) => b[1] - a[1]).slice(0, MAX_SERIES).map(([t]) => t))
				for (const t of own) {
					if (t.pick.checked !== chosen.has(t)) {
						t.pick.checked = chosen.has(t)
						pickRow(t, t.pick.checked)
					}
				}
				sync()
			}
			box.addEventListener('change', () => {
				if (!box.checked) {
					for (const t of own.filter((x) => x.pick.checked)) {
						t.pick.checked = false
						pickRow(t, false)
					}
					sync()
					return
				}
				const loading = chosen ? null : samplesOf([project])
				if (!loading) {
					apply()
					return
				}
				box.disabled = true
				loading.then(apply, () => sync()).finally(() => {
					box.disabled = false
				})
			})
			pick.append(box)
			syncs.push(sync)
		}
		fill(head)
		if (older.length) {
			const toggle = olderToggle(p, `app\n${id}\n${line}`)
			toggle.textContent = `${older.length} older release${older.length > 1 ? 's' : ''}`
			// The figures of the older releases are worked out once they show.
			const open = () => older.forEach(fill)
			toggle.addEventListener('click', open)
			const reopen = toggle.reopen
			toggle.reopen = () => {
				open()
				reopen()
			}
			label.append(' ', toggle)
		}
		return [p.main, p.older]
	})
	const table = el('table', {},
		el('thead', {}, el('tr', {},
			...(sampled ? [el('th', { class: 'pick' })] : []), el('th', {}, 'Line'), ...(sampled ? [el('th', { class: 'pick' })] : []),
			el('th', { title: 'the version the App Store lists' }, 'Version'),
			el('th', { title: 'when the release was uploaded to the App Store' }, 'Released'),
			...['Channel', 'Nextcloud', 'PHP', 'Databases', 'PHP extensions'].map((h) => el('th', {}, h)),
			...(sampled
				? [el('th', { title: 'the tag of the release in its repository' }, 'Tag'),
					el('th', { title: 'when the repository published the release' }, 'Published'),
					...['Total', '1 day', '7 days', '30 days'].map((h) => el('th', { class: 'num' }, h))]
				: []),
			el('th', { class: 'num', title: 'abandoned packages that ship with the release, as deps-audit names them' }, 'Abandoned'),
			el('th', { class: 'num', title: 'the endpoints the release offers, as php-audit counts them' }, 'Endpoints'),
			el('th', { title: 'whether php-audit found the class loading optimized' }, 'Class loader'),
			el('th', { class: 'num', title: 'routes that no code of the release refers to, as php-audit names them' }, 'Unreferenced routes'),
			styleHead(), ...securityHead(), el('th', { title: 'warnings the ncmake analysers found in the release' }, 'Checks'),
			...(asks ? [el('th', { title: 'opens a prefilled issue that asks for the measurement' }, 'Request')] : []))),
		...bodies)
	return { table, ticks, sync: () => syncs.forEach((f) => f()) }
}

// The newest release of each major, the newest pre-release of a major without
// a release, and master keep their check unless they enable the app always, so
// they have no button to remove it. The request names a release by its tag:
// version.php of a pre-release reads 35.0.0 RC1, which no request title takes.
function shippedRequestCell(s, runs) {
	const links = []
	const as = `${s.id} as Nextcloud ${s.ref === 'master' ? 'master' : s.ref.slice(1)} ships it`
	links.push(requestLink(runs ? 'recheck' : 'check', `Measure ${as}`,
		`Builds and checks ${as} with ncmake${runs ? ' again' : ''} and keeps its result.`))
	if (runs && !(s.latest && s.enabled !== 'always')) {
		links.push(' ', requestLink('remove check', `Remove the check of ${as}`,
			`Removes the results of ${as} and keeps it from being measured again.`))
	}
	return el('td', { class: 'request-col' }, ...links)
}

function appShipped(releases) {
	const asks = Boolean(issues)
	return el('table', {},
		el('thead', {}, el('tr', {}, ...['Nextcloud', 'Published', 'App version', 'Enabled', 'Source'].map((h) => el('th', {}, h)),
			styleHead(), ...securityHead(), el('th', { title: 'warnings the ncmake analysers found in the app as the server release ships it' }, 'Checks'),
			...(asks ? [el('th', { title: 'opens a prefilled issue that asks for the measurement' }, 'Request')] : []))),
		...releases.map((s) => {
			const runs = measuredShipped.get(`${s.id}\n${s.ref}`)
			const [checks, sec] = checksCell(runs)
			return el('tbody', {}, el('tr', {},
				el('td', {}, serverLink(s)),
				el('td', {}, s.published === null ? '' : date(s.published)),
				el('td', {}, s.version, ...restrictionMark([s])),
				el('td', {}, ...enabledMark(s)),
				el('td', {}, el('a', { href: shippedSource(s) }, s.path ? `${s.repo}/${s.path}` : s.repo)),
				...sec, checks,
				...(asks ? [shippedRequestCell(s, runs)] : [])))
		}))
}

// The newest tag keeps its check, so it has no button to remove it. The
// request names the version of the tag, as gh-stats-request.yml looks it up.
function unlistedRequestCell(id, version, runs, newest) {
	const links = []
	if (STABLE.test(version)) {
		links.push(requestLink(runs ? 'recheck' : 'check', `Measure ${id} ${version}`,
			`Builds ${id} with ncmake from the tag of ${version}, checks it ${runs ? 'again ' : ''}and keeps its result.`))
		if (runs && version !== newest) {
			links.push(' ', requestLink('remove check', `Remove the check of ${id} ${version}`,
				`Removes the results of ${id} ${version} and keeps the version from being measured again.`))
		}
	}
	return el('td', { class: 'request-col' }, ...links)
}

// The tags gh-nc-unlisted keeps, newest first, or the default branch of a
// repository without tags and the stable branches of a tool, which only the
// daily run measures. An ExApp is not measured, so it has no requests, and
// neither is an app whose id is a placeholder, whose runs from before are
// not shown either.
function appTags(u) {
	const placeholder = placeholderId(u)
	const runs = placeholder ? new Map() : measurementsByVersion(u.id)
	const tags = JSON.parse(u.tags)
	const asks = Boolean(issues) && tags.length > 0 && !u.exapp && !placeholder
	const newest = tags.map(tagVersion).find(Boolean)
	const rows = tags.length ? tags.map((t) => [t, tagVersion(t), tagVersion(t)])
		: [['default branch', u.version ?? '', u.version ?? ''],
			...JSON.parse(u.branches).map((b) => [b.branch, b.version ?? '', `branch-${b.branch}`])]
	return el('table', {},
		el('thead', {}, el('tr', {}, ...['Tag', 'Version'].map((h) => el('th', {}, h)),
			styleHead(), ...securityHead(), el('th', { title: 'warnings the ncmake analysers found in the ncmake build' }, 'Checks'),
			...(asks ? [el('th', { title: 'opens a prefilled issue that asks for the measurement' }, 'Request')] : []))),
		...rows.map(([tag, version, key]) => {
			const [checks, sec] = checksCell(key ? runs.get(key) : undefined)
			return el('tbody', {}, el('tr', {},
				el('td', {}, tag),
				el('td', {}, version, ...restrictionMark(runs.get(key) ?? [])),
				...sec, checks,
				...(asks ? [unlistedRequestCell(u.id, version, runs.get(key), newest)] : [])))
		}))
}

// An app outside the App Store and the server has the page of its repository
// and its tags.
function unlistedPage(u) {
	const kind = [...(u.tool ? ['template or developer tool'] : []), ...(u.exapp ? [el('span', { title: EXAPP_TEXT }, 'ExApp')] : [])]
	return [el('div', {}, el('h2', {}, u.name), ...securityNotice(u.id),
		factList([
			['App id', el('code', {}, u.id)],
			...(kind.length ? [['Kind', ...kind.flatMap((k, i) => [i ? ', ' : '', k])]] : []),
			['Repository', unlistedSource(u)],
			['Nextcloud', ncRange(u.platform)],
			['Default branch', u.version ?? ''],
			['Last pushed', u.pushed === null ? '' : date(u.pushed)],
		]),
		el('p', { class: 'hint' }, u.exapp
			? 'The App Store catalogue has no app of this id, and the server ships none. It is an ExApp, which ncmake does not build, so it is not measured.'
			: placeholderId(u)
				? 'The App Store catalogue has no app of this id, and the server ships none. Its id is a placeholder that a generator fills in, so its info.xml is that of a template, not of an app, and it is not measured.'
				: 'The App Store catalogue has no app of this id, and the server ships none. No release of its repository carries a tarball, so ncmake builds the app from the tag gh-stats measures, or from the default branch where the repository has no tag, and a tool without a tag also from the head of each stable branch of a major the server still ships, and checks that build: the tarball measured is a build of ncmake, not one of the maintainer.'),
		el('h3', {}, 'Tags'),
		el('div', { class: 'scroll' }, appTags(u)))]
}

function factList(facts) {
	return el('dl', { class: 'facts' }, ...facts.flatMap(([k, ...v]) => [el('dt', {}, k), el('dd', {}, ...v)]))
}

function appLines(lines) {
	return el('table', {},
		el('thead', {}, el('tr', {}, ...['Line', 'Release', 'Nextcloud', 'Published'].map((h) => el('th', {}, h)),
			...['Total', '1 day', '7 days', '30 days'].map((h) => el('th', { class: 'num' }, h)),
			el('th', { class: 'num', title: 'abandoned packages that ship with the release shown, as deps-audit names them' }, 'Abandoned'),
			el('th', { class: 'num', title: 'the endpoints the release offers, as php-audit counts them' }, 'Endpoints'),
			el('th', { title: 'whether php-audit found the class loading optimized' }, 'Class loader'),
			el('th', { class: 'num', title: 'routes that no code of the release refers to, as php-audit names them' }, 'Unreferenced routes'),
			styleHead(), ...securityHead(), el('th', { title: 'warnings the ncmake analysers found in the release shown' }, 'Checks'))),
		...lines.map((r) => {
			const [abandonedTd, checks, sec] = lineChecks(r)
			return el('tbody', {}, el('tr', {}, el('td', {}, lineLabel(r.line)), ...releaseCells(r, measured.get(`${r.project}\n${r.tag}`)), ...abandonedTd, ...sec, checks))
		}))
}

// What the App Store shows of the app, in the browser's language where the
// app has it, the server releases that ship it, and below it its releases with
// the downloads gh-stats sampled. A shipped app the App Store does not list has the page of
// its server releases alone, an app outside both that of its tags.
function appPage(id, lines) {
	const d = query('SELECT * FROM app_details WHERE id = $id', { $id: id })[0]
	const ships = shippedApps(id)
	const unlisted = d || ships.length ? undefined : unlistedApps(id)[0]
	if (unlisted) {
		return unlistedPage(unlisted)
	}
	const shippedFact = shipped.has(id) ? [['Shipped', el('span', { title: SHIPPED_TEXT }, `since Nextcloud ${shipped.get(id)}`)]] : []
	const shippedPart = ships.length ? [el('h3', {}, 'Shipped with Nextcloud'), el('div', { class: 'scroll' }, appShipped(ships))] : []
	if (!d) {
		return ships.length
			? [el('div', {}, el('h2', {}, ships[0].name), ...securityNotice(id), factList([['App id', el('code', {}, id)], ...shippedFact]),
				el('p', { class: 'hint' }, 'The App Store catalogue has no app of this id.'), ...shippedPart)]
			: [el('h2', {}, id), el('p', {}, 'The App Store catalogue has no app of this id.')]
	}
	const texts = new Map(query('SELECT lang, name, summary, description FROM app_texts WHERE id = $id', { $id: id })
		.map((r) => [r.lang, r]))
	const lang = pickLang([...texts.keys()])
	// A text the language lacks comes in English, else in any language the app has.
	const text = (field) => {
		const t = [texts.get(lang), texts.get('en'), ...texts.values()].find((r) => r?.[field])
		return t ? { lang: t.lang, value: t[field] } : { lang: 'en', value: '' }
	}
	const name = text('name')
	const summary = text('summary')
	const desc = text('description')
	const authors = JSON.parse(d.authors).flatMap((a, i) => [i ? ', ' : '', webLink(a.homepage, a.name) ?? a.name])
	const links = [
		el('a', { href: `https://apps.nextcloud.com/apps/${encodeURIComponent(id)}` }, 'View in the App Store'),
		webLink(d.website, 'Website'),
		webLink(d.issue_tracker, 'Issue tracker'),
		webLink(d.discussion, 'Discussion'),
		webLink(d.user_docs, 'User documentation'),
		webLink(d.admin_docs, 'Admin documentation'),
		webLink(d.developer_docs, 'Developer documentation'),
	].filter(Boolean)
	const names = categories()
	const releases = appStoreReleases(id)
	const licence = licenceLines(releases)
	const facts = [
		['App id', el('code', {}, id)],
		['Categories', JSON.parse(d.categories).map((c) => names.get(c) ?? c).join(', ')],
		['Authors', ...authors],
		...(licence.length ? [['Licence', ...licence]] : []),
		['Rating', rating(d.rating_overall, d.rating_num_overall)],
		['Recent rating', rating(d.rating_recent, d.rating_num_recent)],
		['Added', (d.created ?? '').slice(0, 10)],
		['Last changed', (d.last_modified ?? '').slice(0, 10)],
		...shippedFact,
		...(appProjects.has(id) ? [['Repositories', ...appRepos(appProjects.get(id))]] : []),
	]
	const shots = JSON.parse(d.screenshots)
	const page = el('div', {},
		el('h2', { lang: name.lang }, name.value || id),
		...securityNotice(id),
		el('p', { class: 'summary', lang: summary.lang, dir: 'auto' }, summary.value),
		el('ul', { class: 'app-links' }, ...links.map((a) => el('li', {}, a))),
		factList(facts))
	const { table, ticks, sync } = appReleases(id, releases, !d.exapp, lines)
	const charts = el('div', { id: 'app-charts' })
	charts.ticks = ticks
	charts.sync = sync
	page.append(
		el('h3', {}, 'Description'),
		el('div', { class: 'description', lang: desc.lang, dir: 'auto' }, ...description(desc.value)),
		...(shots.length
			? [el('h3', {}, 'Screenshots'),
				el('ul', { class: 'shots' }, ...shots.map((u, i) => el('li', {}, remoteImage(u, `Screenshot ${i + 1}`, true))))]
			: []),
		...shippedPart,
		el('h3', {}, 'Releases'),
		el('div', { class: 'scroll' }, table),
		...(lines
			? [charts]
			: [el('p', { class: 'hint' }, 'gh-stats samples no GitHub, Forgejo or Gitea repository of this app.')]))
	return [page]
}

// == Server page ==

const SERVER_README = 'https://raw.githubusercontent.com/nextcloud/server/master/README.md'

// The screenshots of the server are the images of its README outside a link;
// its badges are each inside one. The README is fetched when the page opens,
// so it shows what nextcloud/server shows now.
async function readmeShots(holder) {
	holder.replaceChildren(el('p', { class: 'hint' }, 'Loading the screenshots from the README of nextcloud/server.'))
	try {
		const res = await fetch(SERVER_README)
		if (!res.ok) {
			throw new Error(`${SERVER_README}: HTTP ${res.status}`)
		}
		const doc = new DOMParser().parseFromString(DOMPurify.sanitize(marked.parse(await res.text()), DESCRIPTION), 'text/html')
		const shots = [...doc.querySelectorAll('img')].filter((img) => !img.closest('a'))
			.map((img) => img.getAttribute('src') ?? '').filter((src) => /^https?:\/\//i.test(src))
		holder.replaceChildren(shots.length
			? el('ul', { class: 'shots' }, ...shots.map((src, i) => el('li', {}, remoteImage(src, `Screenshot ${i + 1}`, true))))
			: el('p', { class: 'hint' }, 'The README of nextcloud/server shows no screenshot.'))
	} catch (e) {
		const again = el('button', { type: 'button', class: 'quiet' }, 'Try again')
		again.addEventListener('click', () => readmeShots(holder))
		holder.replaceChildren(el('p', { class: 'hint' }, `The README of nextcloud/server could not be loaded (${e.message}). `, again))
	}
}

// The apps the server ships have their tab on the start page, with its
// filters and its order, so the page of the server leads there. The tab
// switches once the start page is back, after route has closed the page.
function shippedAppsLink() {
	const a = el('a', { href: '#' }, 'Shipped Apps')
	a.addEventListener('click', () => addEventListener('hashchange', () => document.querySelector('#tabs button[data-tab="shipped"]').click(), { once: true }))
	return a
}

// The server has a page of its own: its screenshots, the way to the apps it
// ships, and below them the downloads of its release lines. Its measurements
// are the tabs of its lines.
function serverPage(lines) {
	const shots = el('div')
	readmeShots(shots)
	return [el('div', {},
		el('h2', {}, 'Nextcloud server'),
		factList([
			['Source', el('a', { href: `https://github.com/${SERVER_REPO}` }, SERVER_REPO)],
			...(serverProject ? [['Repositories', ...appRepos(serverProject)]] : []),
		]),
		el('h3', {}, 'Screenshots'),
		shots,
		el('p', { class: 'hint' }, 'From the ', el('a', { href: `https://github.com/${SERVER_REPO}#readme` }, `README of ${SERVER_REPO}`), '.'),
		el('h3', {}, 'Shipped apps'),
		el('p', {}, 'The apps the server ships, with their checks, are in the tab ', shippedAppsLink(), ' of the start page.'),
		el('h3', {}, 'Downloads'),
		...(lines
			? [el('div', { class: 'scroll' }, appLines(lines)), el('div', { id: 'app-charts' })]
			: [el('p', { class: 'hint' }, 'gh-stats samples no repository of the server.')]))]
}


initScrolling()
load()
