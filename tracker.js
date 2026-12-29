#!/usr/bin/env node

const https = require("https")
const fs = require("fs")
const { buildInbox, generateInboxHTML, inboxBannerHtml } = require("./inbox")

// Load .env file if it exists
if (fs.existsSync(".env")) {
	const envContent = fs.readFileSync(".env", "utf8")
	envContent.split("\n").forEach((line) => {
		const trimmed = line.trim()
		if (trimmed && !trimmed.startsWith("#")) {
			const [key, ...valueParts] = trimmed.split("=")
			const value = valueParts
				.join("=")
				.trim()
				.replace(/^["']|["']$/g, "")
			if (key && key.trim()) {
				process.env[key.trim()] = value
			}
		}
	})
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const GITHUB_TOKEN = process.env.GITHUB_TOKEN
const REPOS = {
	docs: ["mautic/developer-documentation-new", "mautic/user-documentation"],
}

const BOTS = [
	"dependabot[bot]",
	"github-actions",
	"renovate",
	"codecov",
	"mergify",
	"promptless-for-oss", // AI suggestion bot that opens & comments on docs PRs
	// AI review bot. Never someone to reply to or wait on. Its suggestions
	// get their own quiet note (see codeRabbitChip). The second spelling is
	// how people tag it.
	"coderabbitai[bot]",
	"coderabbitai",
]

const PENDING_LABEL = process.env.PENDING_LABEL || "pending-pr-merge"
const BACKPORT_LABEL = process.env.BACKPORT_LABEL || "needs-backport"
const NEEDS_REBASE_LABEL = process.env.NEEDS_REBASE_LABEL || "needs-rebase"
// Temporary Mautic privacy project (about 6 months, from 2026-11). These
// contributors review the Promptless docs PRs for code PRs they wrote, and
// can review each other's. Empty the list to turn it all off.
const PRIVACY_PROJECT_LOGINS = ["vukovicpredrag", "andersonjeccel"]

const CONTENT_APPROVED_LABEL =
	process.env.CONTENT_APPROVED_LABEL || "content-approved"
const BUMP_DEPENDENCY_LABEL =
	process.env.BUMP_DEPENDENCY_LABEL || "Bump dependency — dependabot"
// GitHub's actual login for dependency-bump PRs — distinct from the plain
// "dependabot" entry in BOTS (which filters comment/review participants, not
// PR authorship).
const DEPENDABOT_LOGIN = "dependabot[bot]"
const RELEASE_BRANCH_PATTERN = /^\d+\.\d+$/
// Mautic's unreleased line for a major version — work sits on "7.x" until
// "7.3" is cut off it, so a code PR here has no version of its own yet (see
// nextMinorForDevLine).
const DEV_LINE_BRANCH_PATTERN = /^(\d+)\.x$/
// Dev lines whose last minor version is out: only patch releases follow, and
// new features go to the next major. 7.3 is the LTS release, so there is no
// 7.4. Add the next line here when it gets its last minor.
const LAST_MINOR_FOR_DEV_LINE = { "7.x": "7.3" }
const FOLLOWUP_DAYS = 7
const ESCALATE_DAYS = 14
// Promptless marks a docs PR ready for review within seconds of its code PR
// merging (measured ~5s on a real PR) — this threshold exists only to absorb
// a short bot outage before flagging it as stuck. Based on a single
// measurement; may need tuning.
const STALE_DRAFT_HOURS = 6

const CACHE_PATH = "data/pr-cache.json"
const NO_CACHE = process.argv.includes("--fresh") || process.env.TRACKER_NO_CACHE === "1"

// maintainers.json's educationTeam array lists the team's GitHub logins who
// all count as "the operator" (team mode) - see loadConfiguredMaintainers()
// below. The authenticated user always counts too, even if not listed
// there.
const MAINTAINERS_CONFIG_PATH = "maintainers.json"

function loadConfiguredMaintainers() {
	if (!fs.existsSync(MAINTAINERS_CONFIG_PATH)) return []
	try {
		const raw = JSON.parse(fs.readFileSync(MAINTAINERS_CONFIG_PATH, "utf8"))
		if (!Array.isArray(raw.educationTeam)) return []
		return raw.educationTeam.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
	} catch (err) {
		console.error(`⚠ Could not parse ${MAINTAINERS_CONFIG_PATH}: ${err.message}`)
		return []
	}
}

const CONFIGURED_OPERATOR_LOGINS = loadConfiguredMaintainers()

// The same list with its original spelling, for text shown on the pages.
function loadTeamNames() {
	try {
		return JSON.parse(fs.readFileSync(MAINTAINERS_CONFIG_PATH, "utf8")).educationTeam || []
	} catch {
		return []
	}
}

// Who escalation is requested from — a mix of GitHub teams (e.g.
// "mautic/core-team") and individual logins, configured the same way as
// maintainers.json's educationTeam list, since the roster changes for the
// same reason: it's a team decision, not a code change. Requesting a formal
// review from any of these on the docs PR is what computeReviewRequests
// reads as "I've escalated" (see §2b of docs/data-model.md). A bare entry
// with no "/" is a login; "org/team-slug" is a team, matched on the slug
// only (org membership isn't re-checked — the event payload already scopes
// it to this repo's org).
function loadEscalationTargets() {
	const fallback = { teams: ["core-team"], logins: [] }
	if (!fs.existsSync(MAINTAINERS_CONFIG_PATH)) return fallback
	try {
		const raw = JSON.parse(fs.readFileSync(MAINTAINERS_CONFIG_PATH, "utf8"))
		if (!Array.isArray(raw.devTeam) || raw.devTeam.length === 0) {
			return fallback
		}
		const teams = []
		const logins = []
		for (const entry of raw.devTeam) {
			const s = String(entry).trim()
			if (!s) continue
			if (s.includes("/")) teams.push(s.split("/").pop().toLowerCase())
			else logins.push(s.toLowerCase())
		}
		return { teams, logins }
	} catch (err) {
		console.error(`⚠ Could not parse devTeam from ${MAINTAINERS_CONFIG_PATH}: ${err.message}`)
		return fallback
	}
}

const ESCALATION_TARGETS = loadEscalationTargets()

// ---------------------------------------------------------------------------
// GitHub API helpers
// ---------------------------------------------------------------------------

function makeRequest(url) {
	return new Promise((resolve, reject) => {
		const options = {
			headers: {
				Authorization: `token ${GITHUB_TOKEN}`,
				Accept: "application/vnd.github.v3+json",
				"User-Agent": "Mautic-Docs-Tracker",
			},
		}

		https
			.get(url, options, (res) => {
				let data = ""
				res.on("data", (chunk) => (data += chunk))
				res.on("end", () => {
					if (res.statusCode >= 400) {
						const err = new Error(`GitHub API error ${res.statusCode}: ${data}`)
						err.statusCode = res.statusCode
						reject(err)
					} else {
						resolve(JSON.parse(data))
					}
				})
			})
			.on("error", reject)
	})
}

// GitHub caps every list endpoint at 100 items per page regardless of what
// (if anything) the caller passes as per_page — silently, with no error and
// no indication in the response that more pages exist beyond the Link
// header. A PR that crosses that boundary would have its *oldest* items
// returned (comments/reviews) or an arbitrary subset (branches), so without
// this, activity past page 1 just vanishes from every derivation that reads
// it. Loops until a short page confirms there's nothing left.
async function fetchAllPages(baseUrl) {
	const results = []
	let page = 1
	for (;;) {
		const sep = baseUrl.includes("?") ? "&" : "?"
		const batch = await makeRequest(`${baseUrl}${sep}per_page=100&page=${page}`)
		results.push(...batch)
		if (batch.length < 100) break
		page++
	}
	return results
}

async function getAuthenticatedUser() {
	try {
		const user = await makeRequest("https://api.github.com/user")
		return user.login
	} catch (e) {
		console.error("Could not get authenticated user:", e.message)
		return null
	}
}

async function getOpenPRs(repo) {
	try {
		return await fetchAllPages(`https://api.github.com/repos/${repo}/pulls?state=open`)
	} catch (e) {
		console.error(`Error fetching PRs from ${repo}:`, e.message)
		return []
	}
}

function isHuman(login) {
	return !BOTS.includes(login)
}

// Both fetchers return the *raw* list (bots included). Callers filter with
// isHuman() for the participant logic; the community-thread detector needs the
// unfiltered list so it can spot the promptless bot pinging a human reviewer.
//
// They return `null` (not []) on failure so the caller can tell "genuinely
// no reviews/comments" apart from "the fetch broke" — a transient error must
// never be mistaken for an empty result and cached as one.
async function fetchPRReviews(repo, number) {
	try {
		return await fetchAllPages(
			`https://api.github.com/repos/${repo}/pulls/${number}/reviews`,
		)
	} catch (e) {
		console.error(`Error fetching reviews for ${repo}#${number}:`, e.message)
		return null
	}
}

async function fetchIssueComments(repo, number) {
	try {
		return await fetchAllPages(
			`https://api.github.com/repos/${repo}/issues/${number}/comments`,
		)
	} catch (e) {
		console.error(`Error fetching comments for ${repo}#${number}:`, e.message)
		return null
	}
}

// Inline review comments: the ones on a line of the changed files. The
// issue comments endpoint doesn't return them, and a review only carries its
// own summary text, often empty. Used by the privacy project page to see who
// replied in which review thread.
async function fetchReviewComments(repo, number) {
	try {
		return await fetchAllPages(
			`https://api.github.com/repos/${repo}/pulls/${number}/comments`,
		)
	} catch (e) {
		console.error(`Error fetching review comments for ${repo}#${number}:`, e.message)
		return null
	}
}

// Live PR objects only show *currently pending* review requests — GitHub
// clears requested_reviewers/requested_teams the moment the request is
// fulfilled or removed. To detect a review request that already happened
// (even if it's since been fulfilled), we need the issue's event history
// instead. This returns every event, unfiltered; callers keep only
// event === "review_requested" before caching.
async function fetchIssueEvents(repo, number) {
	try {
		return await fetchAllPages(
			`https://api.github.com/repos/${repo}/issues/${number}/events`,
		)
	} catch (e) {
		console.error(`Error fetching events for ${repo}#${number}:`, e.message)
		return null
	}
}

// quietNotFound is for callers that only *guess* that a number is a PR — a
// "#123" picked out of a PR body while looking for a backport parent. That
// number is often an issue, and GitHub's pulls endpoint answers 404 for an
// issue. That's an expected "no", not a failure, so it isn't logged. Any other
// error (a 503, a rate limit) is still logged, and a real code PR lookup
// still logs a 404 too, since there it means a broken link.
async function fetchCodePR(repo, number, { quietNotFound = false } = {}) {
	try {
		const pr = await makeRequest(
			`https://api.github.com/repos/${repo}/pulls/${number}`,
		)
		return {
			merged: pr.merged,
			mergedAt: pr.merged_at ? new Date(pr.merged_at) : null,
			state: pr.state,
			author: pr.user.login,
			updatedAt: pr.updated_at,
			milestoneTitle: pr.milestone ? pr.milestone.title : null,
			baseBranch: pr.base.ref,
			labels: (pr.labels || []).map((l) => l.name),
			body: pr.body || "",
		}
	} catch (e) {
		if (!(quietNotFound && e.statusCode === 404)) {
			console.error(`Error fetching code PR ${repo}#${number}:`, e.message)
		}
		return {
			notFound: e.statusCode === 404,
			merged: false,
			mergedAt: null,
			state: "open",
			author: null,
			updatedAt: null,
			milestoneTitle: null,
			baseBranch: null,
			labels: [],
			body: "",
		}
	}
}

// ---------------------------------------------------------------------------
// Cache — committed to the repo (not gitignored) so a scheduled CI run
// starts warm. Keyed by docs-PR identity; each entry's own docs/code
// `updated_at` is the invalidation signature — if neither has moved since
// last run, the (expensive) reviews/comments calls are skipped and the
// cached raw data is reused. Categorization always recomputes fresh from
// whatever data is in hand, cached or not, so a cache bug can produce stale
// *input* but never a stale *category*.
function loadCache() {
	if (NO_CACHE) return {}
	try {
		return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"))
	} catch {
		return {}
	}
}

function saveCache(cache) {
	fs.mkdirSync("data", { recursive: true })
	fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2) + "\n")
}

function cacheKey(repo, number) {
	return `${repo}#${number}`
}

// Keep only the fields the derivations actually read. Comments need the
// author, timestamp, and body (for @-mention scanning); reviews need the
// author, state, and timestamp (review bodies are never scanned).
function slimComment(c) {
	return { user: { login: c.user.login }, created_at: c.created_at, body: c.body }
}

// An inline review comment also needs its thread. GitHub points every reply
// at the thread's first comment through in_reply_to_id, so the thread id is
// that value, or the comment's own id when it starts the thread.
function slimReviewComment(c) {
	return {
		user: { login: c.user.login },
		created_at: c.created_at,
		body: c.body,
		thread: c.in_reply_to_id ?? c.id,
	}
}

function slimReview(r) {
	return {
		user: { login: r.user.login },
		state: r.state,
		submitted_at: r.submitted_at,
		body: r.body,
		// Read by the privacy project page to tell if the PR changed after
		// an approval. Older cache entries lack it; a push refetches anyway.
		commit_id: r.commit_id ?? null,
	}
}

// The events endpoint returns every issue event (labeled, milestoned,
// assigned, ...) — only review_requested is ever read downstream, so filter
// down to that before slimming/caching.
function slimReviewRequests(events) {
	return events
		.filter((e) => e.event === "review_requested")
		.map((e) => ({
			actor: { login: e.actor.login },
			created_at: e.created_at,
			requested_reviewer: e.requested_reviewer ? { login: e.requested_reviewer.login } : null,
			requested_team: e.requested_team ? { slug: e.requested_team.slug } : null,
		}))
}

// The events endpoint also carries a "ready_for_review" event when a draft
// PR (Promptless's docs PRs start as drafts, marked ready once the linked
// code PR merges) transitions to ready — used to measure "how long has this
// been reviewable" rather than "how long has it existed" (see readyDate in
// main()). A PR can in principle be marked ready more than once, so the most
// recent one is what matters.
//
// It can also be put *back* into draft afterwards. When that's the latest
// transition the PR isn't reviewable at all, so there's no "ready since"
// date to report — returning the old one would print "ready N days ago"
// beside a Draft pill. Fall back to null (readyDate then uses the code-merge
// or creation date) rather than reporting a date that's no longer true.
function extractReadyForReviewDate(events) {
	const latestOf = (name) => {
		const dates = events.filter((e) => e.event === name).map((e) => e.created_at)
		if (dates.length === 0) return null
		return dates.reduce((latest, d) => (new Date(d) > new Date(latest) ? d : latest))
	}
	const ready = latestOf("ready_for_review")
	if (ready === null) return null
	const backToDraft = latestOf("convert_to_draft")
	if (backToDraft !== null && new Date(backToDraft) > new Date(ready)) return null
	return ready
}

function cacheHit(entry, docsUpdatedAt, codeUpdatedAt) {
	if (!entry) return false
	// Entries saved before slimReview kept commit_id can't tell if a PR
	// changed after an approval, so they're fetched again once.
	if ((entry.rawDocsReviews || []).some((r) => !("commit_id" in r))) return false
	return entry.docsUpdatedAt === docsUpdatedAt && entry.codeUpdatedAt === codeUpdatedAt
}

// Version-pattern branches per repo, fetched once and cached. Both docs repos
// and the code repo are queried through here, so a repo's branch list costs at
// most one request per run no matter how many PRs reference it.
const branchCache = new Map()

function compareVersions(a, b) {
	const pa = a.split(".").map(Number)
	const pb = b.split(".").map(Number)
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const da = pa[i] || 0
		const db = pb[i] || 0
		if (da !== db) return da - db
	}
	return 0
}

// Every "X.Y" branch in a repo. A fetch failure caches an empty list rather
// than retrying per PR — callers treat "no branches known" as "say nothing",
// so a transient API error degrades into silence instead of a wrong verdict.
async function getReleaseBranches(repo) {
	if (branchCache.has(repo)) return branchCache.get(repo)
	let versioned = []
	try {
		const branches = await fetchAllPages(`https://api.github.com/repos/${repo}/branches`)
		versioned = branches
			.map((b) => b.name)
			.filter((name) => RELEASE_BRANCH_PATTERN.test(name))
	} catch (e) {
		console.error(`Error fetching branches for ${repo}:`, e.message)
	}
	branchCache.set(repo, versioned)
	return versioned
}

async function getLatestReleaseBranch(repo) {
	const versioned = await getReleaseBranches(repo)
	if (versioned.length === 0) return null
	return versioned.reduce((max, name) => (compareVersions(name, max) > 0 ? name : max))
}

function targetsOlderBranch(baseBranch, latestReleaseBranch) {
	if (!latestReleaseBranch) return false
	if (!RELEASE_BRANCH_PATTERN.test(baseBranch)) return false
	return compareVersions(baseBranch, latestReleaseBranch) < 0
}

// Pulls the "X.Y" out of a milestone title like "Mautic 7.2".
function milestoneVersion(title) {
	if (!title) return null
	const m = title.match(/\d+\.\d+/)
	return m ? m[0] : null
}

// A code PR on a dev-line branch ("7.x") has no released version of its own —
// it lands in whatever comes after the newest version already cut from that
// line. So with 7.0/7.1/7.2 branched off, "7.x" is the future 7.3, and the
// docs should target 7.3 too. A line with nothing cut from it yet ("8.x" while
// no 8.Y exists) is heading for its own X.0.
//
// releaseBranches is the *code* repo's branch list — the code repo decides
// where a change actually lives, so it's the only reliable input here. An
// empty list (fetch failed, see getReleaseBranches) yields X.0, which is
// correct for a genuinely fresh major line and harmless otherwise: the caller
// only reports a mismatch, and a wrong guess here would be visible as an
// obviously-off version rather than a silent bad retarget.
function nextMinorForDevLine(devLineBranch, releaseBranches) {
	const m = devLineBranch.match(DEV_LINE_BRANCH_PATTERN)
	if (!m) return null
	const major = m[1]
	const sameLine = releaseBranches.filter((b) => b.startsWith(`${major}.`))
	if (sameLine.length === 0) return `${major}.0`
	const highest = sameLine.reduce((max, b) => (compareVersions(b, max) > 0 ? b : max))
	return `${major}.${Number(highest.split(".")[1]) + 1}`
}

// Where a code PR on a dev line ("7.x") with no milestone will ship. Normally
// that is the next minor. Once the line has had its last minor: merged work
// and bug fixes ship in a patch of it, and anything else still open has to be
// rebased onto the next major.
function branchForDevLine(devLineBranch, releaseBranches, { merged, labels }) {
	const last = LAST_MINOR_FOR_DEV_LINE[devLineBranch]
	if (!last) return nextMinorForDevLine(devLineBranch, releaseBranches)
	if (merged || labels.some((l) => l.toLowerCase() === "bug")) return last
	return `${Number(last.split(".")[0]) + 1}.0`
}

// A PR targeting an older branch than its own milestone isn't a genuine
// backport — it's aimed at the wrong branch entirely (the milestone says
// where it should land, and it doesn't match). That's what the needs-rebase
// label is for, so it should win over the backport suggestion, not sit
// alongside a suggestion that contradicts it.
function backportContradictsMilestone(baseBranch, milestoneTitle) {
	const mv = milestoneVersion(milestoneTitle)
	return mv !== null && mv !== baseBranch
}

// Promptless opens one sibling PR per release branch by design, each titled
// with the branch it targets (e.g. "... (7.0)" against base branch "7.0").
// That per-branch PR *is* the backport — there's no separate porting step
// left to do, so asking for needs-backport on top of it would be redundant.
function isPurposeBuiltForBranch(title, baseBranch, authorLogin) {
	return authorLogin === PROMPTLESS && milestoneVersion(title) === baseBranch
}

// A maintainer hand-porting a dependency bump cherry-picks it onto the older
// branch and names the PR after the original bump's title with a
// "— branch X.Y" suffix, e.g. "chore(deps): bump rstcheck from 6.2.5 to
// 6.3.0 in /docs — branch 7.0" against base branch "7.0". Same situation as
// isPurposeBuiltForBranch above (the PR itself *is* the backport, so
// milestone/needs-backport triage would be redundant) — just for a human
// doing it by hand instead of Promptless doing it per-branch automatically.
// The suffix names whatever branch the PR actually targets, which isn't
// always a release-version pattern — a dev-line branch like "5.x" is a
// legitimate target too — so the captured name is compared as-is against
// baseBranch rather than restricted to \d+\.\d+.
const DEPENDENCY_BACKPORT_TITLE_PATTERN = /bump.*[-—]\s*branch\s+([\w.]+)\s*$/i
function isDependencyBumpBackportTitle(title, baseBranch) {
	const m = title.match(DEPENDENCY_BACKPORT_TITLE_PATTERN)
	return m !== null && m[1] === baseBranch
}

// Fallback for a hand-made bump backport whose title doesn't follow the
// "— branch X.Y" convention above — it may still name its parent PR in the
// body (Promptless's own convention: "following https://github.com/<repo>/
// pull/<N>"), or use backport language like "cherry-pick #<N>" /
// "following #<N>". Only the first same-repo reference is read, matching
// extractAppPR's "first mention wins" precedent.
function extractReferencedPRNumber(sourceRepo, text) {
	if (!text) return null
	const repoEscaped = escapeRegExp(sourceRepo)
	let m = text.match(new RegExp(`github\\.com/${repoEscaped}/pull/(\\d+)`, "i"))
	if (m) return Number(m[1])
	m = text.match(/cherry-pick(?:ed|s|ing)?\s*(?:of\s*)?#(\d+)/i)
	if (m) return Number(m[1])
	m = text.match(/\bfollowing\s+#(\d+)/i)
	if (m) return Number(m[1])
	return null
}

// Whether or not the title already follows the "— branch X.Y" convention
// (isDependencyBumpBackportTitle), the body may still name the bump PR this
// one was copied from (Promptless's own convention: "following
// https://github.com/<repo>/pull/<N>"). Confirming (one extra fetch) that
// the named PR was really authored by dependabot both catches titles that
// don't follow the convention and records that PR as this one's original —
// which the title-only match never gives us — once confirmed. The parent is
// very likely merged and closed by the time a backport exists, so it won't
// be sitting in this run's already-fetched open-PR data — hence the fetch
// instead of an in-memory lookup.
async function resolveManualDependencyBackport({ repo, number, title, body, baseBranch }) {
	let isManualDependencyBackport = isDependencyBumpBackportTitle(title, baseBranch)
	let parent = null
	const referencedNumber = extractReferencedPRNumber(repo, `${title}\n${body || ""}`)
	if (referencedNumber && referencedNumber !== number) {
		const referencedPR = await fetchCodePR(repo, referencedNumber, { quietNotFound: true })
		if (referencedPR.author === DEPENDABOT_LOGIN) {
			isManualDependencyBackport = true
			parent = {
				number: referencedNumber,
				repo,
				branch: referencedPR.baseBranch,
				merged: referencedPR.merged,
				mergedAt: referencedPR.mergedAt,
				body: referencedPR.body,
			}
		}
	}
	return { isManualDependencyBackport, parent }
}

// ---------------------------------------------------------------------------
// Deliberate docs backports
//
// A maintainer can ask Promptless to cherry-pick an already-reviewed docs PR
// onto a second maintained branch (e.g. the reviewed 7.3 PR copied onto 8.0).
// The copy targets a branch the *code* PR never named, so without the
// detection below the tracker reads it as a mis-targeted PR and asks for a
// retarget plus the needs-rebase label — the opposite of what the maintainer
// just asked for. There's no backport label in these repos and no fixed title
// wording, so three independent signals are accepted, weakest last:
//
//   1. the body/title names the parent PR in backport language
//      ("Backport of ... (#913)", "backported from #913", "cherry-pick #913")
//   2. the title carries a branch marker — "(8.0 backport)", "(8.0)" at the
//      end, or "docs: [8.0] …" at the start — naming the branch the PR
//      actually targets
//   3. nothing at all: the title is identical to the parent's, bar any such
//      suffix
//
// Every signal is only a way to *find* a candidate parent. What makes it a
// backport is the verification in findBackportParent: the parent has to be a
// real PR in the same docs repo, sitting on the branch the code PR says the
// change belongs on. So a PR that is genuinely on the wrong branch can't
// silence the warning just by mentioning a number.
// ---------------------------------------------------------------------------

// "… (8.0 backport)", "… (backport 8.0)", "… (8.0)", "… [8.0]", "… (8.0
// port)" — the trailing marker maintainers and Promptless use to tell two
// otherwise identical PRs apart. A second alternative covers the unbracketed
// form hand-made dependency-bump copies use instead ("… — branch 8.0", "…
// - branch 8.0"). Captures the branch name so the caller can check it
// against the branch the PR really targets; a suffix naming some other
// branch is not evidence about this PR.
const BACKPORT_TITLE_SUFFIX_PATTERN =
	/[\s—-]*[([](?:backport\s+)?([\w.]+)(?:\s+(?:backport|port))?[)\]]\s*$|[\s—-]+branch\s+([\w.]+)\s*$/i

// Promptless also puts the same marker at the *start* of the title, right
// after the commit-style "docs:" prefix — "docs: [8.0] Document …" next to a
// plain "docs: Document …" on 7.3. Only square brackets holding a version-like
// branch name ("8.0", "5.x") count here, so a leading "[WIP]" or "[Feature]"
// is never read as a branch. Group 1 keeps the "docs: " part, so removing the
// marker leaves the rest of the title exactly as the parent's.
const BACKPORT_TITLE_PREFIX_PATTERN = /^((?:[\w-]+(?:\([^)]*\))?!?:\s*)?)\[(\d+\.\w+)\]\s*/i

// The branch named by the title marker, at the end of the title or at the
// start. The end wins when a title has both.
function backportTitleSuffixBranch(title) {
	const m = (title || "").match(BACKPORT_TITLE_SUFFIX_PATTERN)
	if (m) return m[1] ?? m[2]
	const p = (title || "").match(BACKPORT_TITLE_PREFIX_PATTERN)
	return p ? p[2] : null
}

// The title with that marker removed, so the copy and its parent compare
// equal. Whitespace and case are normalized too — a hand-retyped title often
// differs by no more than that.
function normalizeTitleForBackportMatch(title) {
	return (title || "")
		.replace(BACKPORT_TITLE_SUFFIX_PATTERN, "")
		.replace(BACKPORT_TITLE_PREFIX_PATTERN, "$1")
		.trim()
		.replace(/\s+/g, " ")
		.toLowerCase()
}

// Backport language pointing at a same-repo PR number. Deliberately looser
// than extractReferencedPRNumber: Promptless writes whole sentences between
// the word and the number ("Backport of the reviewed unsubscribe/resubscribe
// documentation (#913) onto the 8.0 branch"), so a bounded run of non-"#"
// characters is allowed in between. Stops at the first "#" so the number
// captured is always the first one after the backport word.
// Bare "#123" is GitHub's same-repo shorthand, so it's read as-is. But a
// PR body can also mention a *different* repo's PR right next to backport
// wording (e.g. "cherry-picks the documentation for mautic/mautic#16849"),
// where the "#16849" is the code repo's number, not this docs repo's. The
// lookbehind rejects any "#" glued directly onto a word or a "/" — the shape
// a repo-qualified reference always has — so only a genuinely bare "#123"
// matches here. Cross-repo mentions are still readable, just via the URL
// pattern below, which checks the repo explicitly instead of guessing from
// punctuation.
//
// The 150-character allowance is there because Promptless writes whole
// sentences between the word and the number, but that same room lets an
// unrelated "#123" mentioned later in a *different* sentence get swept in
// too — e.g. "...then cherry-pick to 7.1/7.0/6.0/5.x. Resolves docs issue
// #391" has nothing to do with #391, it's just two topics in one paragraph.
// So the run stops the moment it would cross a real sentence break — a "."
// followed by whitespace and a capital letter — while still allowing the
// decimal points inside version numbers like "7.1" (never followed by a
// capital letter) to pass through untouched.
const SENTENCE_BREAK = String.raw`\.\s+[A-Z]`
// Promptless doesn't always write "backport" as one word — a same-fix PR
// opened for both an older and a newer branch at once gets called a
// "back/forward port" (or "back and forward port"), splitting "back" and
// "port" apart with "forward" in between. Matched as its own branch of the
// alternation, alongside plain "backport" and "forward port" alone, so the
// explicit "(PR #123)" sitting right next to any of these phrasings is still
// found. "port" on its own ("Ports the Roles overview documentation from PR
// #815") is a fourth branch, but only included when includePortAlone is
// true — a bare "port" is common enough in unrelated prose (dependency
// changelog text, say) that it's only trusted where the caller has other
// reason to believe this is deliberate backport wording (see
// extractBackportParentNumber and findBackportParent's allowPortAloneWord).
// The `{0,150}?` gap is lazy, not greedy, so the match stops at the *first*
// "#" it can reach rather than the last one within reach — Promptless bodies
// often mention several PR numbers after the backport word (the code PR,
// then a merge PR bringing it into a dev line), and the first is always the
// real parent.
function backportReferenceWordPattern(includePortAlone) {
	const portAlone = includePortAlone ? "|port(?:ed|s|ing)?" : ""
	return new RegExp(
		String.raw`\b(?:back(?:[\s/-]+(?:and[\s/-]+)?forward)?[\s/-]?port(?:ed|s|ing)?|forward[\s/-]?port(?:ed|s|ing)?|cherry[-\s]?pick(?:ed|s|ing)?${portAlone})\b(?:(?!${SENTENCE_BREAK}|\n).){0,150}?(?<![\w/])#(\d+)`,
		"i",
	)
}

// Same backport wording, but pointing at a full GitHub URL instead of a bare
// "#123" — only matched when the URL's repo is the given repo, so a link to
// the *code* PR right next to the same wording (as in the #16849 example
// above) is never mistaken for the docs backport's parent. Same sentence-break
// guard as above, for the same reason. Called with both this docs PR's own
// repo and its sister docs repo (see extractBackportParentNumber) so a
// backport copied across from the other docs repo is found too.
function backportReferenceUrlPattern(repo) {
	const repoEscaped = escapeRegExp(repo)
	return new RegExp(
		String.raw`\b(?:backport(?:ed|s|ing)?|cherry[-\s]?pick(?:ed|s|ing)?)\b(?:(?!${SENTENCE_BREAK}|\n).){0,150}?github\.com/${repoEscaped}/pull/(\d+)`,
		"i",
	)
}

// The other repo this project watches (see REPOS.docs) — a backport can be
// copied across from it, not just within sourceRepo.
function sisterDocsRepo(repo) {
	return REPOS.docs.find((r) => r !== repo) ?? null
}

// Returns { number, repo } for the parent this text names, or null. repo is
// sourceRepo unless the reference is a full URL into the sister docs repo,
// in which case it's that repo instead — the two docs repos are watched
// side by side, and a backport can be copied from either into the other.
function extractBackportParentNumber(text, sourceRepo, includePortAlone = true) {
	if (!text) return null
	let m = text.match(backportReferenceWordPattern(includePortAlone))
	if (m) return { number: Number(m[1]), repo: sourceRepo }
	m = text.match(backportReferenceUrlPattern(sourceRepo))
	if (m) return { number: Number(m[1]), repo: sourceRepo }
	const sister = sisterDocsRepo(sourceRepo)
	if (sister) {
		m = text.match(backportReferenceUrlPattern(sister))
		if (m) return { number: Number(m[1]), repo: sister }
	}
	return null
}

// Promptless opens a copy with one sentence that says it all: "Brings the Focus
// Item tracking-consent docs from #1135 (7.3) to the `8.0` branch" or
// "Cherry-picks the Focus Item cookie docs from #1165 (7.3) to the 8.0
// branch". No fixed verb, so it is read by its shape instead: "from #N (A) to
// [the] B branch". Only trusted when B is the branch this PR really targets
// and A is a different one, so a sentence about some other branch pair never
// names a parent for this PR. Returns { number, repo } or null.
function extractCopyStatementParent(text, baseBranch, sourceRepo) {
	if (!text || !baseBranch) return null
	const m = text.match(
		/\bfrom\s+(?:PR\s*)?(?<![\w/])#(\d+)\s*\(\s*`?([\w.]+)`?\s*\)\s+to\s+(?:the\s+)?`?([\w.]+)`?\s+branch\b/i,
	)
	if (!m || m[3] !== baseBranch || m[2] === baseBranch) return null
	return { number: Number(m[1]), repo: sourceRepo }
}

// A bare "#NNN" not glued to a repo qualifier — GitHub's shorthand for a
// same-repo issue/PR, with no backport-ish word required next to it. Used
// only where a title's own "— branch X" suffix already establishes this PR
// as a deliberate copy for branch X (see findBackportParent's own-branch
// suffix check), so the first PR number the body mentions can be trusted
// even when the wording around it isn't one of the recognized backport
// words (e.g. "based on #481").
function extractFirstBareReference(text) {
	if (!text) return null
	const m = text.match(/(?<![\w/])#(\d+)/)
	return m ? Number(m[1]) : null
}

// The same-repo PR a description says it follows up ("Follow-up to #1076").
// Only the bare "#123" form counts, so a code repo's PR is never picked up.
function extractFollowUpNumber(text) {
	const m = (text || "").match(/\bfollow[-\s]?up\s+(?:to|of|for)\s+#(\d+)/i)
	return m ? Number(m[1]) : null
}

// Signal 3's lookup: PRs in the same repo whose title matches this one's.
// The parent is usually merged and closed by the time a backport exists, so
// it isn't in this run's open-PR data — hence the search call. GitHub's
// search is word-based rather than exact, so it only narrows the field; the
// caller still compares normalized titles itself. Failures return [] so a
// search outage can only cost a detection, never invent one.
async function searchPRsByTitle(repo, title) {
	const words = title.replace(/["\\]/g, " ").trim()
	if (words.length < 12) return []
	const q = `repo:${repo} type:pr in:title "${words}"`
	try {
		const res = await makeRequest(
			`https://api.github.com/search/issues?q=${encodeURIComponent(q)}&per_page=20`,
		)
		return res.items || []
	} catch (e) {
		console.error(`Error searching ${repo} for backport parent:`, e.message)
		return []
	}
}

// The most recently updated PRs in a repo, open and closed, fetched once per
// run and shared by every lookup after that. Used to match a backport to a
// same-titled parent without one search call per PR — GitHub's search allows
// only ~30 a minute, and a run can have dozens of PRs with no code PR. Five
// pages (500 PRs) is well past where a live backport's parent would sit. A
// failure returns [] so an outage can only cost a detection, never invent one.
const recentPRsByRepo = new Map()
function fetchRecentPRs(repo) {
	if (!recentPRsByRepo.has(repo)) {
		recentPRsByRepo.set(
			repo,
			(async () => {
				const results = []
				try {
					for (let page = 1; page <= 5; page++) {
						const batch = await makeRequest(
							`https://api.github.com/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
						)
						results.push(...batch)
						if (batch.length < 100) break
					}
				} catch (e) {
					console.error(`Error listing recent PRs for ${repo}:`, e.message)
				}
				return results
			})(),
		)
	}
	return recentPRsByRepo.get(repo)
}

// Finds the PR this one was cherry-picked from, or null. Candidates come from
// the three signals above; each is confirmed against the real PR before it
// counts, so the caller can treat a non-null result as "this branch is
// deliberate" without further checks.
//
// expectedBranch is where the code PR says the change belongs — the branch
// the *parent* should be sitting on. Requiring that (rather than just "some
// other branch") is what keeps a genuinely mis-targeted PR from suppressing
// its own warning.
//
// A backport body often doesn't link the code PR at all, so there may be no
// expectedBranch (null). Nothing to check the parent's branch against then,
// so the parent is confirmed by what can be checked: it has to be a real PR in
// the same repo on a different branch than this one. It is found either by an
// explicit reference in the title/body (any wording — "backport",
// "cherry-pick", a link), or by an identical title once any branch suffix is
// ignored. A same-titled match is only taken from a PR opened *before* this
// one, so the original is never mistaken for a copy of its own copy, and the
// caller turns it off for dependency bumps, whose titles repeat across
// branches without being backports. If several PRs match, the earliest wins.
async function findBackportParent({
	repo,
	number,
	title,
	body,
	baseBranch,
	expectedBranch,
	createdAt,
	allowTitleMatch = true,
	allowPortAloneWord = true,
}) {
	if (expectedBranch && baseBranch === expectedBranch) return null

	// candidate is either a bare number (same repo as this PR) or a
	// { number, repo } pair (see extractBackportParentNumber) for a parent
	// copied in from the sister docs repo.
	const confirm = async (candidate) => {
		if (!candidate) return null
		const [candidateRepo, candidateNumber] =
			typeof candidate === "object" ? [candidate.repo, candidate.number] : [repo, candidate]
		if (!candidateNumber || (candidateRepo === repo && candidateNumber === number)) return null
		const parent = await fetchCodePR(candidateRepo, candidateNumber, { quietNotFound: true })
		if (expectedBranch) {
			if (parent.baseBranch !== expectedBranch) return null
		} else if (!parent.baseBranch || (candidateRepo === repo && parent.baseBranch === baseBranch)) {
			// fetchCodePR reports a null branch when the lookup failed. Same
			// repo *and* same branch would just be this PR's own branch
			// reflected back — meaningless as evidence. A sister-repo parent
			// can't be that, so its branch is free to equal this PR's own.
			return null
		}
		// merged/mergedAt come along for free from the same fetch — no extra
		// call — and let the caller tell "parent is done" from "parent is
		// still being reviewed" without re-fetching it later. The body comes
		// along too, so a backport that doesn't link the code PR can borrow
		// the parent's link.
		return {
			number: candidateNumber,
			repo: candidateRepo,
			branch: parent.baseBranch,
			merged: parent.merged,
			mergedAt: parent.mergedAt,
			body: parent.body,
		}
	}

	// Signal 1 — an explicit reference wins outright: it names the parent, so
	// there's nothing to guess at.
	const referenced =
		extractCopyStatementParent(body, baseBranch, repo) ??
		extractBackportParentNumber(`${title}\n${body || ""}`, repo, allowPortAloneWord)
	const byReference = await confirm(referenced)
	if (byReference) return byReference

	// Signal 1b — a title ending in "— branch X" where X is this PR's own
	// branch (see backportTitleSuffixBranch) already says this copy was made
	// on purpose for this branch, which is enough to trust the first
	// same-repo PR number the body mentions even without recognized backport
	// wording next to it (e.g. "based on #481"). Skipped along with the rest
	// of the title-based signals for dependency bumps (see allowTitleMatch),
	// whose titles repeat across branches by convention rather than because
	// they were hand-copied.
	if (allowTitleMatch && backportTitleSuffixBranch(title) === baseBranch) {
		const byBareReference = await confirm(extractFirstBareReference(body))
		if (byBareReference) return byBareReference
	}

	const normalized = normalizeTitleForBackportMatch(title)
	if (!normalized) return null

	if (!expectedBranch) {
		// No code PR to check the branch against, and the recent-PR list (see
		// fetchRecentPRs) stands in for a search. Too-short titles are skipped
		// as too generic to mean anything.
		if (!allowTitleMatch || normalized.length < 12 || !createdAt) return null
		const mine = new Date(createdAt).getTime()
		const candidates = (await fetchRecentPRs(repo))
			.filter(
				(item) =>
					item.number !== number &&
					item.base.ref !== baseBranch &&
					new Date(item.created_at).getTime() < mine &&
					normalizeTitleForBackportMatch(item.title) === normalized,
			)
			.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
		for (const item of candidates) {
			const confirmed = await confirm(item.number)
			if (confirmed) return confirmed
		}
		return null
	}

	// Signals 2 and 3 share one lookup. A title suffix naming this PR's own
	// branch says "this copy is intentional" but not what it was copied from,
	// and an unmarked copy says neither — both are answered by finding a
	// same-titled PR on the expected branch. Without a suffix the title has to
	// match exactly, which is the whole of signal 3's evidence.
	const suffixBranch = backportTitleSuffixBranch(title)
	const marked = suffixBranch !== null && suffixBranch === baseBranch
	const matches = await searchPRsByTitle(repo, marked ? normalized : title)
	for (const item of matches) {
		if (item.number === number) continue
		if (normalizeTitleForBackportMatch(item.title) !== normalized) continue
		const confirmed = await confirm(item.number)
		if (confirmed) return confirmed
	}
	return null
}

// Every "mautic/<repo>#N" or full-link PR mention outside the docs repo, in
// document order. See tryExtractAppPR for the two spellings.
const EXPLICIT_REPO_PR_PATTERN =
	/https?:\/\/github\.com\/mautic\/([a-z0-9-]+)\/pull\/(\d+)|mautic\/([a-z0-9-]+)`?\s*(?:PR\s*)?#(\d+)/gi

function explicitCodePRMentions(text, sourceRepo) {
	const found = []
	for (const match of text.matchAll(EXPLICIT_REPO_PR_PATTERN)) {
		const repo = `mautic/${match[1] ?? match[3]}`
		const number = match[2] ?? match[4]
		if (repo !== sourceRepo) found.push({ repo, number })
	}
	return found
}

function tryExtractAppPR(text, sourceRepo) {
	// A docs PR's own repo is never the linked *code* PR's repo — a
	// "mautic/user-documentation#N" mention inside a user-documentation PR
	// body is a same-repo issue/PR reference (e.g. Promptless's "Trigger
	// Events" links back to the tracked issue), not the app change. Skip
	// same-repo matches and keep scanning rather than returning the first
	// one, so a genuine code PR mentioned later in the body still gets
	// found.
	//
	// Two spellings carry a repo + number, and both are scanned in one pass so
	// document order still decides which wins (see extractAppPR's note on
	// "first PR number mentioned" being this project's real convention):
	//
	//   mautic/<repo>#123                          shorthand
	//   https://github.com/mautic/<repo>/pull/123  full link
	//
	// The shorthand may also be wrapped in inline code, as Promptless does in
	// prose: "`mautic/mautic` PR #17444". The optional backtick after the repo
	// name lets that spelling match too.
	//
	// The link form is what Promptless writes under "Trigger Events" when it
	// renders the reference as a markdown link — the visible text is then
	// "mautic/mautic: <title>" with the number only inside the URL, which the
	// shorthand pattern alone cannot see.
	const [first] = explicitCodePRMentions(text, sourceRepo)
	if (first) return first

	let match = text.match(/mautic\s+PR\s*#(\d+)/i)
	if (match) return { repo: "mautic/mautic", number: match[1] }

	// Only a bare "[PR #123]" counts. When a link target follows, the URL says
	// which repo it is: a code repo link was already picked up above, and a
	// docs repo link (developer-documentation PR 574 cites a review comment on
	// docs PR 565) must not turn into a mautic/mautic number.
	match = text.match(/\[PR\s*#(\d+)\](?!\()/i)
	if (match) return { repo: "mautic/mautic", number: match[1] }

	return null
}

// A paragraph whose opening clause says the things it goes on to list are
// *not* part of this PR:
//
//   Not changed (listed for human review): the Campaign 'Reactivation'
//   setting labels (renamed in 7.2 by mautic/mautic#17678, not yet in 8.x) …
//
//   Checked against 8.x with no change needed: `event_listeners.rst`
//   (outside the topics covered by #765 and #686) …
//
// The PR numbers in there are citations for a reviewer — "here is the code
// change that proves this label was renamed" — not the code PR this docs PR
// accompanies. Dropped before the body scan so first-mention-wins never
// picks one up.
//
// Three things keep this narrow. The marker has to open the paragraph, so a
// passing "not yet merged into 8.x" in ordinary prose doesn't discard the
// paragraph around it. A colon has to close the opening clause, which is
// what makes it a "here is the list" sentence. And the clause itself stays
// short, so a long sentence that merely starts with one of these words
// doesn't match.
const NOT_DOCUMENTED_HERE_PARAGRAPH =
	/^(?:\*\*)?(?:not\s+(?:changed|updated|documented)|unchanged|checked\b[^:\n]{0,120}?no\s+change\s+needed)\b[^:\n]{0,120}:/i

function stripNotDocumentedHereParagraphs(description) {
	return description
		.split(/\n\s*\n/)
		.filter((para) => !NOT_DOCUMENTED_HERE_PARAGRAPH.test(para.trim()))
		.join("\n\n")
}

// Extract app PR info from description (supports any mautic/* repo).
//
// 1. When a Promptless body's "**Trigger Events**" list names code PRs (PRs
//    outside the docs repo), only those PRs can be picked. Promptless
//    confirmed that the PR there is the change its docs describe; other PRs
//    in the prose are background. User-documentation PR 1146 shows why prose
//    order alone can't be trusted: its description first cites the 2024 PR
//    that removed a button (milestone 5.2), as history, and only then the
//    open 7.x PR it documents. First-mention-wins linked the 5.2 PR and the
//    row claimed a wrong branch on a correctly targeted docs PR.
//
//    When the list names several code PRs, the one mentioned first in the
//    prose wins, falling back to list order. Promptless lists every PR that
//    triggered it, including a closed one a later PR replaced; its prose
//    names the live one (docs PR 1006: triggers 17574, closed, then 17573,
//    merged; the prose says 17573 supersedes 17574).
//
//    Keyed on the heading, not on the author, because only Promptless writes
//    it, and a backport parent's body is read through here too.
//
//    Docs PR 774 is the one known case the other way (Trigger Events named a
//    small api-library tweak; the real feature PR came first in the prose).
//    It merged before this rule changed, and Promptless's own guidance
//    outweighs that single case.
//
// 2. Otherwise the first code PR mentioned in the body wins. This covers
//    human-written bodies, Promptless bodies that lost their Trigger Events
//    list in a rewrite, and Trigger Events lists that name only docs PRs or
//    Promptless tasks.
function extractAppPR(description, sourceRepo) {
	if (!description) return null
	const section = triggerEventsSection(description)
	if (section !== null) {
		const triggers = explicitCodePRMentions(section, sourceRepo)
		if (triggers.length === 1) return triggers[0]
		if (triggers.length > 1) {
			const isTrigger = (pr) => triggers.some((t) => t.repo === pr.repo && t.number === pr.number)
			const prose = stripNotDocumentedHereParagraphs(description.replace(section, ""))
			return explicitCodePRMentions(prose, sourceRepo).find(isTrigger) ?? triggers[0]
		}
	}
	return tryExtractAppPR(stripNotDocumentedHereParagraphs(description), sourceRepo)
}

// Promptless ends every body it generates with a "**Trigger Events**" list —
// the things that made it open this PR. Each entry is one markdown link, and
// the link target says what kind of trigger it was:
//
//   a code PR          https://github.com/mautic/mautic/pull/17697
//   a docs-repo PR     https://github.com/mautic/user-documentation/pull/991
//   a human's request  https://app.gopromptless.ai/tasks/<uuid>  ("New Task: …")
//
// Returned as plain text so the caller can scan it with the same extractor it
// uses on the body. The list is bounded at the next heading, because
// Promptless and CodeRabbit both append sections after it ("## Summary by
// CodeRabbit", "**Synced with #712 review**").
const TRIGGER_EVENTS_HEADING = "**Trigger Events**"

function triggerEventsSection(description) {
	if (!description) return null
	const start = description.indexOf(TRIGGER_EVENTS_HEADING)
	if (start === -1) return null
	const body = description.slice(start + TRIGGER_EVENTS_HEADING.length)
	const nextHeading = body.search(/^(?:#{1,6} |\*\*[^*\n]+\*\*\s*$)/m)
	return nextHeading === -1 ? body : body.slice(0, nextHeading)
}

// A Promptless *task* trigger: the Education Team opened Promptless and
// asked for a piece of documentation work directly, instead of Promptless
// reacting to something on GitHub. Those triggers are the only ones whose
// link points at a task in Promptless itself ("New Task: Please audit the
// whole 8.0 docs…"). Matched by the /tasks/ path, not by the "New Task"
// label, so a reworded label still reads the same. The /suggestions/ link at
// the top of every Promptless body is a different path and never matches —
// and is outside the Trigger Events section anyway.
const PROMPTLESS_TASK_TRIGGER_PATTERN = /app\.gopromptless\.ai\/tasks\//i

// True when a Promptless PR is one the Education Team asked for directly and
// no code change is behind it — what the tracker calls a standalone docs
// task.
//
// Both halves have to hold, and they come from the Trigger Events list:
//
//   1. at least one trigger is a Promptless task (a human's request), and
//   2. no trigger names a PR outside the docs repo.
//
// Condition 2 alone is not enough. Promptless also gets triggered by a
// request made *on* a docs PR — a review asking it to carry reviewed content
// onto another branch — and that docs PR can be documenting a code change
// that hasn't merged yet, which the row must keep tracking. Requiring a task
// trigger as well keeps those PRs on the ordinary first-mention-wins route
// (mautic/user-documentation#1031 is one: triggered by a review request on
// #991, but it documents a still-open feature PR named in its prose).
//
// This matters because the prose of a standalone PR legitimately mentions
// code PRs for reasons that have nothing to do with linkage — the 8.0 audit
// PRs carry a "Not changed (listed for human review)" paragraph citing the
// code PRs that renamed labels on another branch. extractAppPR's
// first-mention-wins scan reads one of those as the accompanying code PR,
// and the row then chases a code author who never asked for these docs
// (user-documentation PR 1046 pointed at a 7.2 terminology PR this way).
//
// Only the *existence* of a link is decided here. When a trigger does name a
// code PR, extractAppPR picks that PR.
function isStandaloneDocsTask({ docsAuthor, description, sourceRepo }) {
	if (docsAuthor !== PROMPTLESS) return false
	const section = triggerEventsSection(description)
	if (section === null) return false
	if (!PROMPTLESS_TASK_TRIGGER_PATTERN.test(section)) return false
	return tryExtractAppPR(section, sourceRepo) === null
}

// ---------------------------------------------------------------------------
// Data model derivations (docs/data-model.md)
// ---------------------------------------------------------------------------

function maxDate(a, b) {
	if (!a || !b) return null
	return a > b ? a : b
}

function earliestDate(dates) {
	if (dates.length === 0) return null
	return new Date(Math.min(...dates.map((d) => d.getTime())))
}

function latestDate(dates) {
	if (dates.length === 0) return null
	return new Date(Math.max(...dates.map((d) => d.getTime())))
}

function escapeRegExp(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// True when `body` @-mentions `login` (word-boundaried, case-insensitive).
// Strip fenced/inline code spans so quoted code — an email like
// `name@example.com`, an `@decorator`, etc. — never reads as a mention;
// GitHub itself doesn't linkify @-text inside code spans either.
function stripCodeSpans(body) {
	return body.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "")
}

function mentions(body, login) {
	if (!body || !login) return false
	// Negative lookbehind excludes "@" glued to a preceding word character —
	// the email false-positive (name@example.com) is exactly this shape.
	return new RegExp(`(?<![a-zA-Z0-9_])@${escapeRegExp(login)}\\b`, "i").test(
		stripCodeSpans(body),
	)
}

// Extract every @-mention login from a comment body, lowercased, in order.
function extractMentions(body) {
	if (!body) return []
	const found = []
	const re = /(?<![a-zA-Z0-9_])@([a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38})/gi
	let m
	while ((m = re.exec(stripCodeSpans(body))) !== null) found.push(m[1].toLowerCase())
	return found
}

// §4 — operator's own docs-PR review done. Also names whichever operator got
// there first — in team mode, that's what tells a second maintainer someone
// already looked, instead of them finding out only by the review chip's
// absence (see openReviewChip).
//
// A PR's own author never counts: nobody can review their own PR, so a
// maintainer's comment on a PR they wrote (a follow-up question, an
// instruction to Promptless) is not a review of it.
function computeOperatorReviewDate(docsReviews, docsComments, operatorLogins, docsAuthor) {
	const isReviewer = (login) =>
		operatorLogins.has(login.toLowerCase()) &&
		login.toLowerCase() !== (docsAuthor || "").toLowerCase()
	const events = [
		...docsReviews
			.filter(
				(r) =>
					isReviewer(r.user.login) &&
					["COMMENTED", "APPROVED", "CHANGES_REQUESTED"].includes(r.state),
			)
			.map((r) => ({ date: new Date(r.submitted_at), actor: r.user.login })),
		...docsComments
			.filter((c) => isReviewer(c.user.login))
			.map((c) => ({ date: new Date(c.created_at), actor: c.user.login })),
	]
	const earliest = events.reduce(
		(best, e) => (!best || e.date < best.date ? e : best),
		null,
	)
	return { date: earliest ? earliest.date : null, actor: earliest ? earliest.actor : null }
}

// A maintainer's review of this docs PR that hasn't ended in an approval, so
// the next maintainer can see it before opening the PR. Only submitted GitHub
// reviews count: a plain comment is often a reminder, not a review. Any
// maintainer's approval ends it (DISMISSED was an approval, see
// isApprovalLike); an approval from anyone else doesn't. "Request changes"
// outranks a later "Comment" review, as it does on GitHub.
function computeOpenReview(docsReviews, operatorLogins, docsAuthor) {
	const reviews = docsReviews
		.filter(
			(r) =>
				operatorLogins.has(r.user.login.toLowerCase()) && r.user.login !== docsAuthor,
		)
		.sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at))
	let open = null
	for (const r of reviews) {
		if (r.state === "APPROVED" || r.state === "DISMISSED") open = null
		else if (r.state === "CHANGES_REQUESTED")
			open = { login: r.user.login, changesRequested: true }
		else if (r.state === "COMMENTED" && !open?.changesRequested)
			open = { login: r.user.login, changesRequested: false }
	}
	return open
}

// GitHub's "Reviewers → Request review" is a formal, comment-free equivalent
// of @-mentioning someone — the operator's own reviewer picker, not a text
// convention. Requesting the code PR author is an alternative way to remind
// them (folded into the ping clock by the caller, see authorRequestPing).
// Requesting one of the configured ESCALATION_TARGETS (a team or a login,
// see maintainers.json's devTeam array) specifically is the escalation
// action itself. Only requests made by an operator count — a community
// member can't act on the team's behalf.
function computeReviewRequests(rawReviewRequests, operatorLogins, appPRAuthor) {
	const operatorRequests = rawReviewRequests.filter((e) =>
		operatorLogins.has(e.actor.login.toLowerCase()),
	)

	const authorRequests = appPRAuthor
		? operatorRequests.filter((e) => e.requested_reviewer?.login === appPRAuthor)
		: []
	const earliestAuthorRequest = authorRequests.reduce(
		(best, e) => (!best || new Date(e.created_at) < new Date(best.created_at) ? e : best),
		null,
	)
	const authorRequestPing = earliestAuthorRequest
		? { date: new Date(earliestAuthorRequest.created_at), actor: earliestAuthorRequest.actor.login }
		: null
	// The most recent click is what restarts the clock when the same person is
	// asked again (a re-review). The earliest one above still anchors "when was
	// the author first asked".
	const latestAuthorRequest = authorRequests.reduce(
		(best, e) => (!best || new Date(e.created_at) > new Date(best.created_at) ? e : best),
		null,
	)
	const authorRequestLatest = latestAuthorRequest
		? { date: new Date(latestAuthorRequest.created_at), actor: latestAuthorRequest.actor.login }
		: null

	const escalationRequests = operatorRequests.filter(
		(e) =>
			(e.requested_team && ESCALATION_TARGETS.teams.includes(e.requested_team.slug)) ||
			(e.requested_reviewer &&
				ESCALATION_TARGETS.logins.includes(e.requested_reviewer.login.toLowerCase())),
	)
	let escalationRequest = null
	if (escalationRequests.length > 0) {
		const earliest = escalationRequests.reduce((best, e) =>
			new Date(e.created_at) < new Date(best.created_at) ? e : best,
		)
		const targets = [
			...new Set(
				escalationRequests.map((e) =>
					e.requested_team ? `mautic/${e.requested_team.slug}` : e.requested_reviewer.login,
				),
			),
		]
		escalationRequest = {
			date: new Date(earliest.created_at),
			actor: earliest.actor.login,
			targets,
		}
	}

	return { authorRequestPing, authorRequestLatest, escalationRequest }
}

// Words that make a code-PR comment a real review request, not just a notice.
const REVIEW_ASK_PATTERN = /\b(re-?review|review|confirm|verify|check|align|correct|look)/i

// The reminder/response conversation. A "ping" is any comment — by an
// operator, a teammate, or Promptless on the docs PR (the only bot let in
// here, since it speaks for the docs PR when it relays "I've addressed your
// feedback") — that @-tags the code PR author. Whoever tags the author is effectively
// reminding them, so any such tag starts the remind/follow-up/escalate
// clock (this is what lets a teammate's reminder, or Promptless's, not just
// yours, drive escalation). The @-tag is an unambiguous signal, so no date
// anchor is needed — an old, never-answered tag is still an outstanding
// reminder. Callers pass ping-eligible comments here (docsComments: human +
// Promptless, codeComments: human only); other derivations elsewhere use the
// strictly-human-filtered versions.
//
// A plain operator comment (no tag) is just a reply: it moves the PR into
// "monitoring" with its own, separate staleness clock (see the category
// logic in main()), rather than resetting the ping clock.
function computeConversationState({
	docsComments,
	docsReviews,
	codeComments,
	codeReviews,
	operatorLogins,
	appPRAuthor,
	authorRequestPing,
	authorRequestLatest,
	escalationTargetLogins,
	escalationDate,
}) {
	const allComments = [...docsComments, ...codeComments]
	const allReviews = [...docsReviews, ...codeReviews]

	// Tagged with where each ping actually lives — the reminder report (not
	// this clock) cares whether the *latest* one was a docs-PR comment from
	// a human, vs. a code-PR ping or a Promptless relay, which read as "come
	// review" rather than "someone's waiting on a reply to this."
	const taggedDocsComments = docsComments.map((c) => ({ ...c, _pingSource: "docs" }))
	const taggedCodeComments = codeComments.map((c) => ({ ...c, _pingSource: "code" }))
	const authorTags = appPRAuthor
		? [...taggedDocsComments, ...taggedCodeComments].filter(
				(c) =>
					c.user.login !== appPRAuthor &&
					(operatorLogins.has(c.user.login.toLowerCase()) || c.user.login === PROMPTLESS) &&
					mentions(c.body, appPRAuthor),
			)
		: []
	// On the *code* PR a tag is often just a notice (for example "heads up, we
	// replaced your docs PRs"). A tag without a review request counts as a
	// reminder only if the author was already asked to review earlier, so it
	// reads as a follow-up nudge. On the docs PR any tag counts, as before.
	const isReviewAsk = (c) => c._pingSource !== "code" || REVIEW_ASK_PATTERN.test(c.body)
	const askDates = [
		...authorTags.filter(isReviewAsk).map((c) => new Date(c.created_at)),
		...(authorRequestPing ? [authorRequestPing.date] : []),
	]
	const firstAskDate = askDates.length ? new Date(Math.min(...askDates)) : null
	const pings = authorTags.filter(
		(c) => isReviewAsk(c) || (firstAskDate && new Date(c.created_at) > firstAskDate),
	)
	// A formal "Request review" click is a comment-free equivalent of the
	// @-mention pings above — same reminder, different mechanism (see
	// computeReviewRequests). Folded into the same pool so it drives the same
	// remind/follow-up/escalate clock without any downstream code needing to
	// know which mechanism was used.
	if (authorRequestLatest) {
		pings.push({
			user: { login: authorRequestLatest.actor },
			created_at: authorRequestLatest.date.toISOString(),
			_pingSource: "review-request",
		})
	}

	// Escalation hand-back: once a PR is escalated, a dev-team member (one of
	// the configured ESCALATION_TARGETS logins) tagging the code author
	// directly is them saying "author, please confirm this" — the ball goes
	// back to the author. That tag is a reminder ping in its own right (they
	// don't need a maintainer to relay it), and it's the *anchor*: it outranks
	// any later maintainer nudge, so the follow-up clock measures how long the
	// author has sat on the dev team's ask, not on a subsequent poke.
	//
	// Scoped to the *docs* PR's comments only: the escalation was a review
	// request on the docs PR, so the hand-back ("author, please check this docs
	// change") lands there too. A dev-team member tagging the same author over
	// on the *code* PR is ordinary code-review chatter, not a docs hand-back.
	// Also only matched on listed dev-team logins — a team-only escalation
	// (mautic/core-team) can't be attributed to an individual commenter without
	// membership data, so those stay escalated (waiting-escalation-response).
	const handbackComments =
		appPRAuthor && escalationDate && escalationTargetLogins && escalationTargetLogins.size
			? taggedDocsComments.filter(
					(c) =>
						escalationTargetLogins.has(c.user.login.toLowerCase()) &&
						new Date(c.created_at) >= escalationDate &&
						mentions(c.body, appPRAuthor),
				)
			: []
	const handbackComment = handbackComments.reduce(
		(best, c) =>
			!best || new Date(c.created_at) < new Date(best.created_at) ? c : best,
		null,
	)
	const handbackPing = handbackComment
		? {
				date: new Date(handbackComment.created_at),
				actor: handbackComment.user.login,
				source: handbackComment._pingSource,
			}
		: null

	// Normally the most recent ping is the live one. In a hand-back, the dev
	// team's tag is the anchor regardless of any later maintainer nudge, so it
	// overrides — driving the mark, the meta line, and the follow-up clock off
	// who really asked (the core team) and when.
	let lastPing = pings.reduce(
		(best, c) =>
			!best || new Date(c.created_at) > new Date(best.created_at) ? c : best,
		null,
	)
	if (handbackPing) {
		lastPing = {
			user: { login: handbackPing.actor },
			created_at: handbackPing.date.toISOString(),
			_pingSource: handbackPing.source,
		}
	}
	const lastPingDate = lastPing ? new Date(lastPing.created_at) : null
	const lastPingActor = lastPing ? lastPing.user.login : null
	const lastPingSource = lastPing ? lastPing._pingSource : null
	const lastPingByOperator = lastPing
		? operatorLogins.has(lastPingActor.toLowerCase())
		: false

	// A "Request review" click on someone who already reviewed this docs PR
	// before the click is a request to review it again, not a first review.
	const lastPingIsReReview =
		lastPingSource === "review-request" &&
		Boolean(appPRAuthor) &&
		docsReviews.some(
			(r) =>
				r.user.login === appPRAuthor &&
				["COMMENTED", "APPROVED", "CHANGES_REQUESTED"].includes(r.state) &&
				new Date(r.submitted_at) < lastPingDate,
		)

	// Who touched it last and how, so row text can name them and say
	// "reviewed" only for a submitted review.
	const lastOperatorTouch = [
		...allComments.map((c) => ({ login: c.user.login, at: c.created_at, verb: "commented" })),
		...allReviews.map((r) => ({ login: r.user.login, at: r.submitted_at, verb: "reviewed" })),
	]
		.filter((e) => operatorLogins.has(e.login.toLowerCase()))
		.map((e) => ({ ...e, date: new Date(e.at) }))
		.reduce((best, e) => (!best || e.date > best.date ? e : best), null)
	const lastOperatorTouchDate = lastOperatorTouch?.date ?? null

	// On the docs PR itself, any author activity is already on-topic — no tag
	// needed. On the *code* PR, the author is often just doing ordinary code
	// work (e.g. replying to an unrelated bug report from a third party), so
	// that only counts as a response to the docs-review ping when it actually
	// tags one of us — the same signal that started the ping in the first
	// place. Without this, any code-PR chatter from the author — regardless
	// of what it's about — gets misread as "the author replied to your ask."
	const lastAuthorEventDate = appPRAuthor
		? latestDate([
				...docsComments
					.filter((c) => c.user.login === appPRAuthor)
					.map((c) => new Date(c.created_at)),
				...docsReviews
					.filter((r) => r.user.login === appPRAuthor)
					.map((r) => new Date(r.submitted_at)),
				...codeComments
					.filter(
						(c) =>
							c.user.login === appPRAuthor &&
							Array.from(operatorLogins).some((op) => mentions(c.body, op)),
					)
					.map((c) => new Date(c.created_at)),
				...codeReviews
					.filter(
						(r) =>
							r.user.login === appPRAuthor &&
							Array.from(operatorLogins).some((op) => mentions(r.body, op)),
					)
					.map((r) => new Date(r.submitted_at)),
			])
		: null

	// Same, but the *docs* PR only. Used to decide whether the author has
	// actually engaged with the docs — e.g. to clear an escalation, where the
	// core team is only a fallback for author silence. Activity on the code PR
	// is the author's own code work, not a response to the docs review, so it's
	// deliberately excluded (same reasoning as the docs-scoped hand-back above).
	const lastAuthorDocsEventDate = appPRAuthor
		? latestDate([
				...docsComments
					.filter((c) => c.user.login === appPRAuthor)
					.map((c) => new Date(c.created_at)),
				...docsReviews
					.filter((r) => r.user.login === appPRAuthor)
					.map((r) => new Date(r.submitted_at)),
			])
		: null

	return {
		lastPingDate,
		lastPingActor,
		lastPingSource,
		lastPingByOperator,
		lastPingIsReReview,
		lastOperatorTouch,
		lastOperatorTouchDate,
		lastAuthorEventDate,
		lastAuthorDocsEventDate,
		handbackPing,
	}
}

// The ping logic above is entirely keyed on the *code* PR's author, so it's
// always empty for a docs PR with no linked code PR at all — there's no
// appPRAuthor to tag. This is the equivalent for that case: has anyone
// tagged the docs PR's own author, on the docs PR itself? Used only by the
// reminder report's no-linked-code-PR branch (see buildReminderGroups).
function computeDocsAuthorPing(pingEligibleDocsComments, docsAuthor) {
	if (!docsAuthor) return { date: null, actor: null }
	const pings = pingEligibleDocsComments.filter(
		(c) => c.user.login !== docsAuthor && mentions(c.body, docsAuthor),
	)
	const lastPing = pings.reduce(
		(best, c) =>
			!best || new Date(c.created_at) > new Date(best.created_at) ? c : best,
		null,
	)
	return {
		date: lastPing ? new Date(lastPing.created_at) : null,
		actor: lastPing ? lastPing.user.login : null,
	}
}

// Bots other than promptless-for-oss are always noise. Promptless is the AI
// that drafts these docs PRs and tags a human reviewer when it's addressed
// their feedback — that tag is a genuine "your turn" signal worth surfacing,
// so it's treated as a commenter rather than filtered out.
const IGNORED_BOTS = BOTS.filter((b) => b !== "promptless-for-oss")
const PROMPTLESS = "promptless-for-oss"

// Categories whose own metaLine text already names the ping (who sent it,
// and that it's outstanding or answered) — the "Reminded code PR author"
// badge would just repeat that, so it's skipped for these. Also covers
// waiting-escalation-response: once you've escalated past the code author to
// the configured escalation target(s), "Reminded code PR author" is stale
// context, not a current fact worth a badge — the escalation chip (which
// names who you actually asked) is what matters now.
const REMINDER_SHOWN_INLINE = new Set([
	"needs-remind-code-author",
	"needs-check-author-response",
	"needs-followup",
	"needs-escalate-core-team",
	"waiting-code-author-response",
	"waiting-escalation-response",
	"monitoring",
])

// A live thread on the *docs* PR (never the code PR) that isn't the
// operator's own author-reminder (those are pings, handled above). Answers
// "who is waiting on whom": first, independently, whether a non-operator
// tag of the code author is still unanswered (checked on its own, since a
// later unrelated exchange with someone else shouldn't bury it); otherwise,
// from the single most recent qualifying docs-PR comment that nobody has
// answered — someone waiting on you, on a third party (including promptless
// chasing a reviewer), or an untagged comment you must triage.
function computeCommunityThread({
	rawDocsComments,
	rawDocsReviews,
	operatorLogins,
	appPRAuthor,
	lastOperatorApprovalDate,
}) {
	const none = { lit: false }
	// Once an operator approves, whatever was said before that is settled
	// business — only what's happened *since* is still live. Without this, an
	// old tag from before the approval keeps reading as an outstanding thread
	// even after the approval has moved things on. Scoped to an operator's
	// own approval specifically — a non-operator approval (the code author, a
	// community reviewer) doesn't carry the same "someone with authority
	// looked at the whole thread" weight, so it shouldn't get to silently
	// erase someone else's still-unanswered question.
	// A comment that tags CodeRabbit is a command to the bot ("@coderabbitai
	// review"), so nobody is expected to answer it.
	let comments = rawDocsComments.filter(
		(c) => !IGNORED_BOTS.includes(c.user.login) && !mentions(c.body, "coderabbitai"),
	)
	let reviews = rawDocsReviews.filter((r) => !IGNORED_BOTS.includes(r.user.login))
	if (lastOperatorApprovalDate) {
		comments = comments.filter((c) => new Date(c.created_at) > lastOperatorApprovalDate)
		reviews = reviews.filter((r) => new Date(r.submitted_at) > lastOperatorApprovalDate)
	}
	if (comments.length === 0) return none

	// Independent check: the most recent tag of the code PR author on the
	// docs PR, and whether they've replied since — checked on its own, not
	// gated by whatever the single latest comment overall happens to be
	// about. A later, unrelated exchange with someone else (e.g. Promptless
	// replying to you) shouldn't hide an author-directed tag that's still
	// sitting unanswered. An operator's own tag used to be excluded here on
	// the assumption the escalation clock's metaLine text always names them
	// instead — but that text only names the pinger when they're *not* an
	// operator (see metaLine's needs-followup/needs-escalate-core-team/
	// waiting-code-author-response cases); for an operator ping it goes
	// generic ("reminder sent, waiting for a reply") and never says who, so
	// excluding it here just made the tag disappear entirely instead of
	// being covered elsewhere. remindedOpenChip below handles not double-
	// narrating the non-operator case.
	if (appPRAuthor) {
		const authorTags = comments.filter(
			(c) => c.user.login !== appPRAuthor && mentions(c.body, appPRAuthor),
		)
		const lastAuthorTag = authorTags.reduce(
			(best, c) => (!best || new Date(c.created_at) > new Date(best.created_at) ? c : best),
			null,
		)
		if (lastAuthorTag) {
			const tagDate = new Date(lastAuthorTag.created_at)
			const answeredByAuthor = [...comments, ...reviews].some(
				(e) =>
					e.user.login === appPRAuthor &&
					new Date(e.submitted_at || e.created_at) > tagDate,
			)
			if (!answeredByAuthor) {
				return {
					lit: true,
					commenter: lastAuthorTag.user.login,
					commenterIsOperator: operatorLogins.has(lastAuthorTag.user.login.toLowerCase()),
					waitingOn: appPRAuthor,
					waitingOnKind: "author",
					date: tagDate,
				}
			}
		}
	}

	const last = comments.reduce((best, c) =>
		new Date(c.created_at) > new Date(best.created_at) ? c : best,
	)
	const commenter = last.user.login
	const lastDate = new Date(last.created_at)
	const commenterIsPromptless = commenter === PROMPTLESS

	// The docs PR author working on their own PR isn't "someone waiting."
	if (!commenterIsPromptless && appPRAuthor && commenter === appPRAuthor) return none

	// Answered already? Any later qualifying comment/review by someone else.
	const answered = [...comments, ...reviews].some((e) => {
		const who = e.user.login
		const when = new Date(e.submitted_at || e.created_at)
		return who !== commenter && when > lastDate
	})
	if (answered) return none

	// Ignore self-mentions, any @-mention of a known bot, and a tag of the
	// code author — the author case is already fully handled above (either
	// surfaced there as unanswered, or, if the tagger was an operator,
	// deliberately left to the escalation clock instead). Without this, an
	// operator's own tag of the author would fall through and get
	// mislabeled as "waiting on a third party" below.
	const tagged = extractMentions(last.body).filter(
		(t) =>
			t !== commenter.toLowerCase() &&
			!BOTS.includes(t) &&
			t !== (appPRAuthor || "").toLowerCase(),
	)
	const commenterIsOperator = operatorLogins.has(commenter.toLowerCase())

	if (commenterIsPromptless) {
		// Worth surfacing if promptless tagged a real reviewer outside the
		// operator/team — that's "go check what they asked for changes on,
		// promptless just addressed it." (A tag of the code author was
		// already handled above, independently.)
		const nonOperatorTagged = tagged.filter((t) => !operatorLogins.has(t))
		if (nonOperatorTagged.length > 0) {
			return {
				lit: true,
				commenter,
				commenterIsOperator: false,
				waitingOn: nonOperatorTagged[0],
				waitingOnKind: "third-party",
				date: lastDate,
			}
		}
		// Promptless tagged only an operator (you or a teammate) — used to be
		// ignored outright on "you'll see it in your own notifications
		// anyway." In practice this happens for two very different reasons:
		// confirming a chore you asked the bot to do directly (a rebase, a
		// cherry-pick — anything addressed straight to @promptless-for-oss),
		// or replying to an actual suggestion you left, which sometimes is
		// worth a second look. There's no reliable way to tell "a real
		// suggestion" from "just thanking you for an LGTM" without reading
		// the PR's commit history, so both land in the same low-priority
		// bucket below — kept deliberately quieter than a human tagging you
		// (see communitySeverity/communityForcesToday), and self-clearing the
		// moment anyone comments after it, same as every other thread here.
		const operatorTagged = tagged.find((t) => operatorLogins.has(t))
		if (!operatorTagged) return none
		// Was this a reply to an instruction aimed at the bot itself (e.g.
		// "@promptless-for-oss please rebase to 7.2")? That's a status report
		// on a chore, not a content ask — worth naming differently from a
		// reply to an actual suggestion.
		const priorOperatorComments = comments.filter(
			(c) =>
				c.user.login.toLowerCase() === operatorTagged &&
				new Date(c.created_at) < lastDate,
		)
		const lastPriorOperatorComment = priorOperatorComments.reduce(
			(best, c) =>
				!best || new Date(c.created_at) > new Date(best.created_at) ? c : best,
			null,
		)
		const wasBotCommand = Boolean(
			lastPriorOperatorComment && mentions(lastPriorOperatorComment.body, PROMPTLESS),
		)
		return {
			lit: true,
			commenter,
			commenterIsOperator: false,
			waitingOn: operatorTagged,
			waitingOnKind: wasBotCommand ? "promptless-confirm" : "promptless-fyi",
			date: lastDate,
		}
	}

	const operatorTagged = tagged.find((t) => operatorLogins.has(t))
	if (operatorTagged) {
		// Someone is explicitly waiting on you (or a teammate operator).
		return {
			lit: true,
			commenter,
			commenterIsOperator,
			waitingOn: operatorTagged,
			waitingOnKind: "operator",
			date: lastDate,
		}
	}
	if (tagged.length > 0) {
		return {
			lit: true,
			commenter,
			commenterIsOperator,
			waitingOn: tagged[0],
			waitingOnKind: "third-party",
			date: lastDate,
		}
	}
	// Untagged comment from an operator. Usually their own note, but a
	// teammate sometimes addresses another operator by name, not @-tag
	// ("will leave it for <name> to push the button"), and that's easy to
	// miss. Name-matching was ruled out, so surface every untagged operator
	// comment as a quiet, low-priority FYI (see LOW_PRIORITY_COMMUNITY_KINDS).
	// The shared report can't tell whose note it is, so this also shows on
	// an operator's own notes; it clears once anyone comments after it.
	if (commenterIsOperator) {
		return {
			lit: true,
			commenter,
			commenterIsOperator,
			waitingOn: null,
			waitingOnKind: "operator-note",
			date: lastDate,
		}
	}
	return {
		lit: true,
		commenter,
		commenterIsOperator,
		waitingOn: null,
		waitingOnKind: "untagged",
		date: lastDate,
	}
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
	if (!GITHUB_TOKEN) {
		console.error("❌ GITHUB_TOKEN environment variable not set")
		console.error('Set it with: export GITHUB_TOKEN="your_token_here"')
		process.exit(1)
	}

	console.log("🔍 Getting your GitHub username...")
	const authenticatedUser = await getAuthenticatedUser()
	if (!authenticatedUser) {
		console.error("❌ Could not get GitHub username from token")
		process.exit(1)
	}
	console.log(`✅ Tracked as: ${authenticatedUser}\n`)

	const operatorLogins = new Set(
		[authenticatedUser.toLowerCase(), ...CONFIGURED_OPERATOR_LOGINS],
	)

	console.log("📊 Fetching open docs PRs...")
	const allPRs = []
	for (const repo of REPOS.docs) {
		console.log(`  Scanning ${repo}...`)
		const prs = await getOpenPRs(repo)
		allPRs.push(...prs.map((pr) => ({ ...pr, sourceRepo: repo })))
	}
	console.log(`Found ${allPRs.length} open docs PRs\n`)

	const cache = loadCache()
	let cacheHits = 0
	let cacheMisses = 0
	let fetchFailures = 0
	let processingFailures = 0

	const prData = []
	for (let i = 0; i < allPRs.length; i++) {
		const pr = allPRs[i]
		process.stdout.write(`\r  Processing PR ${i + 1}/${allPRs.length}`)

		// One PR with unexpected data (a malformed milestone, an odd body
		// shape) must not take the whole run down — every other fetch in
		// this loop already fails soft with its own try/catch; this is the
		// same guarantee for the categorization logic itself. A failed PR is
		// simply left out of this run's report rather than losing all of
		// them.
		try {
		const isDraft = pr.draft
		const hasLabel = pr.labels.some((l) => l.name === PENDING_LABEL)
		const hasBackportLabel = pr.labels.some((l) => l.name === BACKPORT_LABEL)
		const hasNeedsRebaseLabel = pr.labels.some((l) => l.name === NEEDS_REBASE_LABEL)
		const hasContentApprovedLabel = pr.labels.some(
			(l) => l.name === CONTENT_APPROVED_LABEL,
		)
		const hasMilestone = pr.milestone != null
		const milestoneTitle = pr.milestone ? pr.milestone.title : null
		const baseBranch = pr.base.ref
		// Docs branches never merge forward — each version branch is its own
		// copy of the documentation — so "newest branch in this docs repo" is
		// what decides whether a change still needs copying onward, and is a
		// separate question from which branch the PR belongs on (see
		// codeExpectedBranch below).
		const docsReleaseBranches = await getReleaseBranches(pr.sourceRepo)
		const latestReleaseBranch = await getLatestReleaseBranch(pr.sourceRepo)
		const olderBranch = targetsOlderBranch(baseBranch, latestReleaseBranch)
		// Every branch the change still has to be copied onto, not just the
		// newest one — a PR on 7.2 with 7.3 and 8.0 above it needs both, and
		// naming only 8.0 is how 7.3 gets forgotten. Derived from branch
		// numbers alone, so it's a checklist to work through, not proof any
		// of them actually need the change (the guide says as much).
		const newerDocsBranches = RELEASE_BRANCH_PATTERN.test(baseBranch)
			? docsReleaseBranches
					.filter((b) => compareVersions(b, baseBranch) > 0)
					.sort(compareVersions)
			: []

		// Dependency bumps don't map to a docs milestone the way content
		// changes do, so milestone triage is skipped for them entirely (see
		// effectiveHasMilestone below) — but because a bump can land in the
		// docs repo itself, it still needs to be ported to older maintained
		// branches even when opened straight against the latest one, which a
		// content PR never needs (that's what forces the needs-backport
		// exception below). A hand-made backport of a bump (see
		// isDependencyBumpBackportTitle) gets the same milestone exemption,
		// and also skips needs-backport since it already *is* the backport.
		const isDependabotPR = pr.user.login === DEPENDABOT_LOGIN
		const { isManualDependencyBackport, parent: manualDependencyBackportParent } =
			await resolveManualDependencyBackport({
				repo: pr.sourceRepo,
				number: pr.number,
				title: pr.title,
				body: pr.body,
				baseBranch,
			})
		const effectiveHasMilestone = hasMilestone || isDependabotPR || isManualDependencyBackport

		// A docs task the Education Team triggered in Promptless by hand has
		// no accompanying code PR, whatever its prose happens to mention (see
		// isStandaloneDocsTask). Both routes to a code PR are skipped: the
		// body scan, and the backport-parent inheritance below — a sibling
		// audit PR on another branch can carry the same title, and borrowing
		// its code PR would reintroduce the same wrong link.
		const standaloneDocsTask = isStandaloneDocsTask({
			docsAuthor: pr.user.login,
			description: pr.body,
			sourceRepo: pr.sourceRepo,
		})
		let appPRData = standaloneDocsTask ? null : extractAppPR(pr.body, pr.sourceRepo)
		// A backport's body often omits the code PR link, but its parent has
		// it. Find the parent first in that case and borrow the parent's link,
		// so the row shows and tracks the real code PR. This lookup has no
		// expected branch to check against (see findBackportParent), so it is
		// kept and reused below instead of being run a second time. A
		// dependency bump's own hand-made-copy parent (found above) already
		// answers this — a bump never links a code PR of its own — so it's
		// used as-is instead of searching again.
		let inheritedBackportParent = manualDependencyBackportParent
		if (!appPRData && !inheritedBackportParent && !standaloneDocsTask) {
			inheritedBackportParent = await findBackportParent({
				repo: pr.sourceRepo,
				number: pr.number,
				title: pr.title,
				body: pr.body,
				baseBranch,
				expectedBranch: null,
				createdAt: pr.created_at,
				allowTitleMatch: !isDependabotPR && !isManualDependencyBackport,
				allowPortAloneWord: !isDependabotPR && !isManualDependencyBackport,
			})
			if (inheritedBackportParent) {
				appPRData = extractAppPR(inheritedBackportParent.body, pr.sourceRepo)
			}
		}
		// A backport's description can name a related code PR before its own
		// one, so first-mention-wins picks the wrong one. When it names several,
		// the parent's code PR wins — but only if this description names it
		// too. Trigger Events already answer this, so they are left alone.
		const namedCodePRs = explicitCodePRMentions(pr.body || "", pr.sourceRepo)
		const sameCodePR = (a, b) => a.repo === b.repo && a.number === b.number
		if (
			appPRData &&
			!inheritedBackportParent &&
			triggerEventsSection(pr.body) === null &&
			namedCodePRs.some((named) => !sameCodePR(named, appPRData))
		) {
			const parent = await findBackportParent({
				repo: pr.sourceRepo,
				number: pr.number,
				title: pr.title,
				body: pr.body,
				baseBranch,
				expectedBranch: null,
				createdAt: pr.created_at,
				allowTitleMatch: !isDependabotPR && !isManualDependencyBackport,
				allowPortAloneWord: !isDependabotPR && !isManualDependencyBackport,
			})
			const parentCodePR = parent && extractAppPR(parent.body, pr.sourceRepo)
			if (
				parentCodePR &&
				!sameCodePR(parentCodePR, appPRData) &&
				namedCodePRs.some((named) => sameCodePR(named, parentCodePR))
			) {
				appPRData = parentCodePR
				inheritedBackportParent = parent
			}
		}
		let appPRRepo = null
		let appPRNumber = null
		let appPRUrl = null
		let appPRAuthor = null
		let codeMerged = false
		let codeMergedDate = null
		let codeClosed = false
		let codeUpdatedAt = null
		let codeMilestoneTitle = null
		let codeBaseBranch = null
		let codeLabels = []
		let codeReleaseBranches = []

		// Many docs PRs have no code PR, so a number GitHub cannot find is
		// treated the same way instead of being shown as an open code PR. Only
		// a 404 counts: after any other error the link is kept.
		const codePR = appPRData && (await fetchCodePR(appPRData.repo, appPRData.number))
		if (codePR && !codePR.notFound) {
			appPRRepo = appPRData.repo
			appPRNumber = appPRData.number
			appPRUrl = `https://github.com/${appPRRepo}/pull/${appPRNumber}`
			codeMerged = codePR.merged
			codeMergedDate = codePR.mergedAt
			codeClosed = codePR.state === "closed" && !codePR.merged
			appPRAuthor = codePR.author
			codeUpdatedAt = codePR.updatedAt
			codeMilestoneTitle = codePR.milestoneTitle
			codeBaseBranch = codePR.baseBranch
			codeLabels = codePR.labels
			codeReleaseBranches = await getReleaseBranches(appPRRepo)
		}

		// Where this docs PR *should* land. The code repo decides — a docs
		// milestone that disagrees is the thing that's wrong (see
		// docsMilestoneWrongFlag), not the branch we derive here.
		//
		// The code PR's milestone wins when it has one: it's the most explicit
		// statement of intent, and it can be a patch/pre-release title like
		// "7.1.1" or "7.1.0-rc" at any point, before or after the code PR
		// merges, so milestoneVersion() normalizes it down to "X.Y". A patch
		// milestone deliberately aimed at an older line therefore beats the
		// branch arithmetic below, which is the intended precedence.
		//
		// With no milestone (e.g. Promptless opens the docs PR the moment the
		// code PR lands, before triage), fall back to the code PR's own base
		// branch: a release branch ("7.1") names its version directly, while a
		// dev-line branch ("7.x") means the version after the newest one cut
		// from that line, or what LAST_MINOR_FOR_DEV_LINE says once the line
		// is finished (see branchForDevLine). Anything else — a feature
		// branch, "main" — names no version at all, so stay silent.
		//
		// One exception beats the milestone: a code PR already *merged* into a
		// specific release branch ("7.2"). The merge is a fact — the code is
		// in that branch and ships in its next patch release — while the
		// milestone is a label someone set and can be stale or wrong.
		// mautic/mautic PR 17303 is the case that showed this: milestoned
		// 7.3.0-rc, merged into 7.2, shipped in 7.2.2. Its docs belong on 7.2,
		// then copied forward to newer branches like any other older-branch
		// PR (newerDocsBranches). A merge into a dev line ("7.x") names no
		// version by itself, so the milestone still wins there, and an open
		// code PR can still be retargeted, so the milestone wins there too.
		const codeMilestoneBranch = milestoneVersion(codeMilestoneTitle)
		const codeExpectedFromMergedBranch =
			codeMerged && codeBaseBranch !== null && RELEASE_BRANCH_PATTERN.test(codeBaseBranch)
		const codeExpectedFromBaseBranch =
			!codeExpectedFromMergedBranch && codeMilestoneBranch === null && codeBaseBranch !== null
		const codeExpectedBranch = codeExpectedFromMergedBranch
			? codeBaseBranch
			: codeMilestoneBranch !== null
				? codeMilestoneBranch
				: codeBaseBranch === null
					? null
					: RELEASE_BRANCH_PATTERN.test(codeBaseBranch)
						? codeBaseBranch
						: branchForDevLine(codeBaseBranch, codeReleaseBranches, {
								merged: codeMerged,
								labels: codeLabels,
							})
		const docsMilestoneBranch = milestoneVersion(milestoneTitle)
		// Docs on the finished line's last minor for work that is still open
		// and now ships in the next major. Not a backport of anything: that
		// version won't have the change (see resolveNotInLastMinor).
		const featureNotInBranch =
			!codeClosed &&
			!codeMerged &&
			codeExpectedBranch !== null &&
			Object.values(LAST_MINOR_FOR_DEV_LINE).includes(baseBranch) &&
			Number(codeExpectedBranch.split(".")[0]) > Number(baseBranch.split(".")[0])
		// The docs PR sits on a different branch than the code says it should.
		// That's a retarget, not a backport: the change isn't in the branch
		// it's pointing at, so copying it onward from there makes no sense
		// (see rebaseWinsOverBackport). Applies in both directions — too old
		// and too new are equally wrong.
		//
		// Unless it's a deliberate cherry-pick of an already-reviewed docs PR
		// onto a second maintained branch (see findBackportParent). The copy
		// targets a branch the code PR never named, so it looks identical to a
		// mis-targeted PR from the outside — the only thing that tells them
		// apart is a parent PR sitting on the branch the code PR did name. The
		// lookup runs only for PRs that would otherwise be flagged, so an
		// ordinary run makes no extra calls for it.
		//
		// A parent already found above (a backport with no code PR link of its
		// own) is kept as-is: it was confirmed without an expected branch, and
		// the code PR it lent us may name a different branch than the parent's
		// — that would otherwise read as a mis-targeted PR.
		const mismatchedBranch =
			!codeClosed && codeExpectedBranch !== null && codeExpectedBranch !== baseBranch
		let backportParent =
			inheritedBackportParent ??
			(mismatchedBranch && !featureNotInBranch
				? await findBackportParent({
						repo: pr.sourceRepo,
						number: pr.number,
						title: pr.title,
						body: pr.body,
						baseBranch,
						expectedBranch: codeExpectedBranch,
						allowPortAloneWord: !isDependabotPR && !isManualDependencyBackport,
					})
				: null)
		// A copy can sit on the right branch for its own code PR and still be a
		// copy: when the change was ported to a newer line, that line often has
		// its own code PR, so the branch matches and nothing above looks for a
		// parent. Ported PRs usually say so ("Cherry-picks ... from #1165") and
		// keep the parent's title, bar a branch suffix like "(8.0)". Either
		// signal finds a candidate; it only counts once it is confirmed as a
		// real, earlier PR in the same repo on a different branch (see
		// findBackportParent).
		if (!backportParent && !mismatchedBranch) {
			backportParent = await findBackportParent({
				repo: pr.sourceRepo,
				number: pr.number,
				title: pr.title,
				body: pr.body,
				baseBranch,
				expectedBranch: null,
				createdAt: pr.created_at,
				allowTitleMatch: !isDependabotPR && !isManualDependencyBackport,
				// A bare "port" is too weak here: with a code PR of its own and the
				// right branch, nothing else says this is a copy, and a sentence
				// like "the 8.0 port of #1165 adds a section nearby" only names a
				// neighbouring PR. Real copies say "cherry-pick" or "backport", or
				// share the parent's title.
				allowPortAloneWord: false,
			})
		}
		// A follow-up corrects docs that are already published, so it belongs
		// on the branch of the PR it follows — even when the code fix landed
		// on an older line and reached this one by a merge forward.
		const followedNumber =
			mismatchedBranch && backportParent === null ? extractFollowUpNumber(pr.body) : null
		const followed = followedNumber
			? await fetchCodePR(pr.sourceRepo, followedNumber, { quietNotFound: true })
			: null
		const followUpOnSameBranch =
			followed !== null && followed.merged && followed.baseBranch === baseBranch
		const wrongBranchFlag =
			mismatchedBranch && backportParent === null && !followUpOnSameBranch
		// Can't retarget onto a branch that doesn't exist — the branch has to
		// be cut in the docs repo first. Only meaningful alongside
		// wrongBranchFlag, since a PR already sitting on the expected branch
		// proves that branch exists.
		const expectedBranchMissingFlag =
			wrongBranchFlag && !docsReleaseBranches.includes(codeExpectedBranch)
		// The label is how maintainers mark a wrong-branch PR on GitHub, and
		// the tracker only ever asks for it — it never applies it itself (the
		// Mautic repos are read-only here). Once the label is on, the "Needs
		// rebase" chip covers it, so the ask stands down.
		const needsRebaseLabelFlag = wrongBranchFlag && !hasNeedsRebaseLabel
		// The docs milestone disagrees with the code repo. Tracked separately
		// from the branch because the two lag independently — a maintainer can
		// fix one and forget the other.
		//
		// A confirmed backport has two defensible milestones — the release the
		// change was written for (its parent's, i.e. codeExpectedBranch) or the
		// release this copy lands in (its own branch) — and no convention picks
		// between them, so either is accepted rather than nagging about a
		// choice the tracker can't make.
		const docsMilestoneWrongFlag =
			!codeClosed &&
			codeExpectedBranch !== null &&
			docsMilestoneBranch !== null &&
			docsMilestoneBranch !== codeExpectedBranch &&
			!((backportParent !== null || followUpOnSameBranch) && docsMilestoneBranch === baseBranch)
		const codeMilestoneAdvisoryFlag = wrongBranchFlag || docsMilestoneWrongFlag

		// Raw lists keep the bots (needed by the community detector); the human
		// lists drive all the participant logic (reviews, pings, responses).
		// If neither PR has changed since the last run (same updated_at on
		// both), reuse the cached raw data instead of refetching it.
		const key = cacheKey(pr.sourceRepo, pr.number)
		const cached = cache[key]
		let rawDocsReviews
		let rawDocsComments
		let rawCodeComments
		let rawCodeReviews
		let rawReviewRequests
		let rawDocsReviewComments
		let readyForReviewAt

		if (cacheHit(cached, pr.updated_at, codeUpdatedAt)) {
			;({ rawDocsReviews, rawDocsComments, rawCodeComments, rawCodeReviews } = cached)
			// Older cache entries predate these fields.
			rawReviewRequests = cached.rawReviewRequests || []
			readyForReviewAt = cached.readyForReviewAt || null
			rawDocsReviewComments = cached.rawDocsReviewComments
			// Entries saved before inline review comments were kept: fetch just
			// that one list, instead of refetching the whole PR. If it fails,
			// run without it and try again next time.
			if (rawDocsReviewComments === undefined) {
				const dReviewComments = await fetchReviewComments(pr.sourceRepo, pr.number)
				if (dReviewComments === null) {
					rawDocsReviewComments = []
					fetchFailures++
				} else {
					rawDocsReviewComments = dReviewComments.map(slimReviewComment)
					cached.rawDocsReviewComments = rawDocsReviewComments
				}
			}
			cacheHits++
		} else {
			const dReviews = await fetchPRReviews(pr.sourceRepo, pr.number)
			const dComments = await fetchIssueComments(pr.sourceRepo, pr.number)
			const dReviewComments = await fetchReviewComments(pr.sourceRepo, pr.number)
			const dEvents = await fetchIssueEvents(pr.sourceRepo, pr.number)
			const cComments = appPRNumber
				? await fetchIssueComments(appPRRepo, appPRNumber)
				: []
			const cReviews = appPRNumber ? await fetchPRReviews(appPRRepo, appPRNumber) : []

			// If any of the six fetches failed (null), don't trust this run's
			// data for the PR: fall back to the previous cache entry if we have
			// one (stale but correct), and DON'T overwrite it — so a transient
			// error never poisons the cache with an empty result. Next run
			// retries because the (unchanged) entry still fails the hit check
			// only if updated_at moved; if it didn't, the good cached data is
			// simply reused.
			if (
				dReviews === null ||
				dComments === null ||
				dReviewComments === null ||
				dEvents === null ||
				cComments === null ||
				cReviews === null
			) {
				console.error(`  ⚠ fetch failed for ${key} — keeping previous cache entry`)
				if (cached) {
					;({ rawDocsReviews, rawDocsComments, rawCodeComments, rawCodeReviews } = cached)
					rawReviewRequests = cached.rawReviewRequests || []
					readyForReviewAt = cached.readyForReviewAt || null
					rawDocsReviewComments = cached.rawDocsReviewComments || []
				} else {
					rawDocsReviews = []
					rawDocsComments = []
					rawDocsReviewComments = []
					rawCodeComments = []
					rawCodeReviews = []
					rawReviewRequests = []
					readyForReviewAt = null
				}
				fetchFailures++
			} else {
				// Slim to just the fields the derivations read, so the committed
				// cache stays small and its diffs stay readable.
				rawDocsReviews = dReviews.map(slimReview)
				rawDocsComments = dComments.map(slimComment)
				rawCodeComments = cComments.map(slimComment)
				rawCodeReviews = cReviews.map(slimReview)
				rawReviewRequests = slimReviewRequests(dEvents)
				rawDocsReviewComments = dReviewComments.map(slimReviewComment)
				readyForReviewAt = extractReadyForReviewDate(dEvents)
				cache[key] = {
					docsUpdatedAt: pr.updated_at,
					codeUpdatedAt,
					rawDocsReviews,
					rawDocsComments,
					rawDocsReviewComments,
					rawCodeComments,
					rawCodeReviews,
					rawReviewRequests,
					readyForReviewAt,
				}
				cacheMisses++
			}
		}

		const docsReviews = rawDocsReviews.filter((r) => isHuman(r.user.login))
		const docsComments = rawDocsComments.filter((c) => isHuman(c.user.login))
		const codeComments = rawCodeComments.filter((c) => isHuman(c.user.login))
		const codeReviews = rawCodeReviews.filter((r) => isHuman(r.user.login))

		// Promptless relaying "I've addressed your feedback" while tagging the
		// code PR author functions exactly like a human teammate's reminder —
		// the one bot action let into ping detection, since every other bot
		// comment is pure noise there. Used only for the ping clock below, not
		// for operatorReviewDate/approvals (promptless's login never matches
		// an operator or the author, so it's a no-op for those anyway).
		const pingEligibleDocsComments = rawDocsComments.filter(
			(c) => isHuman(c.user.login) || c.user.login === PROMPTLESS,
		)
		// Not on the code PR: there Promptless only posts automatic notices and
		// replies ("Updated the documentation… Triggered by… (@author)"). The
		// tag names whose change it was, it doesn't ask them to review.
		const pingEligibleCodeComments = rawCodeComments.filter((c) => isHuman(c.user.login))

		// Only meaningful (and only computed) for docs PRs with no linked code
		// PR — see computeDocsAuthorPing above.
		const { date: docsAuthorPingDate, actor: docsAuthorPingActor } = computeDocsAuthorPing(
			pingEligibleDocsComments,
			pr.user.login,
		)
		// The docs PR author's own most recent activity — the equivalent of
		// lastAuthorEventDate, but for the docs PR's own author rather than a
		// linked code PR's author. Powers the standalone-PR clock below.
		const docsAuthorLastEventDate = latestDate([
			...docsComments
				.filter((c) => c.user.login === pr.user.login)
				.map((c) => new Date(c.created_at)),
			...docsReviews
				.filter((r) => r.user.login === pr.user.login)
				.map((r) => new Date(r.submitted_at)),
		])

		const { date: operatorReviewDate } =
			computeOperatorReviewDate(docsReviews, docsComments, operatorLogins, pr.user.login)
		const operatorReviewDone = operatorReviewDate !== null
		const openReview = computeOpenReview(docsReviews, operatorLogins, pr.user.login)

		// GitHub auto-dismisses an APPROVED review the moment new commits
		// land — even a push that only addresses feedback unrelated to what
		// the approver actually signed off on — flipping its state to
		// DISMISSED. A CHANGES_REQUESTED review is never auto-dismissed this
		// way, so among reviews from someone other than the docs PR's own
		// author, DISMISSED is taken to mean "was approved, then the approval
		// got knocked loose by a later push" — the underlying approval fact
		// (finalReviewActionable, the escalation-clock shortcut, the
		// "Approved by X" chip) stays intact rather than disappearing,
		// trusting that a maintainer would have said something if the new
		// commits actually invalidated the review (noteSinceApprovalFlag
		// below is the net that catches that). The content-approved label is
		// no longer required to unlock this — see needsContentApprovedLabelFlag,
		// which turns it into a reminder instead of a gate.
		const isApprovalLike = (r) => r.state === "APPROVED" || r.state === "DISMISSED"
		const devApproved = appPRAuthor
			? docsReviews.some((r) => r.user.login === appPRAuthor && isApprovalLike(r))
			: false
		const nonOperatorApprovals = docsReviews.filter(
			(r) => isApprovalLike(r) && !operatorLogins.has(r.user.login.toLowerCase()),
		)
		const approvedByNonOperator = nonOperatorApprovals.length > 0
		// The content-approved label isn't only a record of a formal review
		// that later got dismissed (see needsContentApprovedLabelFlag below) —
		// a maintainer also applies it when the code PR author approves the
		// content in a plain comment instead of a formal GitHub review, which
		// devApproved/approvedByNonOperator never see. Either way the label
		// means the same thing: someone outside the team has signed off on the
		// content, so it counts exactly like devApproved/approvedByNonOperator
		// wherever those gate the code-author clock.
		const contentApprovedSignal = devApproved || approvedByNonOperator || hasContentApprovedLabel
		// Latest approval from someone who isn't an operator — the code PR
		// author, or any other outside reviewer. An operator's own approval
		// only vouches for wording/style (see computeOperatorReviewDate), not
		// content accuracy, so it's this date — not lastApprovalDate below —
		// that the reminder report (buildReminderGroups) treats as "someone
		// outside the team actually confirmed this is right."
		const lastNonOperatorApprovalDate = latestDate(
			nonOperatorApprovals.map((r) => new Date(r.submitted_at)),
		)
		// The code author approved, then Promptless changed the docs (the PR's
		// latest commit is not the one they approved on). That approval no
		// longer covers the text, so they need to look again. Only Promptless
		// PRs count: its follow-up commits are real content changes, while a
		// commit on a human's PR may be a small fix. Needs the code PR merged,
		// as that is when the author is asked to review at all.
		const lastCodeAuthorApproval = appPRAuthor
			? docsReviews
					.filter((r) => r.user.login === appPRAuthor && isApprovalLike(r))
					.reduce(
						(latest, r) =>
							!latest || new Date(r.submitted_at) > new Date(latest.submitted_at) ? r : latest,
						null,
					)
			: null
		const docsChangedAfterApproval = Boolean(
			pr.user.login === PROMPTLESS &&
				codeMerged &&
				lastCodeAuthorApproval?.commit_id &&
				pr.head?.sha &&
				lastCodeAuthorApproval.commit_id !== pr.head.sha,
		)
		// Any unrevoked-or-dismissed approval that isn't the PR author
		// approving their own work — GitHub blocks self-approval for everyone
		// except one admin exception, so in practice this exclusion only ever
		// catches that one case. Broader than nonOperatorApprovals above: this
		// is what lets an *operator's* approval count too, which matters for
		// the standalone-PR "ready" logic below (nonOperatorApprovals stays
		// as-is for the linked-PR flows that already relied on excluding
		// operators).
		const qualifyingApprovals = docsReviews.filter(
			(r) => isApprovalLike(r) && r.user.login !== pr.user.login,
		)
		const hasQualifyingApproval = qualifyingApprovals.length > 0
		const operatorApproved = qualifyingApprovals.some((r) =>
			operatorLogins.has(r.user.login.toLowerCase()),
		)
		// Unique approver logins in order — shown as a fact ("Approved by X")
		// in any band, regardless of category, and regardless of whether
		// GitHub currently shows it as a live approval or a dismissed one.
		const approverLogins = [...new Set(qualifyingApprovals.map((r) => r.user.login))]
		// Logins whose approval is currently DISMISSED on GitHub — named on the
		// "Add content-approved label" reminder chip (see approvalChips) so a
		// maintainer knows who to credit when they add the label to make
		// GitHub's own state agree with the tracker's.
		//
		// Scoped to non-operator approvals on purpose. An operator's review
		// only covers style, grammar and wording, never whether the content is
		// technically right, so an operator's dismissed approval is not a
		// record of content approval and must never ask for that label. Only
		// the code PR author, the core team, or another outside reviewer can
		// give content approval.
		const dismissedApproverLogins = [
			...new Set(
				nonOperatorApprovals
					.filter((r) => r.state === "DISMISSED" && r.user.login !== pr.user.login)
					.map((r) => r.user.login),
			),
		]
		const needsContentApprovedLabelFlag =
			dismissedApproverLogins.length > 0 && !hasContentApprovedLabel
		// Most recent qualifying approval on the docs PR. Read by the reminder
		// report (buildReminderGroups) to compare against the last ping —
		// whichever happened more recently decides if the approval or an
		// outstanding comment "wins" — and by noteSinceApprovalFlag below, to
		// catch anything that landed after the fact.
		const lastApprovalDate = latestDate(qualifyingApprovals.map((r) => new Date(r.submitted_at)))
		// Same, but scoped to an operator's own approval specifically — used
		// only to gate dropping earlier community-thread comments (see
		// computeCommunityThread). A non-operator approval doesn't carry the
		// same "a maintainer looked at the whole thread and signed off"
		// weight, so it shouldn't get to silently erase someone else's still-
		// unanswered question just because it happened to land first.
		const lastOperatorApprovalDate = latestDate(
			qualifyingApprovals
				.filter((r) => operatorLogins.has(r.user.login.toLowerCase()))
				.map((r) => new Date(r.submitted_at)),
		)
		// The approval itself can carry the caveat — "LGTM but needs a rebase
		// onto 5.x first" written straight into the review body — so trust in
		// the approval shouldn't hinge only on what came after it.
		const lastApproval = qualifyingApprovals.reduce(
			(latest, r) =>
				!latest || new Date(r.submitted_at) > new Date(latest.submitted_at)
					? r
					: latest,
			null,
		)
		const approvalHasNote = Boolean(lastApproval?.body?.trim())
		// A comment or a non-approving review after the latest approval — the
		// approval might not actually be the last word (a late second thought,
		// a rebase/backport note left alongside it), so it's worth a glance
		// rather than trusting the approval blindly.
		const noteSinceApprovalFlag =
			lastApprovalDate !== null &&
			(approvalHasNote ||
				[...docsComments, ...docsReviews].some(
					(e) =>
						e.state !== "APPROVED" &&
						new Date(e.submitted_at || e.created_at) > lastApprovalDate,
				))

		const { authorRequestPing, authorRequestLatest, escalationRequest } = computeReviewRequests(
			rawReviewRequests,
			operatorLogins,
			appPRAuthor,
		)

		const {
			lastPingDate,
			lastPingActor,
			lastPingSource,
			lastPingByOperator,
			lastPingIsReReview,
			lastOperatorTouch,
			lastOperatorTouchDate,
			lastAuthorEventDate,
			lastAuthorDocsEventDate,
			handbackPing,
		} = computeConversationState({
			docsComments: pingEligibleDocsComments,
			docsReviews,
			codeComments: pingEligibleCodeComments,
			codeReviews,
			operatorLogins,
			appPRAuthor,
			authorRequestPing,
			authorRequestLatest,
			escalationTargetLogins: new Set(ESCALATION_TARGETS.logins),
			escalationDate: escalationRequest ? escalationRequest.date : null,
		})
		// The dev team explicitly handed the PR back to the code author (see
		// computeConversationState) — it's the author's turn now, not the dev
		// team's, so it leaves the escalation-waiting state and rejoins the
		// author remind/follow-up flow (but never re-escalates — §5b).
		const handedBack = handbackPing !== null
		const pingEverSent = lastPingDate !== null
		const daysSincePing = lastPingDate
			? Math.floor((Date.now() - lastPingDate.getTime()) / 86400000)
			: null
		const daysSinceOperatorTouch = lastOperatorTouchDate
			? Math.floor((Date.now() - lastOperatorTouchDate.getTime()) / 86400000)
			: null

		// A human — never Promptless's own automatic re-tag — tagging the code
		// author again *after* their last approval is a deliberate "please look
		// again," not old business the approval already covers. Without this,
		// contentApprovedSignal below locks the category into "monitoring" the
		// moment the author has approved even once, for good, so a later
		// deliberate re-tag (e.g. after Promptless addressed their feedback)
		// never reopens the remind/follow-up/escalate clock and the PR never
		// reaches the reminder report (buildReminderGroups only looks at
		// category). Mirrors hasOutstandingDocsPing's own reasoning exactly —
		// same ping-vs-approval-date comparison, same docs/review-request-only
		// scope — just evaluated here, before category is decided, so it can
		// override contentApprovedSignal instead of arriving too late to matter.
		const hasHumanPingSinceApproval =
			pingEverSent &&
			(lastPingSource === "docs" || lastPingSource === "review-request") &&
			lastPingActor !== PROMPTLESS &&
			(!lastNonOperatorApprovalDate || lastPingDate > lastNonOperatorApprovalDate)

		// CodeRabbit posts a summary on most PRs, so only a review that actually
		// has suggestions counts, and only while it's about the current commit:
		// a later push drops the note. Suggestions are optional, so this is a
		// note on the row and never moves it or starts a clock.
		const codeRabbitSuggestionsFlag = rawDocsReviews.some(
			(r) =>
				r.user.login === "coderabbitai[bot]" &&
				/Actionable comments posted:\s*[1-9]/.test(r.body || "") &&
				r.commit_id === pr.head?.sha &&
				(!lastOperatorApprovalDate || new Date(r.submitted_at) > lastOperatorApprovalDate),
		)

		// The approval is out of date and nobody has asked the author to look
		// again yet. Once a person tags them (hasHumanPingSinceApproval) the
		// normal ping clock takes over, so this only covers the first ask.
		const needsReReview = docsChangedAfterApproval && !hasHumanPingSinceApproval

		const community = computeCommunityThread({
			rawDocsComments,
			rawDocsReviews,
			operatorLogins,
			appPRAuthor,
			lastOperatorApprovalDate,
		})

		// §5a — independent action flags.
		//
		// The final-review action ("do the review, then merge") is only
		// offered once the code PR has merged — while it's still open we don't
		// merge the docs PR, so an approval is surfaced as a *fact* (the
		// "Approved by X" chip) on a waiting row rather than as a merge
		// action. A standalone PR has no code PR to wait on, so any
		// qualifying approval — including the operator's own — is enough;
		// there's no one else left to review it.
		//
		// The label itself has no valid state anymore — the workflow that used
		// it (a human marking "code PR not merged yet") is gone, replaced by
		// the docs PR simply opening as a draft. It's deliberately still gated
		// on codeMerged anyway: this flag feeds isNeedTodayRow, so dropping the
		// gate would drag every label-carrying row out of Waiting and into
		// Need-today for what is only housekeeping. The stragglers still drain
		// on their own — every code PR eventually merges or closes.
		let removeLabelFlag = codeMerged && hasLabel
		let finalReviewActionable = appPRNumber
			? contentApprovedSignal && codeMerged
			: hasQualifyingApproval
		// A confirmed backport of an already-merged parent carries the same
		// reviewed text, so it doesn't need its own separate content review —
		// force it ready regardless of what this PR's own (likely nonexistent)
		// reviews say. Not merged yet: the parent might still change under
		// review, so this PR waits instead (see the category override below).
		const backportParentMerged = backportParent !== null && backportParent.merged
		if (backportParentMerged) finalReviewActionable = true
		// The code author was asked to review again after their approval (a
		// re-review). Their old approval no longer covers what changed, so the
		// maintainer's final review waits until they answer.
		if (lastPingIsReReview && hasHumanPingSinceApproval && !handedBack) {
			finalReviewActionable = false
		}
		// Just a label check — no clock, no "since when". You put the label on
		// (or a bot did); this just makes sure it doesn't go unnoticed.
		let needsRebaseFlag = hasNeedsRebaseLabel
		// The PR is on the wrong branch, so neither the backport-label
		// suggestion nor the "backport, then merge" framing below should sit
		// alongside it: copying a change onward from a branch it doesn't
		// belong on contradicts "the branch needs fixing first."
		//
		// wrongBranchFlag is the tracker working this out itself from the code
		// repo, so it no longer waits for a human to notice and apply
		// needs-rebase. The older label-driven path stays as a second trigger:
		// it reads the docs PR's *own* milestone, so it still catches a PR
		// whose code PR link is missing or unparseable, where no expected
		// branch can be derived at all.
		let rebaseWinsOverBackport =
			wrongBranchFlag ||
			(needsRebaseFlag && backportContradictsMilestone(baseBranch, milestoneTitle))
		// Dependabot bump PRs always need porting to older maintained branches,
		// even one opened straight against the latest release branch — unlike
		// a content PR, there's no "this only ever targets one branch" case
		// for a dependency bump, so the olderBranch requirement is waived for
		// them. A PR that's itself the hand-made backport of a bump is
		// excluded the same way Promptless's per-branch PRs are.
		let backportLabelFlag =
			(olderBranch || isDependabotPR) &&
			!hasBackportLabel &&
			!rebaseWinsOverBackport &&
			!isPurposeBuiltForBranch(pr.title, baseBranch, pr.user.login) &&
			!isManualDependencyBackport &&
			// A confirmed cherry-pick of another docs PR *is* the backport, so
			// asking for the label on top of it would be redundant — same
			// reasoning as the two exclusions above.
			backportParent === null
		// Promptless should have flipped this out of draft the moment the code
		// PR merged (see STALE_DRAFT_HOURS) — still a draft this long after
		// means the bot's automation didn't fire, and a human needs to mark it
		// ready manually.
		let staleDraftFlag =
			isDraft &&
			codeMerged &&
			codeMergedDate !== null &&
			Date.now() - codeMergedDate.getTime() > STALE_DRAFT_HOURS * 3600000
		// Informational only: the docs PR says it's ready, but its linked code
		// PR is still open. Either it was marked ready too early, or the code
		// PR link in the description is wrong or out of date.
		//
		// Gated on readyForReviewAt because "not a draft" on its own doesn't
		// mean anything converted it: PRs opened straight to ready — the old
		// workflow, and community PRs — have simply never been drafts, and an
		// open code PR alongside one of those is normal, not a mistake. Only a
		// PR that actually fired a ready_for_review event can have been marked
		// ready too early.
		let prematureReadyFlag =
			!isDraft &&
			appPRNumber !== null &&
			!codeMerged &&
			!codeClosed &&
			readyForReviewAt !== null
		if (codeClosed) {
			removeLabelFlag = false
			finalReviewActionable = false
			backportLabelFlag = false
			needsRebaseFlag = false
			rebaseWinsOverBackport = false
			staleDraftFlag = false
			prematureReadyFlag = false
		}
		// A confirmed backport doesn't carry its own "still needs older
		// branches" checklist — that's the parent's job (see backportTargetsText
		// and its hasBackportLabel sibling below, which already excludes this
		// case the same way). Without this, a backport child sitting on an
		// older branch than the latest release would wrongly show "also needs"
		// branches that are really the parent's outstanding work, not its own.
		const backportModifierActive =
			finalReviewActionable && olderBranch && !rebaseWinsOverBackport && backportParent === null
		// The operator's own approval settled a standalone PR — nothing left
		// to review, just merge. Distinct wording from the plain
		// finalReviewActionable case (where a *non*-operator approved and the
		// operator's own look is still the thing that's pending). Backport
		// targeting is a structural concern independent of who approved, so
		// it still wins over this and keeps its own chip.
		const standaloneOperatorReady =
			finalReviewActionable && !appPRNumber && operatorApproved && !backportModifierActive

		// Plain inactivity signal — nothing has happened on either PR (docs
		// or linked code) for 30+ days. Independent of category, so it can
		// surface even on a row that otherwise looks fine (e.g. quietly
		// "monitoring").
		const lastActivityDate = latestDate(
			[pr.updated_at, codeUpdatedAt].filter(Boolean).map((d) => new Date(d)),
		)
		const daysSinceActivity = lastActivityDate
			? Math.floor((Date.now() - lastActivityDate.getTime()) / 86400000)
			: null
		// A draft docs PR whose linked code PR is still open is *supposed* to
		// be quiet — it's waiting on the code PR, which moves at its own pace,
		// so 30+ days of silence there isn't a real staleness signal. An
		// abandoned code PR is still caught: codeClosed routes the row to
		// "needs-close-docs-pr" below regardless of this flag.
		const quietDraftIsExpected = isDraft && appPRNumber && !codeMerged && !codeClosed
		const staleFlag =
			daysSinceActivity !== null && daysSinceActivity > 30 && !quietDraftIsExpected

		// §5b — primary lifecycle category, first match wins.
		//
		// Triage (milestone) is checked before "needs review" so an
		// un-milestoned PR still surfaces the missing piece instead of
		// jumping straight to "review this docs PR".
		let category
		// Only a docs PR with a linked code PR needs a milestone. Without one
		// there is no code release to match it to.
		const needsMilestone = !effectiveHasMilestone && appPRNumber !== null
		if (codeClosed) {
			category = "needs-close-docs-pr"
		} else if (
			escalationRequest &&
			(!appPRNumber || codeMerged) &&
			!contentApprovedSignal
		) {
			// Only treat an escalation as "live" once the code PR has merged (or
			// there's no code PR at all). Escalating while the code PR is still
			// open is an old-workflow artifact — the docs can't be finalised until
			// the code lands — so such a PR waits for the merge (falls through to
			// waiting-code-pr-merge) instead of showing up in the escalation queue
			// or the author's reminder list.
			//
			// An explicit escalation is a deliberate operator action — it wins
			// over whatever the automatic day-count clock below would otherwise
			// say, even if it fires before the usual ESCALATE_DAYS threshold. An
			// approval (checked first, same as the code-author clock) still
			// settles everything regardless.
			//
			// The escalation is chasing exactly one thing: a response from the
			// author. The core team is only a fallback for author silence, so the
			// moment the author engages — dev team weighed in or not — it's no
			// longer the core team's problem: hand it to the maintainer to check.
			// This is what frees the core team (the reminder page's escalation
			// list reads straight off this category, so the row drops out of it).
			// Anchored on the latest ask to the author (a hand-back tag or a ping,
			// else the escalation itself), so a reply predating that doesn't count.
			const escalationAnchor = lastPingDate || escalationRequest.date
			if (lastAuthorDocsEventDate && lastAuthorDocsEventDate > escalationAnchor) {
				if (lastOperatorTouchDate && lastOperatorTouchDate > lastAuthorDocsEventDate) {
					category =
						daysSinceOperatorTouch >= FOLLOWUP_DAYS
							? "needs-remind-code-author"
							: "monitoring"
				} else {
					category = "needs-check-author-response"
				}
			} else if (!handedBack) {
				// Author still silent and the dev team hasn't handed it back —
				// genuinely still waiting on the dev team. Unlike the code-author
				// ping clock, a dev-team comment alone doesn't clear this; it
				// persists until an approval, the code PR closing, a hand-back, or
				// the author replying (all handled above/around here).
				category = "waiting-escalation-response"
			} else if (daysSincePing >= FOLLOWUP_DAYS) {
				// Handed back, author still hasn't answered — keep reminding, but
				// never re-escalate (it just came from the core team), until stale.
				category = "needs-followup"
			} else {
				category = "waiting-code-author-response"
			}
		} else if (operatorReviewDone && !appPRNumber) {
			// A standalone docs PR has no linked code PR to wait on, so unlike
			// the code-author clock below, your own review is itself the ask
			// — no explicit @-tag is required to start counting, since
			// there's no merge to defer to instead.
			//
			// A qualifying approval — operator or not, since for a standalone
			// PR the operator's own approval is the final review, there's no
			// one else left to wait on — settles it the same way it does the
			// code-author flow, unless it still needs a rebase, since a wrong
			// branch target is worth flagging regardless of content approval.
			if (hasQualifyingApproval && !needsRebaseFlag) {
				category = "monitoring"
			} else if (pr.user.login === PROMPTLESS) {
				// Promptless authored this and there's no code PR — no human to
				// remind, chase, or check a response from. It's purely a maintainer
				// review/merge call, so hold it at blocked-no-code-pr (whose chip
				// offers the one sensible outward step: ask the Core Team to sign
				// off on the generated content). It never advances into the
				// remind/follow-up/escalate-the-author clock below.
				category = "blocked-no-code-pr"
			} else if (
				docsAuthorLastEventDate &&
				lastOperatorTouchDate &&
				docsAuthorLastEventDate > lastOperatorTouchDate
			) {
				// They've replied since your most recent touch — come take a
				// look. (Anchored on your *latest* comment/review, not the
				// first one — you may well have looked more than once.)
				category = "needs-check-author-response"
			} else {
				const daysSinceReview = Math.floor(
					(Date.now() - lastOperatorTouchDate.getTime()) / 86400000,
				)
				if (daysSinceReview >= ESCALATE_DAYS) category = "needs-escalate-core-team"
				else if (daysSinceReview >= FOLLOWUP_DAYS) category = "needs-followup"
				else category = "blocked-no-code-pr"
			}
		} else if (
			needsMilestone &&
			!(codeMerged && !wrongBranchFlag)
		) {
			// A missing milestone blocks triage-first the way it always has —
			// *except* when the code PR has already merged and its branch
			// already lines up with where the docs PR is actually targeted
			// (wrongBranchFlag). In that case an operator simply
			// forgetting to file the milestone isn't a reason to hold up the
			// code author's review: the milestone doesn't change what they'd
			// be reviewing. A real branch mismatch still blocks, since
			// reminding them now risks asking them to review it twice, once
			// before and once after the docs PR gets retargeted. The missing
			// milestone itself stays visible either way, as its own chip (see
			// missingMilestoneFlag below), so it doesn't get forgotten.
			category = "needs-milestone"
		} else if (appPRNumber && codeMerged) {
			// The remind/follow-up/escalate clock no longer waits on a formal
			// docs-PR review — some docs PRs need no content changes at all,
			// so review is skipped by design and you wait for the code
			// author to confirm instead. Whether you've reviewed is tracked
			// separately (reviewPendingFlag below) as an overlay chip, not a
			// gate on this chain.
			//
			// An approval from anyone other than a maintainer — the code
			// author themselves, or a community reviewer — outranks the
			// clock entirely: maintainers typically approve *last*, as a
			// final sign-off, so a non-maintainer approval is a strong,
			// independent signal that content-wise this is done. No more
			// nudging; it settles into monitoring like a normal reply would.
			// The content-approved label carries the same weight when it's the
			// only record of that sign-off (see contentApprovedSignal above).
			// Unless a human has deliberately tagged the author again since that
			// approval (hasHumanPingSinceApproval) — that's a fresh, still-
			// unanswered ask the approval didn't anticipate, so it falls through
			// to the same ping clock as if there'd been no approval at all yet.
			if (contentApprovedSignal && !hasHumanPingSinceApproval && !needsReReview) {
				category = "monitoring"
			} else if (needsReReview) {
				// Skips the ping clock on purpose: an older ping (from before
				// the approval) says nothing about this new ask.
				category = "needs-remind-code-author"
			} else if (!pingEverSent) {
				category = "needs-remind-code-author"
			} else if (lastAuthorEventDate && lastAuthorEventDate > lastPingDate) {
				// Author replied since the last ping.
				if (lastOperatorTouchDate && lastOperatorTouchDate > lastAuthorEventDate) {
					// An operator already replied after the author — normal
					// back-and-forth. If it's gone quiet for a week, resurface
					// as a prompt to send another reminder.
					category =
						daysSinceOperatorTouch >= FOLLOWUP_DAYS
							? "needs-remind-code-author"
							: "monitoring"
				} else {
					// Author replied, no operator has looked yet.
					category = "needs-check-author-response"
				}
			} else {
				// A ping is outstanding, no author reply since — run the
				// remind/follow-up/escalate clock off the latest ping.
				if (daysSincePing >= ESCALATE_DAYS) category = "needs-escalate-core-team"
				else if (daysSincePing >= FOLLOWUP_DAYS) category = "needs-followup"
				else category = "waiting-code-author-response"
			}
		} else if (!operatorReviewDone) {
			category = "needs-operator-review"
		} else if (operatorReviewDone && appPRNumber && !codeMerged) {
			// Code PR still open — don't start any clock, just wait.
			category = "waiting-code-pr-merge"
		} else {
			category = "monitoring"
		}

		// A confirmed backport waits on its *parent*, not on its own clock —
		// the parent's row already carries the real ask (review, follow-up,
		// escalate); redoing that chain here would just be asking twice for
		// the same thing. Skipped when this PR's own linked code PR was
		// abandoned (codeClosed already routed it to needs-close-docs-pr
		// above, and that's a fact about this PR, independent of the parent),
		// and once the parent's merged, where finalReviewActionable above
		// already promoted this PR straight to ready-to-merge instead.
		if (backportParent !== null && !backportParentMerged && !codeClosed) {
			category = "waiting-backport-parent"
		}

		// Once the parent is merged, the code author has already had their say
		// on this text there, so the copy never starts a review clock of its
		// own. The row keeps only its "Merge" chip (finalReviewActionable). A
		// maintainer who tags or escalates on the copy itself is asking for
		// something new, so that clock is left running.
		if (backportParentMerged && !codeClosed && !escalationRequest && !hasHumanPingSinceApproval) {
			category = "monitoring"
		}

		// Independent flag: the code PR merged but you haven't formally
		// reviewed the docs PR yet. The clock above no longer waits on that
		// (see the comment above), so this just keeps "you still haven't
		// reviewed it" visible as its own chip alongside whatever the clock
		// is showing, instead of being lost. Suppressed for a confirmed
		// backport — its content review happens on the parent, not here.
		const reviewPendingFlag =
			appPRNumber && codeMerged && !operatorReviewDone && backportParent === null

		// Independent flag: the milestone is still missing, but that no
		// longer blocked the category above (see the branch-match carve-out
		// there) — so it needs its own chip to stay visible instead of
		// silently going unfiled. Whenever the category *is* still
		// needs-milestone, this and that are the same fact, so the chip only
		// needs to render once regardless of which case triggered it.
		// Suppressed for a confirmed backport — the milestone belongs to the
		// parent, which is where the code PR's milestone/branch logic already
		// points; asking for one here would just be asking for a duplicate.
		const missingMilestoneFlag = needsMilestone && backportParent === null

		// §3b — when this docs PR actually became reviewable, not when it was
		// opened. Promptless opens docs PRs as drafts while the code PR is
		// still open and marks them ready the moment it merges — for those,
		// "opened N days ago" undercounts nothing but overstates how long a
		// maintainer could have acted, so the real ready_for_review event date
		// is preferred. Falls back to codeMergedDate (belt-and-braces, in case
		// the event is missing but the merge date is known) and then to
		// createdAt for PRs opened directly ready-for-review — the old
		// workflow, and community PRs — which never fire that event at all.
		const readyForReviewDate = readyForReviewAt ? new Date(readyForReviewAt) : null
		const readyDate = readyForReviewDate || codeMergedDate || new Date(pr.created_at)
		const readyDateSource = readyForReviewDate
			? "ready_for_review"
			: codeMergedDate
				? "code_merged"
				: "created"

		// Already pinged the code author (on either PR), and the fact isn't
		// already narrated by the category's own metaLine text above (the
		// post-merge remind/follow-up/escalate categories all name the ping
		// inline). Mainly covers the pre-merge "still open" case, plus any
		// PR still stuck in triage (needs-milestone etc.) despite an
		// already-sent ping.
		const remindedWhileOpen =
			pingEverSent && appPRNumber && !codeClosed && !REMINDER_SHOWN_INLINE.has(category)

		prData.push({
			title: pr.title,
			number: pr.number,
			sourceRepo: pr.sourceRepo,
			repoShort: pr.sourceRepo.split("/")[1].replace("-new", ""),
			url: pr.html_url,
			docsAuthor: pr.user.login,
			labelNames: pr.labels.map((l) => l.name),
			headSha: pr.head?.sha ?? null,
			// Approvals from privacy project contributors (dismissed ones
			// count too, same as approverLogins). Used by
			// resolvePrivacyProject.
			privacyApprovals: docsReviews
				.filter(
					(r) =>
						isApprovalLike(r) &&
						PRIVACY_PROJECT_LOGINS.some((l) => l.toLowerCase() === r.user.login.toLowerCase()),
				)
				.map((r) => ({ login: r.user.login, date: r.submitted_at, commitId: r.commit_id ?? null })),
			// Everything said or asked on the docs PR, in one flat list (bots
			// included, so the resolver can ignore them itself). Used by
			// resolvePrivacyProject to tell if someone is waiting on an approver.
			privacyActivity: [
				...rawDocsReviews.map((r) => ({
					kind: "review",
					login: r.user.login,
					date: r.submitted_at,
					body: r.body,
				})),
				...rawDocsComments.map((c) => ({
					kind: "comment",
					login: c.user.login,
					date: c.created_at,
					body: c.body,
				})),
				...rawDocsReviewComments.map((c) => ({
					kind: "inline",
					login: c.user.login,
					date: c.created_at,
					body: c.body,
					thread: c.thread,
				})),
				...rawReviewRequests
					.filter((e) => e.requested_reviewer)
					.map((e) => ({
						kind: "request",
						login: e.actor.login,
						target: e.requested_reviewer.login,
						date: e.created_at,
					})),
			],
			privacyProject: null,
			createdAt: pr.created_at,
			readyDate,
			readyDateSource,
			isDraft,
			hasLabel,
			hasBackportLabel,
			hasContentApprovedLabel,
			needsContentApprovedLabelFlag,
			dismissedApproverLogins,
			hasMilestone,
			milestoneTitle,
			baseBranch,
			latestReleaseBranch,
			newerDocsBranches,
			targetsOlderBranch: olderBranch,
			appPRRepo,
			appPRNumber,
			appPRUrl,
			appPRAuthor,
			codeMerged,
			codeMergedDate,
			codeClosed,
			operatorReviewDate,
			operatorReviewDone,
			openReview,
			devApproved,
			approvedByNonOperator,
			contentApprovedSignal,
			hasQualifyingApproval,
			operatorApproved,
			approverLogins,
			lastApprovalDate,
			lastNonOperatorApprovalDate,
			noteSinceApprovalFlag,
			codeRabbitSuggestionsFlag,
			docsAuthorPingDate,
			docsAuthorPingActor,
			pingEverSent,
			lastPingDate,
			lastPingActor,
			lastPingSource,
			lastPingByOperator,
			lastPingIsReReview,
			// The author already approved the content; the latest ping is a
			// comment made after that (a question, a nudge), not a request to
			// review. The copy says "commented", not "reminded to review".
			askedAfterApproval: contentApprovedSignal && hasHumanPingSinceApproval,
			needsReReview,
			escalationRequest,
			handedBack,
			daysSincePing,
			lastOperatorTouch,
			lastOperatorTouchDate,
			daysSinceOperatorTouch,
			lastAuthorEventDate,
			docsAuthorLastEventDate,
			reviewPendingFlag,
			missingMilestoneFlag,
			community,
			remindedWhileOpen,
			removeLabelFlag,
			finalReviewActionable,
			backportReadyToMerge: backportParentMerged,
			backportParentApproved: null,
			backportChildNumbers: [],
			backportChildBranches: [],
			outstandingNewerBranches: newerDocsBranches,
			backportLabelFlag,
			staleDraftFlag,
			prematureReadyFlag,
			isDependabotPR,
			isManualDependencyBackport,
			needsRebaseFlag,
			backportModifierActive,
			standaloneOperatorReady,
			rebaseWinsOverBackport,
			codeBaseBranch,
			codeMilestoneBranch,
			codeExpectedBranch,
			codeExpectedFromBaseBranch,
			featureNotInBranch,
			codeExpectedFromMergedBranch,
			docsMilestoneBranch,
			wrongBranchFlag,
			backportParentNumber: backportParent ? backportParent.number : null,
			backportParentBranch: backportParent ? backportParent.branch : null,
			// Same repo as this PR unless the parent was copied in from the
			// sister docs repo (see extractBackportParentNumber).
			backportParentRepo: backportParent ? backportParent.repo : null,
			expectedBranchMissingFlag,
			docsMilestoneWrongFlag,
			codeMilestoneAdvisoryFlag,
			needsRebaseLabelFlag,
			daysSinceActivity,
			staleFlag,
			category,
		})
		} catch (err) {
			console.error(
				`\n  ⚠ skipping ${cacheKey(pr.sourceRepo, pr.number)} — processing failed: ${err.message}`,
			)
			processingFailures++
		}
	}

	// Drop entries for docs PRs no longer open (merged/closed) so the cache
	// file doesn't grow forever.
	const liveKeys = new Set(allPRs.map((pr) => cacheKey(pr.sourceRepo, pr.number)))
	for (const key of Object.keys(cache)) {
		if (!liveKeys.has(key)) delete cache[key]
	}
	saveCache(cache)

	resolveBackportRelationships(prData)
	resolvePrivacyProject(prData)
	resolveSiblingReminders(prData)
	resolveReReviewAsks(prData)
	resolveNotInLastMinor(prData)

	const failNote = fetchFailures > 0 ? `, ${fetchFailures} fetch failed (kept prior)` : ""
	const skippedNote =
		processingFailures > 0 ? `, ${processingFailures} skipped (processing failed)` : ""
	console.log(
		`\n✅ Done! 📦 cache: ${cacheHits} reused, ${cacheMisses} fetched${failNote}${skippedNote}\n`,
	)

	console.log("📥 Checking community issues and PRs...")
	const inbox = await buildInbox({
		fetchAllPages,
		isHuman,
		team: operatorLogins,
		noCache: NO_CACHE,
	})
	const teamNames = loadTeamNames()
	if (teamNames.length === 0) teamNames.push(authenticatedUser)

	generateHTML(prData, {
		operatorUsername: authenticatedUser,
		inboxBanner: inboxBannerHtml(inbox, { teamNames, escapeHtml }),
	})
	console.log("📄 Report saved to: tracker-report.html")

	generateReminderHTML(
		{ groups: buildReminderGroups(prData), escalations: buildEscalationList(prData) },
		{ now: new Date() },
	)
	console.log("📄 Reminders saved to: tracker-reminders.html")

	generateGuideHTML({ now: new Date() })
	console.log("📄 Guide saved to: tracker-guide.html")

	generatePrivacyHTML(prData, { now: new Date() })
	console.log("📄 Privacy project reviews saved to: tracker-privacy.html")

	generateInboxHTML(inbox, {
		now: new Date(),
		escapeHtml,
		formatUpdated,
		pageNavHtml,
		nextUpdateNoticeHtml,
		css: SUBPAGE_CSS,
	})
	console.log("📄 Inbox saved to: tracker-inbox.html")
	console.log("Open it in your browser to view the dashboard\n")
}

// ---------------------------------------------------------------------------
// Rendering (docs/dashboard-redesign.md, mockups/dashboard-redesign.html)
// ---------------------------------------------------------------------------

const ACTIONABLE_CATEGORIES = new Set([
	"needs-close-docs-pr",
	"blocked-no-code-pr",
	"needs-escalate-core-team",
	"needs-followup",
	"needs-remind-code-author",
	"needs-check-author-response",
	"needs-operator-review",
	"needs-milestone",
])

// Community-thread kinds that are visibility-only and never pull a row into
// Need-today or bump its severity on their own: a thread waiting on the code
// *author* (the escalation clock already owns that), and Promptless tagging
// only an operator (a quiet FYI — see computeCommunityThread — that's often
// just a chore confirmation or an empty "thanks," not a real ask), and an
// operator's untagged comment (often just their own note). Every other
// community thread — waiting on you, a third party, or untagged from a
// non-operator — does count.
const LOW_PRIORITY_COMMUNITY_KINDS = new Set([
	"author",
	"promptless-fyi",
	"promptless-confirm",
	"operator-note",
])

// Exception: once you've reviewed the docs PR and its code PR is still open,
// that's a pure waiting state by design — only review status should gate
// Need-today vs. Waiting there, so a live thread on top of it stays visible
// (via waitingChipsFor) without pulling the row back into Need-today.
function communityForcesToday(pr) {
	if (pr.category === "waiting-code-pr-merge") return false
	return pr.community.lit && !LOW_PRIORITY_COMMUNITY_KINDS.has(pr.community.waitingOnKind)
}

function isNeedTodayRow(pr) {
	return (
		ACTIONABLE_CATEGORIES.has(pr.category) ||
		pr.finalReviewActionable ||
		pr.removeLabelFlag ||
		pr.backportLabelFlag ||
		pr.needsRebaseFlag ||
		pr.staleDraftFlag ||
		pr.codeMilestoneAdvisoryFlag ||
		// The code PR merged and nobody's formally reviewed the docs PR yet —
		// without this, a row whose category is otherwise quiet (monitoring,
		// waiting-code-pr-merge) would carry the blue "Review this docs PR —
		// code PR merged" chip while sitting in a band with no severity/edge
		// concept at all (Waiting hardcodes data-sev="none"; Monitoring rows
		// have no edge). This is a real "you need to review it" action item,
		// so it belongs here regardless of what else the category says.
		pr.reviewPendingFlag ||
		communityForcesToday(pr)
	)
}

// A brand-new PR still missing its milestone — ordinarily not urgent (see
// isBringForwardRow below), *unless* the docs can actually land now, in
// which case it shouldn't linger in triage on its own schedule: someone
// needs to add the milestone and get eyes on the content promptly.
//
// "Can land now" is two cases, not one. The obvious one is a PR out of
// draft — it's reviewable this minute. The second is a PR still *in* draft
// whose code PR has already merged: that's Promptless's automation having
// failed to mark it ready (see staleDraftFlag), and it's the case that most
// needs a human. Testing !isDraft alone would send exactly those rows to
// Bring it forward and bury the bot failure, so codeMerged has to count too.
//
// A draft whose code PR is genuinely still open has no deadline pressure
// and stays untouched by this.
function isUrgentTriageRow(pr) {
	return pr.category === "needs-milestone" && (!pr.isDraft || pr.codeMerged)
}

// A docs PR still waiting on your review, but its linked code PR hasn't
// merged yet — there's no release deadline pushing this one, so unlike
// isUrgentTriageRow above it stays out of Need-today regardless of draft
// status. Matches the same "no rush yet" boundary categorySeverity already
// draws for this category's edge color (muted triage grey vs. blue act): a
// linked PR whose code is still open never gets the blue "act" treatment
// there either. (needs-operator-review is only ever assigned once the
// appPRNumber-and-codeMerged branch has already failed, so appPRNumber here
// implies the code PR is still open — no separate !codeMerged check needed.)
function isPendingCodeReviewRow(pr) {
	return pr.category === "needs-operator-review" && Boolean(pr.appPRNumber)
}

// Bring it forward: not urgent, but worth surfacing on your own schedule
// rather than buried in — or missing entirely from — the urgent list. Carved
// out of what would otherwise be Need-today (never out of Waiting or
// Monitoring, which stay as they are): brand-new PRs still needing their
// first milestone (unless isUrgentTriageRow says otherwise), a review
// that's on hold for a code PR that hasn't merged yet, and anything stale.
// An approval never qualifies on its own, however "clean" the row otherwise
// looks — once something is approved, merging it is the whole point, and
// only an operator can do that, so it stays in Need-today until it's merged
// (see finalReviewActionable in isNeedTodayRow).
function isBringForwardRow(pr) {
	return (
		(pr.category === "needs-milestone" && !isUrgentTriageRow(pr)) ||
		isPendingCodeReviewRow(pr) ||
		pr.staleFlag
	)
}

// Which of the three Bring-it-forward groups a row belongs to, in the order
// they're listed: new PRs to triage, then reviews on hold for their code PR,
// then stale.
// "Nudge due": someone was already asked, the wait is over, and asking again
// is the only thing left to do. A row with any task of the maintainer's own
// (a label, a milestone, a branch, a review, an unanswered comment) stays in
// "Do now", so that task isn't tucked away. An approved row whose later
// question is still unanswered does count: its final review waits too.
function isNudgeDueRow(pr) {
	const chasing =
		pr.category === "needs-followup" ||
		pr.category === "needs-escalate-core-team" ||
		(pr.category === "needs-remind-code-author" && pr.pingEverSent && !pr.needsReReview)
	if (!chasing) return false
	const ownTask =
		pr.removeLabelFlag ||
		pr.backportLabelFlag ||
		pr.needsRebaseLabelFlag ||
		pr.expectedBranchMissingFlag ||
		pr.missingMilestoneFlag ||
		pr.needsContentApprovedLabelFlag ||
		pr.reviewPendingFlag ||
		pr.coveredByTwin ||
		(pr.community.lit && pr.community.waitingOnKind === "operator")
	return !ownTask
}

function bringForwardRank(pr) {
	if (pr.category === "needs-milestone") return 0
	if (pr.staleFlag) return 2
	if (isPendingCodeReviewRow(pr)) return 0.5
	return 1
}

function escapeHtml(text) {
	if (text == null) return ""
	const map = {
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#039;",
	}
	return String(text).replace(/[&<>"']/g, (m) => map[m])
}

// Plain-text search index for the quick-search box — lets a maintainer find
// a row by docs or code PR number, title, either author, or any chip text
// (e.g. "escalate", "stale", "rebase") without needing to know which band
// it landed in. Built from raw fields rather than the already-escaped chip
// HTML so it isn't polluted by markup; escaped once, as a whole, when it's
// written into the data-search attribute by the caller.
function searchBlobFor(pr, chips) {
	const parts = [pr.repoShort, `#${pr.number}`, pr.title, pr.docsAuthor]
	if (pr.appPRNumber) parts.push(`#${pr.appPRNumber}`)
	if (pr.appPRAuthor) parts.push(pr.appPRAuthor)
	if (chips && chips.length) parts.push(...chips.map((c) => c.text))
	return parts
		.filter(Boolean)
		.join(" ")
		.toLowerCase()
}

// A compact fingerprint of everything that decides what a row's chips/marks
// say — read by the client-side checklist so a checked-off row resets itself
// once the underlying situation has actually moved on (e.g. the milestone got
// added, or the review got done) rather than staying struck through forever
// just because the PR key is still on the report. Built from the same `pr`
// fields regardless of which page renders it (tracker-report.html vs.
// tracker-reminders.html), so checking a row on one page doesn't spuriously
// reset it on the other when nothing about the PR has actually changed.
function statusSignature(pr) {
	return JSON.stringify([
		// Added only when set, so other rows keep their checkmarks.
		...(pr.openReview ? [pr.openReview] : []),
		pr.category,
		pr.finalReviewActionable,
		pr.standaloneOperatorReady,
		pr.removeLabelFlag,
		pr.backportLabelFlag,
		pr.needsRebaseFlag,
		pr.rebaseWinsOverBackport,
		pr.staleDraftFlag,
		pr.prematureReadyFlag,
		pr.reviewPendingFlag,
		pr.missingMilestoneFlag,
		pr.staleFlag,
		pr.handedBack,
		pr.remindedWhileOpen,
		pr.approverLogins,
		pr.needsContentApprovedLabelFlag,
		pr.community.lit ? pr.community.waitingOnKind : null,
		pr.codeMilestoneAdvisoryFlag,
		pr.backportParentNumber,
		pr.backportParentApproved,
		pr.backportReadyToMerge,
		pr.backportChildNumbers,
		pr.outstandingNewerBranches,
		pr.hasLabel,
		pr.hasMilestone,
		pr.codeMerged,
		pr.codeClosed,
		pr.operatorReviewDone,
		pr.pingEverSent,
		pr.remindedViaSibling ? `${pr.remindedViaSibling.repoShort}#${pr.remindedViaSibling.number}` : null,
		pr.privacyProject ? pr.privacyProject.login : null,
	])
}

function daysAgoText(date) {
	if (!date) return "recently"
	const days = Math.floor((Date.now() - date.getTime()) / 86400000)
	if (days <= 0) return "today"
	if (days === 1) return "yesterday"
	return `${days} days ago`
}

// needs-followup/needs-escalate-core-team/needs-check-author-response are
// shared by two clocks: the code-author one (anchored on the last ping) and
// the standalone-docs-PR one (anchored on your own review, no linked code
// PR to wait on) — this picks whichever anchor actually applies.
function clockDaysSince(pr) {
	const anchor = pr.appPRNumber ? pr.lastPingDate : pr.lastOperatorTouchDate
	return anchor ? Math.floor((Date.now() - anchor.getTime()) / 86400000) : null
}

const SEV_RANK = { critical: 5, serious: 3, act: 2, triage: 1, none: 0 }

// Severity from the primary category alone.
function categorySeverity(pr) {
	switch (pr.category) {
		case "needs-close-docs-pr":
			// A docs PR whose code PR closed without merging is dead weight —
			// it should get the same urgency as an escalation, not sit in its
			// own untabbed tier where neither the Critical nor Serious filter
			// would ever surface it.
			return "critical"
		case "needs-escalate-core-team":
			return "critical"
		case "needs-followup":
			return "serious"
		case "needs-remind-code-author":
			// Once the code PR merges, docs review is the last step before
			// shipping — worth prioritizing right away rather than waiting on
			// the usual reminder clock to bump it up.
			return "serious"
		case "needs-check-author-response":
		// New PRs still needing a milestone land in Bring it forward (see
		// isBringForwardRow) — unless they're ready for review, not a draft
		// (isUrgentTriageRow), in which case they're here in Need-today
		// instead. Either way something genuinely needs doing, so it's "act",
		// not "triage".
		case "needs-milestone":
			return "act"
		case "needs-operator-review":
			// A standalone PR with nothing else gating it renders the blue
			// "act" chip (see chipsFor) since your review is the entire
			// blocker — the edge should match. Stays the muted triage color
			// when a linked code PR is still open and there's no rush yet.
			return !pr.appPRNumber && !pr.isDraft ? "act" : "triage"
		case "blocked-no-code-pr":
			return "triage"
		default:
			// Every flag that can promote a row in isNeedTodayRow has to be
			// listed here too, or a row promoted by that flag alone renders
			// data-sev="none": no edge colour, and hidden by every priority
			// filter tab.
			return pr.finalReviewActionable ||
				pr.removeLabelFlag ||
				pr.backportLabelFlag ||
				pr.needsRebaseFlag ||
				pr.reviewPendingFlag ||
				pr.staleDraftFlag
				? "act"
				: "none"
	}
}

// A community thread contributes its own urgency, which can outrank a quiet
// primary category — someone waiting on *you* is serious.
function communitySeverity(pr) {
	if (!pr.community.lit) return "none"
	if (pr.community.waitingOnKind === "operator") return "serious"
	if (LOW_PRIORITY_COMMUNITY_KINDS.has(pr.community.waitingOnKind)) return "none" // visibility only
	return "act"
}

function severityFor(pr) {
	// A backport copy shown under its parent (see groupBackportCopies) takes
	// the parent's colour, so a priority filter keeps them together.
	if (pr.groupedUnder) return severityFor(pr.groupedUnder)
	const a = categorySeverity(pr)
	const b = communitySeverity(pr)
	return SEV_RANK[b] > SEV_RANK[a] ? b : a
}

// Only ever called on rows that already passed !isBringForwardRow, so
// staleFlag and a clean approval never reach here — they've moved to Bring
// it forward entirely. The needs-milestone category usually goes with them
// too, except when isUrgentTriageRow pulled it into Need-today for being
// out of draft; those fall through to the default rank at the bottom, since
// nothing here names them specifically. Likewise, needs-operator-review
// only reaches here when it's a standalone PR (isPendingCodeReviewRow already
// sent every linked-but-still-open one to Bring it forward) — draft or not.
function sortRank(pr) {
	// A finalReviewActionable row still in Need-today is the messy kind —
	// approved and ready, but with something else attached (a rebase flag, a
	// live thread, a milestone advisory...) that keeps it out of Bring it
	// forward's "clean" bucket. It's the closest to done of anything here,
	// so it goes to the very top to push it over the line.
	if (pr.finalReviewActionable) return -1
	if (pr.category === "needs-close-docs-pr") return 0
	if (pr.category === "needs-escalate-core-team") return 2
	if (pr.category === "needs-followup") return 3
	if (pr.community.lit && pr.community.waitingOnKind === "operator") return 3.5
	if (pr.category === "needs-remind-code-author") return 4
	// "You still need to review this" — whether that's because the code PR
	// merged and nobody's looked (reviewPendingFlag) or it's a standalone,
	// non-draft PR with nothing else gating it (the blue chip case, see
	// categorySeverity) — ranks above the muted/gray tier a standalone draft
	// still in needs-operator-review falls to just below.
	if (pr.reviewPendingFlag || (pr.category === "needs-operator-review" && !pr.appPRNumber && !pr.isDraft))
		return 6
	if (pr.category === "needs-operator-review" || pr.category === "needs-check-author-response")
		return 7
	if (pr.community.lit) return 7.5
	if (pr.category === "blocked-no-code-pr") return 8
	return 9
}

function codePRClause(pr) {
	if (!pr.appPRNumber) return "No linked code PR"
	const pillCls = pr.codeClosed ? "closed" : pr.codeMerged ? "merged" : "open"
	const pillText = pr.codeClosed ? "Closed" : pr.codeMerged ? "Merged" : "Open"
	return `Code PR <a href="${pr.appPRUrl}" target="_blank" rel="noopener noreferrer">#${pr.appPRNumber}</a> <span class="pill ${pillCls}">${pillText}</span>`
}

// Whether the switch below already names the docs PR's own author for this
// category — so the fallback in metaLine doesn't repeat it. Every other
// category either has no reason to name them (a linked PR's own appPRAuthor
// is the relevant human there) or the docs PR's author is Promptless anyway,
// which the fallback already excludes on its own.
function docsAuthorShownInline(pr) {
	return (
		pr.category === "blocked-no-code-pr" ||
		(!pr.appPRNumber &&
			["needs-escalate-core-team", "needs-followup", "needs-check-author-response"].includes(
				pr.category,
			))
	)
}

// "RCheesley reviewed 3 days ago". The report is shared by all maintainers,
// so it names who acted instead of saying "you".
function lastTouchText(pr) {
	const touch = pr.lastOperatorTouch
	if (!touch) return "a maintainer replied"
	return `<b>${escapeHtml(touch.login)}</b> ${touch.verb} ${daysAgoText(touch.date)}`
}

function metaLine(pr) {
	const parts = [codePRClause(pr)]
	if (pr.appPRAuthor) parts.push(`author <b>${escapeHtml(pr.appPRAuthor)}</b>`)
	// A human opened this docs PR directly (a cherry-pick, a manual fix,
	// anything not machine-generated by Promptless) — name them so the row
	// doesn't read as anonymous just because it has no linked code PR author
	// to show instead. Skipped when the category's own switch case below
	// already names them, so the row doesn't repeat itself.
	if (pr.docsAuthor !== PROMPTLESS && !docsAuthorShownInline(pr)) {
		parts.push(`docs author <b>${escapeHtml(pr.docsAuthor)}</b>`)
	}

	switch (pr.category) {
		case "needs-close-docs-pr":
			parts.push("code PR closed without merging")
			break
		case "needs-escalate-core-team":
		case "needs-followup":
			if (!pr.appPRNumber) {
				parts.push(`docs author <b>${escapeHtml(pr.docsAuthor)}</b>`)
				parts.push(`${lastTouchText(pr)}, no reply since`)
			} else if (pr.handedBack) {
				parts.push(
					`Core Team (<b>${escapeHtml(pr.lastPingActor)}</b>) asked the author to review, no reply since`,
				)
			} else if (pr.lastPingIsReReview) {
				parts.push(
					`<b>${escapeHtml(pr.lastPingActor)}</b> asked the author to re-review ${daysAgoText(pr.lastPingDate)}, no reply since`,
				)
			} else if (pr.askedAfterApproval) {
				parts.push(
					`author approved · <b>${escapeHtml(pr.lastPingActor)}</b> commented ${daysAgoText(pr.lastPingDate)}, no reply since`,
				)
			} else {
				parts.push(
					pr.pingEverSent && !pr.lastPingByOperator
						? `${escapeHtml(pr.lastPingActor)} reminded the author, no reply since`
						: "reminded, no reply since",
				)
			}
			break
		case "needs-check-author-response":
			if (!pr.appPRNumber) parts.push(`docs author <b>${escapeHtml(pr.docsAuthor)}</b>`)
			parts.push(
				`responded ${daysAgoText(pr.appPRNumber ? pr.lastAuthorEventDate : pr.docsAuthorLastEventDate)}`,
			)
			break
		case "needs-remind-code-author":
			if (pr.needsReReview) {
				parts.push(
					`author approved ${daysAgoText(pr.lastNonOperatorApprovalDate)} · docs changed since`,
				)
			} else if (pr.pingEverSent) {
				parts.push(`quiet since ${lastTouchText(pr)}`)
			} else if (pr.operatorReviewDone) {
				parts.push(lastTouchText(pr))
			}
			break
		case "needs-operator-review":
			if (pr.hasMilestone && pr.milestoneTitle)
				parts.push(`milestone <b>${escapeHtml(pr.milestoneTitle)}</b>`)
			if (pr.backportLabelFlag)
				parts.push(`${backportTargetsText(pr)} · no backport label`)
			break
		case "needs-milestone":
			if (pr.backportLabelFlag)
				parts.push(
					`${backportTargetsText(pr)} · no milestone, no backport label`,
				)
			break
		case "blocked-no-code-pr":
			parts.push(`docs author <b>${escapeHtml(pr.docsAuthor)}</b>`)
			if (pr.lastOperatorTouch) parts.push(lastTouchText(pr))
			break
		case "waiting-code-author-response":
			parts.push(
				pr.handedBack
					? `Core Team (<b>${escapeHtml(pr.lastPingActor)}</b>) asked the author, waiting for a reply`
					: pr.lastPingIsReReview
						? `<b>${escapeHtml(pr.lastPingActor)}</b> asked the author to re-review, waiting for a reply`
					: pr.askedAfterApproval
						? `author approved · <b>${escapeHtml(pr.lastPingActor)}</b> commented, waiting for a reply`
					: pr.pingEverSent && !pr.lastPingByOperator
						? `${escapeHtml(pr.lastPingActor)} reminded the author, waiting for a reply`
						: "reminder sent, waiting for a reply",
			)
			break
		case "waiting-escalation-response":
			parts.push(
				`escalated to ${escapeHtml(pr.escalationRequest.targets.join(" & "))} ${daysAgoText(pr.escalationRequest.date)}, waiting for a reply`,
			)
			break
		case "waiting-code-pr-merge":
			parts.push("code PR is still open")
			break
	}

	// Approval is now a chip (see approvalChips) — noticeable there in a way
	// this prose line never was.
	// With the needs-backport label on, the branch list lives in its own
	// chip (backportToChip), so it isn't repeated here.
	if (pr.backportModifierActive && !backportToChip(pr)) {
		parts.push(backportTargetsText(pr))
	}
	if (pr.rebaseWinsOverBackport && !pr.coveredByTwin) {
		// codeExpectedBranch is absent when only the older label-driven path
		// fired (no parseable code PR), and the docs PR's own milestone is
		// then the only thing naming a destination.
		const shouldBe = pr.codeExpectedBranch || pr.milestoneTitle
		parts.push(
			`targets <b>${escapeHtml(pr.baseBranch)}</b>, should be <b>${escapeHtml(shouldBe || "—")}</b> — wrong branch, not a backport`,
		)
	}

	return parts.join(" · ")
}

function buildClock(pr) {
	switch (pr.category) {
		case "needs-close-docs-pr":
			return { big: "—", sub: "code PR abandoned" }
		case "needs-escalate-core-team":
			return {
				big: `Day ${clockDaysSince(pr)}`,
				bigClass: "critical",
				sub: pr.appPRNumber ? "since reminder" : "since maintainer replied",
			}
		case "needs-followup": {
			const days = clockDaysSince(pr)
			// A handed-back PR has already been to the core team, so there's no
			// "escalate at 14" to count toward — just keep reminding the author
			// until it goes stale. No meter, and the anchor is the core team's
			// ask, not a reminder.
			if (pr.handedBack) {
				return {
					big: `Day ${days}`,
					bigClass: "serious",
					sub: "since Core Team asked · keep reminding",
				}
			}
			const pct = Math.min(100, Math.round((days / ESCALATE_DAYS) * 100))
			return {
				big: `Day ${days}`,
				bigClass: "serious",
				sub: `${pr.appPRNumber ? (pr.askedAfterApproval ? "since comment" : "since reminder") : "since maintainer replied"} · escalate at ${ESCALATE_DAYS}`,
				meterPct: pct,
				meterLate: true,
			}
		}
		case "needs-check-author-response":
			return {
				big: "Replied",
				sub: `${daysAgoText(pr.appPRNumber ? pr.lastAuthorEventDate : pr.docsAuthorLastEventDate)} · clock stopped`,
			}
		case "needs-remind-code-author":
			// A re-review is a new ask, so the days since an older reminder
			// don't describe it.
			if (pr.needsReReview) {
				return {
					big: "—",
					sub: pr.reReviewAskedVia
						? `asked through #${pr.reReviewAskedVia.number}`
						: "docs changed after approval",
				}
			}
			return pr.pingEverSent
				? { big: "—", sub: `quiet ${pr.daysSinceOperatorTouch}d — ping again` }
				: { big: "—", sub: "no reminder sent yet" }
		case "needs-operator-review": {
			const verb = pr.readyDateSource === "ready_for_review" ? "ready" : "opened"
			return { big: "—", sub: `${verb} ${daysAgoText(pr.readyDate)}` }
		}
		case "needs-milestone":
			return { big: "New", sub: "needs triage" }
		case "blocked-no-code-pr":
			return { big: "—", sub: "maintainer review" }
		case "waiting-code-author-response": {
			const remaining = FOLLOWUP_DAYS - pr.daysSincePing
			const sub = remaining <= 1 ? "follow up tomorrow" : `follow up at ${FOLLOWUP_DAYS}`
			const pct = Math.min(100, Math.round((pr.daysSincePing / FOLLOWUP_DAYS) * 100))
			return { big: `Day ${pr.daysSincePing}`, sub, meterPct: pct }
		}
		case "waiting-escalation-response": {
			const days = Math.floor(
				(Date.now() - pr.escalationRequest.date.getTime()) / 86400000,
			)
			return { big: `Day ${days}`, sub: "waiting for a reply" }
		}
		case "waiting-code-pr-merge":
			return { big: "—", sub: "waiting for the code PR to merge" }
		case "waiting-backport-parent":
			return { big: "—", sub: `waiting on #${pr.backportParentNumber}` }
	}

	// Primary category isn't itself actionable, but a flag is lit.
	if (pr.finalReviewActionable) {
		if (pr.backportModifierActive) {
			return {
				big: "Ready",
				bigClass: "warn",
				sub: "⚠ backport before merging",
				subClass: "warn",
			}
		}
		return { big: "Ready", bigClass: "good", sub: "approved — ready to merge" }
	}
	// Community thread — visibility only, no clock (an @-tag isn't a reliable
	// reminder; a tag of the *author* is handled by the escalation clock above).
	if (pr.community.lit) {
		return {
			big: "👀",
			sub: pr.community.waitingOnKind === "operator" ? "reply needed" : "keep an eye on it",
		}
	}
	return { big: "—", sub: "housekeeping only" }
}

// A standalone PR (no linked code PR) that's open and not a draft has
// nothing else gating it — your review is the entire blocker, so it reads
// as an actual action (blue), not the muted "optional/already-done" gray
// used when a linked code PR is still open and there's no rush yet. Used
// both once triage is done (needs-operator-review) and, so a review never
// waits on triage finishing, alongside the triage chips themselves.
function reviewNowChip(pr) {
	return !pr.appPRNumber && !pr.isDraft
		? { cls: "act", text: "Review this docs PR" }
		: { cls: "muted", text: "Review this docs PR" }
}

// The red first-touch nudge for needs-remind-code-author, the category
// built entirely around this ask.
function remindCodeAuthorChip(pr) {
	if (pr.staleFlag) return null
	// The approval is out of date because Promptless changed the docs. If
	// someone already asked for the re-review on a sibling or backport copy,
	// say where, so it is not asked twice.
	if (pr.needsReReview) {
		if (pr.reReviewAskedVia) {
			const a = pr.reReviewAskedVia
			return {
				cls: "muted",
				text: `✅ ${escapeHtml(a.actor)} asked ${escapeHtml(pr.appPRAuthor)} to re-review through #${a.number}`,
			}
		}
		return {
			cls: "nudge1",
			text: `Ask ${escapeHtml(pr.appPRAuthor)} to re-review — docs changed after approval`,
		}
	}
	// The author was already reminded on a sibling docs PR for the same code
	// PR, so asking again would be a duplicate. Say where it was done instead.
	if (pr.remindedViaSibling) {
		const s = pr.remindedViaSibling
		return {
			cls: "muted",
			text: `✅ Code PR author already reminded through #${s.number}`,
		}
	}
	return {
		cls: "nudge1",
		text: pr.pingEverSent
			? "Remind the code author again — quiet"
			: "Ask code PR author to review content — code PR merged",
	}
}

function chipsFor(pr) {
	const chips = []
	// Needs-rebase and stale are structural/status flags, not action nudges —
	// lead with them so they're never buried under a list of chips.
	const leadingStale = staleChip(pr)
	if (leadingStale) chips.push(leadingStale)
	if (pr.needsRebaseFlag) chips.push({ cls: "manual", text: "Needs rebase" })
	const backportFrom = docsBackportChip(pr)
	if (backportFrom) chips.push(backportFrom)
	const backportChildren = backportChildrenChip(pr)
	if (backportChildren) chips.push(backportChildren)
	const backportParentStatus = backportParentStatusChip(pr)
	if (backportParentStatus) chips.push(backportParentStatus)
	const backportTo = backportToChip(pr)
	if (backportTo) chips.push(backportTo)
	const codeMilestone = codeMilestoneAdvisoryChip(pr)
	if (codeMilestone) chips.push(codeMilestone)
	// The branch has to exist before the PR can point at it, so this ask
	// comes before the label ask below.
	if (pr.expectedBranchMissingFlag) {
		chips.push({
			cls: "setup",
			text: `Create branch ${escapeHtml(pr.codeExpectedBranch)} in the docs repo first`,
		})
	}
	if (pr.needsRebaseLabelFlag) {
		chips.push({ cls: "setup", text: `Add ${NEEDS_REBASE_LABEL} label` })
	}
	// Independent of category (see missingMilestoneFlag) — covers both the
	// plain needs-milestone row and the branch-match carve-out that lets a
	// merged, un-milestoned PR proceed straight into the remind chain below
	// while still surfacing this as its own outstanding task.
	if (pr.missingMilestoneFlag) chips.push({ cls: "setup", text: "Add milestone" })
	// Once a PR has gone quiet for 30+ days, "send a follow-up" / "escalate"
	// / "remind them" stops being an honest next step — it's not a fresh
	// nudge anymore, it's a stale situation that needs a human decision, not
	// another automated poke. The stale badge (added above) covers it instead.
	switch (pr.category) {
		case "needs-escalate-core-team":
			if (!pr.staleFlag) chips.push({ cls: "nudge3", text: "▲ Escalate to Core Team" })
			break
		case "needs-followup":
			if (!pr.staleFlag)
				chips.push({
					cls: "nudge2",
					text:
						pr.askedAfterApproval && !pr.handedBack
							? `👀 ${escapeHtml(pr.lastPingActor)} is waiting on ${escapeHtml(pr.appPRAuthor)}`
							: "Send a follow-up",
				})
			break
		case "needs-remind-code-author": {
			const remind = remindCodeAuthorChip(pr)
			if (remind) chips.push(remind)
			break
		}
		case "needs-check-author-response":
			chips.push({ cls: "act", text: "Check the author’s response" })
			break
		case "needs-operator-review":
			// A confirmed backport doesn't get its own review ask — the
			// parent's review is what counts (see docsBackportChip and
			// finalReviewActionable's backportParentMerged case). This
			// category can still be reached here once the parent's merged,
			// since the category override only fires while it's unmerged
			// (see the category logic in main()).
			if (!pr.backportParentNumber) chips.push(reviewNowChip(pr))
			break
		case "needs-milestone":
			// The "Add milestone" chip itself is pushed above, unconditionally
			// on missingMilestoneFlag, since it now also has to render for
			// rows the branch-match carve-out moved out of this category.
			//
			// Review shouldn't wait on triage finishing — a maintainer can
			// (and should) start reading the content the moment the PR
			// shows up, in parallel with adding the milestone. Skipped
			// when reviewPendingFlag already covers it below with the more
			// specific "code PR merged" wording, when a maintainer has
			// already reviewed — asking again would just be noise — or for a
			// confirmed backport, same as the needs-operator-review case above.
			if (!pr.reviewPendingFlag && !pr.operatorReviewDone && !pr.backportParentNumber) {
				chips.push(reviewNowChip(pr))
			}
			// Note there's no remind-the-code-author nudge here: reaching
			// this category while merged now only happens on a genuine
			// branch mismatch (see the category logic in main()) — and
			// reminding the author before that's sorted out risks asking
			// them to review the docs PR twice, once now and once after it's
			// retargeted.
			break
		case "blocked-no-code-pr":
			// A qualifying approval settles it too, same as the code-author
			// clock above — unless it still needs a rebase, since the branch
			// itself being wrong is a reason to keep nagging regardless of
			// content approval.
			if (!pr.staleFlag && (!pr.hasQualifyingApproval || pr.needsRebaseFlag)) {
				// Same ask whoever wrote it. A standalone docs PR (e.g. a
				// rewrite of existing docs) often has no code PR to link, so
				// "remind the author" has nothing to ask them for; the outward
				// step is the Core Team vouching for the content. That holds
				// for Promptless, a human, and a Core Team member alike. Chasing
				// a human author who owes a reply is still covered by the
				// check-response / follow-up / escalate categories.
				chips.push({ cls: "manual", text: "Ask Core Team to review content" })
			}
			break
		case "needs-close-docs-pr":
			chips.push({ cls: "dismiss", text: "Close this docs PR" })
			break
	}

	const community = communityChip(pr)
	if (community) chips.push(community)

	if (pr.category === "waiting-escalation-response") {
		chips.push({
			cls: "muted",
			text: `✅ Escalated to ${escapeHtml(pr.escalationRequest.targets.join(" & "))}`,
		})
	}
	const handback = handbackChip(pr)
	if (handback) chips.push(handback)

	const reReview = reReviewChip(pr)
	if (reReview) chips.push(reReview)

	const reminded = remindedOpenChip(pr)
	if (reminded) chips.push(reminded)

	if (pr.reviewPendingFlag) {
		chips.push({ cls: "act", text: "Review this docs PR — code PR merged" })
	}

	const openReview = openReviewChip(pr)
	if (openReview) chips.push(openReview)

	chips.push(...approvalChips(pr))
	chips.push(...codeRabbitChip(pr))

	// A maintainer who requested changes holds the PR (see openReviewChip). A
	// "Comment" review doesn't: others can still do the final review.
	if (
		pr.finalReviewActionable &&
		!pr.standaloneOperatorReady &&
		!pr.openReview?.changesRequested
	) {
		chips.push(
			pr.backportReadyToMerge
				? {
						cls: "finish",
						text: `Merge — content already approved via #${pr.backportParentNumber}`,
					}
				: pr.backportModifierActive
					? { cls: "backport", text: "Final review · backport, then merge" }
					: { cls: "finish", text: "Final review, then merge" },
		)
	}
	if (pr.removeLabelFlag) {
		chips.push({ cls: "finish", text: `Remove ${PENDING_LABEL} label` })
	}
	if (pr.staleDraftFlag) {
		chips.push({ cls: "finish", text: "Code PR merged — mark ready for review" })
	}
	if (pr.backportLabelFlag) {
		chips.push({ cls: "setup", text: `Add ${BACKPORT_LABEL} label` })
	}
	if (pr.isDependabotPR) {
		chips.push({ cls: "act", text: BUMP_DEPENDENCY_LABEL })
	}

	return forTwinCovered(pr, chips)
}

// In team mode, two maintainers can land on the same row at once. This says
// who already reviewed and how (see computeOpenReview). An approval is shown by
// approvalChips instead.
function openReviewChip(pr) {
	if (!pr.openReview) return null
	const name = escapeHtml(pr.openReview.login)
	if (!pr.openReview.changesRequested) {
		return { cls: "muted", text: `${name} left a review` }
	}
	return pr.finalReviewActionable && pr.backportModifierActive
		? { cls: "backport", text: `${name} requested changes · backport, then merge` }
		: { cls: "muted", text: `${name} requested changes` }
}

function codeRabbitChip(pr) {
	if (!pr.codeRabbitSuggestionsFlag) return []
	return [{ cls: "muted", text: "🐇 CodeRabbit left suggestions" }]
}

// "Approved by X" is a fact worth showing on any row, in any band, the
// moment a qualifying approval exists — regardless of category, and
// regardless of whether GitHub still shows it as live or has since
// dismissed it (see isApprovalLike above). When that approval is the
// operator's own on a standalone PR, there's nothing left to review, so the
// two facts (approved, ready) collapse into one chip instead of "Approved by
// X" plus a separate "Final review, then merge". A comment or review landing
// after the approval gets its own chip rather than silently trusting the
// approval as the last word.
function approvalChips(pr) {
	const chips = []
	if (pr.approverLogins.length > 0) {
		const names = pr.approverLogins.map(escapeHtml).join(", ")
		chips.push(
			pr.standaloneOperatorReady
				? { cls: "finish", text: `Approved by ${names} — ready to merge` }
				: { cls: "finish", text: `Approved by ${names}` },
		)
	} else if (pr.hasContentApprovedLabel) {
		// No formal GitHub review at all — the label is the only record that
		// the code PR author approved the content (e.g. in a plain comment).
		chips.push({ cls: "finish", text: `Content approved via ${CONTENT_APPROVED_LABEL} label` })
	}
	// The approval fact above no longer waits on this label — it's just a
	// nudge to make GitHub's own state agree with it: add the label so the
	// dismissal (new commits landed since the approval) reads as confirmed
	// rather than silently carried over.
	if (pr.needsContentApprovedLabelFlag) {
		const names = pr.dismissedApproverLogins.map(escapeHtml).join(", ")
		chips.push({
			cls: "setup",
			text: `Add ${CONTENT_APPROVED_LABEL} label — ${names}’s review was dismissed`,
		})
	}
	if (pr.noteSinceApprovalFlag) {
		chips.push({ cls: "act", text: "Note since approval — take a look" })
	}
	return chips
}

// Names every branch the change still has to reach, not just the newest one:
// a PR on 7.2 with 7.3 and 8.0 above it needs both, and naming only the newest
// is how the ones in between get missed.
//
// Falls back to the plain "targets X" when there's nothing above it — a
// dependabot bump opened straight against the newest branch still gets a
// backport ask, but its copies go to *older* maintained branches, which this
// list deliberately doesn't try to guess (see the guide's bump scenario).
function backportTargetsText(pr) {
	const target = `targets <b>${escapeHtml(pr.baseBranch)}</b>`
	// Branches a confirmed backport already covers (see
	// resolveBackportRelationships) are crossed off here, not just left on
	// the raw newerDocsBranches list — otherwise this would keep asking for
	// a branch that already has an open PR targeting it.
	const newer = pr.outstandingNewerBranches ?? pr.newerDocsBranches ?? []
	if (newer.length === 0) return target
	const names = newer.map((b) => `<b>${escapeHtml(b)}</b>`)
	const list =
		names.length === 1
			? names[0]
			: `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
	return `${target} — also needs ${list}`
}

// The needs-backport label is on, so the ask to add it is done — but the
// label alone doesn't say *where* the change still has to go. This names
// every newer docs branch that has no confirmed backport PR yet, so a
// maintainer can open one per branch without working the list out. Skipped
// for a wrong-branch PR (it gets moved, not copied), for a backport itself
// (its parent carries the list), and once every branch is covered.
function backportToChip(pr) {
	if (!pr.hasBackportLabel || pr.rebaseWinsOverBackport || pr.backportParentNumber) return null
	const outstanding = pr.outstandingNewerBranches ?? []
	if (outstanding.length === 0) return null
	const names = outstanding.map((b) => escapeHtml(b))
	const list =
		names.length === 1
			? names[0]
			: `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
	return { cls: "backport", text: `${BACKPORT_LABEL}: copy to ${list}` }
}

// Says why this PR sits on a branch the code PR never named, so the row reads
// as settled rather than as a missing "Wrong branch" warning. Shown wherever
// that warning would have been, and on quiet rows too — a maintainer glancing
// at two near-identical PRs needs to see which one is the copy.
function docsBackportChip(pr) {
	if (!pr.backportParentNumber) return null
	// The parent is usually in this same repo, so a bare "#N" reads fine —
	// but when it was copied in from the sister docs repo (see
	// extractBackportParentNumber), "#N" alone would misleadingly read as a
	// same-repo PR, so the repo is spelled out too.
	const ref =
		pr.backportParentRepo && pr.backportParentRepo !== pr.sourceRepo
			? `${pr.backportParentRepo}#${pr.backportParentNumber}`
			: `#${pr.backportParentNumber}`
	return {
		cls: "backport",
		text: `Backported from ${ref} · ${escapeHtml(pr.backportParentBranch)} → ${escapeHtml(pr.baseBranch)}`,
	}
}

// Runs once, after every PR in this sweep has its own fields settled — a
// "waiting-backport-parent" row (see the category override in main()) needs
// to know how its *parent* is doing, and the parent is almost always another
// PR this same run already processed (same repo, same open-PR sweep), so
// this is a lookup against the finished prData, not a fetch. A parent not
// found here (already merged and gone from the open list, or closed) just
// leaves backportParentApproved at its default null, which the chip below
// renders as a generic fallback.
// Also builds the reverse link: a parent PR that has one or more confirmed
// backports gets its own child numbers attached (see backportChildNumbers
// below), so its row can say so even though it never went through
// findBackportParent itself.
function resolveBackportRelationships(prData) {
	const byKey = new Map(prData.map((pr) => [cacheKey(pr.sourceRepo, pr.number), pr]))
	for (const pr of prData) {
		if (!pr.backportParentNumber) continue
		const parent = byKey.get(cacheKey(pr.backportParentRepo ?? pr.sourceRepo, pr.backportParentNumber))
		if (parent) {
			parent.backportChildNumbers.push(pr.number)
			parent.backportChildBranches.push(pr.baseBranch)
		}
		// A maintainer who asked the code author on the original has asked for
		// its copy too, so the copy says "reminded" as well. Skipped when the
		// copy's own "waiting on the author to reply" chip already says it.
		const askedOnParent =
			parent?.pingEverSent && parent.lastPingActor !== PROMPTLESS && !pr.codeClosed
		const parentStillWaiting =
			pr.category === "waiting-backport-parent" &&
			(REMINDER_ELIGIBLE_CATEGORIES.has(parent?.category) ||
				parent?.category === "needs-check-author-response") &&
			parent.category !== "needs-remind-code-author" &&
			!parent.finalReviewActionable
		if (askedOnParent && !parentStillWaiting) pr.remindedWhileOpen = true
		if (pr.category !== "waiting-backport-parent" || !parent) continue
		if (parent.finalReviewActionable) {
			pr.backportParentApproved = "ready"
		} else if (parent.category === "needs-remind-code-author") {
			// Nobody has pinged the code author about the parent yet — a real
			// ask, worth surfacing as one.
			pr.backportParentApproved = "author"
		} else if (
			REMINDER_ELIGIBLE_CATEGORIES.has(parent.category) ||
			parent.category === "needs-check-author-response"
		) {
			// Every other category in the code-author family only exists
			// *after* a ping already went out (see main()'s category logic) —
			// so this is "already asked, now waiting," not a fresh ask.
			pr.backportParentApproved = "author-waiting"
		} else {
			pr.backportParentApproved = "reviewer"
		}
	}

	// Second pass, once every child is registered on its parent (a parent
	// can have more than one, so this can't be decided mid-loop above): a
	// branch this PR still needed to reach can be crossed off the checklist
	// the moment a confirmed backport already targets it — no need to wait
	// for a human to notice and ask again. Only crosses off what a real
	// backport PR actually confirms; anything not yet backported keeps
	// asking, same as before.
	for (const pr of prData) {
		pr.outstandingNewerBranches = pr.newerDocsBranches.filter(
			(b) => !pr.backportChildBranches.includes(b),
		)
		if (pr.newerDocsBranches.length > 0 && pr.outstandingNewerBranches.length === 0) {
			pr.backportLabelFlag = false
			pr.backportModifierActive = false
		}
	}
}

// One code PR can have several open docs PRs in the same docs repo: the same
// change copied to other branches. The code author reviews that content once,
// so one reminder covers all of them. A user-docs PR and a developer-docs PR
// for the same code PR are different content, so each is reminded on its own
// and they are never grouped here. A ping is only looked for on a PR's own thread
// and on the code PR, so a reminder sent on one docs PR is invisible to its
// siblings, and the report would ask for the same reminder again. This pass
// finds the most recent ping on any same-repo sibling and records it on the PRs that
// have none of their own, so the report can say "already reminded" there
// instead of asking again. It adds a fact only; it never changes a category.
function resolveSiblingReminders(prData) {
	const groups = new Map()
	for (const pr of prData) {
		if (!pr.appPRNumber) continue
		const key = `${pr.sourceRepo}|${pr.appPRRepo}#${pr.appPRNumber}`
		if (!groups.has(key)) groups.set(key, [])
		groups.get(key).push(pr)
	}
	for (const group of groups.values()) {
		if (group.length < 2) continue
		for (const pr of group) {
			if (pr.pingEverSent) continue
			let latest = null
			for (const sibling of group) {
				if (sibling === pr || !sibling.pingEverSent || !sibling.lastPingDate) continue
				if (!latest || sibling.lastPingDate > latest.lastPingDate) latest = sibling
			}
			if (latest) {
				pr.remindedViaSibling = {
					repoShort: latest.repoShort,
					number: latest.number,
					date: latest.lastPingDate,
				}
			}
		}
	}
}

// A re-review ask (see needsReReview) is easy to leave on the wrong PR: the
// copy on another branch instead of the original, or the other way round.
// The code author reads one thread, so an ask on any PR of the same change
// counts for all of them. For a PR that needs a re-review, this looks at its
// siblings (same code PR, or linked as backport parent or copy) for a person's
// ping that is newer than the approval, and records where it was made. Like
// resolveSiblingReminders it adds a fact only and never changes a category.
function resolveReReviewAsks(prData) {
	for (const pr of prData) {
		if (!pr.needsReReview || !pr.lastNonOperatorApprovalDate) continue
		let latest = null
		for (const sib of prData) {
			if (sib === pr || sib.sourceRepo !== pr.sourceRepo) continue
			const sameCodePR =
				pr.appPRNumber && sib.appPRNumber === pr.appPRNumber && sib.appPRRepo === pr.appPRRepo
			const linked = sib.number === pr.backportParentNumber || sib.backportParentNumber === pr.number
			if (!sameCodePR && !linked) continue
			if (!sib.pingEverSent || !sib.lastPingDate || sib.lastPingActor === PROMPTLESS) continue
			if (sib.lastPingSource !== "docs" && sib.lastPingSource !== "review-request") continue
			if (sib.lastPingDate <= pr.lastNonOperatorApprovalDate) continue
			if (!latest || sib.lastPingDate > latest.lastPingDate) latest = sib
		}
		if (latest) {
			pr.reReviewAskedVia = {
				repoShort: latest.repoShort,
				number: latest.number,
				actor: latest.lastPingActor,
				date: latest.lastPingDate,
			}
		}
	}
}

// Promptless opens docs PRs on both branches while a code PR is open. Once the
// feature can only ship in the next major, the one on the last minor ("7.3")
// should probably be closed. Only said when the other one really exists.
// Otherwise the ordinary wrong-branch warning stays, as this PR needs moving.
function resolveNotInLastMinor(prData) {
	for (const pr of prData) {
		if (!pr.featureNotInBranch) continue
		const twin = prData.find(
			(o) =>
				o !== pr &&
				o.sourceRepo === pr.sourceRepo &&
				o.appPRRepo === pr.appPRRepo &&
				o.appPRNumber === pr.appPRNumber &&
				o.baseBranch === pr.codeExpectedBranch,
		)
		if (twin) pr.coveredByTwin = twin.number
	}
}

// For a row marked by resolveNotInLastMinor: one chip saying what to do, in
// place of the asks that only make sense if this PR were going to be merged.
// A docs PR can cover several code PRs, and some may be in this version, so it
// says to check before closing.
const MOOT_IF_CLOSING_CHIP =
	/^(Wrong branch|Docs milestone is|Create branch|Add needs-rebase|Add milestone|Add needs-backport|needs-backport|Review this docs PR)/
function forTwinCovered(pr, chips) {
	if (!pr.coveredByTwin) return chips
	return [
		{
			cls: "dismiss",
			text: `Feature is not in ${escapeHtml(pr.baseBranch)}. Check, then close. #${pr.coveredByTwin} covers ${escapeHtml(pr.codeExpectedBranch)}`,
		},
		...chips.filter((c) => !MOOT_IF_CLOSING_CHIP.test(c.text)),
	]
}

// Temporary Mautic privacy project (see PRIVACY_PROJECT_LOGINS). A docs PR
// is part of it when Promptless opened it, its code PR was written by one of
// the listed contributors, the code PR is not closed, and it is not a
// backport copy (a confirmed backport, or a copy on another branch while the
// code-branch PR exists, same rule as the reminders page). Open and draft
// docs PRs both count. It stays in the project until it's merged.
//
// It counts as approved when any listed contributor approved it on GitHub
// (they review each other's PRs too), or when it has the content-approved
// label. "updatedAfterApproval" means the PR's current commit is not the
// one the latest contributor approval was given on.
//
// "Waiting on" is per approver. It looks at what happened after the
// approver's own last activity on the PR (their approval, or a later comment,
// review, or inline comment of theirs). Only things meant for the approver
// count:
// - a review request sent to them (whoever sent it, bots included),
// - a comment or review text that @-mentions them,
// - a reply in an inline review thread they wrote in (started or replied).
// Any other comment, like a reply to Promptless or CodeRabbit, is not for the
// approver, so it never counts. Bots never count as the one waiting, except
// for a review request. Answering, or approving again, clears it.
//
// The same change is often documented on more than one branch (for example
// 7.3 and 8.0), but only the code branch's docs PR is listed. So the copies
// on other branches are checked too. A copy where someone is waiting gets its
// own row, so the label always sits on the PR where the comment is. An
// approver who never touched a copy is not asked about it.
function privacyWaitingOn(pr, approverLogins) {
	const isBotLogin = (login) => login.endsWith("[bot]") || BOTS.includes(login)
	const waiting = []
	for (const approver of approverLogins) {
		const me = approver.toLowerCase()
		const own = pr.privacyActivity.filter(
			(e) => e.kind !== "request" && e.login.toLowerCase() === me,
		)
		const since = latestDate(own.map((e) => new Date(e.date)))
		if (!since) continue
		const myThreads = new Set(own.filter((e) => e.kind === "inline").map((e) => e.thread))
		const events = pr.privacyActivity.filter((e) => {
			if (new Date(e.date) <= since || e.login.toLowerCase() === me) return false
			if (e.kind === "request") return e.target.toLowerCase() === me
			if (isBotLogin(e.login)) return false
			return mentions(e.body, approver) || (e.kind === "inline" && myThreads.has(e.thread))
		})
		if (events.length > 0) waiting.push({ approver, actors: [...new Set(events.map((e) => e.login))] })
	}
	return waiting
}

function resolvePrivacyProject(prData) {
	const wanted = new Set(PRIVACY_PROJECT_LOGINS.map((l) => l.toLowerCase()))
	if (wanted.size === 0) return
	const codeBranchKeys = findCodeBranchDocsPRs(prData)
	// Other copies of the same docs change: the same change on another branch,
	// or a confirmed backport of it. Someone may ask for the re-review there.
	const copiesByKey = new Map()
	const addCopy = (key, copy) => {
		if (!copiesByKey.has(key)) copiesByKey.set(key, [])
		if (!copiesByKey.get(key).includes(copy)) copiesByKey.get(key).push(copy)
	}
	for (const pr of prData) {
		if (pr.docsAuthor === PROMPTLESS && isOtherBranchCopy(pr, codeBranchKeys)) {
			addCopy(codeBranchGroupKey(pr), pr)
		}
		if (pr.backportParentNumber) {
			addCopy(cacheKey(pr.backportParentRepo ?? pr.sourceRepo, pr.backportParentNumber), pr)
		}
	}
	for (const pr of prData) {
		if (pr.docsAuthor !== PROMPTLESS) continue
		if (!pr.appPRNumber || !pr.appPRAuthor || pr.codeClosed) continue
		if (!wanted.has(pr.appPRAuthor.toLowerCase())) continue
		if (pr.backportParentNumber || isOtherBranchCopy(pr, codeBranchKeys)) continue
		const approverLogins = [...new Set(pr.privacyApprovals.map((r) => r.login))]
		const latest = pr.privacyApprovals.reduce(
			(best, r) => (!best || new Date(r.date) > new Date(best.date) ? r : best),
			null,
		)
		const copies = Array.from(
			new Set([
				...(copiesByKey.get(codeBranchGroupKey(pr)) || []),
				...(copiesByKey.get(cacheKey(pr.sourceRepo, pr.number)) || []),
			]),
		).sort((a, b) => a.number - b.number)
		pr.privacyProject = {
			login: pr.appPRAuthor,
			approverLogins,
			approvedByLabel: pr.hasContentApprovedLabel,
			// Waiting on this PR only.
			waitingOn: privacyWaitingOn(pr, approverLogins),
			// Copies where someone is waiting. Each one gets its own row on the
			// privacy page, so the reader opens the PR where the comment is.
			copyWaits: copies
				.map((copy) => ({ pr: copy, waitingOn: privacyWaitingOn(copy, approverLogins) }))
				.filter((c) => c.waitingOn.length > 0),
			approved: approverLogins.length > 0 || pr.hasContentApprovedLabel,
			updatedAfterApproval: Boolean(
				latest && latest.commitId && pr.headSha && latest.commitId !== pr.headSha,
			),
		}
	}
}

// Redirects attention to the parent instead of asking the same question
// twice — the parent's own row already carries the real ask/follow-up/
// escalate chain (see the category override in main()), so this is
// informational, not a fresh nudge belonging to this row.
function backportParentStatusChip(pr) {
	if (pr.category !== "waiting-backport-parent") return null
	const n = pr.backportParentNumber
	switch (pr.backportParentApproved) {
		case "author":
			return { cls: "manual", text: `Ask code PR author to review #${n}` }
		case "author-waiting":
			// Already pinged (see resolveBackportRelationships) — this is a
			// status, not a fresh ask, so it reads as a wait rather than an
			// imperative.
			return { cls: "muted", text: `Waiting on #${n}'s code PR author to reply` }
		case "ready":
			return { cls: "muted", text: `Waiting on #${n} to merge` }
		default:
			return { cls: "manual", text: `Review #${n}` }
	}
}

// The reverse of docsBackportChip — shown on the *parent's* own row so a
// maintainer looking at the original PR can see it already has one or more
// copies elsewhere, instead of only ever learning that from the copy's side.
function backportChildrenChip(pr) {
	if (!pr.backportChildNumbers || pr.backportChildNumbers.length === 0) return null
	const list = pr.backportChildNumbers.map((n) => `#${n}`).join(", ")
	return { cls: "backport", text: `Backported to ${list}` }
}

// No activity on either PR for 30+ days — a plain inactivity signal, not
// tied to any category, so it can flag a row even when nothing else does.
function staleChip(pr) {
	if (!pr.staleFlag) return null
	return { cls: "stale", text: `🕸 Stale — ${pr.daysSinceActivity}d quiet` }
}

// Names where the docs PR should be and how the tracker knows, so the row
// carries the destination branch rather than just "something's off". Kept
// visible even once needs-rebase is applied — the label says a branch is
// wrong, only this says which branch to move to.
//
// Reports branch and milestone separately because they lag independently: a
// maintainer can retarget the PR and forget the milestone, or vice versa.
function devLineNote(pr) {
	const last = LAST_MINOR_FOR_DEV_LINE[pr.codeBaseBranch]
	return last ? `, ${escapeHtml(last)} is the last minor` : ""
}

function codeMilestoneAdvisoryChip(pr) {
	if (!pr.codeMilestoneAdvisoryFlag) return null
	const expected = escapeHtml(pr.codeExpectedBranch)
	const docs = escapeHtml(pr.docsMilestoneBranch)
	// Why we believe that version — a milestone someone set, or arithmetic on
	// the code PR's dev-line branch. Worth showing: the second is a
	// derivation, and a maintainer may want to sanity-check it.
	const source = pr.codeExpectedFromMergedBranch
		? `code PR merged into ${escapeHtml(pr.codeBaseBranch)}`
		: pr.codeExpectedFromBaseBranch
			? `code PR has no milestone and targets ${escapeHtml(pr.codeBaseBranch)}${devLineNote(pr)}`
			: `code PR milestone ${expected}`
	if (pr.wrongBranchFlag && pr.docsMilestoneWrongFlag) {
		return {
			cls: "manual",
			text: `Wrong branch — docs targets ${escapeHtml(pr.baseBranch)} and is milestoned ${docs}, both should be ${expected} (${source})`,
		}
	}
	if (pr.wrongBranchFlag) {
		return {
			cls: "manual",
			text: `Wrong branch — docs targets ${escapeHtml(pr.baseBranch)}, should be ${expected} (${source})`,
		}
	}
	return {
		cls: "manual",
		text: `Docs milestone is ${docs}, should be ${expected} (${source})`,
	}
}

// Community thread — names both people so the social action is obvious. A
// thread waiting on the code author is handled by remindedOpenChip instead
// (it covers a teammate's tag or your own, on any row, not just this
// category's), so it's skipped here to avoid a duplicate chip. Shown on
// Need-today and Waiting rows alike — reviewed-but-code-still-open rows no
// longer get pulled into Need-today just for having one (see
// communityForcesToday), so this is what keeps the thread visible there.
function communityChip(pr) {
	if (!pr.community.lit || pr.community.waitingOnKind === "author") return null
	const c = pr.community
	// Promptless tagging only an operator — always the quiet "muted" style,
	// never the "manual" one used below, since neither variant is a real ask
	// (see computeCommunityThread): a rebase/cherry-pick confirmation is just
	// a status report, and everything else in this bucket is, at best, an
	// unconfirmed maybe.
	if (c.waitingOnKind === "promptless-confirm") {
		return {
			cls: "muted",
			text: `✅ Promptless confirmed something for ${escapeHtml(c.waitingOn)} — worth a quick look`,
		}
	}
	if (c.waitingOnKind === "promptless-fyi") {
		return {
			cls: "muted",
			text: `👀 Promptless replied to ${escapeHtml(c.waitingOn)} — worth a quick look`,
		}
	}
	// Same quiet style: it may just be the operator's own note.
	if (c.waitingOnKind === "operator-note") {
		return {
			cls: "muted",
			text: `👀 ${escapeHtml(c.commenter)} commented — no one tagged, worth a quick look`,
		}
	}
	const text =
		c.waitingOnKind === "untagged"
			? `👀 ${escapeHtml(c.commenter)} commented — no reply yet`
			: `👀 ${escapeHtml(c.commenter)} is waiting on ${escapeHtml(c.waitingOn)}`
	return { cls: "manual", text }
}

// Two overlapping "someone's waiting on the code author" signals, shown on
// whichever row the PR currently lands on (Need-today, Waiting, or
// Monitoring) so it's never lost, never duplicated: a live, still-unanswered
// tag from a non-operator (community.waitingOnKind === "author") renders as
// a "waiting on" chip; once *you've* pinged them (any category, tracked via
// remindedWhileOpen), it's a done-fact "already reminded" chip instead.
// These categories carry their own dedicated nudge/action chip (Remind /
// Check the author's response / Send a follow-up / Escalate), which already
// signals "you're the one waiting" on its own — naming the pinger on top of
// that chip is redundant regardless of who sent it, so these stay suppressed
// unconditionally, same as before.
const NAMED_BY_OWN_CHIP = new Set([
	"needs-remind-code-author",
	"needs-check-author-response",
	"needs-followup",
	"needs-escalate-core-team",
])

// A maintainer used GitHub's "Request review" on a code author who had
// already reviewed this docs PR, and the author hasn't answered yet. Names
// both people, since the report is shared.
function reReviewChip(pr) {
	if (!pr.lastPingIsReReview || pr.handedBack || !hasOutstandingDocsPing(pr)) return null
	return {
		cls: "manual",
		text: `Need re-review from ${escapeHtml(pr.appPRAuthor)} — asked by ${escapeHtml(pr.lastPingActor)}`,
	}
}

function remindedOpenChip(pr) {
	// Otherwise, skip this only when the category's own metaLine text
	// already names the same outstanding tag (e.g.
	// waiting-code-author-response's "X reminded the author, waiting for a
	// reply") — which only happens when the ping wasn't from an operator; an
	// operator ping renders generically there ("reminder sent, waiting for a
	// reply") without naming anyone, so for these passive categories (no
	// chip of their own) this chip is what's left to actually say who.
	const alreadyNamedInline =
		NAMED_BY_OWN_CHIP.has(pr.category) ||
		(pr.category === "waiting-code-author-response" && !pr.lastPingByOperator)
	if (pr.community.lit && pr.community.waitingOnKind === "author" && !alreadyNamedInline) {
		return {
			cls: "manual",
			text: `👀 ${escapeHtml(pr.community.commenter)} is waiting on ${escapeHtml(pr.community.waitingOn)}`,
		}
	}
	if (pr.remindedWhileOpen) {
		// A backport child links to the same code PR as its parent, so a
		// reminder picked up here could just as easily belong to the parent's
		// own ask — naming the parent keeps that from reading as if this PR
		// had its own, separate reminder sent about it.
		return pr.backportParentNumber
			? { cls: "muted", text: `✅ Reminded code PR author through #${pr.backportParentNumber}` }
			: { cls: "muted", text: "✅ Reminded code PR author" }
	}
	return null
}

// Whether a hand-back is still the live state, i.e. the author hasn't yet
// acted on it — the moment they reply or get approved, main()'s category
// logic moves the row out of these two categories (into
// needs-check-author-response, monitoring, or wherever the approval lands
// it), and any "core team passed this back" messaging should retire along
// with it rather than linger as stale history once the ball has moved
// again.
function isHandbackLive(pr) {
	return (
		pr.handedBack &&
		(pr.category === "waiting-code-author-response" || pr.category === "needs-followup")
	)
}

// Context chip for a PR the dev team handed back to its author (see the
// category logic in main()). It replaces the "✅ Escalated to X" chip once
// the ball has returned — the escalation happened, but the current fact is
// that it's now on the author, so the operator sees the history without it
// reading as "still with the dev team."
function handbackChip(pr) {
	return isHandbackLive(pr)
		? { cls: "muted", text: "↩ Core Team passed back to author" }
		: null
}

function waitingChipsFor(pr) {
	const chips = []
	const stale = staleChip(pr)
	if (stale) chips.push(stale)
	const backportFrom = docsBackportChip(pr)
	if (backportFrom) chips.push(backportFrom)
	const backportChildren = backportChildrenChip(pr)
	if (backportChildren) chips.push(backportChildren)
	const backportParentStatus = backportParentStatusChip(pr)
	if (backportParentStatus) chips.push(backportParentStatus)
	const backportTo = backportToChip(pr)
	if (backportTo) chips.push(backportTo)
	const community = communityChip(pr)
	if (community) chips.push(community)
	const reReview = reReviewChip(pr)
	if (reReview) chips.push(reReview)
	if (pr.category === "waiting-escalation-response") {
		chips.push({
			cls: "muted",
			text: `✅ Escalated to ${escapeHtml(pr.escalationRequest.targets.join(" & "))}`,
		})
	}
	const handback = handbackChip(pr)
	if (handback) chips.push(handback)
	const reminded = remindedOpenChip(pr)
	if (reminded) chips.push(reminded)
	if (pr.reviewPendingFlag) {
		chips.push({ cls: "act", text: "Review this docs PR — code PR merged" })
	}
	const openReview = openReviewChip(pr)
	if (openReview) chips.push(openReview)

	if (pr.prematureReadyFlag) {
		chips.push({
			cls: "muted",
			text: `Marked ready, but code PR #${pr.appPRNumber} is still open — validate if it was marked ready early`,
		})
	}

	chips.push(...approvalChips(pr))
	chips.push(...codeRabbitChip(pr))
	return forTwinCovered(pr, chips)
}

function renderWhen(clock) {
	const bigCls = clock.bigClass ? ` ${clock.bigClass}` : ""
	const subCls = clock.subClass ? ` ${clock.subClass}` : ""
	let meterHtml = ""
	if (clock.meterPct !== undefined) {
		meterHtml = `<div class="meter${clock.meterLate ? " late" : ""}"><i style="width:${clock.meterPct}%"></i></div>`
	}
	return `<div class="when"><div class="days${bigCls}">${clock.big}</div><div class="sub${subCls}">${clock.sub}</div>${meterHtml}</div>`
}

function renderNeedTodayRow(pr) {
	const sev = severityFor(pr)
	const chips = chipsFor(pr)
	const chipsHtml = chips.map((c) => `<span class="chip ${c.cls}">${c.text}</span>`).join("")
	const draftPill = pr.isDraft ? ' <span class="pill draft">Draft</span>' : ""
	const key = cacheKey(pr.sourceRepo, pr.number)
	const rowLabel = `${pr.repoShort} #${pr.number}: ${pr.title}`
	const search = escapeHtml(searchBlobFor(pr, chips))
	const status = escapeHtml(statusSignature(pr))
	return `
      <article class="row${pr.groupedUnder ? " sub" : ""}" data-sev="${sev}" data-repo="${escapeHtml(pr.repoShort)}" data-stale="${pr.staleFlag ? "1" : "0"}" data-approved="${pr.finalReviewActionable ? "1" : "0"}" data-key="${escapeHtml(key)}" data-search="${search}" data-status="${status}">
        <div class="chk"><input type="checkbox" aria-label="Mark ${escapeHtml(rowLabel)} as done"></div>
        <div class="edge"></div>
        <div class="body">
          <div class="title">${pr.groupedUnder ? '<span class="sub-mark" aria-hidden="true">↳</span> ' : ""}<a href="${pr.url}" target="_blank" rel="noopener noreferrer" class="name">${escapeHtml(pr.repoShort)} #${pr.number}</a> <span class="desc">${escapeHtml(pr.title)}</span>${draftPill}</div>
          <div class="meta">${metaLine(pr)}</div>
          <div class="chips">${chipsHtml}</div>
        </div>
        ${renderWhen(buildClock(pr))}
      </article>`
}

function renderWaitingRow(pr) {
	const draftPill = pr.isDraft ? ' <span class="pill draft">Draft</span>' : ""
	const chips = waitingChipsFor(pr)
	const chipsHtml = chips.length
		? `<div class="chips">${chips.map((c) => `<span class="chip ${c.cls}">${c.text}</span>`).join("")}</div>`
		: ""
	const key = cacheKey(pr.sourceRepo, pr.number)
	const rowLabel = `${pr.repoShort} #${pr.number}: ${pr.title}`
	const search = escapeHtml(searchBlobFor(pr, chips))
	const status = escapeHtml(statusSignature(pr))
	return `
      <article class="row${pr.groupedUnder ? " sub" : ""}" data-sev="none" data-repo="${escapeHtml(pr.repoShort)}" data-stale="${pr.staleFlag ? "1" : "0"}" data-key="${escapeHtml(key)}" data-search="${search}" data-status="${status}">
        <div class="chk"><input type="checkbox" aria-label="Mark ${escapeHtml(rowLabel)} as done"></div>
        <div class="edge"></div>
        <div class="body">
          <div class="title">${pr.groupedUnder ? '<span class="sub-mark" aria-hidden="true">↳</span> ' : ""}<a href="${pr.url}" target="_blank" rel="noopener noreferrer" class="name">${escapeHtml(pr.repoShort)} #${pr.number}</a> <span class="desc">${escapeHtml(pr.title)}</span>${draftPill}</div>
          <div class="meta">${metaLine(pr)}</div>
          ${chipsHtml}
        </div>
        ${renderWhen(buildClock(pr))}
      </article>`
}

function renderMonitoringRow(pr) {
	const pillCls = pr.codeClosed ? "closed" : pr.codeMerged ? "merged" : "open"
	const pillText = pr.codeClosed ? "Closed" : pr.codeMerged ? "Merged" : "Open"
	const codePart = pr.appPRNumber
		? `<span class="code">Code PR <a href="${pr.appPRUrl}" target="_blank" rel="noopener noreferrer">#${pr.appPRNumber}</a> <span class="pill ${pillCls}">${pillText}</span></span>`
		: `<span class="code">No linked code PR</span>`
	// Day count since the operator's last reply — resurfaces as a reminder
	// prompt once it reaches FOLLOWUP_DAYS (see the category logic in main()).
	const dayText =
		pr.daysSinceOperatorTouch != null
			? `Day ${pr.daysSinceOperatorTouch} since ${escapeHtml(pr.lastOperatorTouch.login)} replied · remind again at ${FOLLOWUP_DAYS}`
			: "quiet"
	// Overlay flags apply regardless of band — a monitoring row can still be
	// waiting on the author for something unrelated (community), still need
	// a formal review, or just be stale, none of which the day-count above
	// captures on its own.
	const overlayChipObjs = [
		staleChip(pr),
		docsBackportChip(pr),
		backportChildrenChip(pr),
		backportToChip(pr),
		remindedOpenChip(pr),
		...approvalChips(pr),
		...codeRabbitChip(pr),
	].filter(Boolean)
	const overlayChips = overlayChipObjs
		.map((c) => `<span class="chip ${c.cls}">${c.text}</span>`)
		.join("")
	const reviewPendingChip = pr.reviewPendingFlag
		? { cls: "act", text: "Review this docs PR — code PR merged" }
		: null
	const reviewChip = reviewPendingChip
		? `<span class="chip ${reviewPendingChip.cls}">${reviewPendingChip.text}</span>`
		: ""
	const search = escapeHtml(
		searchBlobFor(pr, [...overlayChipObjs, reviewPendingChip].filter(Boolean)),
	)
	return `<div class="mon-row" data-repo="${escapeHtml(pr.repoShort)}" data-stale="${pr.staleFlag ? "1" : "0"}" data-search="${search}"><a href="${pr.url}" target="_blank" rel="noopener noreferrer">${escapeHtml(pr.repoShort)} #${pr.number}</a> ${codePart} <span class="why">${dayText}</span>${reviewChip}${overlayChips}</div>`
}

function formatUpdated(date) {
	return date.toLocaleString("en-US", {
		weekday: "short",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	})
}

// Mirrors the CI cron in .github/workflows/update-tracker.yml: hourly
// Mon-Fri ~9am-9pm Central European time, two check-ins each on
// Saturday and Sunday (~10am and ~9pm CE time), plus a Sunday-midnight
// (~Monday 00:00 CE time) slot for the weekly full resync. Marks sit at
// :07, not :00/:30, to dodge GitHub Actions' scheduler congestion at
// the most oversubscribed cron minutes (see the workflow file). GitHub
// Actions cron has no DST support, so - like the workflow file - this
// switches between CEST (UTC+2) and CET (UTC+1) UTC offsets via the month,
// which only drifts during the DST transition weeks themselves. Kept in
// sync with that file by hand (there's no way to read the cron at
// runtime). Used to tell a viewer when the next refresh is due, so a page
// that's hours old over a weekend reads as "expected" rather than broken.
function isScheduledRunUTC(d) {
	const day = d.getUTCDay() // 0 = Sun … 6 = Sat
	const hour = d.getUTCHours()
	const minute = d.getUTCMinutes()
	const isCEST = d.getUTCMonth() + 1 >= 4 && d.getUTCMonth() + 1 <= 10
	const weekdayStart = isCEST ? 7 : 8 // ~9am CE time
	const weekdayClose = isCEST ? 19 : 20 // ~9pm CE time
	if (day >= 1 && day <= 5) {
		return minute === 7 && hour >= weekdayStart && hour <= weekdayClose
	}
	if (minute !== 7) return false
	const weekendMorning = isCEST ? 8 : 9 // ~10am CE time
	const weekendEvening = isCEST ? 19 : 20 // ~9pm CE time
	if (hour === weekendMorning || hour === weekendEvening) return true // both Sat and Sun
	const resyncHour = isCEST ? 22 : 23 // Sunday's extra full-resync run (~midnight Mon CE time)
	return day === 0 && hour === resyncHour
}

function nextScheduledRun(now) {
	const d = new Date(now)
	d.setUTCSeconds(0, 0)
	// Round up to the next :07 mark — the one we're currently in, even if
	// it matches, already ran (Date's setters normalize the overflow into
	// the next hour, so this works right across the hour boundary too).
	if (d.getUTCMinutes() < 7) d.setUTCMinutes(7)
	else d.setUTCMinutes(67)
	for (let i = 0; i < 24 * 8; i++) {
		if (isScheduledRunUTC(d)) return new Date(d)
		d.setUTCHours(d.getUTCHours() + 1)
	}
	return null
}

// A heads-up about the next refresh, but only when it's more than ~2h out —
// i.e. not the normal hourly weekday cadence, which needs no
// explanation. A gap longer than a day means the weekend lull (the tracker
// barely runs Sat/Sun), which gets its own "back to normal Monday" framing.
// Returns the next run's ISO (rendered to the viewer's local time
// client-side) or null.
function nextUpdateNotice(now) {
	const next = nextScheduledRun(now)
	if (!next) return null
	const gapHours = (next.getTime() - now.getTime()) / 3600000
	if (gapHours <= 2) return null
	return { iso: next.toISOString(), weekend: gapHours > 24 }
}

// The notice as a ready-to-drop-in HTML string (or "" when none). The time span
// carries data-updated-iso so the page's existing local-time script formats it.
function nextUpdateNoticeHtml(now) {
	const notice = nextUpdateNotice(now)
	if (!notice) return ""
	const cls = notice.weekend ? "gap-note weekend" : "gap-note"
	const lead = notice.weekend
		? "⏸ The tracker barely runs on weekends — next update"
		: "Next update"
	const tail = notice.weekend ? ", then hourly again on Monday" : ""
	return `<span class="${cls}">${lead} <b><span data-updated-iso="${notice.iso}">…</span></b>${tail}</span>`
}

const EMPTY_LINES = [
	"Every PR is either waiting on someone else or quietly behaving.",
	"Inbox zero, docs edition.",
	"All quiet. The docs can wait — go write some.",
	"No follow-ups, no escalations, no stale labels. Enjoy it.",
	"The review queue is empty. This is not a drill.",
]

// ---------------------------------------------------------------------------
// Reminder report (tracker-reminders.html) — a separate, code-PR-author-
// facing page grouping "things waiting on you" per author, meant to be
// shared directly with them.
// ---------------------------------------------------------------------------

// Two shapes of "the ball is in a human's court," both covered by this
// report:
//  - A linked code PR that's merged, still in the post-merge remind/
//    follow-up/escalate chain — remind its author. Once *they've* replied
//    (needs-check-author-response, monitoring) it's someone else's turn.
//  - No linked code PR at all (blocked-no-code-pr) — a standalone docs
//    contribution where you've already reviewed/commented. Remind the docs
//    PR's own author instead, but only if someone's actually tagged them —
//    a PR they've simply gone quiet on (nobody currently asking them
//    anything) isn't their turn, it's just unattended.
// Escalating to the dev team redirects who the *operator* is chasing, but it
// doesn't erase the code author's own outstanding reply — they should still
// see this on their list until they actually respond (devApproved/
// approvedByNonOperator, which is what clears waiting-escalation-response in
// the first place — see main()'s category logic).
const REMINDER_ELIGIBLE_CATEGORIES = new Set([
	"needs-remind-code-author",
	"waiting-code-author-response",
	"needs-followup",
	"needs-escalate-core-team",
	"waiting-escalation-response",
])

// Whether there's a genuine, still-live reason to ping the code author: a
// human (not Promptless) tagged them directly on the docs PR — either with an
// @-mention or GitHub's own "Request review" picker, which lives on the docs
// PR exactly like a comment tag does (see computeReviewRequests) — and, this
// is the part that matters, that tag is *more recent than the last approval*
// (or there's no approval at all yet). An approval doesn't retroactively
// erase an earlier tag that's still unanswered, but it does settle things
// once nothing's tagged them since. Whichever happened last wins.
//
// The approval that "wins" here has to be a non-operator one — an
// operator's own approval only vouches for wording/style, not content
// accuracy, so it can't be what quiets a still-unanswered tag to the code
// author (see lastNonOperatorApprovalDate above).
function hasOutstandingDocsPing(pr) {
	return (
		pr.pingEverSent &&
		(pr.lastPingSource === "docs" || pr.lastPingSource === "review-request") &&
		pr.lastPingActor !== PROMPTLESS &&
		(!pr.lastNonOperatorApprovalDate || pr.lastPingDate > pr.lastNonOperatorApprovalDate)
	)
}

// Default is "Need review". That flips to "Response to comment from X" only
// when hasOutstandingDocsPing says there's a live, unanswered tag; anything
// else (a code-PR-side tag, a Promptless relay, or a tag that's older than
// the latest approval) reads as "come look," not "reply to this."
function reminderMark(pr) {
	if (hasOutstandingDocsPing(pr)) {
		// A direct "Request review" on GitHub reads as "please review", not a
		// comment to reply to — so it shows as Need review even though it's a
		// live, outstanding request. (A code-PR comment ping also renders as
		// Need review, via the fall-through below, so a review request is never
		// downgraded to "reply to a comment" by one.)
		if (pr.lastPingSource === "review-request") {
			return { kind: "review", reReview: pr.lastPingIsReReview, sortDate: pr.lastPingDate }
		}
		return { kind: "respond", who: pr.lastPingActor, sortDate: pr.lastPingDate }
	}
	return {
		kind: "review",
		sortDate: pr.pingEverSent ? pr.lastPingDate : pr.codeMergedDate || pr.operatorReviewDate,
	}
}

// The no-linked-code-PR branch's equivalent of hasOutstandingDocsPing,
// using docsAuthorPingDate/Actor instead. There's no "Need review" default
// here, unlike the code-author branch — a merged code PR is its own
// trigger to come review the docs, but a standalone docs PR has no such
// automatic moment, so this branch only ever includes a PR when someone's
// actually tagged its author and that tag is still live.
//
// A tag is only still live if the author hasn't already answered it: once
// they've posted anything on the PR *after* being tagged, the ball is back
// in the maintainers' court, so it's no longer their turn to be reminded —
// even if that reply never @-mentions whoever tagged them (a plain reply, or
// GitHub's "I'm away" auto-response, still counts as them having engaged).
function hasOutstandingDocsAuthorPing(pr) {
	return (
		pr.docsAuthorPingDate !== null &&
		pr.docsAuthorPingActor !== PROMPTLESS &&
		(!pr.lastApprovalDate || pr.docsAuthorPingDate > pr.lastApprovalDate) &&
		(!pr.docsAuthorLastEventDate ||
			pr.docsAuthorLastEventDate <= pr.docsAuthorPingDate)
	)
}

// Promptless can open the docs PR for the code PR's own branch and copies
// for newer branches at the same time, all with the same content. A copy is
// normally caught as a backport (see findBackportParent) and waits on its
// parent, so it never reaches this page. This is the safety net for a copy
// that detection misses: the code author should be asked to review the
// content once, on the PR that targets the code PR's branch, not once per
// branch.
//
// The rule: in the same docs repo, if an open docs PR for a code PR targets
// the branch the code PR says (codeExpectedBranch), then every other open
// docs PR for that same code PR stays off this page. If none of them targets
// that branch, nothing is hidden — there's no "main" one to keep. The main
// report still shows every PR as usual.
function codeBranchGroupKey(pr) {
	return `${pr.sourceRepo}|${pr.appPRRepo}#${pr.appPRNumber}`
}

function findCodeBranchDocsPRs(prData) {
	const keys = new Set()
	for (const pr of prData) {
		if (pr.appPRNumber && pr.codeExpectedBranch && pr.baseBranch === pr.codeExpectedBranch) {
			keys.add(codeBranchGroupKey(pr))
		}
	}
	return keys
}

function isOtherBranchCopy(pr, codeBranchKeys) {
	return (
		Boolean(pr.appPRNumber) &&
		Boolean(pr.codeExpectedBranch) &&
		pr.baseBranch !== pr.codeExpectedBranch &&
		codeBranchKeys.has(codeBranchGroupKey(pr))
	)
}

// Grouped by whoever needs to act (never a bot — Promptless included),
// sorted alphabetically so the page reads like a directory; within each
// person's own items, a live "respond" tag outranks a plain "review" ask —
// someone's waiting on a reply — and each of those two buckets is
// oldest-first, since that's the most overdue.
function buildReminderGroups(prData) {
	const groups = new Map()
	const codeBranchKeys = findCodeBranchDocsPRs(prData)
	for (const pr of prData) {
		if (isOtherBranchCopy(pr, codeBranchKeys)) continue
		// Staleness alone is no longer a reason to hide a PR here — the
		// checks below (hasOutstandingDocsPing / hasOutstandingDocsAuthorPing)
		// already require a specific, still-unanswered tag directed at
		// remindLogin. When that tag exists, a PR going quiet for 30+ days is
		// exactly the situation this page exists to surface, not a reason to
		// suppress it.

		let remindLogin
		let mark
		if (pr.appPRNumber && pr.appPRAuthor) {
			if (!pr.codeMerged) continue
			if (!REMINDER_ELIGIBLE_CATEGORIES.has(pr.category)) continue
			// Approved by someone outside the team, with nothing tagging the
			// code author since — the docs PR is essentially ready, nothing
			// left to ask them for. If a tag *did* land after the approval,
			// hasOutstandingDocsPing keeps it in (via the "respond" mark)
			// instead of excluding it here. An operator's own approval
			// doesn't count for this — it only vouches for wording/style, not
			// content accuracy, so it can't be what closes out the code
			// author's own reminder.
			if (pr.lastNonOperatorApprovalDate && !hasOutstandingDocsPing(pr)) continue
			remindLogin = pr.appPRAuthor
			mark = reminderMark(pr)
		} else {
			// The standalone-PR clock (see main()) can carry a docs PR through
			// blocked-no-code-pr into needs-followup/needs-escalate-core-team
			// too, purely from your review going unanswered — no tag required.
			// This page's own bar stays higher regardless (see
			// hasOutstandingDocsAuthorPing below): only include it once
			// someone's actually tagged the author, same as before.
			if (
				![
					"blocked-no-code-pr",
					"needs-followup",
					"needs-escalate-core-team",
					"waiting-escalation-response",
				].includes(pr.category)
			)
				continue
			if (!hasOutstandingDocsAuthorPing(pr)) continue
			remindLogin = pr.docsAuthor
			mark = {
				kind: "respond",
				who: pr.docsAuthorPingActor,
				sortDate: pr.docsAuthorPingDate,
			}
		}
		if (!remindLogin || BOTS.includes(remindLogin)) continue

		if (!groups.has(remindLogin)) groups.set(remindLogin, [])
		groups.get(remindLogin).push({ pr, mark })
	}
	return [...groups.keys()].sort((a, b) => a.localeCompare(b)).map((author) => {
		const items = groups.get(author).sort((a, b) => {
			if (a.mark.kind !== b.mark.kind) return a.mark.kind === "respond" ? -1 : 1
			const da = a.mark.sortDate ? a.mark.sortDate.getTime() : 0
			const db = b.mark.sortDate ? b.mark.sortDate.getTime() : 0
			return da - db
		})
		return { author, items }
	})
}

// Section 2 of the reminder page — a flat, dev-team-facing queue of every
// docs PR that's been formally escalated to a devTeam target
// (waiting-escalation-response) and not approved since. Unlike the per-author
// reminders above this isn't grouped by person; it's a shared list the dev
// team works through, each row naming who it was escalated to, oldest (most
// overdue) first. A PR here can *also* still appear under its code author in
// Section 1 — escalating asks the dev team to weigh in, but they often can't
// vouch for whether the docs content is correct and may throw it back, so the
// code author is deliberately kept on their own list too.
// Same-content copies on other branches are left out here too (see
// isOtherBranchCopy), so the dev team doesn't get the same ask twice.
function buildEscalationList(prData) {
	const codeBranchKeys = findCodeBranchDocsPRs(prData)
	return prData
		.filter((pr) => !isOtherBranchCopy(pr, codeBranchKeys))
		.filter((pr) => pr.category === "waiting-escalation-response" && pr.escalationRequest)
		.sort(
			(a, b) => a.escalationRequest.date.getTime() - b.escalationRequest.date.getTime(),
		)
}

// One navbar for every page, in the same order everywhere. The current page
// is left out. Theme toggle and source link come last.
const PAGE_NAV = [
	["report", "tracker-report.html", "📊 Dashboard"],
	["inbox", "tracker-inbox.html", "📥 Inbox"],
	["reminders", "tracker-reminders.html", "📋 Author reminders"],
	["privacy", "tracker-privacy.html", "🔒 Privacy project reviews"],
	["guide", "tracker-guide.html", "📖 Guidelines"],
]

function pageNavHtml(current) {
	const links = PAGE_NAV.filter(([key]) => key !== current)
		.map(([, href, label]) => `    <a class="nav-link" href="${href}">${label}</a>`)
		.join("\n")
	return `${links}
    <button class="theme-btn" onclick="toggleTheme()">◐ Theme</button>
    <a class="icon-btn" href="https://github.com/adiati98/mautic-docs-prs-tracker" target="_blank" rel="noopener noreferrer" aria-label="View source on GitHub" title="View source on GitHub"><svg viewBox="0 0 16 16" width="17" height="17" aria-hidden="true" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 012-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"/></svg></a>`
}

// The linked code PR as a labelled link (naming its actual repo, which isn't
// always mautic/mautic — Promptless-authored docs PRs often trace back to
// api-library or other repos), or a plain "none" when there's no link.
function codePRLink(pr) {
	return pr.appPRNumber
		? `<a href="${pr.appPRUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(pr.appPRRepo)} #${pr.appPRNumber}</a>`
		: `<span class="none">No linked code PR</span>`
}

// Backport copies sit right under their parent, so a copy is never missed.
// A copy normally waits on its parent and so lands in a different section
// ("Waiting") than the parent ("Do now"). When the parent is on the
// report, the copy moves into the parent's section, directly below it, and
// takes the parent's colour (see severityFor). Several copies of one parent
// go in branch order, and a copy of a copy goes under the top parent. A copy
// whose parent is not in one of these sections (merged, or Monitoring) stays
// where it is. Counts follow the move: a copy counts in its new section.
function groupBackportCopies(lists) {
	const where = new Map()
	for (const list of lists) for (const pr of list) where.set(cacheKey(pr.sourceRepo, pr.number), list)
	const prOf = new Map()
	for (const list of lists) for (const pr of list) prOf.set(cacheKey(pr.sourceRepo, pr.number), pr)
	const parentOf = (pr) =>
		pr.backportParentNumber
			? prOf.get(cacheKey(pr.backportParentRepo ?? pr.sourceRepo, pr.backportParentNumber))
			: undefined
	const rootOf = (pr) => {
		let cur = pr
		for (let guard = 0; guard < 10; guard++) {
			const parent = parentOf(cur)
			if (!parent) return cur === pr ? null : cur
			cur = parent
		}
		return null
	}
	const byRoot = new Map()
	for (const list of lists) {
		for (const pr of list) {
			const root = rootOf(pr)
			if (!root || root === pr) continue
			if (!byRoot.has(root)) byRoot.set(root, [])
			byRoot.get(root).push(pr)
		}
	}
	const branchOrder = (a, b) => {
		const va = /^\d+(\.\d+)*$/.test(a.baseBranch)
		const vb = /^\d+(\.\d+)*$/.test(b.baseBranch)
		if (va && vb) return compareVersions(a.baseBranch, b.baseBranch)
		return String(a.baseBranch).localeCompare(String(b.baseBranch))
	}
	for (const [root, copies] of byRoot) {
		const target = where.get(cacheKey(root.sourceRepo, root.number))
		copies.sort(branchOrder)
		for (const copy of copies) {
			const from = where.get(cacheKey(copy.sourceRepo, copy.number))
			from.splice(from.indexOf(copy), 1)
		}
		target.splice(target.indexOf(root) + 1, 0, ...copies)
		for (const copy of copies) copy.groupedUnder = root
	}
}

function generateHTML(prData, { operatorUsername, inboxBanner = "" }) {
	// Bring-forward is carved entirely out of what would otherwise be
	// Need-today — never out of Waiting or Monitoring, which are untouched.
	const needYou = prData.filter((p) => isNeedTodayRow(p) && !isBringForwardRow(p))
	const doNow = needYou.filter((p) => !isNudgeDueRow(p))
	const nudgeDue = needYou.filter(isNudgeDueRow)
	const bringForward = prData.filter((p) => isNeedTodayRow(p) && isBringForwardRow(p))
	// Temporary privacy project: a one-line pointer to its own page. Always
	// shown while the project runs, whatever the count.
	const privacyCount = prData.filter((p) => p.privacyProject).length
	const privacyNoteHtml =
		PRIVACY_PROJECT_LOGINS.length > 0
			? `  <p class="privacy-note">🔒 ${privacyCount} docs PR${privacyCount === 1 ? "" : "s"} for the Mautic privacy project → <a href="tracker-privacy.html">see the reviews page</a></p>\n`
			: ""
	const waiting = prData.filter(
		(p) => !isNeedTodayRow(p) && p.category.startsWith("waiting-"),
	)
	const monitoring = prData.filter(
		(p) => !isNeedTodayRow(p) && p.category === "monitoring",
	)

	const byUrgency = (a, b) => {
		const ra = sortRank(a)
		const rb = sortRank(b)
		if (ra !== rb) return ra - rb
		const da = a.daysSincePing ?? -1
		const db = b.daysSincePing ?? -1
		return db - da
	}
	doNow.sort(byUrgency)
	nudgeDue.sort(byUrgency)
	bringForward.sort((a, b) => {
		const ra = bringForwardRank(a)
		const rb = bringForwardRank(b)
		if (ra !== rb) return ra - rb
		// Stale group: newest activity first, longest-quiet last — the
		// opposite of the other two groups, where the most-overdue row leads.
		if (ra === 2) return (a.daysSinceActivity ?? 0) - (b.daysSinceActivity ?? 0)
		const da = a.daysSincePing ?? -1
		const db = b.daysSincePing ?? -1
		return db - da
	})
	const WAITING_CATEGORY_ORDER = {
		"waiting-code-author-response": 0,
		"waiting-escalation-response": 1,
		"waiting-code-pr-merge": 2,
	}
	const waitingSortDays = (p) =>
		p.daysSincePing ??
		(p.escalationRequest
			? Math.floor((Date.now() - p.escalationRequest.date.getTime()) / 86400000)
			: -1)
	waiting.sort((a, b) => {
		const ra = WAITING_CATEGORY_ORDER[a.category] ?? 3
		const rb = WAITING_CATEGORY_ORDER[b.category] ?? 3
		if (ra !== rb) return ra - rb
		return waitingSortDays(b) - waitingSortDays(a)
	})
	groupBackportCopies([doNow, nudgeDue, bringForward, waiting])

	const now = new Date()

	const closeCount = doNow.filter((p) => p.category === "needs-close-docs-pr").length
	const doNowSub =
		closeCount > 0 ? `<span class="dot dismiss"></span>${closeCount} to close` : "your own tasks"
	const escalateCount = nudgeDue.filter(
		(p) => p.category === "needs-escalate-core-team",
	).length
	const followupCount = nudgeDue.filter((p) => p.category === "needs-followup").length
	const nudgeBits = []
	if (escalateCount > 0)
		nudgeBits.push(`<span class="dot critical"></span>${escalateCount} overdue`)
	if (followupCount > 0)
		nudgeBits.push(`<span class="dot serious"></span>${followupCount} follow-up`)
	const nudgeSub = nudgeBits.join(" · ")

	// The band mixes two different kinds of "waiting" — keep this text
	// honest about which one is actually driving the count, since the two
	// mean different things (no clock yet vs. a clock counting down).
	const authorWaiting = waiting.filter((p) => p.category === "waiting-code-author-response")
	const escalationWaiting = waiting.filter((p) => p.category === "waiting-escalation-response")
	const mergeWaiting = waiting.filter((p) => p.category === "waiting-code-pr-merge")
	let waitingSub
	if (authorWaiting.length > 0) {
		const minDays = Math.min(
			...authorWaiting.map((p) => FOLLOWUP_DAYS - p.daysSincePing),
		)
		if (minDays <= 0) waitingSub = "next follow-up due today"
		else if (minDays === 1) waitingSub = "next follow-up due tomorrow"
		else waitingSub = `next follow-up due in ${minDays} days`
	} else if (escalationWaiting.length > 0) {
		waitingSub = "waiting for a reply from Core Team"
	} else if (mergeWaiting.length > 0) {
		waitingSub = "waiting for code PRs to merge"
	} else {
		waitingSub = "you've done your part"
	}

	const newTriageCount = bringForward.filter((p) => p.category === "needs-milestone").length
	const pendingReviewCount = bringForward.filter((p) => isPendingCodeReviewRow(p)).length
	const bringForwardStaleCount = bringForward.filter((p) => p.staleFlag).length
	const bringForwardBits = []
	if (newTriageCount > 0) bringForwardBits.push(`${newTriageCount} new`)
	if (pendingReviewCount > 0) bringForwardBits.push(`${pendingReviewCount} to review`)
	if (bringForwardStaleCount > 0)
		bringForwardBits.push(`<span class="dot stale"></span>${bringForwardStaleCount} stale`)
	const bringForwardSub = bringForwardBits.join(" · ")

	// ---- filter tabs (repo + priority) -----------------------------------
	const repoCounts = {}
	for (const p of prData) repoCounts[p.repoShort] = (repoCounts[p.repoShort] || 0) + 1
	const repoList = Object.keys(repoCounts).sort()

	const PRIORITY_TABS = [
		[
			"critical",
			"Critical",
			`You reminded the code author ${ESCALATE_DAYS}+ days ago and it's still quiet - escalate.`,
		],
		[
			"serious",
			"Serious",
			`You reminded the code author ${FOLLOWUP_DAYS}–${ESCALATE_DAYS} days ago, or someone's waiting on your reply - follow up.`,
		],
		["act", "Act", "Something needs doing now: review, remind, merge, or add a label."],
		[
			"triage",
			"Triage",
			"A draft PR waiting on its code PR, or a standalone PR waiting on its author.",
		],
		[
			"stale",
			"🕸 Stale",
			"Nothing has happened on the docs PR or its linked code PR for 30+ days - activity on either one resets the clock.",
		],
	]
	const sevCounts = { critical: 0, serious: 0, act: 0, triage: 0 }
	for (const p of [...doNow, ...nudgeDue]) {
		const s = severityFor(p)
		if (sevCounts[s] != null) sevCounts[s]++
	}
	// Act and Stale both span every band — Bring it forward carries its own
	// actionable (new-PR, clean-approved) rows and stale rows, and picking
	// either tab is meant to surface those too rather than hide them.
	sevCounts.act += bringForward.filter((p) => severityFor(p) === "act").length
	sevCounts.stale = prData.filter((p) => p.staleFlag).length

	const repoTabs = [
		`<button class="ftab active" data-f="repo" data-v="all" aria-pressed="true">All <span class="fc">${prData.length}</span></button>`,
		...repoList.map(
			(r) =>
				`<button class="ftab" data-f="repo" data-v="${escapeHtml(r)}" aria-pressed="false">${escapeHtml(r)} <span class="fc">${repoCounts[r]}</span></button>`,
		),
	].join("")
	const priorityTabs = [
		`<button class="ftab active" data-f="pri" data-v="all" aria-pressed="true">All <span class="fc">${doNow.length + nudgeDue.length}</span></button>`,
		...PRIORITY_TABS.map(
			([v, label, tip]) =>
				`<span class="tipwrap"><button class="ftab" data-f="pri" data-v="${v}" aria-pressed="false" aria-describedby="tip-${v}">${label} <span class="fc">${sevCounts[v]}</span></button><span class="tip" id="tip-${v}" role="tooltip">${escapeHtml(tip)}</span></span>`,
		),
	].join("")
	const searchBar = `
  <div class="search-bar">
    <div class="search-input-wrap">
      <span class="search-icon" aria-hidden="true">⌕</span>
      <input type="search" id="prSearch" class="search-input" placeholder="Search by PR #, title, author, or label text…" aria-label="Search pull requests by number, title, author, or label text" autocomplete="off" spellcheck="false">
      <button type="button" id="prSearchClear" class="search-clear" aria-label="Clear search" hidden>✕</button>
    </div>
    <span class="search-hint">Press <kbd>/</kbd> anywhere to jump here</span>
    <span class="search-summary" id="prSearchSummary" role="status" hidden></span>
  </div>`
	const filterBar = `
  <div class="filters">
    <div class="fbar" role="group" aria-label="Filter by repo"><span class="fbar-label">Repo</span>${repoTabs}</div>
    <div class="fbar" role="group" aria-label="Filter by priority"><span class="fbar-label">Priority</span>${priorityTabs}</div>
    <div class="fbar" role="group" aria-label="Checklist"><span class="fbar-label">Checklist</span><button class="switch-ctrl" id="hideCheckedBtn" type="button" role="switch" aria-checked="false"><span class="switch-track"><span class="switch-thumb"></span></span><span class="switch-text">Hide checked rows <span class="fc">0</span></span></button></div>
  </div>`

	const doNowSection =
		doNow.length > 0
			? `
  <section data-band="today">
    <div class="sec-head">
      <h2>Do now</h2><span class="count">${doNow.length}</span>
      <span class="chk-progress" data-state="zero">0/${doNow.length} checked</span>
      <span class="hint">your own tasks - most urgent first</span>
      <span class="no-match">no rows match this filter</span>
    </div>
    <div class="card">${doNow.map(renderNeedTodayRow).join("")}
    </div>
  </section>`
			: `
  <div class="empty">
    <div class="mark">✓</div>
    <h3>Nothing to do right now</h3>
    <p>${EMPTY_LINES[Math.floor(Date.now() / 86400000) % EMPTY_LINES.length]}</p>
    <p class="tail">${nudgeDue.length} to nudge · ${bringForward.length} to bring forward · ${waiting.length} waiting on others · ${monitoring.length} monitoring</p>
  </div>`

	const nudgeSection =
		nudgeDue.length > 0
			? `
  <section data-band="nudge">
    <div class="sec-head">
      <h2>Nudge due</h2><span class="count">${nudgeDue.length}</span>
      <span class="chk-progress" data-state="zero">0/${nudgeDue.length} checked</span>
      <span class="hint">already asked and still quiet - ask again</span>
      <span class="no-match">no rows match this filter</span>
    </div>
    <div class="card">${nudgeDue.map(renderNeedTodayRow).join("")}
    </div>
  </section>`
			: ""

	const bringForwardSection =
		bringForward.length > 0
			? `
  <section class="band-secondary" data-band="forward">
    <div class="sec-head">
      <h2>Bring it forward</h2><span class="count">${bringForward.length}</span>
      <span class="chk-progress" data-state="zero">0/${bringForward.length} checked</span>
      <span class="hint">not urgent - new PRs to triage, reviews on hold for their code PR, anything gone quiet</span>
      <span class="no-match">no rows match this filter</span>
    </div>
    <div class="card">${bringForward.map(renderNeedTodayRow).join("")}
    </div>
  </section>`
			: ""

	const waitingSection =
		waiting.length > 0
			? `
  <section class="band-secondary" data-band="waiting">
    <div class="sec-head">
      <h2>Waiting on others or for code PR to merge</h2><span class="count">${waiting.length}</span>
      <span class="chk-progress" data-state="zero">0/${waiting.length} checked</span>
      <span class="hint">the ball is in someone else's court - the tracker watches the clock</span>
      <span class="no-match">no rows match this filter</span>
    </div>
    <div class="card">${waiting.map(renderWaitingRow).join("")}
    </div>
  </section>`
			: ""

	const monitoringSection =
		monitoring.length > 0
			? `
  <section class="band-secondary" data-band="monitoring">
    <div class="sec-head">
      <h2>Monitoring</h2><span class="count">${monitoring.length}</span>
      <span class="hint">healthy - collapsed by default</span>
      <span class="no-match">no rows match this filter</span>
    </div>
    <div class="card">
      <details class="mon">
        <summary><span class="tw">▶</span> ${monitoring.length} PR${monitoring.length === 1 ? "" : "s"} in a normal back-and-forth - already handled, nothing to do</summary>
        ${monitoring.map(renderMonitoringRow).join("\n        ")}
      </details>
    </div>
  </section>`
			: ""

	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Docs PR Tracker</title>
<script>
  (function(){
    try {
      var saved = localStorage.getItem('docsPrTrackerTheme');
      if (saved === 'dark' || saved === 'light') {
        document.documentElement.setAttribute('data-theme', saved);
      }
    } catch (e) {}
  })();
</script>
<style>
  :root{
    --page:#f9f9f7;
    --surface:#fcfcfb;
    --ink:#0b0b0b;
    --ink-2:#52514e;
    /* ink-3 and accent are darkened from their original #898781/#2a78d6 to
       clear 4.5:1 body-text contrast against --page/--surface (WCAG AA) —
       both were ~3.4-4.3:1, since neither was originally picked with small
       running text in mind. */
    --ink-3:#6e6c67;
    --line:#e1e0d9;
    --ring:rgba(11,11,11,.10);
    --critical:#d03b3b;
    --serious:#ec835a;
    --warning:#fab219;
    --good:#0ca30c;
    --good-ink:#006300;
    --accent:#266cc1;
    --shadow:0 1px 2px rgba(11,11,11,.05);
    --setup:#0e7490;
    --manual:#c2255c;
    --dismiss:#8a5252;
    --gh-open:#1a7f37;
    --gh-merged:#8250df;
    --gh-closed:#cf222e;
    --gh-draft:#59636e;
  }
  @media (prefers-color-scheme: dark){
    :root{
      --page:#0d0d0d; --surface:#1a1a19; --ink:#ffffff; --ink-2:#c3c2b7;
      --ink-3:#898781; --line:#2c2c2a; --ring:rgba(255,255,255,.10);
      --good-ink:#0ca30c; --accent:#3987e5; --shadow:none;
      --setup:#26b6d4; --manual:#e57e9f; --dismiss:#c49090;
      --gh-open:#3fb950; --gh-merged:#a371f7; --gh-closed:#f85149; --gh-draft:#b1bac4;
    }
  }
  :root[data-theme="dark"]{
    --page:#0d0d0d; --surface:#1a1a19; --ink:#ffffff; --ink-2:#c3c2b7;
    --ink-3:#898781; --line:#2c2c2a; --ring:rgba(255,255,255,.10);
    --good-ink:#0ca30c; --accent:#3987e5; --shadow:none;
    --setup:#26b6d4; --manual:#e57e9f; --dismiss:#c49090;
    --gh-open:#3fb950; --gh-merged:#a371f7; --gh-closed:#f85149; --gh-draft:#b1bac4;
  }
  :root[data-theme="light"]{
    --page:#f9f9f7; --surface:#fcfcfb; --ink:#0b0b0b; --ink-2:#52514e;
    --ink-3:#6e6c67; --line:#e1e0d9; --ring:rgba(11,11,11,.10);
    --good-ink:#006300; --accent:#266cc1; --shadow:0 1px 2px rgba(11,11,11,.05);
    --setup:#0e7490; --manual:#c2255c; --dismiss:#8a5252;
    --gh-open:#1a7f37; --gh-merged:#8250df; --gh-closed:#cf222e; --gh-draft:#59636e;
  }

  *{margin:0;padding:0;box-sizing:border-box}
  html{overflow-x:clip}
  body{overflow-x:clip;
    font-family:system-ui,-apple-system,"Segoe UI",sans-serif;
    background:var(--page); color:var(--ink);
    font-size:14px; line-height:1.45;
    padding:24px 16px 48px;
  }
  .wrap{max-width:1000px;margin:0 auto}
  a{color:var(--accent);text-decoration:none}
  a:hover{text-decoration:underline}
  b{font-weight:600}

  .top{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:16px}
  h1{font-size:19px;font-weight:650;letter-spacing:-.01em}
  .updated{color:var(--ink-3);font-size:12px;margin-right:auto}
  .gap-note{display:block;width:100%;margin:10px 0 16px;font-size:12.5px;color:var(--ink-3)}
  .gap-note b{color:var(--ink)}
  .gap-note.weekend{
    color:var(--ink-2);
    background:color-mix(in srgb, var(--accent) 8%, var(--surface));
    border:1px solid color-mix(in srgb, var(--accent) 22%, var(--ring));
    border-radius:9px;padding:8px 12px;
  }
  .theme-btn{
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;font-family:inherit;
  }
  .nav-link{
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:4px 10px;font-size:12px;text-decoration:none;
  }
  .nav-link:hover{text-decoration:none;border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}
  .icon-btn{
    display:inline-flex;align-items:center;justify-content:center;align-self:center;
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:5px;line-height:0;text-decoration:none;
  }
  .icon-btn:hover{
    text-decoration:none;color:var(--ink);
    border-color:color-mix(in srgb, var(--accent) 40%, var(--ring));
  }
  .icon-btn svg{display:block}

  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:16px}
  .tile{
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    padding:14px 16px;box-shadow:var(--shadow);
    cursor:pointer;font:inherit;text-align:left;color:inherit;
    transition:border-color .15s,transform .1s;
  }
  .tile:hover{border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}
  .tile:active{transform:scale(.99)}
  .tile:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .tile .num{font-size:30px;font-weight:650;letter-spacing:-.02em;line-height:1.1}
  .tile .lbl{font-size:13px;font-weight:600;margin-top:2px}
  .tile .sub{font-size:12px;color:var(--ink-3);margin-top:2px}
  .tile.focus{border-top:3px solid var(--accent)}
  .tile.focus .num{color:var(--accent)}

  .back-to-top{
    position:fixed;bottom:22px;right:22px;z-index:20;
    width:42px;height:42px;border-radius:50%;
    background:var(--surface);border:1px solid var(--ring);box-shadow:var(--shadow);
    color:var(--ink-2);font-size:16px;cursor:pointer;
    display:flex;align-items:center;justify-content:center;
    opacity:0;visibility:hidden;transform:translateY(8px);
    transition:opacity .15s,transform .15s,visibility .15s,border-color .15s;
  }
  .back-to-top.show{opacity:1;visibility:visible;transform:translateY(0)}
  .back-to-top:hover{border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}

  .tipwrap{position:relative;display:inline-block}
  .tip{
    position:absolute;left:0;top:calc(100% + 6px);z-index:20;width:max-content;max-width:260px;
    padding:6px 9px;border-radius:8px;background:var(--ink);color:var(--page);
    font-size:12px;line-height:1.4;font-weight:400;text-transform:none;letter-spacing:0;
    opacity:0;visibility:hidden;pointer-events:none;
  }
  .tipwrap:hover .tip,.tipwrap:has(:focus-visible) .tip{opacity:1;visibility:visible}
  body:has(.tipwrap:hover) .tipwrap:not(:hover) .tip{opacity:0;visibility:hidden}
  a[target="_blank"]::after{content:"";content:"" / " (opens in a new tab)"}
  .sr-only{
    position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;
    clip:rect(0,0,0,0);white-space:nowrap;border:0;
  }
  .skip-link{
    position:absolute;top:-40px;left:8px;z-index:100;
    background:var(--surface);color:var(--ink);border:1px solid var(--ring);
    border-radius:6px;padding:8px 14px;font-size:13px;text-decoration:none;
    transition:top .15s;
  }
  .skip-link:focus{top:8px}

  .dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:4px;vertical-align:1px}
  .dot.critical{background:var(--critical)}
  .dot.serious{background:var(--serious)}
  .dot.dismiss{background:var(--dismiss)}
  .dot.act{background:var(--accent)}
  .dot.triage{background:var(--ink-3)}
  .dot.stale{background:var(--warning)}

  .quick-tip{
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    box-shadow:var(--shadow);margin-bottom:12px;padding:10px 16px;
    font-size:12.5px;color:var(--ink-2);line-height:1.5;
  }
  .quick-tip b{color:var(--ink)}
  .quick-tip a{font-weight:600}

  section{margin-bottom:28px}
  .sec-head{display:flex;align-items:baseline;gap:10px;margin-bottom:6px;flex-wrap:wrap}
  .sec-head h2{font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}
  .sec-head .count{
    font-size:12px;font-weight:600;color:var(--ink-2);
    background:color-mix(in srgb, var(--ink) 7%, transparent);
    border-radius:999px;padding:1px 8px;
  }
  .sec-head .hint{font-size:12px;color:var(--ink-3)}
  .chk-progress{
    display:inline-block;font-size:12px;font-weight:700;border-radius:999px;padding:1px 8px;
    background:color-mix(in srgb, var(--ink) 7%, transparent);color:var(--ink-2);
  }
  /* Some checked but not all - same accent used for "Act" chips elsewhere. */
  .chk-progress[data-state="partial"]{
    background:color-mix(in srgb, var(--accent) 11%, var(--surface));
    color:color-mix(in srgb, var(--accent) 78%, var(--ink));
  }
  /* Whole band checked off - same green used for "ready to merge" elsewhere. */
  .chk-progress[data-state="done"]{
    background:color-mix(in srgb, var(--good) 12%, var(--surface));
    color:color-mix(in srgb, var(--good) 62%, var(--ink));
  }
  .card{
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    box-shadow:var(--shadow);overflow:hidden;
  }

  .row{
    position:relative;
    display:grid;grid-template-columns:18px 4px 1fr auto;gap:0 14px;
    padding:12px 16px 12px 12px;border-bottom:1px solid var(--line);
    align-items:center;
  }
  .row:last-child{border-bottom:none}
  /* A backport copy shown directly under its parent. */
  .row.sub{
    padding-left:30px;
    background:color-mix(in srgb, var(--ink) 3%, var(--surface));
  }
  .row .title .sub-mark{color:var(--ink-3);margin-right:2px}
  .row .chk{display:flex;align-items:center;justify-content:center}
  .row .chk input[type=checkbox]{width:15px;height:15px;cursor:pointer}
  .row .chk input[type=checkbox]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .row .edge{width:4px;border-radius:2px;background:var(--line);align-self:stretch}
  .row[data-sev="critical"] .edge{background:var(--critical)}
  .row[data-sev="serious"]  .edge{background:var(--serious)}
  .row[data-sev="act"]      .edge{background:var(--accent)}
  .row[data-sev="triage"]   .edge{background:var(--ink-3)}
  /* Stale overrides whatever severity color would otherwise show - it's a
     different kind of signal ("gone quiet") than urgency. */
  .row[data-stale="1"]      .edge{background:var(--warning)}
  /* Approved-and-ready-to-merge wins over both severity and staleness - it's
     the one state that's actually good news. */
  .row[data-approved="1"]   .edge{background:var(--good)}
  /* Checked rows dim in place rather than disappearing (unless "Hide
     checked" is on) - only the title gets struck through, meta/chips stay
     legible so you can still see why the row was there. */
  .row.checked .edge{opacity:.5}
  .row.checked .body,.row.checked .when{opacity:.65}
  .row.checked .title{text-decoration:line-through}

  .row .title{font-size:14px}
  .row .title .name{font-weight:600}
  .row .title .desc{color:var(--ink-2)}
  .row .meta{font-size:12px;color:var(--ink-3);margin-top:2px}
  .row .meta b{color:var(--ink-2);font-weight:600}
  .chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:7px}

  .chip{
    display:inline-flex;align-items:center;gap:5px;
    font-size:12px;font-weight:600;border-radius:6px;padding:2.5px 9px;
    border:1px solid transparent;white-space:nowrap;
  }
  .chip.nudge1{
    background:color-mix(in srgb, var(--critical) 8%, var(--surface));
    color:color-mix(in srgb, var(--critical) 55%, var(--ink));
    border-color:color-mix(in srgb, var(--critical) 22%, transparent);
  }
  .chip.nudge2{
    background:color-mix(in srgb, var(--critical) 17%, var(--surface));
    color:color-mix(in srgb, var(--critical) 68%, var(--ink));
    border-color:color-mix(in srgb, var(--critical) 42%, transparent);
  }
  .chip.nudge3{
    background:var(--critical);
    color:#fff;
    border-color:color-mix(in srgb, var(--critical) 70%, var(--ink));
  }
  .chip.setup{
    background:color-mix(in srgb, var(--setup) 11%, var(--surface));
    color:color-mix(in srgb, var(--setup) 75%, var(--ink));
    border-color:color-mix(in srgb, var(--setup) 32%, transparent);
  }
  .chip.act{
    background:color-mix(in srgb, var(--accent) 11%, var(--surface));
    color:color-mix(in srgb, var(--accent) 78%, var(--ink));
    border-color:color-mix(in srgb, var(--accent) 30%, transparent);
  }
  .chip.finish{
    background:color-mix(in srgb, var(--good) 12%, var(--surface));
    color:color-mix(in srgb, var(--good) 62%, var(--ink));
    border-color:color-mix(in srgb, var(--good) 34%, transparent);
  }
  .chip.backport{
    background:color-mix(in srgb, var(--warning) 17%, var(--surface));
    color:color-mix(in srgb, var(--warning) 42%, var(--ink));
    border-color:color-mix(in srgb, var(--warning) 45%, transparent);
  }
  .chip.manual{
    background:color-mix(in srgb, var(--manual) 10%, var(--surface));
    color:color-mix(in srgb, var(--manual) 72%, var(--ink));
    border-color:color-mix(in srgb, var(--manual) 32%, transparent);
  }
  .chip.dismiss{
    background:color-mix(in srgb, var(--dismiss) 13%, var(--surface));
    color:color-mix(in srgb, var(--dismiss) 80%, var(--ink));
    border-color:color-mix(in srgb, var(--dismiss) 40%, transparent);
  }
  /* optional / already-done — same gray as the triage row edge */
  .chip.muted{
    background:color-mix(in srgb, var(--ink-3) 12%, var(--surface));
    color:color-mix(in srgb, var(--ink-3) 75%, var(--ink));
    border-color:color-mix(in srgb, var(--ink-3) 30%, transparent);
  }
  .chip.stale{
    background:color-mix(in srgb, var(--warning) 10%, var(--surface));
    color:color-mix(in srgb, var(--warning) 55%, var(--ink));
    border-color:color-mix(in srgb, var(--warning) 35%, transparent);
    border-style:dashed;
  }

  .pill{
    display:inline-block;font-size:11px;font-weight:600;border-radius:999px;
    padding:1px 7px;vertical-align:1px;
    background:color-mix(in srgb, var(--ink) 7%, transparent);color:var(--ink-2);
  }
  .pill.open{
    background:color-mix(in srgb, var(--gh-open) 13%, var(--surface));
    color:color-mix(in srgb, var(--gh-open) 85%, var(--ink));
  }
  .pill.merged{
    background:color-mix(in srgb, var(--gh-merged) 13%, var(--surface));
    color:color-mix(in srgb, var(--gh-merged) 85%, var(--ink));
  }
  .pill.closed{
    background:color-mix(in srgb, var(--gh-closed) 12%, var(--surface));
    color:color-mix(in srgb, var(--gh-closed) 82%, var(--ink));
  }
  .pill.draft{
    background:color-mix(in srgb, var(--gh-draft) 14%, var(--surface));
    color:var(--gh-draft);
  }

  .when{text-align:right;min-width:96px}
  .when .days{font-size:15px;font-weight:650;font-variant-numeric:tabular-nums;white-space:nowrap}
  .when .days.critical{color:color-mix(in srgb, var(--critical) 76%, var(--ink))}
  .when .days.serious{color:color-mix(in srgb, var(--serious) 70%, var(--ink))}
  .when .days.good{color:var(--good-ink)}
  .when .days.warn{color:color-mix(in srgb, var(--warning) 45%, var(--ink))}
  .when .sub{font-size:11px;color:var(--ink-3);margin-top:1px}
  .when .sub.warn{color:color-mix(in srgb, var(--warning) 25%, var(--ink-2));font-weight:600}
  .meter{
    width:84px;height:4px;border-radius:2px;background:var(--line);
    margin:5px 0 0 auto;overflow:hidden;
  }
  .meter i{display:block;height:100%;border-radius:2px;background:var(--accent)}
  .meter.late i{background:var(--serious)}

  details.mon summary{
    list-style:none;cursor:pointer;padding:12px 16px;
    font-size:13px;font-weight:600;color:var(--ink-2);
    display:flex;align-items:center;gap:8px;
  }
  details.mon summary::-webkit-details-marker{display:none}
  details.mon summary .tw{transition:transform .15s;color:var(--ink-3);font-size:11px}
  details.mon[open] summary .tw{transform:rotate(90deg)}
  .mon-row{
    display:flex;gap:12px;align-items:baseline;flex-wrap:wrap;
    padding:9px 16px;border-top:1px solid var(--line);font-size:13px;
  }
  .mon-row .code{color:var(--ink-3);font-size:12px}
  .mon-row .why{color:var(--ink-3);font-size:12px;margin-left:auto}

  .empty{
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    padding:40px 24px;text-align:center;box-shadow:var(--shadow);
  }
  .empty .mark{
    width:40px;height:40px;border-radius:50%;margin:0 auto 12px;
    display:flex;align-items:center;justify-content:center;
    background:color-mix(in srgb, var(--good) 14%, var(--surface));
    color:var(--good-ink);font-size:19px;font-weight:700;
  }
  .empty h3{font-size:15px;font-weight:650;margin-bottom:4px}
  .empty p{color:var(--ink-3);font-size:13px}
  .empty .tail{margin-top:10px;font-size:12px;color:var(--ink-3)}

  footer{margin-top:36px;text-align:center;font-size:12px;color:var(--ink-3);line-height:1.7}
  footer code{font-family:ui-monospace,monospace;font-size:11px}
  footer a{color:var(--ink-2);font-weight:600}
  footer a:hover{color:var(--accent)}

  /* ---------- filter tabs ---------- */
  .filters{
    display:flex;flex-direction:column;gap:16px;margin-bottom:26px;
  }
  .fbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .fbar-label{
    font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;
    color:var(--ink-3);min-width:74px;margin-right:2px;
  }
  .ftab{
    font-family:inherit;font-size:12.5px;font-weight:600;cursor:pointer;
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:999px;padding:4px 11px;display:inline-flex;align-items:center;gap:6px;
  }
  .ftab:hover{border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}
  .ftab.active{
    background:color-mix(in srgb, var(--accent) 12%, var(--surface));
    border-color:color-mix(in srgb, var(--accent) 45%, transparent);
    color:color-mix(in srgb, var(--accent) 80%, var(--ink));
  }
  .ftab .fc{
    font-size:11px;font-weight:700;font-variant-numeric:tabular-nums;
    background:color-mix(in srgb, var(--ink) 8%, transparent);
    border-radius:999px;padding:0 6px;color:var(--ink-2);
  }
  .ftab.active .fc{background:color-mix(in srgb, var(--accent) 22%, transparent)}
  .switch-ctrl{
    font-family:inherit;font-size:12.5px;font-weight:600;cursor:pointer;
    border:none;background:none;padding:2px 0;color:var(--ink-2);
    display:inline-flex;align-items:center;gap:8px;
  }
  .switch-track{
    position:relative;width:34px;height:20px;border-radius:999px;
    background:var(--line);flex-shrink:0;transition:background .15s;
  }
  .switch-thumb{
    position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;
    background:var(--surface);box-shadow:0 1px 2px rgba(11,11,11,.15);
    transition:transform .15s;
  }
  .switch-ctrl[aria-checked="true"]{color:color-mix(in srgb, var(--accent) 80%, var(--ink))}
  .switch-ctrl[aria-checked="true"] .switch-track{background:var(--accent)}
  .switch-ctrl[aria-checked="true"] .switch-thumb{transform:translateX(14px)}
  .switch-ctrl:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:999px}
  .switch-ctrl .fc{
    font-size:11px;font-weight:700;font-variant-numeric:tabular-nums;
    background:color-mix(in srgb, var(--ink) 8%, transparent);
    border-radius:999px;padding:0 6px;color:var(--ink-2);
  }
  .switch-ctrl[aria-checked="true"] .fc{background:color-mix(in srgb, var(--accent) 22%, transparent)}

  /* ---------- quick search ---------- */
  .search-bar{
    display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px;
  }
  .search-input-wrap{position:relative;flex:1;min-width:220px;display:flex;align-items:center}
  .search-icon{
    position:absolute;left:12px;color:var(--ink-3);font-size:15px;pointer-events:none;line-height:1;
  }
  .search-input{
    width:100%;font:inherit;font-size:13.5px;color:var(--ink);
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    padding:9px 34px 9px 33px;box-shadow:var(--shadow);
  }
  .search-input::placeholder{color:var(--ink-3)}
  .search-input:focus-visible{outline:2px solid var(--accent);outline-offset:-1px}
  .search-input::-webkit-search-cancel-button{display:none}
  .search-clear{
    position:absolute;right:5px;border:none;background:none;color:var(--ink-3);
    cursor:pointer;font-size:12px;padding:5px 7px;border-radius:6px;line-height:1;font-family:inherit;
  }
  .search-clear:hover{color:var(--ink);background:color-mix(in srgb, var(--ink) 8%, transparent)}
  .search-clear:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
  .search-hint{font-size:11px;color:var(--ink-3);white-space:nowrap}
  .search-hint kbd{
    font-family:ui-monospace,monospace;font-size:10.5px;border:1px solid var(--ring);
    border-radius:4px;padding:0 5px;background:color-mix(in srgb, var(--ink) 5%, transparent);
  }
  .search-summary{
    flex-basis:100%;font-size:12px;color:var(--ink-3);
  }
  .search-summary.no-results{color:color-mix(in srgb, var(--critical) 76%, var(--ink));font-weight:600}
  mark.search-hit{
    background:color-mix(in srgb, var(--warning) 55%, transparent);color:inherit;
    border-radius:2px;padding:0 1px;
  }

  .privacy-note{
    font-size:12.5px;color:var(--ink-2);margin:4px 0 14px;padding:8px 12px;border-radius:9px;
    background:color-mix(in srgb, var(--accent) 7%, var(--surface));
    border:1px solid color-mix(in srgb, var(--accent) 20%, var(--ring));
  }
  .privacy-note a{font-weight:600}
  .inbox-note{
    background:color-mix(in srgb, #8b5cf6 12%, var(--surface));
    border-color:color-mix(in srgb, #8b5cf6 40%, var(--ring));
  }
  .row.hidden,.mon-row.hidden{display:none}
  .no-match{font-size:12px;color:var(--ink-3);display:none}
  section.all-hidden .no-match{display:inline}
  section.all-hidden .card{display:none}
  /* choosing a specific priority hides the lower-priority bands entirely */
  /* Stale and Act both span every band — Bring it forward genuinely has
     actionable (new-PR, clean-approved) and stale rows of its own — so
     picking either shouldn't hide it. Critical/Serious/Triage stay
     Need-today-only escalation states, so they still hide everything else. */
  body:not([data-fpri="all"]):not([data-fpri="stale"]):not([data-fpri="act"]) .band-secondary{display:none}

  @media (max-width:640px){
    body{padding:16px 10px 40px}
    .stats{grid-template-columns:1fr;gap:8px}
    .tile{display:flex;align-items:baseline;gap:10px;padding:10px 14px}
    .tile .num{font-size:22px}
    .tile .sub{margin-left:auto;text-align:right}
    .row{grid-template-columns:4px minmax(0,1fr);row-gap:6px;padding:10px 44px 10px 12px}
    .row .chk{position:absolute;top:10px;right:10px}
    .when{grid-column:2;text-align:left;display:flex;align-items:baseline;gap:8px;min-width:0;flex-wrap:wrap}
    .when .sub{margin-top:0}
    .meter{margin:0}
    .mon-row .why{margin-left:0;width:100%}
    .search-hint{display:none}
    .chip{white-space:normal;max-width:100%;text-align:left}
  }

  @media (prefers-reduced-motion: reduce){
    *{animation-duration:.01ms !important;animation-iteration-count:1 !important;
      transition-duration:.01ms !important;scroll-behavior:auto !important}
  }
</style>
</head>
<body>
<a class="skip-link" href="#main-content">Skip to content</a>
<div class="wrap">

  <header class="top">
    <h1>Docs PR Tracker</h1>
    <span class="updated" data-updated-iso="${now.toISOString()}">Updated ${formatUpdated(now)}</span>
${pageNavHtml("report")}
  ${nextUpdateNoticeHtml(now)}
  </header>
${inboxBanner}${privacyNoteHtml}

  <main id="main-content">
  <div class="stats">
    <button class="tile focus" data-goto="today" type="button">
      <div class="num">${doNow.length}</div>
      <div><div class="lbl">Do now</div>
      <div class="sub">${doNowSub}</div></div>
    </button>
    <button class="tile" data-goto="nudge" type="button">
      <div class="num">${nudgeDue.length}</div>
      <div><div class="lbl">Nudge due</div>
      <div class="sub">${nudgeSub}</div></div>
    </button>
    <button class="tile" data-goto="forward" type="button">
      <div class="num">${bringForward.length}</div>
      <div><div class="lbl">Bring it forward</div>
      <div class="sub">${bringForwardSub}</div></div>
    </button>
    <button class="tile" data-goto="waiting" type="button">
      <div class="num">${waiting.length}</div>
      <div><div class="lbl">Waiting on others or for code PR to merge</div>
      <div class="sub">${waitingSub}</div></div>
    </button>
    <button class="tile" data-goto="monitoring" type="button">
      <div class="num">${monitoring.length}</div>
      <div><div class="lbl">Monitoring</div>
      <div class="sub">already handled - nothing to do</div></div>
    </button>
  </div>
${searchBar}
${filterBar}
  <p class="quick-tip"><b>New here?</b> Start at the top of <b>Do now</b> and work down, most urgent first. Then open <b>Nudge due</b> to follow up with people who haven't replied yet. Colors, tags, badges, and common scenarios are explained in the <a href="tracker-guide.html">📖 guide</a> - worth keeping open in its own tab.</p>
${doNowSection}
${nudgeSection}
${bringForwardSection}
${waitingSection}
${monitoringSection}
  </main>
  <footer>
    <div>Generated on <span data-updated-iso="${now.toISOString()}">${formatUpdated(now)}</span> as <code>${escapeHtml(operatorUsername)}</code></div>
    <div>Made with 🫶 by <a href="https://github.com/adiati98" target="_blank" rel="noopener noreferrer">Ayu Adiati</a> ✨</div>
  </footer>
</div>

<button class="back-to-top" id="backToTop" type="button" aria-label="Back to top" title="Back to top">↑</button>

<script>
  // "Updated" timestamps are baked in at build time in the CI runner's
  // timezone (UTC); re-render them here so visitors see their own
  // machine's local time instead.
  document.querySelectorAll('[data-updated-iso]').forEach(function(el){
    el.textContent = new Date(el.getAttribute('data-updated-iso')).toLocaleString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    });
  });

  function toggleTheme(){
    const r = document.documentElement;
    const cur = r.getAttribute('data-theme') ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    r.setAttribute('data-theme', next);
    try { localStorage.setItem('docsPrTrackerTheme', next); } catch (e) {}
  }

  // ---- filter tabs (repo + priority + search) ----
  const filterState = { repo: 'all', pri: 'all', hideChecked: false, search: '' };
  document.body.setAttribute('data-frepo', 'all');
  document.body.setAttribute('data-fpri', 'all');

  // Wraps the first match of the query inside el's text in a mark tag, so a title
  // hit is visible at a glance instead of a maintainer having to reread the
  // whole row to see why it matched. Caches the untouched text on first run
  // so repeated searches (and clearing) always restore from the original,
  // never from a previously-marked-up version.
  // A pure-number query (typed to find a specific PR by number) needs an
  // exact match against a "#123" token, not a plain substring test — a
  // substring test on a query like "877" also matches "#16877" (someone
  // else's code PR number that merely contains those digits), pulling in
  // unrelated rows. Non-numeric queries (titles, authors, chip text) keep
  // the original substring behavior.
  function matchesSearch(blob, query){
    if (!query) return true;
    if (/^#?[0-9]+$/.test(query)) {
      const digits = query.replace(/^#/, '');
      return new RegExp('#' + digits + '(?![0-9])').test(blob);
    }
    return blob.indexOf(query) !== -1;
  }

  function highlightMatch(el, query){
    if (!el) return;
    if (el.dataset.orig === undefined) el.dataset.orig = el.textContent;
    const original = el.dataset.orig;
    if (!query) { el.textContent = original; return; }
    const idx = original.toLowerCase().indexOf(query);
    if (idx === -1) { el.textContent = original; return; }
    el.textContent = '';
    el.appendChild(document.createTextNode(original.slice(0, idx)));
    const mark = document.createElement('mark');
    mark.className = 'search-hit';
    mark.textContent = original.slice(idx, idx + query.length);
    el.appendChild(mark);
    el.appendChild(document.createTextNode(original.slice(idx + query.length)));
  }

  function applyFilters(){
    const { repo, pri, hideChecked, search } = filterState;
    // A specific severity priority is meaningful only in "Do now" and "Nudge due";
    // the CSS hides the Waiting/Monitoring bands whenever pri is a severity.
    // "stale" is different — it spans every band, so it filters rows within
    // each band instead of hiding whole bands.
    document.querySelectorAll('.row').forEach(function(row){
      const okRepo = repo === 'all' || row.getAttribute('data-repo') === repo;
      const okPri  = pri === 'all' ||
        (pri === 'stale' ? row.getAttribute('data-stale') === '1' : row.getAttribute('data-sev') === pri);
      const okChecked = !hideChecked || !row.classList.contains('checked');
      const okSearch = matchesSearch(row.getAttribute('data-search') || '', search);
      row.classList.toggle('hidden', !(okRepo && okPri && okChecked && okSearch));
      highlightMatch(row.querySelector('.title .desc'), search);
    });
    document.querySelectorAll('.mon-row').forEach(function(row){
      const okRepo = repo === 'all' || row.getAttribute('data-repo') === repo;
      const okPri = pri === 'all' || (pri === 'stale' && row.getAttribute('data-stale') === '1');
      const okSearch = matchesSearch(row.getAttribute('data-search') || '', search);
      row.classList.toggle('hidden', !(okRepo && okPri && okSearch));
    });
    // A search hit tucked inside the collapsed Monitoring panel is invisible
    // unless the panel is open — open it automatically so search always
    // surfaces what it finds, the same way the summary tiles do (see the
    // data-goto click handler below).
    if (search) {
      document.querySelectorAll('section[data-band] details.mon').forEach(function(d){
        const anyVisible = Array.prototype.some.call(
          d.querySelectorAll('.mon-row'),
          function(r){ return !r.classList.contains('hidden'); },
        );
        if (anyVisible) d.open = true;
      });
    }
    // Recompute per-section visible counts and empty states.
    document.querySelectorAll('section[data-band]').forEach(function(sec){
      const rows = sec.querySelectorAll('.row, .mon-row');
      let vis = 0;
      rows.forEach(function(r){ if(!r.classList.contains('hidden')) vis++; });
      const badge = sec.querySelector('.sec-head .count');
      if (badge) badge.textContent = vis;
      const hiddenByBand = sec.classList.contains('band-secondary') &&
        pri !== 'all' && pri !== 'stale' && pri !== 'act';
      sec.classList.toggle('all-hidden', vis === 0 && !hiddenByBand);
    });
    const searchSummary = document.getElementById('prSearchSummary');
    if (searchSummary) {
      if (!search) {
        searchSummary.hidden = true;
      } else {
        let total = 0;
        document.querySelectorAll('.row, .mon-row').forEach(function(r){
          if (!r.classList.contains('hidden')) total++;
        });
        searchSummary.hidden = false;
        searchSummary.classList.toggle('no-results', total === 0);
        const q = document.getElementById('prSearch').value.trim();
        searchSummary.textContent = total === 0
          ? 'No PRs match “' + q + '”'
          : total + ' PR' + (total === 1 ? '' : 's') + ' match “' + q + '”';
      }
    }
    // Priority tab counts follow the repo selection — "3 triage" should mean
    // 3 in the repo you're looking at, not 3 across everything. These counts
    // ignore the *priority* filter itself (each tab shows what it would find
    // if you picked it next). Critical/Serious/Triage are Do now / Nudge due only
    // escalation states; Act and Stale both span every band — Bring it
    // forward has actionable and stale rows of its own — so they count
    // across everything, to match what picking either actually reveals.
    const todayRows = document.querySelectorAll('section[data-band="today"] .row, section[data-band="nudge"] .row');
    const bySev = { critical: 0, serious: 0, triage: 0 };
    let repoTotal = 0;
    todayRows.forEach(function(row){
      if (repo !== 'all' && row.getAttribute('data-repo') !== repo) return;
      repoTotal++;
      const sev = row.getAttribute('data-sev');
      if (bySev[sev] != null) bySev[sev]++;
    });
    let staleTotal = 0;
    let actTotal = 0;
    document.querySelectorAll('.row, .mon-row').forEach(function(row){
      if (repo !== 'all' && row.getAttribute('data-repo') !== repo) return;
      if (row.getAttribute('data-stale') === '1') staleTotal++;
      if (row.getAttribute('data-sev') === 'act') actTotal++;
    });
    document.querySelectorAll('.ftab[data-f="pri"]').forEach(function(tab){
      const fc = tab.querySelector('.fc');
      if (!fc) return;
      const v = tab.getAttribute('data-v');
      if (v === 'all') fc.textContent = repoTotal;
      else if (v === 'stale') fc.textContent = staleTotal;
      else if (v === 'act') fc.textContent = actTotal;
      else fc.textContent = bySev[v] || 0;
    });
  }

  document.querySelectorAll('.ftab[data-f]').forEach(function(tab){
    tab.addEventListener('click', function(){
      const dim = tab.getAttribute('data-f');   // 'repo' | 'pri'
      const val = tab.getAttribute('data-v');
      filterState[dim] = val;
      document.body.setAttribute(dim === 'repo' ? 'data-frepo' : 'data-fpri', val);
      tab.closest('.fbar').querySelectorAll('.ftab').forEach(function(t){
        const isActive = t === tab;
        t.classList.toggle('active', isActive);
        t.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });
      applyFilters();
    });
  });

  // ---- quick search ----
  (function(){
    const input = document.getElementById('prSearch');
    const clearBtn = document.getElementById('prSearchClear');
    if (!input) return;

    function runSearch(){
      const q = input.value.toLowerCase().trim();
      filterState.search = q;
      clearBtn.hidden = q === '';
      applyFilters();
    }

    input.addEventListener('input', runSearch);
    clearBtn.addEventListener('click', function(){
      input.value = '';
      runSearch();
      input.focus();
    });
    input.addEventListener('keydown', function(e){
      if (e.key === 'Escape' && input.value) {
        e.preventDefault();
        input.value = '';
        runSearch();
      }
    });
    // "/" to jump into search is a common list-page convention (GitHub,
    // Gmail, Slack) — skipped while any other field already has focus (or
    // mid-IME-composition) so it doesn't hijack normal typing. Registered
    // on the capture phase and paired with select() below as a belt-and-
    // braces guard against the "/" itself leaking into the input on the
    // same keystroke that focuses it.
    document.addEventListener('keydown', function(e){
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      const ae = document.activeElement;
      const editable = ae && (ae === input || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' ||
        ae.tagName === 'SELECT' || ae.isContentEditable);
      if (editable) return;
      e.preventDefault();
      input.focus();
      input.select();
    }, true);
  })();

  // ---- checklist (saved to this browser only, via localStorage) ----
  (function(){
    var STORE_KEY = 'docsPrTrackerChecklist';
    var state = {};
    try { state = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); } catch (e) { state = {}; }

    var hideCheckedBtn = document.getElementById('hideCheckedBtn');
    function updateHideCheckedCount(){
      if (!hideCheckedBtn) return;
      var fc = hideCheckedBtn.querySelector('.fc');
      if (fc) fc.textContent = document.querySelectorAll('.row.checked').length;
    }
    // Per-band progress ("10/40 checked") - always counts the whole band,
    // not just what's currently visible, so it stays a stable progress
    // tracker regardless of the repo/priority filters or "Hide checked".
    function updateBandProgress(){
      document.querySelectorAll('.chk-progress').forEach(function(el){
        var sec = el.closest('section[data-band]');
        if (!sec) return;
        var total = sec.querySelectorAll('.row[data-key]').length;
        var done = sec.querySelectorAll('.row[data-key].checked').length;
        var allDone = total > 0 && done === total;
        el.textContent = done + '/' + total + ' checked' + (allDone ? ' ✓' : '');
        el.setAttribute('data-state', allDone ? 'done' : (done > 0 ? 'partial' : 'zero'));
      });
    }

    var validKeys = {};
    var changed = false;
    document.querySelectorAll('.row[data-key]').forEach(function(row){
      var key = row.getAttribute('data-key');
      validKeys[key] = true;
      var cb = row.querySelector('.chk input[type=checkbox]');
      if (!cb) return;
      // Checked state carries a fingerprint of the row's status at the time
      // it was checked (data-status) - if that's changed since (a milestone
      // got added, a review got done, etc.), the old check no longer applies
      // to today's situation, so it resets instead of staying struck through.
      var status = row.getAttribute('data-status') || '1';
      if (state[key] && state[key] === status) { cb.checked = true; row.classList.add('checked'); }
      else if (state[key]) { delete state[key]; changed = true; }
      cb.addEventListener('change', function(){
        if (cb.checked) { state[key] = status; row.classList.add('checked'); }
        else { delete state[key]; row.classList.remove('checked'); }
        localStorage.setItem(STORE_KEY, JSON.stringify(state));
        updateHideCheckedCount();
        updateBandProgress();
        applyFilters();
      });
    });
    // Drop saved keys for rows no longer listed (already resolved) so
    // localStorage doesn't grow forever with stale entries.
    Object.keys(state).forEach(function(k){
      if (!validKeys[k]) { delete state[k]; changed = true; }
    });
    if (changed) localStorage.setItem(STORE_KEY, JSON.stringify(state));

    updateHideCheckedCount();
    updateBandProgress();
    if (hideCheckedBtn) {
      hideCheckedBtn.addEventListener('click', function(){
        const active = hideCheckedBtn.getAttribute('aria-checked') !== 'true';
        hideCheckedBtn.setAttribute('aria-checked', active ? 'true' : 'false');
        filterState.hideChecked = active;
        applyFilters();
      });
    }
  })();

  // ---- summary tiles: jump to section ----
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const scrollBehavior = reduceMotion ? 'auto' : 'smooth';
  document.querySelectorAll('.tile[data-goto]').forEach(function(tile){
    tile.addEventListener('click', function(){
      const sec = document.querySelector('section[data-band="' + tile.getAttribute('data-goto') + '"]');
      if (!sec) return;
      // Monitoring is collapsed by default - open it so scrolling there
      // actually shows something instead of landing on a closed summary.
      const details = sec.querySelector('details');
      if (details) details.open = true;
      sec.scrollIntoView({ behavior: scrollBehavior, block: 'start' });
    });
  });

  // ---- back to top ----
  const backToTop = document.getElementById('backToTop');
  if (backToTop) {
    window.addEventListener('scroll', function(){
      backToTop.classList.toggle('show', window.scrollY > 400);
    }, { passive: true });
    backToTop.addEventListener('click', function(){
      window.scrollTo({ top: 0, behavior: scrollBehavior });
      backToTop.blur();
      document.querySelector('h1').setAttribute('tabindex', '-1');
      document.querySelector('h1').focus();
    });
  }
</script>
</body>
</html>`

	fs.writeFileSync("tracker-report.html", html)
}

// Small status pills shown alongside a row's mark — "Escalated to core team"
// (the dev team's been asked to weigh in, but it may still come back to the
// code author, so it's flagged here rather than silently moved) and "Stale"
// (30+ days quiet, so folks know it's been sitting). Shared by both sections.
function rowTags(pr) {
	// No leading spaces — the .marks wrapper lays these out with flex gap, so
	// they get even spacing whether inline or wrapped onto their own lines.
	let html = ""
	if (isHandbackLive(pr))
		html += `<span class="tag back">↩ Core Team passed this back to you</span>`
	else if (pr.category === "waiting-escalation-response")
		html += `<span class="tag esc">Needs your review — escalated to Core Team</span>`
	if (pr.staleFlag) html += `<span class="tag stale">Stale</span>`
	return html
}

function renderAuthorGroup(group) {
	const anchor = group.author.toLowerCase()
	const rows = group.items
		.map(({ pr, mark }) => {
			const key = cacheKey(pr.sourceRepo, pr.number)
			// The generic "Need review" mark is redundant once the escalation tag
			// (rowTags, below) already says "Needs your review — escalated to
			// Core Team" — that's a stronger, more specific version of the same
			// ask, so showing both just repeats it. A "respond" mark stays: it
			// points at a specific outstanding comment, which the escalation tag
			// doesn't cover.
			const suppressReviewMark =
				mark.kind === "review" && pr.category === "waiting-escalation-response"
			const markHtml = suppressReviewMark
				? ""
				: mark.kind === "review"
					? `<span class="mark review">${mark.reReview ? "Need re-review" : "Need review"}</span>`
					: `<span class="mark respond">Response to comment from ${escapeHtml(mark.who)}</span>`
			const rowLabel = `${pr.repoShort} #${pr.number}: ${pr.title}`
			const status = escapeHtml(statusSignature(pr))
			return `
        <tr data-key="${escapeHtml(key)}" data-status="${status}">
          <td class="chk"><input type="checkbox" aria-label="Mark ${escapeHtml(rowLabel)} as done"></td>
          <td data-label="Docs PR"><a href="${pr.url}" target="_blank" rel="noopener noreferrer">${escapeHtml(pr.repoShort)} #${pr.number}</a> ${escapeHtml(pr.title)}</td>
          <td data-label="Code PR">${codePRLink(pr)}</td>
          <td data-label="Mark"><span class="marks">${markHtml}${rowTags(pr)}</span></td>
        </tr>`
		})
		.join("")
	return `
  <section class="author-group" id="author-${escapeHtml(anchor)}">
    <div class="author-head">
      <h3><a href="https://github.com/${escapeHtml(group.author)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(group.author)}</a></h3>
      <span class="author-progress">0/${group.items.length} checked</span>
    </div>
    <table>
      <thead><tr><th scope="col"><span class="sr-only">Done</span></th><th scope="col">Docs PR</th><th scope="col">Code PR</th><th scope="col">Mark</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </section>`
}

// Section 2's flat escalation table — no per-person grouping, no checklist
// (it's a shared dev-team queue, not a personal to-do), each row naming who
// the PR was escalated to and how long ago.
function renderEscalationSection(escalations) {
	const rows = escalations
		.map((pr) => {
			const targets = pr.escalationRequest.targets.join(" & ")
			// Own key namespace ("esc:") so ticking a PR off here is independent
			// of the same PR's checkbox in a code author's own reminder list —
			// two different lists, two different jobs.
			const key = `esc:${cacheKey(pr.sourceRepo, pr.number)}`
			const rowLabel = `${pr.repoShort} #${pr.number}: ${pr.title}`
			const status = escapeHtml(statusSignature(pr))
			return `
        <tr data-key="${escapeHtml(key)}" data-status="${status}">
          <td class="chk"><input type="checkbox" aria-label="Mark ${escapeHtml(rowLabel)} as done"></td>
          <td data-label="Docs PR"><a href="${pr.url}" target="_blank" rel="noopener noreferrer">${escapeHtml(pr.repoShort)} #${pr.number}</a> ${escapeHtml(pr.title)}${pr.staleFlag ? ` <span class="tag stale">Stale</span>` : ""}</td>
          <td data-label="Code PR">${codePRLink(pr)}</td>
          <td data-label="Escalated to"><span class="tag esc">${escapeHtml(targets)}</span> <span class="ago">escalated ${escapeHtml(daysAgoText(pr.escalationRequest.date))}</span></td>
        </tr>`
		})
		.join("")
	// The core team only exists here as a fallback for author silence — so the
	// instant the author replies, the PR leaves this list on its own (see the
	// category logic in main()). But the list refreshes on a schedule, not
	// live, so an author reply in the last hour may not have landed here yet;
	// this reminds the dev team to glance at the PR before diving in.
	return `
    <div class="coord-note">🕒 As of the last update, these authors hadn't replied. If one has since, the PR will be removed from here on the next refresh - <b>open the PR before you review</b>, just in case.</div>
    <table>
      <thead><tr><th scope="col"><span class="sr-only">Done</span></th><th scope="col">Docs PR</th><th scope="col">Code PR</th><th scope="col">Escalated to</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`
}

// Styles shared by the reminders page and the privacy project reviews page.
const SUBPAGE_CSS = `  :root{
    --page:#f9f9f7;
    --surface:#fcfcfb;
    --ink:#0b0b0b;
    --ink-2:#52514e;
    /* Darkened from #898781/#2a78d6 for 4.5:1 body-text contrast (WCAG AA)
       against --page/--surface — see the same note in the dashboard. */
    --ink-3:#6e6c67;
    --line:#e1e0d9;
    --ring:rgba(11,11,11,.10);
    --accent:#266cc1;
    --shadow:0 1px 2px rgba(11,11,11,.05);
    --manual:#c2255c;
  }
  @media (prefers-color-scheme: dark){
    :root{
      --page:#0d0d0d; --surface:#1a1a19; --ink:#ffffff; --ink-2:#c3c2b7;
      --ink-3:#898781; --line:#2c2c2a; --ring:rgba(255,255,255,.10);
      --accent:#3987e5; --shadow:none; --manual:#e57e9f;
    }
  }
  :root[data-theme="dark"]{
    --page:#0d0d0d; --surface:#1a1a19; --ink:#ffffff; --ink-2:#c3c2b7;
    --ink-3:#898781; --line:#2c2c2a; --ring:rgba(255,255,255,.10);
    --accent:#3987e5; --shadow:none; --manual:#e57e9f;
  }
  :root[data-theme="light"]{
    --page:#f9f9f7; --surface:#fcfcfb; --ink:#0b0b0b; --ink-2:#52514e;
    --ink-3:#6e6c67; --line:#e1e0d9; --ring:rgba(11,11,11,.10);
    --accent:#266cc1; --shadow:0 1px 2px rgba(11,11,11,.05); --manual:#c2255c;
  }

  *{margin:0;padding:0;box-sizing:border-box}
  html{overflow-x:clip}
  body{overflow-x:clip;
    font-family:system-ui,-apple-system,"Segoe UI",sans-serif;
    background:var(--page); color:var(--ink);
    font-size:14px; line-height:1.45;
    padding:24px 16px 48px;
  }
  .wrap{max-width:1000px;margin:0 auto}
  a{color:var(--accent);text-decoration:none}
  a:hover{text-decoration:underline}
  b{font-weight:600}

  .top{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:8px}
  h1{font-size:19px;font-weight:650;letter-spacing:-.01em}
  .updated{color:var(--ink-3);font-size:12px;margin-right:auto}
  .gap-note{display:block;width:100%;margin:10px 0 16px;font-size:12.5px;color:var(--ink-3)}
  .gap-note b{color:var(--ink)}
  .gap-note.weekend{
    color:var(--ink-2);
    background:color-mix(in srgb, var(--accent) 8%, var(--surface));
    border:1px solid color-mix(in srgb, var(--accent) 22%, var(--ring));
    border-radius:9px;padding:8px 12px;
  }
  .theme-btn{
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;font-family:inherit;
  }
  .nav-link{
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:4px 10px;font-size:12px;text-decoration:none;
  }
  .nav-link:hover{text-decoration:none;border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}
  .icon-btn{
    display:inline-flex;align-items:center;justify-content:center;align-self:center;
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:5px;text-decoration:none;line-height:0;
  }
  .icon-btn:hover{
    text-decoration:none;color:var(--ink);
    border-color:color-mix(in srgb, var(--accent) 40%, var(--ring));
  }
  .icon-btn svg{display:block}

  .intro{
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    padding:14px 16px;margin:16px 0 24px;font-size:13px;color:var(--ink-2);box-shadow:var(--shadow);
  }
  .intro b{color:var(--ink)}
  .intro p{margin:0 0 8px}
  .intro p:last-child,.intro ul:last-child,.intro ol:last-child{margin-bottom:0}
  .intro .intro-lead{font-weight:600;color:var(--ink);margin:12px 0 4px}
  .intro .intro-lead:first-child{margin-top:0}
  .intro ul,.intro ol{margin:0 0 8px 20px}
  .intro li{margin:3px 0}
  .intro-sections li{margin:5px 0}
  .intro-sections a{text-decoration:underline}
  .intro-sections a:hover b{color:var(--accent)}

  .toc{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:24px}
  .toc a{
    display:inline-flex;align-items:center;gap:5px;
    border:1px solid var(--ring);background:var(--surface);border-radius:999px;
    padding:3px 10px 3px 12px;font-size:12px;color:var(--ink-2);text-decoration:none;
  }
  .toc a:hover{border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}
  .toc .tc{
    background:color-mix(in srgb, var(--ink) 8%, var(--surface));border-radius:999px;
    padding:0 6px;font-weight:600;color:var(--ink-2);
  }

  .author-group{margin-bottom:28px}
  .author-head{display:flex;align-items:baseline;gap:8px;margin-bottom:8px}
  .author-head h3{font-size:16px;font-weight:650}
  .author-progress{font-size:12px;color:var(--ink-3)}

  table{
    width:100%;border-collapse:collapse;background:var(--surface);
    border:1px solid var(--ring);border-radius:10px;overflow:hidden;box-shadow:var(--shadow);
  }
  th,td{padding:8px 12px;text-align:left;font-size:13px;border-top:1px solid var(--line)}
  th{
    background:color-mix(in srgb, var(--ink) 3%, var(--surface));font-size:11px;
    text-transform:uppercase;letter-spacing:.03em;color:var(--ink-2);font-weight:600;border-top:none;
  }
  tbody tr:first-child td{border-top:none}
  td.chk{width:36px;text-align:center}
  tr.checked td{color:var(--ink-3);text-decoration:line-through}
  tr.checked td.chk{text-decoration:none}
  input[type=checkbox]{width:16px;height:16px;cursor:pointer}
  input[type=checkbox]:focus-visible{outline:2px solid var(--accent);outline-offset:2px}

  a[target="_blank"]::after{content:"";content:"" / " (opens in a new tab)"}
  .sr-only{
    position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;
    clip:rect(0,0,0,0);white-space:nowrap;border:0;
  }
  .skip-link{
    position:absolute;top:-40px;left:8px;z-index:100;
    background:var(--surface);color:var(--ink);border:1px solid var(--ring);
    border-radius:6px;padding:8px 14px;font-size:13px;text-decoration:none;
    transition:top .15s;
  }
  .skip-link:focus{top:8px}

  .marks{
    display:inline-flex;flex-wrap:wrap;gap:5px;align-items:center;vertical-align:middle;
  }
  .mark{
    display:inline-flex;align-items:center;vertical-align:middle;
    padding:2px 8px;border:1px solid transparent;border-radius:6px;
    font-size:11.5px;line-height:1.5;font-weight:600;white-space:nowrap;
  }
  .mark.review{
    background:color-mix(in srgb, var(--accent) 11%, var(--surface));
    color:color-mix(in srgb, var(--accent) 78%, var(--ink));
  }
  .mark.respond{
    background:color-mix(in srgb, var(--manual) 10%, var(--surface));
    color:color-mix(in srgb, var(--manual) 72%, var(--ink));
  }
  .copy{margin-top:4px;font-size:12px;color:var(--ink-3)}
  .none{color:var(--ink-3)}

  .section-head{margin:34px 0 14px}
  .section-head h2{font-size:15px;font-weight:650;letter-spacing:-.01em}
  .section-head p{font-size:12.5px;color:var(--ink-3);margin-top:3px;max-width:64ch}

  .coord-note{
    font-size:12.5px;line-height:1.45;color:var(--ink-2);margin-bottom:12px;
    padding:9px 12px;border-radius:9px;
    background:color-mix(in srgb, var(--accent) 7%, var(--surface));
    border:1px solid color-mix(in srgb, var(--accent) 20%, var(--ring));
  }
  .coord-note b{color:var(--ink)}

  .tag{
    display:inline-flex;align-items:center;vertical-align:middle;
    padding:2px 8px;border:1px solid transparent;border-radius:6px;
    font-size:11.5px;line-height:1.5;font-weight:600;white-space:nowrap;
  }
  .tag.esc{
    background:color-mix(in srgb, var(--accent) 13%, var(--surface));
    color:color-mix(in srgb, var(--accent) 80%, var(--ink));
  }
  .tag.stale{
    background:color-mix(in srgb, #fab219 10%, var(--surface));
    color:color-mix(in srgb, #fab219 55%, var(--ink));
    border-color:color-mix(in srgb, #fab219 35%, transparent);
    border-style:dashed;
  }
  .tag.back{
    background:color-mix(in srgb, var(--ink) 9%, var(--surface));
    color:var(--ink-2);border-color:var(--ring);
  }
  .tag.merged{
    background:color-mix(in srgb, #8250df 12%, var(--surface));
    color:color-mix(in srgb, #8250df 70%, var(--ink));
  }
  .tag.open{
    background:transparent;color:var(--ink-3);
    border-color:var(--ring);border-style:dashed;
  }
  .ago{font-size:11px;color:var(--ink-3);white-space:nowrap}

  .empty{
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    padding:40px 24px;text-align:center;box-shadow:var(--shadow);color:var(--ink-2);
  }

  .back-to-top{
    position:fixed;bottom:22px;right:22px;z-index:20;
    width:42px;height:42px;border-radius:50%;
    background:var(--surface);border:1px solid var(--ring);box-shadow:var(--shadow);
    color:var(--ink-2);font-size:16px;cursor:pointer;
    display:flex;align-items:center;justify-content:center;
    opacity:0;visibility:hidden;transform:translateY(8px);
    transition:opacity .15s,transform .15s,visibility .15s,border-color .15s;
  }
  .back-to-top.show{opacity:1;visibility:visible;transform:translateY(0)}
  .back-to-top:hover{border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}

  footer{margin-top:32px;font-size:12px;color:var(--ink-3);text-align:center;line-height:1.7}
  footer a{color:var(--ink-2);font-weight:600}
  footer a:hover{color:var(--accent)}

  @media (max-width:640px){
    table{display:block;border:none;border-radius:0;box-shadow:none;background:none}
    thead{display:none}
    tbody{display:block}
    tr{
      display:block;position:relative;
      background:var(--surface);border:1px solid var(--ring);border-radius:10px;
      box-shadow:var(--shadow);padding:10px 44px 10px 12px;margin-bottom:10px;
    }
    td{display:block;border-top:none;padding:3px 0;width:auto}
    td.chk{position:absolute;top:10px;right:10px;padding:0}
    td[data-label]::before{
      content:attr(data-label);display:block;font-size:11px;
      text-transform:uppercase;letter-spacing:.03em;color:var(--ink-3);
      font-weight:600;margin-bottom:2px;
    }
  }

  @media (prefers-reduced-motion: reduce){
    *{animation-duration:.01ms !important;animation-iteration-count:1 !important;
      transition-duration:.01ms !important;scroll-behavior:auto !important}
  }
`

// A separate, self-contained page (mirrors generateHTML's structure but not
// its markup) meant to be shared directly with code PR authors — a plain
// per-person checklist of docs PRs waiting on them, with no internal
// severity/escalation framing.
function generateReminderHTML({ groups, escalations }, { now }) {
	const totalItems = groups.reduce((sum, g) => sum + g.items.length, 0)
	const tocHtml =
		groups.length > 1
			? `
  <div class="toc">${groups
		.map(
			(g) =>
				`<a href="#author-${escapeHtml(g.author.toLowerCase())}">@${escapeHtml(g.author)} <span class="tc">${g.items.length}</span></a>`,
		)
		.join("")}</div>`
			: ""
	const authorSection =
		groups.length === 0
			? `<div class="empty">Nothing to remind any code author about right now - every merged code PR's docs are either reviewed or actively being discussed. 🎉</div>`
			: `${tocHtml}\n${groups.map(renderAuthorGroup).join("")}`
	const escalationSection =
		escalations.length === 0
			? `<div class="empty">No docs PRs are currently escalated to the Core Team.</div>`
			: renderEscalationSection(escalations)
	const bodyHtml = `
  <div class="section-head" id="section-authors">
    <h2>Code PR author reminders</h2>
    <p>Docs PRs waiting on a code PR author's review or reply, grouped by name.</p>
  </div>
  ${authorSection}
  <div class="section-head" id="section-escalated">
    <h2>Escalated to the Core Team</h2>
    <p>Formally escalated for a Core Team opinion and review.</p>
  </div>
  ${escalationSection}`

	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Docs PR review reminders</title>
<script>
  (function(){
    try {
      var saved = localStorage.getItem('docsPrTrackerTheme');
      if (saved === 'dark' || saved === 'light') {
        document.documentElement.setAttribute('data-theme', saved);
      }
    } catch (e) {}
  })();
</script>
<style>
${SUBPAGE_CSS}</style>
</head>
<body>
<a class="skip-link" href="#main-content">Skip to content</a>
<div class="wrap">

  <header class="top">
    <h1>Docs PR review reminders</h1>
    <span class="updated" data-updated-iso="${now.toISOString()}">Updated ${formatUpdated(now)}</span>
${pageNavHtml("reminders")}
  ${nextUpdateNoticeHtml(now)}
  </header>

  <main id="main-content">
  <div class="intro">
    <p class="intro-lead">You can find two sections on this page:</p>
    <ol class="intro-sections">
      <li><a href="#section-authors"><b>Code PR author reminders</b></a>: docs PRs waiting on a code PR author's review or reply, grouped by name.</li>
      <li><a href="#section-escalated"><b>Escalated to the Core Team</b></a>: a shared queue of PRs formally sent to the Core Team for an opinion and review.</li>
    </ol>
    <p class="intro-lead">Using this list:</p>
    <ul>
      <li>Use the links above to jump straight to a section - <b>Core Team</b>, section 2 is your queue.</li>
      <li>Under <b>Code PR author reminders</b>, click your name to jump to your own items.</li>
      <li>Check a box to track your progress - it saves to <b>your own browser</b> only. The list updates when the tracker runs on schedule.</li>
    </ul>
    <p class="intro-lead">To review a PR:</p>
    <ol>
      <li>Open the PR's <b>Files changed</b> tab, then use <b>Review changes → Submit review</b> to approve it or request changes.</li>
      <li>To comment on specific code, hover over the line and click the blue <b>+</b> that appears; for several lines, click and drag across them. Type your note, click <b>Start a review</b>, and repeat for other lines - then <b>Submit review</b> when you're done.</li>
    </ol>
  </div>
${bodyHtml}
  </main>
  <footer>
    <div>Generated on <span data-updated-iso="${now.toISOString()}">${formatUpdated(now)}</span> · ${totalItems} author reminder${totalItems === 1 ? "" : "s"} · ${escalations.length} escalated</div>
    <div>Made with 🫶 by <a href="https://github.com/adiati98" target="_blank" rel="noopener noreferrer">Ayu Adiati</a> ✨</div>
  </footer>
</div>

<button class="back-to-top" id="backToTop" type="button" aria-label="Back to top" title="Back to top">↑</button>

<script>
  // "Updated" timestamps are baked in at build time in the CI runner's
  // timezone (UTC); re-render them here so visitors see their own
  // machine's local time instead.
  document.querySelectorAll('[data-updated-iso]').forEach(function(el){
    el.textContent = new Date(el.getAttribute('data-updated-iso')).toLocaleString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    });
  });

  function toggleTheme(){
    const r = document.documentElement;
    const cur = r.getAttribute('data-theme') ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    r.setAttribute('data-theme', next);
    try { localStorage.setItem('docsPrTrackerTheme', next); } catch (e) {}
  }

  // ---- checklist (saved to this browser only, via localStorage) ----
  (function(){
    var STORE_KEY = 'docsReminderChecklist';
    var state = {};
    try { state = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); } catch (e) { state = {}; }

    function updateProgress(group){
      if (!group) return;
      var total = group.querySelectorAll('tr[data-key]').length;
      var done = group.querySelectorAll('tr[data-key].checked').length;
      var badge = group.querySelector('.author-progress');
      if (badge) badge.textContent = done + '/' + total + ' checked';
    }

    var validKeys = {};
    var changed = false;
    document.querySelectorAll('tr[data-key]').forEach(function(row){
      var key = row.getAttribute('data-key');
      validKeys[key] = true;
      var cb = row.querySelector('input[type=checkbox]');
      // Checked state carries a fingerprint of the row's status at the time
      // it was checked (data-status) - if that's changed since (they replied,
      // got approved, etc.), the old check no longer applies to today's
      // situation, so it resets instead of staying struck through.
      var status = row.getAttribute('data-status') || '1';
      if (state[key] && state[key] === status) { cb.checked = true; row.classList.add('checked'); }
      else if (state[key]) { delete state[key]; changed = true; }
      cb.addEventListener('change', function(){
        if (cb.checked) state[key] = status; else delete state[key];
        localStorage.setItem(STORE_KEY, JSON.stringify(state));
        row.classList.toggle('checked', cb.checked);
        updateProgress(row.closest('.author-group'));
      });
    });
    // Drop saved keys for items no longer listed (already resolved) so
    // localStorage doesn't grow forever with stale entries.
    Object.keys(state).forEach(function(k){
      if (!validKeys[k]) { delete state[k]; changed = true; }
    });
    if (changed) localStorage.setItem(STORE_KEY, JSON.stringify(state));

    document.querySelectorAll('.author-group').forEach(updateProgress);
  })();

  // ---- back to top ----
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const backToTop = document.getElementById('backToTop');
  if (backToTop) {
    window.addEventListener('scroll', function(){
      backToTop.classList.toggle('show', window.scrollY > 400);
    }, { passive: true });
    backToTop.addEventListener('click', function(){
      window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
      document.querySelector('h1').setAttribute('tabindex', '-1');
      document.querySelector('h1').focus();
    });
  }
</script>
</body>
</html>`

	fs.writeFileSync("tracker-reminders.html", html)
}

// Temporary Mautic privacy project page (see PRIVACY_PROJECT_LOGINS and
// resolvePrivacyProject). Shared with the contributors themselves, so it
// speaks to them and has no label task. Grouped by
// code PR author, then "Waiting for review" / "Updated or waiting for a reply
// after approval" / "Approved, waiting to merge",
// then docs repo. When the project ends, delete this function, its call in
// main(), resolvePrivacyProject, its PAGE_NAV entry, the
// report's count line, and the page's lines in the workflow.
function generatePrivacyHTML(prData, { now }) {
	// One row per project docs PR, plus one row per copy of it (another
	// branch, or a backport) where someone is waiting. A copy row shares the
	// project PR's approval state, so it lands in the same status group.
	const byPerson = new Map()
	for (const login of PRIVACY_PROJECT_LOGINS) byPerson.set(login.toLowerCase(), { login, prs: [] })
	for (const pr of prData.filter((p) => p.privacyProject)) {
		const pp = pr.privacyProject
		const key = pp.login.toLowerCase()
		if (!byPerson.has(key)) byPerson.set(key, { login: pp.login, prs: [] })
		byPerson.get(key).prs.push(
			{ pr, pp, waitingOn: pp.waitingOn, copyOf: null },
			...pp.copyWaits.map((c) => ({ pr: c.pr, pp, waitingOn: c.waitingOn, copyOf: pr })),
		)
	}
	const people = [...byPerson.values()].sort((a, b) =>
		a.login.toLowerCase().localeCompare(b.login.toLowerCase()),
	)
	const rowCount = people.reduce((n, p) => n + p.prs.length, 0)

	// A copy row skips the "Approved by" tags: the approval is on the
	// project PR, and its "Copy of" note says which one.
	const statusTags = (row) => {
		const { pp } = row
		if (!pp.approved) return `<span class="mark review">Needs review</span>`
		if (row.copyOf) return waitingMarks(row)
		let html = pp.approverLogins
			.map((l) => `<span class="tag approved">Approved by ${escapeHtml(l)}</span>`)
			.join("")
		if (pp.approvedByLabel && pp.approverLogins.length === 0) {
			html += `<span class="tag approved">Approved (${escapeHtml(CONTENT_APPROVED_LABEL)} label)</span>`
		}
		html += waitingMarks(row)
		return html
	}

	// "👀 X is waiting on you": after the approval, someone asked for a
	// re-review, tagged the approver, or replied in their review thread, on
	// this row's PR. The page is read by the code PR's author, so an approver
	// who is that author is "you"; a different approver is named.
	const waitingMarks = ({ pp, waitingOn }) =>
		waitingOn
			.map(({ approver, actors }) => {
				const names = actors.map(escapeHtml)
				const who =
					names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]
				const verb = names.length > 1 ? "are" : "is"
				const target = approver.toLowerCase() === pp.login.toLowerCase() ? "you" : `@${escapeHtml(approver)}`
				return `<span class="mark respond"><span>👀 ${who} ${verb} waiting on ${target}</span></span>`
			})
			.join("")

	// Where the docs PR stands next to its code PR. Merged comes first because
	// that is the PR a reviewer can look at now. An open code PR gets a quiet
	// dashed pill: it only means "wait", so it must not look like good news
	// (green) or a warning (yellow).
	const codeStateTags = (pr) => {
		const tags = []
		if (pr.appPRNumber && pr.codeMerged) tags.push(`<span class="tag merged">Code PR merged</span>`)
		if (pr.isDraft) tags.push(`<span class="tag back">Draft</span>`)
		if (pr.appPRNumber && !pr.codeMerged && !pr.codeClosed) tags.push(`<span class="tag open">Code PR open</span>`)
		return tags.join("")
	}

	const renderRow = (row) => {
		const { pr, pp, copyOf } = row
		const key = `privacy:${cacheKey(pr.sourceRepo, pr.number)}`
		// A tick resets when the row's state moves on (approved, updated).
		const status = `${pp.approved ? 1 : 0}|${pp.updatedAfterApproval ? 1 : 0}|${row.waitingOn.length}`
		const rowLabel = `${pr.repoShort} #${pr.number}: ${pr.title}`
		const branch = copyOf?.baseBranch ? ` (${escapeHtml(copyOf.baseBranch)})` : ""
		const copyNote = copyOf
			? `<div class="copy">Copy of <a href="${copyOf.url}" target="_blank" rel="noopener noreferrer">#${copyOf.number}</a>${branch}</div>`
			: ""
		return `
        <tr data-key="${escapeHtml(key)}" data-status="${status}">
          <td class="chk"><input type="checkbox" aria-label="Mark ${escapeHtml(rowLabel)} as done"></td>
          <td data-label="Docs PR"><a href="${pr.url}" target="_blank" rel="noopener noreferrer">${escapeHtml(pr.repoShort)} #${pr.number}</a> ${escapeHtml(pr.title)}${copyNote}</td>
          <td data-label="Code PR">${codePRLink(pr)}</td>
          <td data-label="Status"><span class="marks">${codeStateTags(pr)}</span></td>
          <td data-label="Review"><span class="marks">${statusTags(row)}</span></td>
        </tr>`
	}

	const renderRepoTables = (rows) => {
		const repos = [...new Set(rows.map((r) => r.pr.repoShort))].sort()
		return repos
			.map((repo) => {
				// Someone is waiting on an approver: list those first.
				const repoRows = rows
					.filter((r) => r.pr.repoShort === repo)
					.sort(
						(a, b) =>
							Number(b.waitingOn.length > 0) - Number(a.waitingOn.length > 0) ||
							Number(Boolean(b.pr.codeMerged)) - Number(Boolean(a.pr.codeMerged)) ||
							a.pr.number - b.pr.number,
					)
				return `
      <h5 class="repo-head">${escapeHtml(repo)} <span class="repo-count">${repoRows.length}</span></h5>
      <table>
        <thead><tr><th scope="col"><span class="sr-only">Done</span></th><th scope="col">Docs PR</th><th scope="col">Code PR</th><th scope="col">Status</th><th scope="col">Review</th></tr></thead>
        <tbody>${repoRows.map(renderRow).join("")}</tbody>
      </table>`
			})
			.join("")
	}

	const renderStatusGroup = (title, prs, emptyText) => `
    <div class="status-group">
      <h4 class="status-head">${title} <span class="repo-count">${prs.length}</span></h4>${
				prs.length === 0 ? `\n      <p class="group-empty">${emptyText}</p>` : renderRepoTables(prs)
			}
    </div>`

	const renderPerson = ({ login, prs }) => {
		const anchor = `person-${escapeHtml(login.toLowerCase())}`
		const nameLink = `<a href="https://github.com/${escapeHtml(login)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(login)}</a>`
		if (prs.length === 0) {
			return `
  <section class="author-group" id="${anchor}">
    <div class="author-head"><h3>${nameLink}</h3></div>
    <div class="empty">No open docs PRs for your code PRs right now.</div>
  </section>`
		}
		const waiting = prs.filter((r) => !r.pp.approved)
		// A row needs the approver again when the PR got new commits, or when
		// someone is waiting for their reply, even with no new commit.
		const needsLook = (r) => r.pp.updatedAfterApproval || r.waitingOn.length > 0
		const followUp = prs.filter((r) => r.pp.approved && needsLook(r))
		const approved = prs.filter((r) => r.pp.approved && !needsLook(r))
		return `
  <section class="author-group" id="${anchor}">
    <div class="author-head">
      <h3>${nameLink}</h3>
      <span class="author-progress">0/${prs.length} checked</span>
    </div>
    <p class="person-lede">Docs PRs for code PRs written by <b>@${escapeHtml(login)}</b>. The "Approved by" tag shows who reviewed each one.</p>${renderStatusGroup(
			"Waiting for review",
			waiting,
			"Nothing waiting for review. 🎉",
		)}${renderStatusGroup(
			"Updated or waiting for a reply after approval",
			followUp,
			"No approved docs PR has changed or is waiting for a reply.",
		)}${renderStatusGroup("Approved, waiting to merge", approved, "Nothing waiting to merge.")}
  </section>`
	}

	const toc = `
  <div class="toc">${people
		.map(
			(p) =>
				`<a href="#person-${escapeHtml(p.login.toLowerCase())}">@${escapeHtml(p.login)} <span class="tc">${p.prs.length}</span></a>`,
		)
		.join("")}</div>`

	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mautic privacy project docs reviews</title>
<script>
  (function(){
    try {
      var saved = localStorage.getItem('docsPrTrackerTheme');
      if (saved === 'dark' || saved === 'light') {
        document.documentElement.setAttribute('data-theme', saved);
      }
    } catch (e) {}
  })();
</script>
<style>
${SUBPAGE_CSS}
  .person-lede{font-size:13px;color:var(--ink-2);margin:-2px 0 4px}
  .person-lede b{color:var(--ink)}
  .status-group{margin-top:16px}
  .status-head{font-size:14px;font-weight:650;display:flex;gap:8px;align-items:baseline;margin-bottom:2px}
  .repo-head{font-size:12.5px;font-weight:600;color:var(--ink-2);margin:10px 0 6px;display:flex;gap:8px;align-items:baseline}
  .repo-count{font-size:12px;font-weight:400;color:var(--ink-3)}
  .group-empty{font-size:12.5px;color:var(--ink-3);margin:6px 0 0}
  .author-group table{margin-bottom:6px}
  .intro .intro-lead{font-size:14.5px}
  .intro code{
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;
    background:color-mix(in srgb, var(--ink) 7%, var(--surface));border-radius:4px;padding:1px 5px;
  }
  .tag.approved{
    background:color-mix(in srgb, #2f9e44 12%, var(--surface));
    color:color-mix(in srgb, #2f9e44 70%, var(--ink));
  }
</style>
</head>
<body>
<a class="skip-link" href="#main-content">Skip to content</a>
<div class="wrap">

  <header class="top">
    <h1>Mautic privacy project docs reviews</h1>
    <span class="updated" data-updated-iso="${now.toISOString()}">Updated ${formatUpdated(now)}</span>
${pageNavHtml("privacy")}
  ${nextUpdateNoticeHtml(now)}
  </header>

  <main id="main-content">
  <div class="intro">
    <p>These are the documentation PRs for your code PRs in the Mautic privacy project. Please review them on GitHub.</p>
    <p class="intro-lead">How this page works:</p>
    <ul>
      <li>Click your name below to jump to the docs PRs for your own code PRs. A docs PR the other person reviewed still shows under the code PR's author, with their name on the "Approved by" tag.</li>
      <li>Each docs PR is in one of these sections:
        <ul>
          <li><b>Waiting for review</b>: this docs PR has not been approved yet.</li>
          <li><b>Updated or waiting for a reply after approval</b>: after the approval, the docs PR got new commits, or someone is waiting for your reply. Please look at it again. If there is a question, please reply. If the docs changed, please read the new changes, then approve again.</li>
          <li><b>Approved, waiting to merge</b>: one of you approved it, or the Education Team added the <code>${escapeHtml(CONTENT_APPROVED_LABEL)}</code> label to keep the record in case the approval gets dismissed. It stays here until it's merged.</li>
        </ul>
      </li>
      <li>The <b>Status</b> column shows where the code PR is. <b>Code PR merged</b> means the code is in, so the docs are ready to review. These rows are listed first. <b>Draft</b> means the docs PR is still a draft, so the docs can still change. <b>Code PR open</b> means the code PR is not merged yet. Some older docs PRs are not drafts but still show this. Please review those after the code PR merges.</li>
      <li><b>👀 X is waiting on you</b> means someone asked for a re-review, tagged you, or replied in a review thread you wrote in, after your approval. Please reply, or approve again. The mark goes away once you do. If the comment is on another copy of the docs PR (a backport or another branch), that copy gets its own row, marked "Copy of #…".</li>
      <li>Check a box to track your own progress. It saves only in <b>your own browser</b>.</li>
      <li>The page updates on a schedule, not right away.</li>
    </ul>
    <p class="intro-lead">Please approve with a formal GitHub review:</p>
    <p>Use <b>Review changes → Approve → Submit review</b> on the PR. An approval written only in a comment does not count, and this page will not see it.</p>
  </div>
${toc}
${people.map(renderPerson).join("")}
  </main>
  <footer>
    <div>Generated on <span data-updated-iso="${now.toISOString()}">${formatUpdated(now)}</span> · ${rowCount} docs PR${rowCount === 1 ? "" : "s"}</div>
    <div>Made with 🫶 by <a href="https://github.com/adiati98" target="_blank" rel="noopener noreferrer">Ayu Adiati</a> ✨</div>
  </footer>
</div>

<button class="back-to-top" id="backToTop" type="button" aria-label="Back to top" title="Back to top">↑</button>

<script>
  document.querySelectorAll('[data-updated-iso]').forEach(function(el){
    el.textContent = new Date(el.getAttribute('data-updated-iso')).toLocaleString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    });
  });

  function toggleTheme(){
    const r = document.documentElement;
    const cur = r.getAttribute('data-theme') ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    r.setAttribute('data-theme', next);
    try { localStorage.setItem('docsPrTrackerTheme', next); } catch (e) {}
  }

  // ---- checklist (saved to this browser only, via localStorage) ----
  (function(){
    var STORE_KEY = 'docsPrivacyChecklist';
    var state = {};
    try { state = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); } catch (e) { state = {}; }
    function save(){ try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) {} }

    function updateProgress(group){
      if (!group) return;
      var total = group.querySelectorAll('tr[data-key]').length;
      var done = group.querySelectorAll('tr[data-key].checked').length;
      var badge = group.querySelector('.author-progress');
      if (badge) badge.textContent = done + '/' + total + ' checked';
    }

    var validKeys = {};
    var changed = false;
    document.querySelectorAll('tr[data-key]').forEach(function(row){
      var key = row.getAttribute('data-key');
      validKeys[key] = true;
      var cb = row.querySelector('input[type=checkbox]');
      var status = row.getAttribute('data-status') || '1';
      if (state[key] && state[key] === status) { cb.checked = true; row.classList.add('checked'); }
      else if (state[key]) { delete state[key]; changed = true; }
      cb.addEventListener('change', function(){
        if (cb.checked) state[key] = status; else delete state[key];
        save();
        row.classList.toggle('checked', cb.checked);
        updateProgress(row.closest('.author-group'));
      });
    });
    // Drop saved keys for PRs no longer listed (merged or closed).
    Object.keys(state).forEach(function(k){
      if (!validKeys[k]) { delete state[k]; changed = true; }
    });
    if (changed) save();

    document.querySelectorAll('.author-group').forEach(updateProgress);
  })();

  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const backToTop = document.getElementById('backToTop');
  if (backToTop) {
    window.addEventListener('scroll', function(){
      backToTop.classList.toggle('show', window.scrollY > 400);
    }, { passive: true });
    backToTop.addEventListener('click', function(){
      window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
      document.querySelector('h1').setAttribute('tabindex', '-1');
      document.querySelector('h1').focus();
    });
  }
</script>
</body>
</html>`

	fs.writeFileSync("tracker-privacy.html", html)
}

// A third, standalone page — no PR data, content doesn't change run to run
// except the "Generated on" timestamp and whatever day-count/label constants
// it's built from. Exists so the in-page legend on the dashboard can stay
// down to a one-line reminder: this is the one place with the full picture
// (colors, tags, badges, scenarios, the escalation timeline) in plain
// language, meant to be kept open in its own tab alongside the dashboard
// rather than expanded and re-collapsed on it.
function generateGuideHTML({ now }) {
	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Guidelines</title>
<script>
  (function(){
    try {
      var saved = localStorage.getItem('docsPrTrackerTheme');
      if (saved === 'dark' || saved === 'light') {
        document.documentElement.setAttribute('data-theme', saved);
      }
    } catch (e) {}
  })();
</script>
<style>
  :root{
    --page:#f9f9f7;
    --surface:#fcfcfb;
    --ink:#0b0b0b;
    --ink-2:#52514e;
    --ink-3:#6e6c67;
    --line:#e1e0d9;
    --ring:rgba(11,11,11,.10);
    --critical:#d03b3b;
    --serious:#ec835a;
    --warning:#fab219;
    --good:#0ca30c;
    --accent:#266cc1;
    --shadow:0 1px 2px rgba(11,11,11,.05);
    --setup:#0e7490;
    --manual:#c2255c;
    --dismiss:#8a5252;
    --gh-open:#1a7f37;
    --gh-draft:#59636e;
  }
  @media (prefers-color-scheme: dark){
    :root{
      --page:#0d0d0d; --surface:#1a1a19; --ink:#ffffff; --ink-2:#c3c2b7;
      --ink-3:#898781; --line:#2c2c2a; --ring:rgba(255,255,255,.10);
      --accent:#3987e5; --shadow:none;
      --setup:#26b6d4; --manual:#e57e9f; --dismiss:#c49090; --gh-open:#3fb950; --gh-draft:#b1bac4;
    }
  }
  :root[data-theme="dark"]{
    --page:#0d0d0d; --surface:#1a1a19; --ink:#ffffff; --ink-2:#c3c2b7;
    --ink-3:#898781; --line:#2c2c2a; --ring:rgba(255,255,255,.10);
    --accent:#3987e5; --shadow:none;
    --setup:#26b6d4; --manual:#e57e9f; --dismiss:#c49090; --gh-open:#3fb950; --gh-draft:#b1bac4;
  }
  :root[data-theme="light"]{
    --page:#f9f9f7; --surface:#fcfcfb; --ink:#0b0b0b; --ink-2:#52514e;
    --ink-3:#6e6c67; --line:#e1e0d9; --ring:rgba(11,11,11,.10);
    --accent:#266cc1; --shadow:0 1px 2px rgba(11,11,11,.05);
    --setup:#0e7490; --manual:#c2255c; --dismiss:#8a5252; --gh-open:#1a7f37; --gh-draft:#59636e;
  }

  *{margin:0;padding:0;box-sizing:border-box}
  html{overflow-x:clip}
  body{overflow-x:clip;
    font-family:system-ui,-apple-system,"Segoe UI",sans-serif;
    background:var(--page); color:var(--ink);
    font-size:14px; line-height:1.5;
    padding:24px 16px 48px;
  }
  .wrap{max-width:1000px;margin:0 auto}
  a{color:var(--accent);text-decoration:none}
  a:hover{text-decoration:underline}
  b{font-weight:600}
  code{
    font-family:ui-monospace,monospace;font-size:12.5px;
    background:var(--ring);border-radius:4px;padding:.15em .4em;
  }

  .top{display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:8px}
  h1{font-size:19px;font-weight:650;letter-spacing:-.01em}
  .updated{color:var(--ink-3);font-size:12px;margin-right:auto}
  .theme-btn{
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;font-family:inherit;
  }
  .nav-link{
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:4px 10px;font-size:12px;text-decoration:none;
  }
  .nav-link:hover{text-decoration:none;border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}
  .icon-btn{
    display:inline-flex;align-items:center;justify-content:center;align-self:center;
    border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);
    border-radius:6px;padding:5px;line-height:0;text-decoration:none;
  }
  .icon-btn:hover{
    text-decoration:none;color:var(--ink);
    border-color:color-mix(in srgb, var(--accent) 40%, var(--ring));
  }
  .icon-btn svg{display:block}

  .skip-link{
    position:absolute;top:-40px;left:8px;z-index:100;
    background:var(--surface);color:var(--ink);border:1px solid var(--ring);
    border-radius:6px;padding:8px 14px;font-size:13px;text-decoration:none;
    transition:top .15s;
  }
  .skip-link:focus{top:8px}
  .lede{color:var(--ink-2);font-size:14px;margin:14px 0 8px}
  .lede a,.guide-sec p a{text-decoration:underline}

  .jump-nav{
    display:flex;flex-wrap:wrap;gap:6px;margin:18px 0 8px;
    position:sticky;top:0;z-index:5;background:var(--page);
    padding:10px 0;border-bottom:1px solid var(--ring);
  }
  .jump-nav a{
    border:1px solid var(--ring);background:var(--surface);border-radius:999px;
    padding:4px 12px;font-size:12px;color:var(--ink-2);text-decoration:none;
  }
  .jump-nav a:hover{border-color:color-mix(in srgb, var(--accent) 40%, var(--ring));text-decoration:none}

  section.guide-sec{margin:40px 0}
  .guide-sec h2{font-size:17px;font-weight:650;margin-bottom:6px;letter-spacing:-.01em;scroll-margin-top:64px}
  .guide-sec > p.sec-lede{color:var(--ink-2);font-size:13px;margin-bottom:16px}
  .guide-sec p{color:var(--ink-2);font-size:13.5px;margin:8px 0}

  .band-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px;margin:14px 0}
  .band{
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    padding:14px 16px;box-shadow:var(--shadow);border-left:4px solid var(--c, var(--accent));
  }
  .band.today{--c:var(--critical)}
  .band.nudge{--c:var(--serious)}
  .band.forward{--c:var(--serious)}
  .band.waiting{--c:var(--ink-3)}
  .band.monitor{--c:var(--good)}
  .band .band-name{font-weight:650;font-size:13.5px}
  .band .band-desc{font-size:12.5px;color:var(--ink-2);margin-top:4px;line-height:1.5}
  @media (max-width:600px){.band-grid{grid-template-columns:1fr}}

  .swatch-row{display:flex;align-items:center;gap:10px;font-size:13.5px;color:var(--ink-2);margin:8px 0}
  .swatch-bar{display:inline-block;width:5px;height:16px;border-radius:2px;flex:none}
  .swatch-bar.critical{background:var(--critical)}
  .swatch-bar.serious{background:var(--serious)}
  .swatch-bar.act{background:var(--accent)}
  .swatch-bar.triage{background:var(--ink-3)}
  .swatch-bar.finish{background:var(--good)}
  .swatch-bar.pale{background:transparent;border:1px dashed var(--ring)}

  .sample-row{display:flex;align-items:center;gap:12px;margin:10px 0;font-size:13.5px;color:var(--ink-2)}
  .sample-row .pill,.sample-row .chip{flex:none}

  .dot{display:inline-block;width:7px;height:7px;border-radius:50%;flex:none}
  .dot.critical{background:var(--critical)}
  .dot.serious{background:var(--serious)}
  .dot.act{background:var(--accent)}
  .dot.triage{background:var(--ink-3)}
  .dot.stale{background:var(--warning)}

  .pill{
    display:inline-block;font-size:11px;font-weight:600;border-radius:999px;
    padding:1px 7px;
    background:color-mix(in srgb, var(--ink) 7%, transparent);color:var(--ink-2);
  }
  .pill.open{
    background:color-mix(in srgb, var(--gh-open) 13%, var(--surface));
    color:color-mix(in srgb, var(--gh-open) 85%, var(--ink));
  }
  .pill.draft{
    background:color-mix(in srgb, var(--gh-draft) 14%, var(--surface));
    color:var(--gh-draft);
  }

  .chip{
    display:inline-flex;align-items:center;gap:5px;
    font-size:12px;font-weight:600;border-radius:6px;padding:2.5px 9px;
    border:1px solid transparent;white-space:nowrap;
  }
  .chip.nudge1{
    background:color-mix(in srgb, var(--critical) 8%, var(--surface));
    color:color-mix(in srgb, var(--critical) 55%, var(--ink));
    border-color:color-mix(in srgb, var(--critical) 22%, transparent);
  }
  .chip.nudge2{
    background:color-mix(in srgb, var(--critical) 17%, var(--surface));
    color:color-mix(in srgb, var(--critical) 68%, var(--ink));
    border-color:color-mix(in srgb, var(--critical) 42%, transparent);
  }
  .chip.nudge3{
    background:var(--critical);color:#fff;
    border-color:color-mix(in srgb, var(--critical) 70%, var(--ink));
  }
  .chip.setup{
    background:color-mix(in srgb, var(--setup) 11%, var(--surface));
    color:color-mix(in srgb, var(--setup) 75%, var(--ink));
    border-color:color-mix(in srgb, var(--setup) 32%, transparent);
  }
  .chip.act{
    background:color-mix(in srgb, var(--accent) 11%, var(--surface));
    color:color-mix(in srgb, var(--accent) 78%, var(--ink));
    border-color:color-mix(in srgb, var(--accent) 30%, transparent);
  }
  .chip.finish{
    background:color-mix(in srgb, var(--good) 12%, var(--surface));
    color:color-mix(in srgb, var(--good) 62%, var(--ink));
    border-color:color-mix(in srgb, var(--good) 34%, transparent);
  }
  .chip.backport{
    background:color-mix(in srgb, var(--warning) 17%, var(--surface));
    color:color-mix(in srgb, var(--warning) 42%, var(--ink));
    border-color:color-mix(in srgb, var(--warning) 45%, transparent);
  }
  .chip.manual{
    background:color-mix(in srgb, var(--manual) 10%, var(--surface));
    color:color-mix(in srgb, var(--manual) 72%, var(--ink));
    border-color:color-mix(in srgb, var(--manual) 32%, transparent);
  }
  .chip.dismiss{
    background:color-mix(in srgb, var(--dismiss) 13%, var(--surface));
    color:color-mix(in srgb, var(--dismiss) 80%, var(--ink));
    border-color:color-mix(in srgb, var(--dismiss) 40%, transparent);
  }
  .chip.muted{
    background:color-mix(in srgb, var(--ink-3) 12%, var(--surface));
    color:color-mix(in srgb, var(--ink-3) 75%, var(--ink));
    border-color:color-mix(in srgb, var(--ink-3) 30%, transparent);
  }
  .chip.stale{
    background:color-mix(in srgb, var(--warning) 10%, var(--surface));
    color:color-mix(in srgb, var(--warning) 55%, var(--ink));
    border-color:color-mix(in srgb, var(--warning) 35%, transparent);
    border-style:dashed;
  }

  .scenario{
    background:var(--surface);border:1px solid var(--ring);border-radius:10px;
    padding:16px 18px;margin:14px 0;box-shadow:var(--shadow);
  }
  .scenario h3{font-size:14px;font-weight:650;margin-bottom:10px}
  .scenario ol{margin:0 0 0 18px;padding:0}
  .scenario li{margin:10px 0;font-size:13.5px;color:var(--ink-2);line-height:1.55}
  .scenario > p,.scenario > .note{margin:10px 0;font-size:13.5px;color:var(--ink-2);line-height:1.55}
  .scenario .see{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:10px 0}
  .scenario .see .lbl{
    font-size:12px;text-transform:uppercase;letter-spacing:.05em;
    color:var(--ink-2);margin-right:2px;
  }

  .tipwrap{position:relative;display:inline-block}
  .tip{
    position:absolute;left:0;top:calc(100% + 6px);z-index:20;width:max-content;max-width:260px;
    padding:6px 9px;border-radius:8px;background:var(--ink);color:var(--page);
    font-size:12px;line-height:1.4;font-weight:400;text-transform:none;letter-spacing:0;
    opacity:0;visibility:hidden;pointer-events:none;
  }
  .tipwrap:hover .tip,.tipwrap:has(:focus-visible) .tip{opacity:1;visibility:visible}
  body:has(.tipwrap:hover) .tipwrap:not(:hover) .tip{opacity:0;visibility:hidden}
  a[target="_blank"]::after{content:"";content:"" / " (opens in a new tab)"}
  abbr.gloss{text-decoration:none;border-bottom:1px dotted var(--ink-3);cursor:help}
  abbr.gloss:focus-visible{outline:2px solid var(--accent);outline-offset:2px}

  .guide-table{width:100%;border-collapse:collapse;margin:14px 0}
  .guide-table th,.guide-table td{
    text-align:left;padding:10px 12px;border-bottom:1px solid var(--ring);
    font-size:13.5px;color:var(--ink-2);vertical-align:top;
  }
  .guide-table th{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--ink-3);font-weight:600}
  .guide-table td:first-child{white-space:nowrap;width:1%}
  @media (max-width:600px){
    .sample-row{flex-wrap:wrap;align-items:flex-start}
    .sample-row > span:not(.pill):not(.chip){flex:1 1 200px;min-width:0}
    .chip{white-space:normal;max-width:100%}
    .guide-table thead{display:none}
    .guide-table tr{display:block;padding:10px 0;border-bottom:1px solid var(--ring)}
    .guide-table td,.guide-table td:first-child{display:block;width:auto;padding:4px 0;border:none;white-space:normal}
  }

  footer{margin-top:48px;font-size:12px;color:var(--ink-3);text-align:center;line-height:1.7}
  footer a{color:var(--ink-2);font-weight:600}
  footer a:hover{color:var(--accent)}

  .back-to-top{
    position:fixed;bottom:22px;right:22px;z-index:20;
    width:42px;height:42px;border-radius:50%;
    background:var(--surface);border:1px solid var(--ring);box-shadow:var(--shadow);
    color:var(--ink-2);font-size:16px;cursor:pointer;
    display:flex;align-items:center;justify-content:center;
    opacity:0;visibility:hidden;transform:translateY(8px);
    transition:opacity .15s,transform .15s,visibility .15s,border-color .15s;
  }
  .back-to-top.show{opacity:1;visibility:visible;transform:translateY(0)}
  .back-to-top:hover{border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}

  @media (prefers-reduced-motion: reduce){
    *{animation-duration:.01ms !important;animation-iteration-count:1 !important;
      transition-duration:.01ms !important;scroll-behavior:auto !important}
  }
</style>
</head>
<body>
<a class="skip-link" href="#main-content">Skip to content</a>
<div class="wrap">

  <header class="top">
    <h1>Guidelines</h1>
    <span class="updated" data-updated-iso="${now.toISOString()}">Updated ${formatUpdated(now)}</span>
${pageNavHtml("guide")}
  </header>

  <main id="main-content">
  <p class="lede">Everything about how the dashboard sorts and labels docs PRs: the five groups, what a row's colors and tags mean, and how a docs PR typically moves from opening to merged.</p>

  <nav class="jump-nav">
    <a href="#groups">The five groups</a>
    <a href="#reading-a-row">Reading a row</a>
    <a href="#colors">Tag colors</a>
    <a href="#priority">Priority filter</a>
    <a href="#scenarios">Docs review workflow</a>
    <a href="#reminders-page">Reminders page</a>
    <a href="#checklist">Your checklist</a>
    <a href="#inbox-page">Inbox page</a>
  </nav>

  <section class="guide-sec" id="groups">
    <h2>The five groups</h2>
    <p class="sec-lede">Every open docs PR sits in exactly one of these five groups. They answer one question: whose turn is it?</p>
    <div class="band-grid">
      <div class="band today">
        <div class="band-name">Do now</div>
        <div class="band-desc">Your own tasks: review a PR, ask the code author to review, check their response, add a label or milestone, do a final review and merge, or close a PR whose code changes got abandoned.</div>
      </div>
      <div class="band nudge">
        <div class="band-name">Nudge due</div>
        <div class="band-desc">Someone was already asked and is still quiet, so it's time to follow up or escalate. A row that also has a task of your own stays in <b>Do now</b>.</div>
      </div>
      <div class="band forward">
        <div class="band-name">Bring it forward</div>
        <div class="band-desc">Not urgent, but worth doing when you have time: a brand-new PR that still needs a label or milestone, a review on hold for its code PR to merge, or anything that's gone quiet for a while.</div>
      </div>
      <div class="band waiting">
        <div class="band-name">Waiting on others or for code PR to merge</div>
        <div class="band-desc">You've done your part. Either the code PR hasn't merged yet (the docs PR is usually still a <b>Draft</b> while that's true), you've already sent a reminder, or you've escalated and are waiting for a reply.</div>
      </div>
      <div class="band monitor">
        <div class="band-name">Monitoring</div>
        <div class="band-desc">The author replied and you've already answered back - a normal conversation is happening. This group is collapsed by default (click to expand it), but if one of its conversations goes quiet for a week, that row moves over to <b>Nudge due</b> asking you to check in again.</div>
      </div>
    </div>
  </section>

  <section class="guide-sec" id="reading-a-row">
    <h2>Reading a row</h2>
    <p class="sec-lede">Every row uses the same three visual signals, in this order: a colored bar on the left, a badge, and one or more colored tags.</p>

    <div class="swatch-row"><span class="swatch-bar critical"></span> Red: overdue, act on this first.</div>
    <div class="swatch-row"><span class="swatch-bar serious"></span> Orange: due soon.</div>
    <div class="swatch-row"><span class="swatch-bar act"></span> Blue: something to do.</div>
    <div class="swatch-row"><span class="swatch-bar triage"></span> Dark grey: needs your review.</div>
    <div class="swatch-row"><span class="swatch-bar finish"></span> Green: approved and ready to merge.</div>
    <div class="swatch-row"><span class="swatch-bar pale"></span> Pale: nothing to do right now, it's on someone else, no matter what state the code PR or the docs PR itself is in.</div>

    <div class="sample-row"><span class="pill open">Open</span> <span>A badge like this is a fact, not an action. It names the linked code PR's own state - <b>Open</b>, <b>Merged</b>, or <b>Closed</b>.</span></div>
    <div class="sample-row"><span class="pill draft">Draft</span> A separate badge for the docs PR itself: it's still a GitHub draft. The docs PR is a draft while its linked code PR is still open - Promptless marks it ready for review automatically once the code PR merges. If you see this badge on a PR whose code PR has already merged, that automatic step didn't happen and someone needs to mark the PR ready by hand.</div>
    <div class="sample-row"><span class="chip act">Review this docs PR</span> A colored tag like this is an action for you. Its color tells you what kind of task it is - see below.</div>
  </section>

  <section class="guide-sec" id="colors">
    <h2>What the tag colors mean</h2>
    <p class="sec-lede">Every tag of the same color is the same kind of task:</p>

    <table class="guide-table">
      <thead><tr><th scope="col">Color</th><th scope="col">Meaning</th></tr></thead>
      <tbody>
        <tr><td><span class="chip setup">Setup &amp; triage</span></td><td>A brand-new PR with a linked code PR that still needs a milestone.</td></tr>
        <tr><td><span class="chip nudge1">Ask</span> <span class="chip nudge2">Follow up</span> <span class="chip nudge3">Escalate</span></td><td>The same color family, getting more intense the longer it's been quiet: a first ask, then a follow-up, then escalating to the Core Team.</td></tr>
        <tr><td><span class="chip act">Review / respond</span></td><td>Needs your direct attention: reviewing a standalone PR, checking an author's response, or looking at a note left after approval.</td></tr>
        <tr><td><span class="chip finish">Finish &amp; merge</span></td><td>The finish line: a final review before merging, removing a label that's no longer needed, marking a docs PR ready after its code PR merged, or an approval that's ready to go.</td></tr>
        <tr><td><span class="chip backport">Backport first</span></td><td>Needs to be <span class="tipwrap"><abbr class="gloss" tabindex="0" aria-describedby="tip-backported">backported</abbr><span class="tip" id="tip-backported" role="tooltip">Applied to every other still-supported release branch the underlying code change affects, not just the one this PR targets.</span></span> before it can merge, or a note that this PR is itself a backport of another docs PR - see the backport scenarios below.</td></tr>
        <tr><td><span class="chip manual">Manual attention</span></td><td>Needs a human judgment call: no code PR linked, someone's waiting on a reply, a rebase is needed, or the branch and milestone don't match.</td></tr>
        <tr><td><span class="chip muted">Optional / already done</span></td><td>Nothing urgent: an early look at a still-open PR, a reminder you already sent, someone's looked but hasn't approved yet, Promptless replying to you, or a docs PR marked ready while its linked code PR is still open.</td></tr>
        <tr><td><span class="chip dismiss">Close / dismiss</span></td><td>The docs PR should be closed - its linked code PR was closed without merging.</td></tr>
        <tr><td><span class="chip stale">🕸 Stale</span></td><td>Nothing has happened on the docs PR or its linked code PR for 30+ days - activity on either one resets the clock.</td></tr>
      </tbody>
    </table>
  </section>

  <section class="guide-sec" id="priority">
    <h2>The Priority filter</h2>
    <p class="sec-lede">The Priority tab strip at the top of the dashboard lets you narrow the board down to one severity at a time:</p>

    <table class="guide-table">
      <thead><tr><th scope="col">Priority</th><th scope="col">Meaning</th></tr></thead>
      <tbody>
        <tr><td><span class="dot critical"></span> <b>Critical</b></td><td>You reminded the code author 14+ days ago and it's still quiet. Time to escalate to the Core Team.</td></tr>
        <tr><td><span class="dot serious"></span> <b>Serious</b></td><td>7 to 13 days of silence since a reminder, or someone's waiting directly on your reply. Send a follow-up.</td></tr>
        <tr><td><span class="dot act"></span> <b>Act</b></td><td>Something needs doing: review, remind, merge, or add a label.</td></tr>
        <tr><td><span class="dot triage"></span> <b>Triage</b></td><td>A draft PR still waiting on its code PR, or a standalone PR waiting on its own author.</td></tr>
        <tr><td><span class="dot stale"></span> <b>Stale</b></td><td>Nothing has happened on the docs PR or its linked code PR for 30+ days - activity on either one resets the clock.</td></tr>
      </tbody>
    </table>

    <p><b>Critical</b>, <b>Serious</b>, and <b>Triage</b> only narrow <b>Do now</b> and <b>Nudge due</b> - picking one hides the other three groups. <b>Act</b> and <b>Stale</b> work differently: they show up across every group instead, since <b>Bring it forward</b> has actionable and stale rows of its own.</p>
  </section>

  <section class="guide-sec" id="scenarios">
    <h2>Docs review workflow</h2>
    <p class="sec-lede">A walk-through of how docs review works, start to finish.</p>

    <div class="scenario">
      <h3>A new docs PR opens</h3>
      <ol>
        <li>If the linked code PR is still open, Promptless creates a <b>Draft</b> PR. The PR does not have a milestone yet.
          <div class="see"><span class="lbl">You'll see</span><span class="chip setup">Add milestone</span></div>
          There's nothing urgent yet. Once it has a milestone, it just waits on the code PR to merge.
        </li>
        <li>
          <div class="see"><span class="lbl">You'll also see</span><span class="chip muted">Review this docs PR</span></div>
          You can review it early if you like, but there's no rush.
        </li>
      </ol>
    </div>

    <div class="scenario">
      <h3>The code PR has merged</h3>
      <ol>
        <li>If the linked code PR had already merged, Promptless opens a docs PR. If the docs PR was a <b>Draft</b> and the code PR merges while it's waiting, Promptless marks it ready on its own.
          Occasionally, Promptless's automation doesn't fire, and it stays a draft. If it's still a draft:
          <div class="see"><span class="lbl">You'll see</span><span class="chip finish">Code PR merged — mark ready for review</span></div>
          Mark it ready for review on GitHub by hand, then continue below.
          Once it's out of draft:
          <div class="see"><span class="lbl">You'll see</span><span class="chip nudge1">Ask code PR author to review content — code PR merged</span></div>
          This is your cue to comment on the <b>code PR</b>, tag the author, and ask them to review the docs PR's content.
        </li>
        <li>The code author approved, but Promptless then changed the docs (for example after CodeRabbit suggestions). The approval no longer covers the new text:
          <div class="see"><span class="lbl">You'll see</span><span class="chip nudge1">Ask X to re-review — docs changed after approval</span></div>
          Tag the author on the docs PR and ask them to look again. If someone already asked on another copy of the same change (for example the backport), you'll see
          <div class="see"><span class="lbl">You'll see</span><span class="chip muted">✅ Y asked X to re-review through #N</span></div>
          instead, so it isn't asked twice. Once they approve again, the row settles.
        </li>
        <li>The row moves to <strong>Waiting on others</strong>.
          You've done your part - nothing more to do here until the author replies or time passes.
        </li>
        <li>7 days pass, still no reply. The row moves to <strong>Nudge due</strong>.
          <div class="see"><span class="lbl">You'll see</span><span class="chip nudge2">Send a follow-up</span></div>
          Post a follow-up comment on the code PR, tagging the author again.
        </li>
        <li>14 days pass, still no reply.
          <div class="see"><span class="lbl">You'll see</span><span class="chip nudge3">▲ Escalate to Core Team</span></div>
          Tag the Core Team so they can help with reviewing the docs PR's content: on the <b>docs PR</b>, click the gear icon next to <b>Reviewers</b> in the sidebar, type <code>mautic/core-team</code>, and select it from the list.
        </li>
        <li>The author replies.
          <div class="see"><span class="lbl">You'll see</span><span class="chip act">Check the author's response</span></div>
          Read what they said and reply back when necessary.
        </li>
        <li>The row settles into <strong>Monitoring</strong> once you replied. Nothing more to do unless it goes quiet again.</li>
      </ol>
    </div>

    <div class="scenario">
      <h3>Someone approves the docs PR content</h3>
      <ol>
        <li>The docs PR only merges once the code PR's author, a Core Team member, or a content reviewer approves it - either with a formal GitHub review or a clear approval left as a comment.</li>
        <li>Add the <code>${CONTENT_APPROVED_LABEL}</code> label as soon as someone approves the content - whether it's a formal GitHub review or a comment. A new commit automatically dismisses the approval, so the label keeps a record that the code PR author approved the content.</li>
        <li>If the code PR has already merged, the row stays in <b>Do now</b>.
          <div class="see"><span class="lbl">You'll see</span><span class="chip finish">Final review, then merge</span></div> Do a final review - check the grammar and wording - and approve the PR. Leave a comment and tag <code>mautic/education-team-leaders</code> to merge the PR.
        </li>
        <li>If a maintainer already submitted a <b>Comment</b> review, the row names them. You can still do the final review if needed.
          <div class="see"><span class="lbl">You'll see</span><span class="chip muted">RCheesley left a review</span></div>
        </li>
        <li>If a maintainer chose <b>Request changes</b>, they hold the PR, and the row no longer asks for a final review.
          <div class="see"><span class="lbl">You'll see</span><span class="chip muted">RCheesley requested changes</span></div>
        </li>
        <li>If the code PR is still open (the docs PR is usually still a <b>Draft</b> at this point), the tracker just notes the approval for now - docs don't merge ahead of code.</li>
      </ol>
    </div>

    <div class="scenario">
      <h3>New commits reset an approval</h3>
      <div class="note">If you haven't already added the content-approved label and GitHub automatically dismissed the approval the moment new commits land:
        <div class="see"><span class="lbl">You'll see</span><span class="chip setup">Add ${CONTENT_APPROVED_LABEL} label — X’s review was dismissed</span></div>
        Add the <code>${CONTENT_APPROVED_LABEL}</code> label.
      </div>
    </div>

    <div class="scenario">
      <h3>The docs PR is on the wrong branch</h3>
      <div class="note">The docs PR targets a different branch than the linked code PR says it should.
        <div class="see"><span class="lbl">You'll see</span><span class="chip manual">Wrong branch — docs targets 7.2, should be 7.3 (code PR milestone 7.3)</span><span class="chip setup">Add ${NEEDS_REBASE_LABEL} label</span></div>
        If it's still a <b>Draft</b>, add the <code>${NEEDS_REBASE_LABEL}</code> label. If it's ready for review, ask Promptless to rebase it onto the branch named in the tag.
        The tracker uses the code PR's milestone to decide the right branch. One exception: if the code PR is already merged into a version branch (like 7.2), that branch wins, because the code is really there. The docs PR then stays on that branch and gets copied to the newer branches.
      </div>
    </div>

    <div class="scenario">
      <h3>The feature moved to the next major version</h3>
      <div class="note">7.3 is the last 7.x minor version. An open feature now ships in 8.0, but Promptless may have opened a docs PR for both 7.3 and 8.0.
        <div class="see"><span class="lbl">You'll see</span><span class="chip dismiss">Feature is not in 7.3. Check, then close. #N covers 8.0</span></div>
        Check first: a docs PR can cover more than one code PR, and some of them may be in 7.3. If nothing in it belongs to 7.3, close it.
      </div>
    </div>

    <div class="scenario">
      <h3>The docs PR needs a backport</h3>
      <div class="note">The PR targets a version branch other than the one it should update.
        <div class="see"><span class="lbl">You'll see</span><span class="chip setup">Add needs-backport label</span><span class="chip backport">${BACKPORT_LABEL}: copy to 7.3 and 8.0</span><span class="chip backport">Final review · backport, then merge</span></div>
        Apply an update from an older version branch to the newer branches too. Before the label is added, the row text names every branch that needs the same update, e.g. <em>"targets 7.2 - also needs 7.3 and 8.0"</em>. Once the <code>${BACKPORT_LABEL}</code> label is on, a chip names those branches instead, e.g. <em>"${BACKPORT_LABEL}: copy to 7.3 and 8.0"</em>. A branch drops off the list when a backport PR for it exists. Work through the whole list.
        Before merging, ask Promptless to cherry-pick the changes onto the other branch(es) that need it. For example: <code>@promptless-for-oss please cherry-pick the changes to [branch] branch</code>.
      </div>
    </div>

    <div class="scenario">
      <h3>A docs PR backported onto a second branch</h3>
      <p>A backport follows the original: every task - review, follow-up, merge - happens on the original PR, not the backport. That's why the backport's own row names the original's PR number instead of running its own clock.</p>
      <p>On the report, the backport sits directly under the original PR, with a <code>↳</code> mark and a light grey background. It stays in the original's section and uses the original's colour. This way you can merge the original and then its backport right away.</p>
      <p><b>Note</b>: The PR numbers below are just examples.</p>
      <ol>
        <li>The backport PR opens. It carries #913's changes from <code>7.3</code> to <code>8.0</code>.
          <div class="see"><span class="lbl">You'll see</span><span class="chip backport">Backported from #913 · 7.3 → 8.0</span></div>
        </li>
        <li>Nobody's asked the code author to review the original PR yet.
          <div class="see"><span class="lbl">You'll see</span><span class="chip manual">Ask code PR author to review #913</span></div>
        </li>
        <li>The code author's been asked about the original, no reply yet.
          <div class="see"><span class="lbl">You'll see</span><span class="chip muted">Waiting on #913's code PR author to reply</span></div>
        </li>
        <li>The original merges.
          <div class="see"><span class="lbl">You'll see</span><span class="chip finish">Merge — content already approved via #913</span></div>
          Merge it - no separate review needed.
        </li>
      </ol>
      <p>To ask Promptless for a backport, comment: <code>@promptless-for-oss please create a PR to cherry-pick the changes here for [branch] branch.</code></p>
    </div>

    <div class="scenario">
      <h3>The branch the docs PR needs doesn't exist yet</h3>
      <div class="note">The docs PR belongs on a branch that doesn't exist yet in the docs repo - for example, the code PR is on <code>8.x</code>, and the code repo already released branch 8.0, so the docs need an 8.1 branch that isn't there.
        <div class="see"><span class="lbl">You'll see</span><span class="chip setup">Create branch 8.1 in the docs repo first</span><span class="chip setup">Add ${NEEDS_REBASE_LABEL} label</span></div>
        A PR can't point at a branch that doesn't exist, so create the branch in the docs repo first, then retarget the PR onto it.
      </div>
    </div>

    <div class="scenario">
      <h3>The Core Team hands the PR back to the code author</h3>
      <ol>
        <li>After an escalation, the Core Team asks the code author to review or confirm something themselves rather than answering it directly.
          <div class="see"><span class="lbl">You'll see</span><span class="chip muted">↩ Core Team passed back to author</span></div>
          It's no longer the Core Team's turn. We're waiting on the code author's review again.
        </li>
        <li>7 days pass with no reply from the author. The row is in <strong>Nudge due</strong>.
          <div class="see"><span class="lbl">You'll see</span><span class="chip nudge2">Send a follow-up</span></div>
          This row won't escalate to the Core Team a second time. It keeps asking for follow-ups until the author replies or it goes stale.
        </li>
      </ol>
    </div>

    <div class="scenario">
      <h3>Someone else jumps into the conversation</h3>
      <div class="note">A contributor or another maintainer leaves a comment and nobody's replied yet.
        <div class="see"><span class="lbl">You'll see</span><span class="chip manual">👀 X is waiting on Y</span></div>
        The tracker sorts it as high priority if it's waiting on you; otherwise, it just sits there so you can keep an eye on it.
      </div>
    </div>

    <div class="scenario">
      <h3>Promptless tags you and nobody's replied since</h3>
      <div class="note">Promptless's latest comment tags you or a teammate - either confirming something you asked it to do directly (a rebase, a cherry-pick), or replying to an ordinary comment you left, which is sometimes a real suggestion worth a second look.
        <div class="see"><span class="lbl">You'll see</span><span class="chip muted">✅ Promptless confirmed something for X — worth a quick look</span></div>
        <div class="see"><span class="lbl">or</span><span class="chip muted">👀 Promptless replied to X — worth a quick look</span></div>
        Promptless replies to almost everything, so this is often just a chore confirmation. It disappears once anyone replies.
      </div>
    </div>

    <div class="scenario">
      <h3>A maintainer comments without tagging anyone</h3>
      <div class="note">A maintainer's latest comment has no @-tag. It may be meant for a teammate who is named without a tag (for example, "I'll leave it for [name] to merge"), or it may just be their own note.
        <div class="see"><span class="lbl">You'll see</span><span class="chip muted">👀 X commented — no one tagged, worth a quick look</span></div>
        It's low priority, because it's often just a note. It disappears once anyone comments after it.
      </div>
    </div>

    <div class="scenario">
      <h3>CodeRabbit has suggestions</h3>
      <div class="note">CodeRabbit, an AI review bot, left suggestions on the PR's current commit. Nobody needs to reply, and the row doesn't move.
        <div class="see"><span class="lbl">You'll see</span><span class="chip muted">🐇 CodeRabbit left suggestions</span></div>
        Look at them when you review. The note disappears after a new commit or a maintainer's approval.
      </div>
    </div>

    <div class="scenario">
      <h3>The linked code PR gets closed instead of merged</h3>
      <div class="note">
        <div class="see"><span class="lbl">You'll see</span><span class="chip dismiss">Close this docs PR</span></div>
        The documented change no longer applies. Close the PR with a comment such as: <code>Closing this PR as the code PR is closed.</code>
      </div>
    </div>

    <div class="scenario">
      <h3>Nothing happens for a month</h3>
      <div class="note">
        <div class="see"><span class="lbl">You'll see</span><span class="chip stale">🕸 Stale</span></div>
        Nothing has happened on the docs PR or its linked code PR for 30+ days.
      </div>
    </div>
  </section>

  <section class="guide-sec" id="reminders-page">
    <h2>The reminders page</h2>
    <p class="sec-lede"><a href="https://adiati98.github.io/mautic-docs-prs-tracker/tracker-reminders.html">Docs PR review reminders</a> is a separate page meant to be shared directly with code PR authors.</p>
    <p>It lists every docs PR whose linked code PR has merged and where the ball is genuinely in the code author's court, grouped by author. Once the code author approves the docs PR, it disappears from this page - nothing left to ask them. Every row here gets one of three marks: <b>Need review</b> (the code PR has already merged, so this docs PR needs the code author's review), <b>Need re-review</b> (a maintainer used GitHub's Request review button on a code author who already reviewed this docs PR, so it needs their review again), or <b>Response to comment from X</b> (the code PR author hasn't replied to X's comment yet).</p>
    <p>Sometimes Promptless opens several docs PRs with the same content for one code PR, one per branch. The page then lists only the docs PR that targets the code PR's branch, so the code author reviews the content once. The copies for other branches still appear on the main report.</p>
  </section>

  <section class="guide-sec" id="checklist">
    <h2>Your checklist</h2>
    <p class="sec-lede">Every row you can act on has a checkbox for your own tracking.</p>
    <p>Checking it off is saved to <b>your own browser only</b> - nobody else sees it, and it doesn't notify anyone or change anything on GitHub or the tracker's own data. A checked row dims with its title struck through; clearing your browser data resets everything. A <b>Hide checked rows</b> switch next to the filters collapses checked rows out of view entirely instead of just dimming them.</p>
  </section>

  <section id="inbox-page">
    <h2>The Inbox page</h2>
    <p class="sec-lede">Community issues and PRs that wait for the team.</p>
    <p>The <a href="tracker-inbox.html">📥 Inbox</a> lists issues in the user docs, developer docs, community handbook and low-no-code repos where someone outside the team commented last. It also lists the open PRs of the handbook and low-no-code. When something is waiting, the dashboard shows a bar with the count. The bar counts only items with a new comment or commit in the last 90 days. Older issues are listed at the bottom of the Inbox. <b>Oldest first</b> and <b>Newest first</b> sort each list by how long the item has waited. Your choice is saved in your own browser.</p>
    <p><b>Dismiss</b> moves an item that needs no reply to the <b>Dismissed</b> section at the bottom of the Inbox. <b>Restore</b> moves it back, and a new comment does too. It is saved to <b>your own browser only</b>, the same as the checklist.</p>
  </section>

  </main>
  <footer>
    <div>Generated on <span data-updated-iso="${now.toISOString()}">${formatUpdated(now)}</span></div>
    <div>Made with 🫶 by <a href="https://github.com/adiati98" target="_blank" rel="noopener noreferrer">Ayu Adiati</a> ✨</div>
  </footer>
</div>

<button class="back-to-top" id="backToTop" type="button" aria-label="Back to top" title="Back to top">↑</button>

<script>
  document.querySelectorAll('[data-updated-iso]').forEach(function(el){
    el.textContent = new Date(el.getAttribute('data-updated-iso')).toLocaleString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    });
  });

  function toggleTheme(){
    const r = document.documentElement;
    const cur = r.getAttribute('data-theme') ||
      (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    r.setAttribute('data-theme', next);
    try { localStorage.setItem('docsPrTrackerTheme', next); } catch (e) {}
  }

  // ---- back to top ----
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const scrollBehavior = reduceMotion ? 'auto' : 'smooth';
  const backToTop = document.getElementById('backToTop');
  if (backToTop) {
    window.addEventListener('scroll', function(){
      backToTop.classList.toggle('show', window.scrollY > 400);
    }, { passive: true });
    backToTop.addEventListener('click', function(){
      window.scrollTo({ top: 0, behavior: scrollBehavior });
      backToTop.blur();
      document.querySelector('h1').setAttribute('tabindex', '-1');
      document.querySelector('h1').focus();
    });
  }
</script>
</body>
</html>`

	fs.writeFileSync("tracker-guide.html", html)
}

module.exports = {
	main,
	nextMinorForDevLine,
	branchForDevLine,
	backportTitleSuffixBranch,
	normalizeTitleForBackportMatch,
	extractBackportParentNumber,
	extractReferencedPRNumber,
	extractAppPR,
	triggerEventsSection,
	isStandaloneDocsTask,
	resolveManualDependencyBackport,
	findBackportParent,
	buildReminderGroups,
	buildEscalationList,
}

if (require.main === module) {
	main().catch((err) => {
		console.error("❌ Error:", err.message)
		process.exit(1)
	})
}
