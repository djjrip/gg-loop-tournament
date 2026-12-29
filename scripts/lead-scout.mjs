#!/usr/bin/env node
/**
 * Always-green private-by-default Daily Lead, Capital & Innovation Scout for GG LOOP LLC.
 *
 * Queries (with retry + graceful per-source isolation so upstream hiccups never turn CI red):
 *   1. Hacker News Algolia API (rolling N-day window, zero hardcoded story IDs)
 *      - Payment/Stripe/Reconciliation pain signals
 *      - Live contract/hiring signals ("seeking freelancer", "who is hiring")
 *   2. GitHub Issues Search API (when GITHUB_TOKEN is set)
 *      - Open Stripe webhook, idempotency, signature, and reconciliation bugs
 *
 *   3. Remotive remote jobs API (stripe, payments, reconciliation)
 *   4. Live HTTP 200 health checks for key GG LOOP / DJ J-Rip endpoints
 *   5. Q1 2027 funding & accelerator deadline countdown
 *   6. Upstream open-source PR watchlist (graceful fallback on rate limit / auth errors)
 *
 * Outputs:
 *   - Markdown report (`reports/lead-scout-report.md` + `$GITHUB_STEP_SUMMARY` in Actions)
 *   - Structured JSON (`reports/lead-scout-leads.json`)
 *   - Optional in-place update of ONE pinned tracking Issue (`GG LOOP — Daily Cash, Deadline & Ops Radar`)
 *     when `--update-issue` or `UPDATE_RADAR_ISSUE=true` is set (zero daily email spam)
 *   - Optional HTTPS webhook summary POST (ONLY if LEAD_WEBHOOK_URL secret is configured)
 *
 * Usage:
 *   node scripts/lead-scout.mjs [--dry-run] [--days=14] [--update-issue] [--out=reports/lead-scout-report.md] [--json-out=reports/lead-scout-leads.json]
 */

import fs from 'node:fs';
import path from 'node:path';

const RADAR_ISSUE_TITLE = 'GG LOOP — Daily Cash, Deadline & Ops Radar';

const MONITORED_ENDPOINTS = [
  { name: 'PayGuard Cloud Run', url: 'https://payguard-ops.cloud.run' },
  { name: 'DJ J-Rip Home', url: 'https://djjrip.github.io/' },
  { name: 'Payment Ops Hub', url: 'https://djjrip.github.io/payment-ops.html' },
];

const Q1_2027_DEADLINES = [
  { name: 'SPC', date: '2027-01-10', label: 'Jan 10, 2027', kind: 'deadline' },
  { name: 'DEC State of Entrepreneurship Dallas', date: '2027-01-28', label: 'Jan 28, 2027', kind: 'deadline' },
  { name: 'Solo Founders', date: '2027-01-31', label: 'Jan 31, 2027', kind: 'deadline' },
  { name: 'TinySeed (opens)', date: '2027-02-01', label: 'Feb 2027', kind: 'window_open' },
  { name: 'Techstars Founder Catalyst', date: '2027-02-12', label: 'Feb 12, 2027', kind: 'deadline' },
  { name: 'NTAN', date: '2027-02-18', label: 'Feb 18, 2027', kind: 'deadline' },
  { name: 'YC Spring 2027', date: '2027-02-22', label: 'Feb 22, 2027', kind: 'deadline' },
];

const UPSTREAM_PR_WATCHLIST = [
  { owner: 'qdrant', repo: 'qdrant', number: 11428 },
  { owner: 'qdrant', repo: 'qdrant', number: 11432 },
  { owner: 'tursodatabase', repo: 'libsql', number: 2309 },
  { owner: 'CapSoftware', repo: 'Cap', number: 4646 },
  { owner: 'vercel', repo: 'next.js', number: 97965 },
];

const HN_TERMS = [
  'stripe webhook',
  'idempotency',
  'reconciliation',
  'double charge',
  'seeking freelancer',
  'billing drift',
];

const GITHUB_QUERIES = [
  '"stripe webhook" duplicate',
  '"checkout.session.completed" idempotency',
  '"stripe" "reconciliation" OR "double charge"',
  '"stripe" webhook signature',
];

const COMPETITOR_KEYWORDS = ['stripeguard', 'paidcheck', 'subtru'];
const FINANCIAL_CONTEXT_RE = /\b(stripe|checkout\.session|payment_intent|invoice|billing|subscription|payout|fintech|revenue|ledger|settlement|paypal|whsec|webhook|refund|chargeback|tax|accounting|erp|cash application)\b/i;
const FALSE_POSITIVE_RE = /\b(striped|stripes|interlaced|television|chunk cache|d_type mount)\b/i;
const GITHUB_STRICT_TERMS_RE = /\b(stripe|checkout\.session\.completed|payment_intent|whsec_|invoice\.paid|charge\.refunded|customer\.subscription)\b/i;

const PAIN_TAXONOMY = [
  {
    key: 'idempotency',
    label: 'Idempotency & Duplicate Events',
    patterns: ['idempoten', 'duplicate', 'double charge', 'retry storm', 'processed twice'],
    offer: '$150 Reconciliation Trial -> $499 Remediation Patch PR',
    link: 'https://djjrip.github.io/webhook-simulator.html',
    productIdea: 'Atomic Postgres claim-lease starter pack + regression test harness',
  },
  {
    key: 'signature',
    label: 'Webhook Signature & Rotation',
    patterns: ['signature', 'whsec', 'hmac', 'constructevent', 'verify_jwt', 'raw body'],
    offer: '$499 Security & Fail-Closed Signature Audit',
    link: 'https://djjrip.github.io/audit.html',
    productIdea: 'Multi-v1 secret rotation verifier snippet + CI gate template',
  },
  {
    key: 'drift',
    label: 'State Drift & Out-of-Order Events',
    patterns: ['out-of-order', 'out of order', 'stale', 'drift', 'resurrect', 'cancel', 'entitlement', '2025-03-31'],
    offer: '$150 Exception Report -> $350/mo Drift Monitoring Retainer',
    link: 'https://djjrip.github.io/payment-ops.html',
    productIdea: 'Nightly Stripe-vs-Postgres entitlement reconciliation cron template',
  },
  {
    key: 'reconciliation',
    label: 'Ledger Reconciliation & Cash Application',
    patterns: ['reconcil', 'ledger', 'settlement', 'short-pay', 'payout', 'credit_ledger', 'usage'],
    offer: '$150 Ledger Trial -> $1,500-$1,750 Hardened Sprint',
    link: 'https://djjrip.github.io/payment-ops.html',
    productIdea: 'Double-entry credit/payout reconciliation guide ($49 digital download)',
  },
  {
    key: 'contract',
    label: 'Direct Contract / Freelance / Hiring Demand',
    patterns: ['seeking freelancer', 'contract', 'fractional', 'hiring', 'part-time', 'consultant'],
    offer: 'Direct-to-founder TypeScript / Stripe / SQL / AWS contract pitch',
    link: 'https://djjrip.github.io/resume.html',
    productIdea: 'Weekly direct-founder contract outreach pack',
  },
];

const REQUEST_TIMEOUT_MS = 12_000;
const RETRY_DELAY_MS = 1_200;

function parseArgs(argv) {
  const dryRunEnv = String(process.env.LEAD_SCOUT_DRY_RUN || '').toLowerCase();
  const updateIssueEnv = String(process.env.UPDATE_RADAR_ISSUE || '').toLowerCase();
  let dryRun = dryRunEnv === 'true' || dryRunEnv === '1';
  let updateIssue = updateIssueEnv === 'true' || updateIssueEnv === '1';
  let days = Number.parseInt(process.env.LEAD_SCOUT_DAYS || '14', 10);
  let outPath = process.env.LEAD_SCOUT_OUT || 'reports/lead-scout-report.md';
  let jsonOutPath = process.env.LEAD_SCOUT_JSON_OUT || 'reports/lead-scout-leads.json';

  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--update-issue') {
      updateIssue = true;
    } else if (arg.startsWith('--days=')) {
      days = Number.parseInt(arg.slice('--days='.length), 10);
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (arg.startsWith('--json-out=')) {
      jsonOutPath = arg.slice('--json-out='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/lead-scout.mjs [--dry-run] [--days=14] [--update-issue] [--out=reports/lead-scout-report.md] [--json-out=reports/lead-scout-leads.json]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isFinite(days) || days < 1 || days > 90) {
    days = 14;
  }

  return { dryRun, updateIssue, days, outPath, jsonOutPath };
}

function escapeCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function safeUrl(value) {
  try {
    const parsed = new URL(String(value));
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.href;
    }
  } catch {
    // ignore invalid URLs
  }
  return '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCompetitorText(text) {
  const lower = String(text || '').toLowerCase();
  return COMPETITOR_KEYWORDS.some((kw) => lower.includes(kw));
}

function isRelevantFinancialLead(text, source) {
  if (FALSE_POSITIVE_RE.test(text)) return false;
  if (source === 'github') return GITHUB_STRICT_TERMS_RE.test(text);
  return FINANCIAL_CONTEXT_RE.test(text);
}

function classifySignals(text) {
  const lower = String(text || '').toLowerCase();
  const matches = [];
  for (const bucket of PAIN_TAXONOMY) {
    if (bucket.patterns.some((p) => lower.includes(p))) {
      matches.push(bucket.key);
    }
  }
  return matches;
}

function scoreLead(item) {
  const combined = `${item.title || ''} ${item.snippet || ''} ${item.repo || ''}`;
  if (isCompetitorText(combined)) return { score: -1, competitor: true, relevant: false, signals: classifySignals(combined) };
  const relevant = isRelevantFinancialLead(combined, item.source);
  if (!relevant) return { score: 0, competitor: false, relevant: false, signals: [] };
  const signals = classifySignals(`${combined} ${item.term || item.query || ''}`);
  let score = signals.length * 15;
  const lower = combined.toLowerCase();
  if (/\bstripe\b/.test(lower)) score += 30;
  if (/\bwebhook\b/.test(lower)) score += 20;
  if (lower.includes('checkout.session.completed')) score += 20;
  if (lower.includes('duplicate') || lower.includes('double charge')) score += 15;
  if (lower.includes('reconcil') || lower.includes('ledger')) score += 12;
  if (lower.includes('seeking freelancer') || lower.includes('contract')) score += 12;
  if (item.source === 'github') score += 15;
  if (item.comments > 0) score += Math.min(item.comments, 10);
  if (item.createdAt) {
    const ageHours = (Date.now() - Date.parse(item.createdAt)) / 3_600_000;
    if (Number.isFinite(ageHours) && ageHours <= 48) score += 15;
    else if (Number.isFinite(ageHours) && ageHours <= 168) score += 7;
  }
  return { score, competitor: false, relevant: true, signals };
}

async function fetchJsonWithRetry(url, headers = {}, retries = 1) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'gg-loop-capital-scout/2.2 (+https://github.com/djjrip/gg-loop-tournament)',
          Accept: 'application/json',
          ...headers,
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 140)}` : ''}`);
        if ((res.status === 429 || res.status >= 500) && attempt < retries) {
          lastErr = err;
          await sleep(RETRY_DELAY_MS * (attempt + 1));
          continue;
        }
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await sleep(RETRY_DELAY_MS * (attempt + 1));
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

async function fetchHnLeads(sinceUnix) {
  const byId = new Map();
  const errors = [];

  for (const term of HN_TERMS) {
    const params = new URLSearchParams({
      query: term,
      tags: '(story,comment)',
      numericFilters: `created_at_i>${sinceUnix}`,
      hitsPerPage: '15',
    });
    const url = `https://hn.algolia.com/api/v1/search_by_date?${params.toString()}`;
    try {
      const data = await fetchJsonWithRetry(url);
      for (const hit of data.hits || []) {
        const id = hit.objectID;
        if (!id || byId.has(id)) continue;
        const rawTitle = hit.title || hit.story_title || (hit.comment_text ? hit.comment_text.replace(/<[^>]+>/g, ' ') : '(untitled)');
        const rawSnippet = hit.comment_text ? hit.comment_text.replace(/<[^>]+>/g, ' ').slice(0, 260) : '';
        const itemUrl = safeUrl(hit.url || `https://news.ycombinator.com/item?id=${id}`);
        const hnUrl = safeUrl(`https://news.ycombinator.com/item?id=${id}`);
        const entry = {
          source: 'hn',
          id,
          term,
          type: hit._tags?.includes('story') ? 'story' : 'comment',
          author: escapeCell(hit.author || 'unknown'),
          createdAt: hit.created_at || '',
          title: escapeCell(rawTitle),
          snippet: rawSnippet,
          url: itemUrl || hnUrl,
          discussionUrl: hnUrl,
          comments: Number(hit.num_comments || 0),
        };
        const scored = scoreLead(entry);
        if (scored.relevant || scored.competitor) {
          byId.set(id, { ...entry, ...scored, snippet: undefined });
        }
      }
    } catch (err) {
      errors.push(`HN query "${term}" skipped: ${err.message}`);
    }
  }

  const items = Array.from(byId.values()).sort((a, b) => b.score - a.score || (b.createdAt || '').localeCompare(a.createdAt || ''));
  return { items, errors };
}

async function fetchGitHubIssueLeads(sinceDateIso, token) {
  if (!token) {
    return {
      items: [],
      errors: [],
      skippedReason: 'GITHUB_TOKEN not set; skipped GitHub Issues search.',
    };
  }

  const byUrl = new Map();
  const errors = [];

  for (const q of GITHUB_QUERIES) {
    const fullQuery = `${q} is:issue is:open in:title,body created:>=${sinceDateIso}`;
    const params = new URLSearchParams({
      q: fullQuery,
      sort: 'created',
      order: 'desc',
      per_page: '12',
    });
    const url = `https://api.github.com/search/issues?${params.toString()}`;
    try {
      const data = await fetchJsonWithRetry(url, {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      });
      for (const issue of data.items || []) {
        const htmlUrl = safeUrl(issue.html_url);
        if (!htmlUrl || byUrl.has(htmlUrl)) continue;
        const repo = String(issue.repository_url || '').split('/').slice(-2).join('/');
        if (repo.toLowerCase().startsWith('djjrip/')) continue;
        const rawBody = String(issue.body || '').slice(0, 320);
        const entry = {
          source: 'github',
          query: q,
          repo: escapeCell(repo),
          title: escapeCell(issue.title),
          snippet: rawBody,
          author: escapeCell(issue.user?.login || 'unknown'),
          createdAt: issue.created_at || '',
          comments: Number(issue.comments || 0),
          url: htmlUrl,
        };
        const scored = scoreLead(entry);
        if (scored.relevant || scored.competitor) {
          byUrl.set(htmlUrl, { ...entry, ...scored, snippet: undefined });
        }
      }
    } catch (err) {
      errors.push(`GitHub query (${q}) skipped: ${err.message}`);
    }
    await sleep(350);
  }

  const items = Array.from(byUrl.values()).sort((a, b) => b.score - a.score || (b.createdAt || '').localeCompare(a.createdAt || ''));
  return { items, errors, skippedReason: '' };
}

async function fetchRemotiveJobs(days) {
  const cutoffMs = Date.now() - Math.max(days, 21) * 86_400_000;
  const byUrl = new Map();
  const errors = [];
  for (const term of ['stripe', 'payments', 'reconciliation']) {
    const url = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(term)}&limit=10`;
    try {
      const data = await fetchJsonWithRetry(url);
      for (const job of data.jobs || []) {
        const pubMs = Date.parse(job.publication_date || '');
        if (Number.isFinite(pubMs) && pubMs < cutoffMs) continue;
        const jobUrl = safeUrl(job.url);
        if (!jobUrl || byUrl.has(jobUrl)) continue;
        byUrl.set(jobUrl, {
          title: escapeCell(job.title),
          company: escapeCell(job.company_name),
          location: escapeCell(job.candidate_required_location || 'Remote'),
          type: escapeCell(job.job_type || ''),
          salary: escapeCell(job.salary || 'Verify on JD'),
          date: String(job.publication_date || '').slice(0, 10),
          url: jobUrl,
        });
      }
    } catch (err) {
      errors.push(`Remotive "${term}" skipped: ${err.message}`);
    }
  }
  return { items: Array.from(byUrl.values()).slice(0, 10), errors };
}

async function checkEndpoints() {
  const items = [];
  const errors = [];

  for (const ep of MONITORED_ENDPOINTS) {
    const start = Date.now();
    let status = 0;
    let error = '';
    for (let attempt = 0; attempt <= 1; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch(ep.url, {
          method: 'GET',
          redirect: 'follow',
          headers: {
            'User-Agent': 'gg-loop-capital-scout/2.2 (+https://github.com/djjrip/gg-loop-tournament)',
          },
          signal: controller.signal,
        });
        status = res.status;
        error = '';
        await res.body?.cancel?.().catch(() => {});
        if (status >= 500 && attempt === 0) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        break;
      } catch (err) {
        status = 0;
        error = err?.message || String(err);
        if (attempt === 0) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }
      } finally {
        clearTimeout(timer);
      }
    }

    const latencyMs = Date.now() - start;
    const ok = status === 200;
    if (!ok) {
      errors.push(`Endpoint alert: ${ep.name} (${ep.url}) returned ${status ? `HTTP ${status}` : `ERROR (${error})`}`);
    }
    items.push({ name: ep.name, url: ep.url, status, ok, latencyMs, error });
  }

  return {
    items,
    errors,
    downCount: items.filter((i) => !i.ok).length,
  };
}

function computeDeadlineCountdown(now = new Date()) {
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Q1_2027_DEADLINES.map((item) => {
    const [y, m, d] = item.date.split('-').map((n) => Number.parseInt(n, 10));
    const targetUtc = Date.UTC(y, m - 1, d);
    const daysLeft = Math.round((targetUtc - todayUtc) / 86_400_000);
    let status;
    let countdownText;
    if (item.kind === 'window_open') {
      if (daysLeft > 0) {
        status = daysLeft <= 14 ? 'OPENS SOON' : 'UPCOMING';
        countdownText = `Opens in ${daysLeft}d`;
      } else {
        status = 'WINDOW OPEN';
        countdownText = `Opened ${Math.abs(daysLeft)}d ago`;
      }
    } else if (daysLeft < 0) {
      status = 'PASSED';
      countdownText = `${Math.abs(daysLeft)}d ago`;
    } else if (daysLeft === 0) {
      status = 'DUE TODAY';
      countdownText = 'TODAY';
    } else {
      status = daysLeft <= 7 ? 'URGENT' : (daysLeft <= 21 ? 'SOON' : 'UPCOMING');
      countdownText = `${daysLeft}d left`;
    }
    return {
      ...item,
      daysLeft,
      countdownText,
      status,
    };
  }).sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchUpstreamPrWatchlist(token) {
  const items = [];
  const errors = [];
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let rateLimited = false;
  for (const pr of UPSTREAM_PR_WATCHLIST) {
    const ref = `${pr.owner}/${pr.repo}#${pr.number}`;
    const fallbackUrl = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
    if (rateLimited) {
      items.push({
        ref,
        url: fallbackUrl,
        status: 'UNAVAILABLE',
        state: 'unavailable',
        merged: false,
        mergedAt: '',
        comments: null,
        reviewComments: null,
        totalComments: null,
        updatedAt: '',
        title: '',
        error: 'Skipped after GitHub API rate limit',
      });
      continue;
    }

    const apiUrl = `https://api.github.com/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`;
    try {
      const data = await fetchJsonWithRetry(apiUrl, headers, 1);
      const merged = Boolean(data.merged);
      let status = 'OPEN';
      if (merged) status = 'MERGED';
      else if (data.state === 'closed') status = 'CLOSED';
      else if (data.draft) status = 'OPEN (draft)';
      const issueComments = Number(data.comments || 0);
      const reviewComments = Number(data.review_comments || 0);
      items.push({
        ref,
        url: safeUrl(data.html_url) || fallbackUrl,
        status,
        state: String(data.state || 'unknown'),
        merged,
        mergedAt: String(data.merged_at || ''),
        comments: issueComments,
        reviewComments,
        totalComments: issueComments + reviewComments,
        updatedAt: String(data.updated_at || ''),
        title: escapeCell(data.title || ''),
        error: '',
      });
    } catch (err) {
      const msg = err?.message || String(err);
      if (/HTTP 403/i.test(msg) && /rate limit/i.test(msg)) {
        rateLimited = true;
      }
      errors.push(`Upstream PR ${ref} unavailable: ${msg}`);
      items.push({
        ref,
        url: fallbackUrl,
        status: 'UNAVAILABLE',
        state: 'unavailable',
        merged: false,
        mergedAt: '',
        comments: null,
        reviewComments: null,
        totalComments: null,
        updatedAt: '',
        title: '',
        error: msg,
      });
    }
    await sleep(150);
  }

  return { items, errors };
}

async function githubRequestJson(url, token, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: options.method || 'GET',
      headers: {
        'User-Agent': 'gg-loop-capital-scout/2.2 (+https://github.com/djjrip/gg-loop-tournament)',
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        Authorization: `Bearer ${token}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 160)}` : ''}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function upsertRadarIssue({ repoSlug, token, title, body }) {
  if (!token) {
    return { updated: false, created: false, skippedReason: 'GITHUB_TOKEN not set; skipped radar issue update.' };
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(repoSlug)) {
    return { updated: false, created: false, error: `Invalid GITHUB_REPOSITORY: ${repoSlug}` };
  }

  const maxBodyLen = 60_000;
  const safeBody =
    body.length > maxBodyLen
      ? `${body.slice(0, maxBodyLen)}\n\n_Report truncated to stay within GitHub issue body size limit._\n`
      : body;

  const matches = [];
  for (let page = 1; page <= 5; page++) {
    const listUrl = `https://api.github.com/repos/${repoSlug}/issues?state=open&per_page=100&page=${page}`;
    const pageItems = await githubRequestJson(listUrl, token);
    if (!Array.isArray(pageItems)) break;
    for (const issue of pageItems) {
      if (!issue.pull_request && issue.title === title) {
        matches.push(issue);
      }
    }
    if (pageItems.length < 100) break;
  }

  matches.sort((a, b) => a.number - b.number);
  const existing = matches[0];

  if (existing) {
    const updated = await githubRequestJson(`https://api.github.com/repos/${repoSlug}/issues/${existing.number}`, token, {
      method: 'PATCH',
      body: { body: safeBody },
    });
    return {
      updated: true,
      created: false,
      number: existing.number,
      url: safeUrl(updated.html_url || existing.html_url),
    };
  }

  const created = await githubRequestJson(`https://api.github.com/repos/${repoSlug}/issues`, token, {
    method: 'POST',
    body: { title, body: safeBody },
  });
  return {
    updated: false,
    created: true,
    number: created.number,
    url: safeUrl(created.html_url),
  };
}

function buildCapitalInsights(hnItems, githubItems) {
  const actionable = [...githubItems, ...hnItems]
    .filter((i) => !i.competitor && i.relevant && i.score >= 25)
    .sort((a, b) => b.score - a.score);

  const competitors = [...githubItems, ...hnItems].filter((i) => i.competitor);

  const counts = new Map();
  for (const bucket of PAIN_TAXONOMY) counts.set(bucket.key, 0);
  for (const item of actionable) {
    for (const sig of item.signals || []) {
      counts.set(sig, (counts.get(sig) || 0) + 1);
    }
  }

  const rankedHypotheses = PAIN_TAXONOMY.map((b) => ({
    ...b,
    hits: counts.get(b.key) || 0,
  }))
    .filter((b) => b.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 3);

  const topLeads = actionable.slice(0, 5);
  return { actionable, competitors, rankedHypotheses, topLeads };
}

function buildDryRunFixtures(nowIso) {
  const hnRaw = [
    {
      source: 'hn',
      id: 'sample-hn-1',
      term: 'stripe webhook',
      type: 'story',
      author: 'sample_founder',
      createdAt: nowIso,
      title: '[SAMPLE] Duplicate checkout.session.completed handling under retry storms',
      url: 'https://news.ycombinator.com/',
      discussionUrl: 'https://news.ycombinator.com/',
      comments: 4,
    },
    {
      source: 'hn',
      id: 'sample-hn-2',
      term: 'seeking freelancer',
      type: 'comment',
      author: 'sample_eng',
      createdAt: nowIso,
      title: '[SAMPLE] Seeking freelancer for Stripe ledger reconciliation & webhook hardening',
      url: 'https://news.ycombinator.com/',
      discussionUrl: 'https://news.ycombinator.com/',
      comments: 1,
    },
    {
      source: 'hn',
      id: 'sample-hn-3',
      term: 'stripe webhook',
      type: 'story',
      author: 'sample_comp',
      createdAt: nowIso,
      title: '[SAMPLE] Show HN: StripeGuard - CLI webhook checker',
      url: 'https://news.ycombinator.com/',
      discussionUrl: 'https://news.ycombinator.com/',
      comments: 0,
    },
  ].map((e) => ({ ...e, ...scoreLead(e) }));

  const ghRaw = [
    {
      source: 'github',
      query: '"stripe webhook" duplicate',
      repo: 'example-org/example-billing',
      title: '[SAMPLE] Retry storm creates duplicate entitlement on checkout.session.completed',
      author: 'sample_dev',
      createdAt: nowIso,
      comments: 3,
      url: 'https://github.com/example-org/example-billing/issues/1',
    },
  ].map((e) => ({ ...e, ...scoreLead(e) }));

  return {
    hn: { items: hnRaw, errors: [] },
    github: { items: ghRaw, errors: [], skippedReason: '' },
    jobs: {
      items: [
        {
          title: '[SAMPLE] Senior Payments Engineer',
          company: 'Example FinTech',
          location: 'USA / Remote',
          type: 'full_time',
          salary: '$160k-$200k',
          date: nowIso.slice(0, 10),
          url: 'https://remotive.com/',
        },
      ],
      errors: [],
    },
    endpoints: {
      items: MONITORED_ENDPOINTS.map((ep) => ({
        name: ep.name,
        url: ep.url,
        status: 200,
        ok: true,
        latencyMs: 42,
        error: '',
      })),
      errors: [],
      downCount: 0,
    },
    prs: {
      items: UPSTREAM_PR_WATCHLIST.map((pr, idx) => ({
        ref: `${pr.owner}/${pr.repo}#${pr.number}`,
        url: `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`,
        status: 'OPEN',
        state: 'open',
        merged: false,
        mergedAt: '',
        comments: idx % 2,
        reviewComments: 0,
        totalComments: idx % 2,
        updatedAt: nowIso,
        title: `[SAMPLE] Watchlist PR #${pr.number}`,
        error: '',
      })),
      errors: [],
    },
  };
}

function renderMarkdown({ generatedAt, days, dryRun, hn, github, jobs, endpoints, deadlines, prs, insights }) {
  const lines = [];
  const endpointsUp = endpoints.items.filter((i) => i.ok).length;
  const prsLoaded = prs.items.filter((i) => i.state !== 'unavailable').length;
  const prsOpen = prs.items.filter((i) => i.state === 'open').length;
  const prsMerged = prs.items.filter((i) => i.merged).length;
  const nextDeadline = deadlines.find((d) => d.kind === 'deadline' && d.daysLeft >= 0);
  const nextDeadlineLabel = nextDeadline
    ? `${nextDeadline.name} (${nextDeadline.label}, ${nextDeadline.countdownText})`
    : 'All Q1 2027 tracked deadlines passed';

  lines.push('# GG LOOP — Daily Cash, Deadline & Ops Radar');
  lines.push('');
  lines.push(`- **Generated:** ${generatedAt}`);
  lines.push(`- **Lookback window:** Last ${days} days`);
  lines.push(`- **Mode:** ${dryRun ? 'DRY RUN (sample fixtures — zero network calls)' : 'Live automated cloud scan (Actions Summary + Artifact + single pinned tracking Issue)'}`);
  lines.push(`- **Live endpoints:** **${endpointsUp}/${endpoints.items.length} UP (HTTP 200)**`);
  lines.push(`- **Next deadline:** **${nextDeadlineLabel}**`);
  lines.push(`- **Upstream PRs:** **${prsLoaded}/${prs.items.length} loaded** (open=${prsOpen}, merged=${prsMerged})`);
  lines.push(`- **High-precision leads:** **${insights.actionable.length}** (GitHub=${github.items.filter((i) => !i.competitor).length}, HN=${hn.items.filter((i) => !i.competitor).length})`);
  lines.push(`- **Fresh remote payments/Stripe jobs:** **${jobs.items.length}**`);
  lines.push(`- **Competitors filtered out (` + 'DO NOT COLD-PITCH' + `):** ${insights.competitors.length}`);
  lines.push('');

  if (endpoints.downCount > 0) {
    lines.push('> [!CAUTION]');
    lines.push(`> **ENDPOINT ALERT:** ${endpoints.downCount}/${endpoints.items.length} monitored endpoint(s) did not return HTTP 200!`);
    for (const ep of endpoints.items.filter((i) => !i.ok)) {
      const detail = ep.status ? `HTTP ${ep.status}` : `ERROR (${escapeCell(ep.error)})`;
      lines.push(`> - **${ep.name}** (${ep.url}) -> \`${detail}\``);
    }
    lines.push('');
  }

  lines.push('> Updated in place once daily (14:00 UTC / 8:00 AM CST) — zero daily email spam. Public unauthenticated channels like `ntfy.sh` are disabled.');
  lines.push('');

  lines.push('## 1. Live Endpoint Health');
  lines.push('');
  lines.push('| Service | URL | Status | HTTP | Latency |');
  lines.push('| --- | --- | --- | ---: | ---: |');
  for (const ep of endpoints.items) {
    const statusLabel = ep.ok ? 'UP' : `ALERT (${ep.status ? 'NON-200' : 'ERR'})`;
    const httpCol = ep.status ? String(ep.status) : `ERR: ${escapeCell(ep.error)}`;
    lines.push(`| ${ep.name} | ${ep.url} | **${statusLabel}** | \`${httpCol}\` | ${ep.latencyMs}ms |`);
  }
  lines.push('');

  lines.push('## 2. Q1 2027 Funding & Accelerator Deadline Countdown');
  lines.push('');
  lines.push('| Target Date | Program / Event | Countdown | Status |');
  lines.push('| --- | --- | ---: | --- |');
  for (const d of deadlines) {
    lines.push(`| ${d.label} | **${d.name}** | ${d.countdownText} | \`${d.status}\` |`);
  }
  lines.push('');

  lines.push('## 3. Upstream Open-Source PR Watchlist');
  lines.push('');
  lines.push('| PR | State | Comments (issue / review) | Updated | Title |');
  lines.push('| --- | --- | ---: | --- | --- |');
  for (const pr of prs.items) {
    const commentsCol = pr.totalComments === null ? 'n/a' : `${pr.totalComments} (${pr.comments} / ${pr.reviewComments})`;
    const updatedCol = pr.updatedAt ? pr.updatedAt.slice(0, 10) : 'n/a';
    const titleCol = pr.title || (pr.error ? `_${escapeCell(pr.error)}_` : 'n/a');
    lines.push(`| [${pr.ref}](${pr.url}) | \`${pr.status}\` | ${commentsCol} | ${updatedCol} | ${titleCol} |`);
  }
  lines.push('');

  lines.push('## 4. Top 5 High-Signal Opportunities Right Now');
  lines.push('');
  if (insights.topLeads.length === 0) {
    lines.push('_No high-scoring leads found in this window — expand lookback days or check Diagnostics._');
  } else {
    lines.push('| Score | Source | Target | Summary | Signals | Link |');
    lines.push('| ---: | --- | --- | --- | --- | --- |');
    for (const lead of insights.topLeads) {
      const target = lead.source === 'github' ? `\`${lead.repo}\`` : `@${lead.author}`;
      const sigs = (lead.signals || []).join(', ') || 'general';
      lines.push(`| **${lead.score}** | ${lead.source.toUpperCase()} | ${target} | ${lead.title} | \`${sigs}\` | [open](${lead.url}) |`);
    }
    const best = insights.topLeads[0];
    const primaryBucket = PAIN_TAXONOMY.find((b) => best.signals?.includes(b.key)) || PAIN_TAXONOMY[0];
    lines.push('');
    lines.push('### Suggested Value-First Opener for #1 Lead');
    lines.push(`> Target: ${best.url}  `);
    lines.push(`> Recommended Offer (DM/email only, never cold checkout links in public threads): **${primaryBucket.offer}**  `);
    lines.push(`> Draft: "Quick note on the ${primaryBucket.label.toLowerCase()} edge case here — the safest fix is an atomic claim/lease in Postgres (\`INSERT ... ON CONFLICT DO UPDATE\`) paired with re-fetching live state from Stripe instead of trusting event order. If helpful, here's a synthetic browser replay/checklist you can test without touching prod: ${primaryBucket.link}"`);
  }
  lines.push('');

  lines.push('## 5. Capital & Innovation Radar (What the Market Is Screaming For)');
  lines.push('');
  if (insights.rankedHypotheses.length === 0) {
    lines.push('_Not enough matching pain signals in this window to rank hypotheses._');
  } else {
    lines.push('| Rank | Recurring Pain Pattern | Hits | Fastest Monetization Offer | Reusable Product / IP Idea |');
    lines.push('| ---: | --- | ---: | --- | --- |');
    insights.rankedHypotheses.forEach((h, idx) => {
      lines.push(`| ${idx + 1} | **${h.label}** | ${h.hits} | ${h.offer} | ${h.productIdea} |`);
    });
  }
  lines.push('');

  lines.push('## 6. Fresh Remote Stripe / Payments / Reconciliation Jobs (Remotive)');
  lines.push('');
  if (jobs.items.length === 0) {
    lines.push('_No matching remote jobs posted in window._');
  } else {
    lines.push('| Date | Company | Role | Location | Comp | Apply |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const j of jobs.items) {
      lines.push(`| ${j.date || 'n/a'} | ${j.company} | ${j.title} | ${j.location} | ${j.salary} | [apply](${j.url}) |`);
    }
  }
  lines.push('');

  lines.push('## 7. GitHub Open Issue Matches (Strict Financial Filter)');
  lines.push('');
  if (github.skippedReason) {
    lines.push(`_${github.skippedReason}_`);
  } else if (github.items.length === 0) {
    lines.push('_No matching open GitHub issues found in window._');
  } else {
    lines.push('| Date | Score | Repo | Flag | Title | Link |');
    lines.push('| --- | ---: | --- | --- | --- | --- |');
    for (const issue of github.items) {
      const date = issue.createdAt ? issue.createdAt.slice(0, 10) : 'n/a';
      const flag = issue.competitor ? 'COMPETITOR' : (issue.score >= 25 ? 'ACTION' : 'info');
      lines.push(`| ${date} | ${issue.score} | \`${issue.repo}\` | ${flag} | ${issue.title} | [issue](${issue.url}) |`);
    }
  }
  lines.push('');

  lines.push('## 8. Hacker News Matches (Top 25, Strict Financial Filter)');
  lines.push('');
  if (hn.items.length === 0) {
    lines.push('_No matching Hacker News posts or comments found in window._');
  } else {
    lines.push('| Date | Score | Term | Flag | Author | Title | Links |');
    lines.push('| --- | ---: | --- | --- | --- | --- | --- |');
    for (const item of hn.items.slice(0, 25)) {
      const date = item.createdAt ? item.createdAt.slice(0, 10) : 'n/a';
      const flag = item.competitor ? 'COMPETITOR' : (item.score >= 25 ? 'ACTION' : 'info');
      lines.push(
        `| ${date} | ${item.score} | \`${escapeCell(item.term)}\` | ${flag} | ${item.author} | ${item.title} | [item](${item.url}) · [HN](${item.discussionUrl}) |`
      );
    }
  }
  lines.push('');

  const allErrors = [...endpoints.errors, ...prs.errors, ...hn.errors, ...github.errors, ...jobs.errors];
  lines.push('## 9. Diagnostics (Always-Green Fault Tolerance)');
  lines.push('');
  if (allErrors.length === 0) {
    lines.push('- All configured sources completed cleanly.');
  } else {
    for (const err of allErrors) {
      lines.push(`- [non-fatal] ${escapeCell(err)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function notifyWebhookIfConfigured(webhookUrl, summary) {
  if (!webhookUrl) return { sent: false, reason: 'LEAD_WEBHOOK_URL not configured' };

  let parsed;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    return { sent: false, reason: 'LEAD_WEBHOOK_URL is not a valid URL' };
  }

  if (parsed.protocol !== 'https:') {
    return { sent: false, reason: 'LEAD_WEBHOOK_URL must use https://' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(parsed.href, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(summary),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { sent: false, reason: `Webhook responded HTTP ${res.status}` };
    }
    return { sent: true, reason: `HTTP ${res.status}` };
  } catch (err) {
    return { sent: false, reason: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const { dryRun, updateIssue, days, outPath, jsonOutPath } = parseArgs(process.argv.slice(2));
  const now = new Date();
  const generatedAt = now.toISOString();
  const sinceMs = now.getTime() - days * 86_400_000;
  const sinceUnix = Math.floor(sinceMs / 1000);
  const sinceDateIso = new Date(sinceMs).toISOString().slice(0, 10);
  const token = process.env.GITHUB_TOKEN || '';
  const deadlines = computeDeadlineCountdown(now);

  let hn;
  let github;
  let jobs;
  let endpoints;
  let prs;
  if (dryRun) {
    console.log(`[lead-scout] Dry run mode enabled (window=${days}d). Skipping network calls.`);
    ({ hn, github, jobs, endpoints, prs } = buildDryRunFixtures(generatedAt));
  } else {
    console.log(`[lead-scout] Scanning endpoints, upstream PRs, HN, GitHub & Remotive since ${sinceDateIso} (${days}d window)...`);
    endpoints = await checkEndpoints();
    prs = await fetchUpstreamPrWatchlist(token);
    hn = await fetchHnLeads(sinceUnix);
    github = await fetchGitHubIssueLeads(sinceDateIso, token);
    jobs = await fetchRemotiveJobs(days);
  }

  const insights = buildCapitalInsights(hn.items, github.items);
  const markdown = renderMarkdown({ generatedAt, days, dryRun, hn, github, jobs, endpoints, deadlines, prs, insights });

  const resolvedOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, markdown, 'utf8');

  const allDiagnostics = [...endpoints.errors, ...prs.errors, ...hn.errors, ...github.errors, ...jobs.errors];
  const resolvedJson = path.resolve(jsonOutPath);
  fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
  fs.writeFileSync(
    resolvedJson,
    JSON.stringify(
      {
        generatedAt,
        days,
        dryRun,
        counts: {
          endpointsUp: endpoints.items.filter((i) => i.ok).length,
          endpointsDown: endpoints.downCount,
          prsLoaded: prs.items.filter((i) => i.state !== 'unavailable').length,
          hnTotal: hn.items.length,
          githubTotal: github.items.length,
          jobsTotal: jobs.items.length,
          actionable: insights.actionable.length,
          competitorsFiltered: insights.competitors.length,
        },
        endpoints: endpoints.items,
        deadlines,
        upstreamPrs: prs.items,
        hypotheses: insights.rankedHypotheses,
        topLeads: insights.topLeads,
        jobs: jobs.items,
        diagnostics: allDiagnostics,
      },
      null,
      2
    ),
    'utf8'
  );

  // Publish straight to GitHub Actions Step Summary for 1-tap reading on mobile/web.
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    try {
      fs.appendFileSync(summaryPath, markdown + '\n', 'utf8');
    } catch (err) {
      console.warn(`[lead-scout] Could not append GITHUB_STEP_SUMMARY: ${err.message}`);
    }
  }

  if (updateIssue && !dryRun) {
    const repoSlug = process.env.GITHUB_REPOSITORY || 'djjrip/gg-loop-tournament';
    try {
      const issueRes = await upsertRadarIssue({
        repoSlug,
        token,
        title: RADAR_ISSUE_TITLE,
        body: markdown,
      });
      if (issueRes.created || issueRes.updated) {
        console.log(
          `[lead-scout] Radar issue ${issueRes.created ? 'created' : 'updated'}: #${issueRes.number} (${issueRes.url})`
        );
      } else {
        console.warn(`[lead-scout] Radar issue skipped: ${issueRes.skippedReason || issueRes.error || 'unknown'}`);
      }
    } catch (err) {
      console.warn(`[lead-scout] Non-fatal radar issue update error: ${err?.message || err}`);
    }
  }

  console.log(
    `[lead-scout] Done. endpointsUp=${endpoints.items.filter((i) => i.ok).length}/${endpoints.items.length}, prsLoaded=${prs.items.filter((i) => i.state !== 'unavailable').length}/${prs.items.length}, actionable=${insights.actionable.length}, jobs=${jobs.items.length}, competitors=${insights.competitors.length}, hn=${hn.items.length}, github=${github.items.length}, errors=${allDiagnostics.length}.`
  );

  if (!dryRun && process.env.LEAD_WEBHOOK_URL) {
    const summary = {
      source: 'gg-loop-tournament/capital-innovation-scout',
      generatedAt,
      days,
      endpointsDown: endpoints.downCount,
      actionableCount: insights.actionable.length,
      jobsCount: jobs.items.length,
      topHypothesis: insights.rankedHypotheses[0]?.label || null,
      topLeadUrl: insights.topLeads[0]?.url || null,
      errors: allDiagnostics.length,
    };
    const result = await notifyWebhookIfConfigured(process.env.LEAD_WEBHOOK_URL, summary);
    console.log(`[lead-scout] Webhook notification: sent=${result.sent} (${result.reason})`);
  }
}

// Always-green guarantee: log unexpected errors cleanly without spamming red CI failures
// on transient external network issues.
main().catch((err) => {
  console.error('[lead-scout] Non-fatal error:', err?.message || err);
  process.exit(0);
});
