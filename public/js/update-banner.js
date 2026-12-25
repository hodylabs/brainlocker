// ── "Your Brain Locker is out of date" banner (4.0.4) ──────────────────────
//
// Self-hosted brains only update when their owner redeploys, and nothing told
// them a fix was waiting. This compares the version the Worker reports in
// GET /health (the body renderRailNote already fetched) with the one on the
// repository's main branch: our number first, then upstream's (docs/FORK.md). It shows a line above the board tiles when the
// brain is behind.
//
// The latest version is read from raw.githubusercontent.com (CORS: *), not the
// GitHub releases API: releases are tagged for the desktop app
// (installer-v<version>), and a Worker-only release has no release at all.
// src/env.ts on main is what a redeploy actually installs. Cached per browser
// for 12 hours, and any failure (offline, rate limited, private repository) shows nothing.
//
// A brain older than UPDATE_BANNER_CRITICAL_BELOW gets wording about the OAuth
// expiry and no dismiss button: its AI tool connections stop working after 90
// days until it is updated. Any other gap is dismissible, per latest version.

const UPDATE_BANNER_SOURCE = 'https://raw.githubusercontent.com/hodylabs/brainlocker/main/src/env.ts';
const UPDATE_BANNER_HELP = '/help/updating';
const UPDATE_BANNER_CACHE_KEY = 'bl-latest-version';
const UPDATE_BANNER_DISMISS_KEY = 'sb-update-banner-dismissed';
const UPDATE_BANNER_CACHE_MS = 12 * 60 * 60 * 1000;
/** How long one question about versions may take: "Check now" can be pressed again after it. */
const UPDATE_CHECK_MS = 10_000;
/** Upstream versions below this lose their AI tool connections (the 90-day OAuth expiry fixed in 4.0.4). */
const UPDATE_BANNER_CRITICAL_BELOW = '4.0.4';

/**
 * Six numbers, ours then upstream's. Installs from before 0.1.0 report only
 * upstream's three, so ours reads as 0.0.0. Null for anything else.
 * installer/src-tauri/src/version.rs follows the same rules.
 */
function parseVersion(v) {
  const s = String(v || '');
  if (!/^\d+(\.\d+){2}((\.\d+){3})?$/.test(s)) return null;
  const n = s.split('.').map(Number);
  return n.length === 3 ? [0, 0, 0, ...n] : n;
}

/** -1, 0 or 1; null when either side is not a version. */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  const i = pa.findIndex((n, k) => n !== pb[k]);
  return i === -1 ? 0 : pa[i] < pb[i] ? -1 : 1;
}

/** An install that reports only a newer upstream number is never offered an older one. */
function isUpdate(current, latest) {
  if (compareVersions(current, latest) !== -1) return false;
  return current.split('.').length === 6 || compareVersions(current, latest.split('.').slice(3).join('.')) !== 1;
}

/** `now` asks again although the last answer is not 12 hours old yet. */
async function fetchLatestWorkerVersion(now = false) {
  if (!now) try {
    const cached = JSON.parse(localStorage.getItem(UPDATE_BANNER_CACHE_KEY) || 'null');
    if (cached && typeof cached.v === 'string' && Date.now() - cached.at < UPDATE_BANNER_CACHE_MS) return cached.v;
  } catch {}
  try {
    const res = await fetch(UPDATE_BANNER_SOURCE, { cache: 'no-cache', signal: AbortSignal.timeout(UPDATE_CHECK_MS) });
    if (!res.ok) return null;
    const text = await res.text();
    const part = (name) => (text.match(new RegExp(`\\b${name}\\s*=\\s*["'](\\d+\\.\\d+\\.\\d+)["']`)) || [])[1];
    const ours = part('BRAINLOCKER_VERSION');
    const upstream = part('SB_VERSION');
    if (!ours || !upstream) return null;
    const v = `${ours}.${upstream}`;
    try { localStorage.setItem(UPDATE_BANNER_CACHE_KEY, JSON.stringify({ v, at: Date.now() })); } catch {}
    return v;
  } catch {
    return null;
  }
}

function hideUpdateBanner() {
  const el = document.getElementById('update-banner');
  if (el) el.hidden = true;
}

function dismissUpdateBanner(latest) {
  try { localStorage.setItem(UPDATE_BANNER_DISMISS_KEY, String(latest)); } catch {}
  hideUpdateBanner();
}

function ensureUpdateBanner() {
  let el = document.getElementById('update-banner');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'update-banner';
  // Same card as the what's-new line, so it sits in the same slot with the
  // same spacing rules (css/trash.css), plus its own accent for the urgent case.
  el.className = 'whats-new-line update-banner';
  if (typeof el.setAttribute === 'function') el.setAttribute('role', 'status');
  const tiles = document.getElementById('board-tiles');
  if (tiles && tiles.parentNode) tiles.parentNode.insertBefore(el, tiles);
  else if (document.body) document.body.appendChild(el);
  return el;
}

/**
 * @param {{version?: string, product_version?: string}|null|undefined} health the /health body
 *   renderRailNote already fetched.
 */
async function renderUpdateBanner(health) {
  const current = health && (health.product_version || health.version);
  if (!current) return hideUpdateBanner();
  const latest = await fetchLatestWorkerVersion();
  if (!latest || !isUpdate(current, latest)) return hideUpdateBanner();

  const critical = compareVersions(health.version, UPDATE_BANNER_CRITICAL_BELOW) === -1;
  if (!critical) {
    let dismissed = null;
    try { dismissed = localStorage.getItem(UPDATE_BANNER_DISMISS_KEY); } catch {}
    if (dismissed === latest) return hideUpdateBanner();
  }

  // Only the owner can update, so nobody else is told. An older Worker does not say who asks: then it shows.
  const res = await fetch(`${WORKER_URL}/team/me`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }).catch(() => null);
  const me = res && res.ok ? await res.json().catch(() => null) : null;
  if (me && me.profile && me.profile.owner === false) return hideUpdateBanner();

  const el = ensureUpdateBanner();
  el.classList.toggle('update-banner-critical', critical);
  const text = critical ? t('updateBanner.critical', { current, latest }) : t('updateBanner.line', { current, latest });
  el.innerHTML = `
    <span class="whats-new-text">${escHtml(text)}</span>
    ${me && me.profile && me.profile.settingsOwner
      ? `<button type="button" class="whats-new-see" data-onclick="openUpdateSettings()">${escHtml(t('updateBanner.howTo'))}</button>`
      : `<a class="whats-new-see" href="${escAttr(UPDATE_BANNER_HELP)}" target="_blank" rel="noopener noreferrer">${escHtml(t('updateBanner.howTo'))}</a>`}` +
    (critical ? '' : `
    <button type="button" class="whats-new-dismiss" data-onclick="dismissUpdateBanner('${escAttr(latest)}')" aria-label="${escAttr(t('updateBanner.dismissLabel'))}" title="${escAttr(t('updateBanner.dismissLabel'))}"><i class="ti ti-x"></i></button>`);
  el.hidden = false;
}
