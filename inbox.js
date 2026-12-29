// The Inbox page: issues in the four Mautic repos that wait for a reply from
// the team, plus the open PRs of the two repos the dashboard doesn't cover.
// Read-only, like the rest of the tracker. Shared helpers come in as
// arguments from tracker.js, so this file has no require() back into it.

const fs = require("fs")

const ISSUE_REPOS = [
	"mautic/user-documentation",
	"mautic/developer-documentation-new",
	"mautic/mautic-community-handbook",
	"mautic/low-no-code",
]
const PR_REPOS = ["mautic/mautic-community-handbook", "mautic/low-no-code"]
const INBOX_CACHE_PATH = "data/inbox-cache.json"
// Automated accounts that GitHub lists as normal users.
const INBOX_BOTS = ["mautibot"]
// Items with no new comment or commit for longer than this are not counted.
const RECENT_DAYS = 90

// Someone asking to work on an issue. A miss only moves the item to the
// "Waiting for a reply" group, so it is still listed.
const TAKE_PATTERN =
	/\b(i(['’]d| would)? (like|love|want) to (work|take|pick|help|contribute|tackle)|i(['’]ll| will| can) (take|work on|pick)|assign(ed)? (this|it|the issue|this issue)?( issue)? ?to me|assign me|(can|may|could) i (work|take|pick|be assigned|help)|(interested in|happy to) (work|pick|tak|help|contribut)|i(['’]m| am)( still)? interested)/i

// Text quoted from an earlier comment is not the commenter's own words.
function ownWords(body) {
	return String(body || "")
		.split("\n")
		.filter((line) => !line.trimStart().startsWith(">"))
		.join("\n")
}

// Returns null when nobody outside the team is waiting on this issue.
function classifyIssue({ comments, assignees }, { team, isHuman }) {
	const human = comments.filter(
		(c) => !c.bot && isHuman(c.login) && !INBOX_BOTS.includes(c.login),
	)
	let lastTeam = -1
	human.forEach((c, i) => {
		if (team.has(c.login.toLowerCase())) lastTeam = i
	})
	const unanswered = human.slice(lastTeam + 1)
	if (unanswered.length === 0) return null

	const assigned = new Set(assignees.map((a) => a.toLowerCase()))
	const isTake = (c) => TAKE_PATTERN.test(ownWords(c.body))
	const last = unanswered[unanswered.length - 1]
	// Assigning the person answers their request, even without a comment.
	if (isTake(last) && assigned.has(last.login.toLowerCase())) return null

	const take = unanswered.find((c) => isTake(c) && !assigned.has(c.login.toLowerCase()))
	return {
		group: take ? "take" : "reply",
		who: (take || last).login,
		excerpt: excerpt((take || last).body),
		since: (take || unanswered[0]).at,
		at: last.at,
	}
}

// activity: reviews, comments and commits as { login, at, bot, state? }.
function classifyPR({ author, draft, createdAt, activity }, { team, isHuman }) {
	const events = activity
		.filter((e) => !e.bot && isHuman(e.login))
		.sort((a, b) => a.at.localeCompare(b.at))
	const isAuthor = (e) => e.login.toLowerCase() === author.toLowerCase()
	const isReviewer = (e) => !isAuthor(e) && team.has(e.login.toLowerCase())
	const lastAt = events.length ? events[events.length - 1].at : createdAt
	const result = (status, counts, since) => ({ status, counts, since, at: lastAt })

	if (draft) return result("draft", false, createdAt)

	const reviews = events.filter(isReviewer)
	if (reviews.length === 0) return result("needs-review", true, createdAt)

	const lastReview = reviews[reviews.length - 1]
	const newer = events.filter((e) => !isReviewer(e) && e.at > lastReview.at)
	if (newer.length > 0) return result("updated", true, newer[0].at)

	const verdict = reviews
		.filter((e) => e.state === "APPROVED" || e.state === "CHANGES_REQUESTED")
		.pop()
	if (verdict && verdict.state === "APPROVED") return result("approved", true, verdict.at)
	return result("waiting-author", false, lastReview.at)
}

function excerpt(body) {
	const text = ownWords(body)
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/\s+/g, " ")
		.trim()
	return text.length > 140 ? `${text.slice(0, 139)}…` : text
}

function slim(c) {
	return {
		login: c.user ? c.user.login : "ghost",
		bot: c.user ? c.user.type === "Bot" : false,
		at: c.created_at,
		body: c.body || "",
	}
}

function loadInboxCache(noCache) {
	if (noCache) return {}
	try {
		return JSON.parse(fs.readFileSync(INBOX_CACHE_PATH, "utf8"))
	} catch {
		return {}
	}
}

async function fetchPRActivity(api, repo, number) {
	const [reviews, comments, lineComments, commits] = await Promise.all(
		[
			`pulls/${number}/reviews`,
			`issues/${number}/comments`,
			`pulls/${number}/comments`,
			`pulls/${number}/commits`,
		].map((path) => api(`https://api.github.com/repos/${repo}/${path}`)),
	)
	return [
		...reviews
			.filter((r) => r.submitted_at && r.user)
			.map((r) => ({ ...slim(r), at: r.submitted_at, state: r.state })),
		...comments.map(slim),
		...lineComments.map(slim),
		// Merge commits (the "Update branch" button) are not new work.
		...commits
			.filter((c) => (c.parents || []).length < 2 && c.author)
			.map((c) => ({
				login: c.author.login,
				bot: c.author.type === "Bot",
				at: c.commit.committer.date,
			})),
	]
}

async function buildInbox({ fetchAllPages, isHuman, team, noCache }) {
	const cache = loadInboxCache(noCache)
	const nextCache = {}
	const issues = []
	const prs = []
	const failedRepos = new Set()
	const who = { team, isHuman }

	for (const repo of ISSUE_REPOS) {
		let list
		try {
			list = await fetchAllPages(`https://api.github.com/repos/${repo}/issues?state=open`)
		} catch (e) {
			console.error(`Error fetching issues from ${repo}:`, e.message)
			failedRepos.add(repo)
			for (const key of Object.keys(cache)) {
				if (key.startsWith(`${repo}#`)) nextCache[key] = cache[key]
			}
			continue
		}
		for (const issue of list) {
			// The issues endpoint returns PRs too.
			if (issue.pull_request || issue.comments === 0) continue
			const key = `${repo}#${issue.number}`
			let entry = cache[key]
			if (!entry || entry.updatedAt !== issue.updated_at) {
				try {
					const comments = await fetchAllPages(
						`https://api.github.com/repos/${repo}/issues/${issue.number}/comments`,
					)
					entry = { updatedAt: issue.updated_at, comments: comments.map(slim) }
				} catch (e) {
					console.error(`Error fetching comments for ${key}:`, e.message)
					failedRepos.add(repo)
					if (!entry) continue
				}
			}
			nextCache[key] = entry
			const state = classifyIssue(
				{ comments: entry.comments, assignees: issue.assignees.map((a) => a.login) },
				who,
			)
			if (state) {
				issues.push({ key, repo, number: issue.number, title: issue.title, ...state })
			}
		}
	}

	for (const repo of PR_REPOS) {
		try {
			const list = await fetchAllPages(
				`https://api.github.com/repos/${repo}/pulls?state=open`,
			)
			for (const pr of list) {
				const activity = await fetchPRActivity(fetchAllPages, repo, pr.number)
				const state = classifyPR(
					{
						author: pr.user.login,
						draft: pr.draft,
						createdAt: pr.created_at,
						activity,
					},
					who,
				)
				prs.push({
					key: `${repo}#${pr.number}`,
					repo,
					number: pr.number,
					title: pr.title,
					who: pr.user.login,
					...state,
				})
			}
		} catch (e) {
			console.error(`Error fetching PRs from ${repo}:`, e.message)
			failedRepos.add(repo)
		}
	}

	fs.mkdirSync("data", { recursive: true })
	fs.writeFileSync(INBOX_CACHE_PATH, JSON.stringify(nextCache, null, 2) + "\n")

	const oldestFirst = (a, b) => a.since.localeCompare(b.since)
	issues.sort(oldestFirst)
	prs.sort(oldestFirst)
	return { issues, prs, failedRepos: [...failedRepos] }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function teamLabel(teamNames) {
	return teamNames.map((n) => `@${n}`).join(" or ")
}

function daysSince(iso, now) {
	return Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / 86400000))
}

function daysText(n) {
	return n === 0 ? "today" : `${n} day${n === 1 ? "" : "s"}`
}

function isOlder(item, now) {
	return daysSince(item.at, now) > RECENT_DAYS
}

// The dashboard bar. The count is filled in by the browser, because dismissed
// items and the last Inbox visit are only known there.
function inboxBannerHtml(inbox, { teamNames, escapeHtml, now = new Date() }) {
	const items = [...inbox.issues, ...inbox.prs.filter((p) => p.counts)]
		.filter((item) => !isOlder(item, now))
		.map(({ key, since, at }) => ({ key, since, at }))
	const data = JSON.stringify(items).replace(/</g, "\\u003c")
	return `  <p class="privacy-note inbox-note" id="inboxBar" hidden></p>
  <script>
  (function(){
    var items = ${data};
    var dismissed = {}, lastVisit = null;
    try {
      dismissed = JSON.parse(localStorage.getItem('docsInboxDismissed') || '{}');
      lastVisit = localStorage.getItem('docsInboxLastVisit');
    } catch (e) {}
    var open = items.filter(function(i){ return !(dismissed[i.key] >= i.at); });
    if (!open.length) return;
    var oldest = Math.max.apply(null, open.map(function(i){
      return Math.floor((Date.now() - new Date(i.since)) / 86400000);
    }));
    var fresh = lastVisit ? open.filter(function(i){ return i.at > lastVisit; }).length : 0;
    var text = '📥 ' + open.length + ' community item' + (open.length === 1 ? ' is' : 's are') +
      ' waiting for ' + ${JSON.stringify(escapeHtml(teamLabel(teamNames)))} +
      ' (oldest: ' + oldest + (oldest === 1 ? ' day' : ' days') + ')' +
      (fresh ? ' · <b>' + fresh + ' new since your last visit</b>' : '') +
      ' · <a href="tracker-inbox.html">Open Inbox →</a>';
    var bar = document.getElementById('inboxBar');
    bar.innerHTML = text;
    bar.hidden = false;
  })();
  </script>\n`
}

const PR_STATUS = {
	"needs-review": ["review", "Needs review"],
	updated: ["respond", "New commits or replies since the last review"],
	approved: ["review", "Approved, ready to merge"],
	"waiting-author": [null, "Waiting for author"],
	draft: [null, "Draft"],
}

function generateInboxHTML(
	inbox,
	{ now, escapeHtml, formatUpdated, pageNavHtml, nextUpdateNoticeHtml, css },
) {
	const short = (repo) => repo.split("/")[1]
	const row = (item, kind, middle) => {
		const url = `https://github.com/${item.repo}/${kind}/${item.number}`
		const counts = kind === "issues" || item.counts
		return `      <tr data-key="${escapeHtml(item.key)}" data-at="${item.at}" data-since="${item.since}" data-repo="${short(item.repo)}">
        <td data-label="Item"><a href="${url}" target="_blank" rel="noopener noreferrer">${escapeHtml(short(item.repo))} #${item.number}</a> ${escapeHtml(item.title)} <span class="mark respond new-mark" hidden>New</span>
          ${middle}</td>
        <td data-label="Waiting"><span class="ago">${daysText(daysSince(item.since, now))}</span></td>
        <td class="act">${counts ? `<button type="button" class="theme-btn dismiss-btn" aria-label="Dismiss ${escapeHtml(short(item.repo))} #${item.number}">Dismiss</button>` : ""}</td>
      </tr>`
	}
	const table = (rows, empty) =>
		rows.length
			? `  <div class="group"><table>
    <thead><tr><th>Item</th><th>Waiting</th><th><span class="sr-only">Actions</span></th></tr></thead>
    <tbody>\n${rows.join("\n")}\n    </tbody>
  </table></div>
  <p class="group-empty" hidden>${empty}</p>`
			: `  <p class="group-empty">${empty}</p>`

	const issueRows = (group, older = false) =>
		inbox.issues
			.filter((i) => i.group === group && isOlder(i, now) === older)
			.map((i) =>
				row(
					i,
					"issues",
					`<div class="copy">@${escapeHtml(i.who)}: ${escapeHtml(i.excerpt)}</div>`,
				),
			)

	const prSections = PR_REPOS.map((repo) => {
		const rows = inbox.prs
			.filter((p) => p.repo === repo)
			.map((p) => {
				const [tone, label] = PR_STATUS[p.status]
				const mark = tone ? `<span class="mark ${tone}">${label}</span>` : label
				const olderTag = isOlder(p, now)
					? ` <span class="tag stale">Older than ${RECENT_DAYS} days</span>`
					: ""
				return row(
					p,
					"pull",
					`<div class="copy">${mark} · by @${escapeHtml(p.who)}${olderTag}</div>`,
				)
			})
		return `  <div class="repo-block" data-repo="${short(repo)}">
  <h3 class="repo-head">${short(repo)}</h3>
${table(rows, "No open pull requests to show.")}
  </div>`
	}).join("\n")

	const olderRows = [...issueRows("take", true), ...issueRows("reply", true)]
	const olderSection = olderRows.length
		? `  <details class="older">
    <summary>Issues older than ${RECENT_DAYS} days (${olderRows.length})</summary>
    <p class="group-empty">No new comment for more than ${RECENT_DAYS} days. These are not counted in the inbox.</p>
${table(olderRows, "Nothing older in this repository.")}
  </details>`
		: ""

	const repoButtons = ["all", ...ISSUE_REPOS.map(short)]
		.map(
			(r) =>
				`<button type="button" class="ftab repo-btn${r === "all" ? " active" : ""}" data-v="${r}" aria-pressed="${r === "all"}">${r === "all" ? "All" : r} <span class="fc"></span></button>`,
		)
		.join("")

	const failNote = inbox.failedRepos.length
		? `  <p class="coord-note"><b>This list may be incomplete.</b> GitHub did not answer for ${escapeHtml(inbox.failedRepos.map(short).join(", "))} in the last update.</p>\n`
		: ""

	const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Inbox</title>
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
${css}
  /* Same look as the dashboard's filter tabs in tracker.js. */
  .filters{display:flex;flex-direction:column;gap:16px;margin:16px 0 0}
  .fbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .fbar-label{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--ink-3);min-width:74px;margin-right:2px}
  .ftab{font-family:inherit;font-size:12.5px;font-weight:600;cursor:pointer;border:1px solid var(--ring);background:var(--surface);color:var(--ink-2);border-radius:999px;padding:4px 11px;display:inline-flex;align-items:center;gap:6px}
  .ftab:hover{border-color:color-mix(in srgb, var(--accent) 40%, var(--ring))}
  .ftab.active{background:color-mix(in srgb, var(--accent) 12%, var(--surface));border-color:color-mix(in srgb, var(--accent) 45%, transparent);color:color-mix(in srgb, var(--accent) 80%, var(--ink))}
  .ftab .fc{font-size:11px;font-weight:700;font-variant-numeric:tabular-nums;background:color-mix(in srgb, var(--ink) 8%, transparent);border-radius:999px;padding:0 6px;color:var(--ink-2)}
  .ftab.active .fc{background:color-mix(in srgb, var(--accent) 22%, transparent)}
  .section-head p{max-width:none}
  .section-head a{color:inherit;text-decoration:underline}
  .older{margin-top:34px}
  .older summary{cursor:pointer;font-size:15px;font-weight:650;margin-bottom:8px}
  .repo-head{font-size:12.5px;font-weight:600;color:var(--ink-2);margin:12px 0 6px}
  .group-empty{font-size:12.5px;color:var(--ink-3);margin:6px 0}
  td.act{width:90px;text-align:right}
  [hidden]{display:none !important}
  @media (max-width:640px){
    tr{padding-right:12px}
    td.act{width:auto;text-align:left}
  }
</style>
</head>
<body>
<a class="skip-link" href="#main-content">Skip to content</a>
<div class="wrap">

  <header class="top">
    <h1>Inbox</h1>
    <span class="updated" data-updated-iso="${now.toISOString()}">Updated ${formatUpdated(now)}</span>
${pageNavHtml("inbox")}
  ${nextUpdateNoticeHtml(now)}
  </header>

  <main id="main-content">
  <div class="intro">
    <p>This inbox contains the following:</p>
    <ul>
      <li>Issues from the user docs, developer docs, community handbook and low-no-code repos</li>
      <li>PRs from the handbook and low-no-code repos</li>
    </ul>
    <p>An issue leaves this page after a team member replies, or assigns the person who asked for it. Changes show after the next update.</p>
    <p>The dashboard bar counts only items with a new comment or commit in the last ${RECENT_DAYS} days. Older issues are listed at the bottom.</p>
    <p><b>Dismiss</b> moves an item that needs no reply to the <b>Dismissed</b> section at the bottom. <b>Restore</b> moves it back. It also comes back if someone comments again. This is saved only in <b>this browser</b>.</p>
  </div>
  <div class="filters">
    <div class="fbar" role="group" aria-label="Filter by repo"><span class="fbar-label">Repo</span>${repoButtons}</div>
    <div class="fbar" role="group" aria-label="Sort by waiting time"><span class="fbar-label">Sort</span><button type="button" class="ftab sort-btn active" data-v="oldest" aria-pressed="true">Oldest first</button><button type="button" class="ftab sort-btn" data-v="newest" aria-pressed="false">Newest first</button></div>
  </div>
${failNote}
  <div class="section-head">
    <h2>Wants to take an issue</h2>
  </div>
${table(issueRows("take"), "Nobody is waiting to take an issue.")}
  <div class="section-head">
    <h2>Waiting for a reply</h2>
  </div>
${table(issueRows("reply"), "No issue is waiting for a reply.")}
  <div class="section-head">
    <h2>Pull requests</h2>
    <p>All open PRs in the handbook and low-no-code repos. Docs PRs are on the <a href="tracker-report.html">dashboard</a>.</p>
  </div>
${prSections}
${olderSection}
  <section id="dismissedBox" hidden>
    <div class="section-head">
      <h2 id="dismissedTitle">Dismissed</h2>
      <p>Only you see these here, in this browser.</p>
    </div>
    <table>
      <thead><tr><th>Item</th><th>Waiting</th><th><span class="sr-only">Actions</span></th></tr></thead>
      <tbody id="dismissedRows"></tbody>
    </table>
  </section>
  </main>
  <footer>
    <div>Made with 🫶 by <a href="https://github.com/adiati98" target="_blank" rel="noopener noreferrer">Ayu Adiati</a> ✨</div>
  </footer>
</div>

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

  (function(){
    var dismissed = {}, lastVisit = null, repo = 'all', sort = 'oldest';
    try {
      if (localStorage.getItem('docsInboxSort') === 'newest') sort = 'newest';
      dismissed = JSON.parse(localStorage.getItem('docsInboxDismissed') || '{}');
      lastVisit = localStorage.getItem('docsInboxLastVisit');
      localStorage.setItem('docsInboxLastVisit', new Date().toISOString());
    } catch (e) {}
    var rows = [].slice.call(document.querySelectorAll('tr[data-key]'));
    // Where each row started, so Restore puts it back in the same order.
    var homes = rows.map(function(row){ return row.parentNode; });
    var box = document.getElementById('dismissedBox');
    var boxRows = document.getElementById('dismissedRows');

    function isDismissed(row){
      return dismissed[row.getAttribute('data-key')] >= row.getAttribute('data-at');
    }
    function render(){
      var dismissedCount = 0;
      var order = rows.map(function(row, i){ return i; }).sort(function(a, b){
        var diff = rows[a].getAttribute('data-since').localeCompare(rows[b].getAttribute('data-since'));
        return sort === 'newest' ? -diff : diff;
      });
      // Appending in sorted order also sorts the rows inside each table.
      order.forEach(function(i){
        var row = rows[i];
        var gone = isDismissed(row);
        var inRepo = repo === 'all' || row.getAttribute('data-repo') === repo;
        if (gone && inRepo) dismissedCount++;
        (gone ? boxRows : homes[i]).appendChild(row);
        row.hidden = !inRepo;
        var btn = row.querySelector('.dismiss-btn');
        if (btn) btn.textContent = gone ? 'Restore' : 'Dismiss';
      });
      // Dismissed items are not counted on the repo buttons.
      document.querySelectorAll('.repo-btn').forEach(function(btn){
        var v = btn.getAttribute('data-v');
        btn.querySelector('.fc').textContent = rows.filter(function(row){
          return !isDismissed(row) && (v === 'all' || row.getAttribute('data-repo') === v);
        }).length;
      });
      box.hidden = dismissedCount === 0;
      document.getElementById('dismissedTitle').textContent = 'Dismissed (' + dismissedCount + ')';
      var older = document.querySelector('.older');
      if (older) {
        older.querySelector('summary').textContent = 'Issues older than ${RECENT_DAYS} days (' +
          older.querySelectorAll('tr[data-key]:not([hidden])').length + ')';
      }
      document.querySelectorAll('.group').forEach(function(group){
        var empty = !group.querySelector('tr[data-key]:not([hidden])');
        group.hidden = empty;
        group.nextElementSibling.hidden = !empty;
      });
      document.querySelectorAll('.repo-block').forEach(function(block){
        block.hidden = repo !== 'all' && block.getAttribute('data-repo') !== repo;
      });
    }

    rows.forEach(function(row){
      if (lastVisit && row.getAttribute('data-at') > lastVisit) {
        row.querySelector('.new-mark').hidden = false;
      }
      var btn = row.querySelector('.dismiss-btn');
      if (btn) btn.addEventListener('click', function(){
        var key = row.getAttribute('data-key');
        if (isDismissed(row)) delete dismissed[key];
        else dismissed[key] = row.getAttribute('data-at');
        try { localStorage.setItem('docsInboxDismissed', JSON.stringify(dismissed)); } catch (e) {}
        render();
      });
    });
    var sortButtons = document.querySelectorAll('.sort-btn');
    function showSort(){
      sortButtons.forEach(function(b){
        var on = b.getAttribute('data-v') === sort;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on);
      });
    }
    sortButtons.forEach(function(btn){
      btn.addEventListener('click', function(){
        sort = btn.getAttribute('data-v');
        try { localStorage.setItem('docsInboxSort', sort); } catch (e) {}
        showSort();
        render();
      });
    });
    showSort();
    document.querySelectorAll('.repo-btn').forEach(function(btn){
      btn.addEventListener('click', function(){
        repo = btn.getAttribute('data-v');
        document.querySelectorAll('.repo-btn').forEach(function(b){
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-pressed', b === btn);
        });
        render();
      });
    });
    render();
  })();
</script>
</body>
</html>`

	fs.writeFileSync("tracker-inbox.html", html)
}

module.exports = {
	buildInbox,
	classifyIssue,
	classifyPR,
	generateInboxHTML,
	inboxBannerHtml,
}
