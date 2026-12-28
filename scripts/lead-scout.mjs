#!/usr/bin/env node
/**
 * Private-by-default lead scout for GG LOOP LLC.
 *
 * Queries:
 *   1. Hacker News Algolia API (rolling N-day window, no hardcoded story IDs)
 *   2. Optionally GitHub Issues Search API (when GITHUB_TOKEN is set)
 *
 * Outputs a structured Markdown report (saved as a GitHub Actions Artifact
 * in CI) and optionally POSTs a concise summary JSON payload to
 * LEAD_WEBHOOK_URL when explicitly configured via repository secret.
 *
 * Usage:
 *   node scripts/lead-scout.mjs [--dry-run] [--days=14] [--out=reports/lead-scout-report.md]
 */

import fs from 'node:fs';
import path from 'node:path';

const HN_TERMS = [
  'stripe webhook',
  'idempotency',
  'reconciliation',
  'contract',
];

const GITHUB_QUERIES = [
  '"stripe webhook" duplicate',
  '"checkout.session.completed" idempotency',
];

const REQUEST_TIMEOUT_MS = 12_000;

function parseArgs(argv) {
  const dryRunEnv = String(process.env.LEAD_SCOUT_DRY_RUN || '').toLowerCase();
  let dryRun = dryRunEnv === 'true' || dryRunEnv === '1';
  let days = Number.parseInt(process.env.LEAD_SCOUT_DAYS || '14', 10);
  let outPath = process.env.LEAD_SCOUT_OUT || 'reports/lead-scout-report.md';

  for (const arg of argv) {
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('--days=')) {
      days = Number.parseInt(arg.slice('--days='.length), 10);
    } else if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/lead-scout.mjs [--dry-run] [--days=14] [--out=reports/lead-scout-report.md]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isFinite(days) || days < 1 || days > 90) {
    days = 14;
  }

  return { dryRun, days, outPath };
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

async function fetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'gg-loop-lead-scout/1.0 (+https://github.com/djjrip/gg-loop-tournament)',
        Accept: 'application/json',
        ...headers,
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 160)}` : ''}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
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
      const data = await fetchJson(url);
      for (const hit of data.hits || []) {
        const id = hit.objectID;
        if (!id || byId.has(id)) continue;
        const title = hit.title || hit.story_title || (hit.comment_text ? hit.comment_text.replace(/<[^>]+>/g, ' ') : '(untitled)');
        const itemUrl = safeUrl(hit.url || `https://news.ycombinator.com/item?id=${id}`);
        const hnUrl = safeUrl(`https://news.ycombinator.com/item?id=${id}`);
        byId.set(id, {
          id,
          term,
          type: hit._tags?.includes('story') ? 'story' : 'comment',
          author: hit.author || 'unknown',
          createdAt: hit.created_at || '',
          title: escapeCell(title),
          url: itemUrl || hnUrl,
          discussionUrl: hnUrl,
        });
      }
    } catch (err) {
      errors.push(`HN query "${term}" failed: ${err.message}`);
    }
  }

  return {
    items: Array.from(byId.values()).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')),
    errors,
  };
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
    const fullQuery = `${q} is:issue is:open created:>=${sinceDateIso}`;
    const params = new URLSearchParams({
      q: fullQuery,
      sort: 'created',
      order: 'desc',
      per_page: '10',
    });
    const url = `https://api.github.com/search/issues?${params.toString()}`;
    try {
      const data = await fetchJson(url, {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      });
      for (const issue of data.items || []) {
        const htmlUrl = safeUrl(issue.html_url);
        if (!htmlUrl || byUrl.has(htmlUrl)) continue;
        const repo = String(issue.repository_url || '').split('/').slice(-2).join('/');
        byUrl.set(htmlUrl, {
          query: q,
          repo: escapeCell(repo),
          title: escapeCell(issue.title),
          author: escapeCell(issue.user?.login || 'unknown'),
          createdAt: issue.created_at || '',
          comments: Number(issue.comments || 0),
          url: htmlUrl,
        });
      }
    } catch (err) {
      errors.push(`GitHub query (${q}) failed: ${err.message}`);
    }
  }

  return {
    items: Array.from(byUrl.values()).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')),
    errors,
    skippedReason: '',
  };
}

function buildDryRunFixtures(nowIso) {
  return {
    hn: {
      items: [
        {
          id: 'sample-hn-1',
          term: 'stripe webhook',
          type: 'story',
          author: 'sample_founder',
          createdAt: nowIso,
          title: '[SAMPLE] Duplicate checkout.session.completed handling under retry storms',
          url: 'https://news.ycombinator.com/',
          discussionUrl: 'https://news.ycombinator.com/',
        },
        {
          id: 'sample-hn-2',
          term: 'idempotency',
          type: 'comment',
          author: 'sample_eng',
          createdAt: nowIso,
          title: '[SAMPLE] How we added ledger reconciliation checks for payment webhooks',
          url: 'https://news.ycombinator.com/',
          discussionUrl: 'https://news.ycombinator.com/',
        },
      ],
      errors: [],
    },
    github: {
      items: [
        {
          query: '"stripe webhook" duplicate',
          repo: 'example-org/example-billing',
          title: '[SAMPLE] Retry storm creates duplicate entitlement on checkout.session.completed',
          author: 'sample_dev',
          createdAt: nowIso,
          comments: 3,
          url: 'https://github.com/example-org/example-billing/issues/1',
        },
      ],
      errors: [],
      skippedReason: '',
    },
  };
}

function renderMarkdown({ generatedAt, days, dryRun, hn, github }) {
  const lines = [];
  lines.push('# GG LOOP Lead Scout Report');
  lines.push('');
  lines.push(`- **Generated:** ${generatedAt}`);
  lines.push(`- **Lookback window:** Last ${days} days`);
  lines.push(`- **Mode:** ${dryRun ? 'DRY RUN (sample fixtures — zero network requests)' : 'Live scan (private artifact output)'}`);
  lines.push(`- **Hacker News hits:** ${hn.items.length}`);
  lines.push(`- **GitHub Issue hits:** ${github.items.length}`);
  lines.push('');
  lines.push('> Note: Stored strictly as a private GitHub Actions artifact. Public unauthenticated notification channels (such as ntfy.sh) are disabled.');
  lines.push('');

  lines.push('## Hacker News Matches');
  lines.push('');
  if (hn.items.length === 0) {
    lines.push('_No matching Hacker News posts or comments found in window._');
  } else {
    lines.push('| Date | Term | Type | Author | Title | Links |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const item of hn.items) {
      const date = item.createdAt ? item.createdAt.slice(0, 10) : 'n/a';
      lines.push(
        `| ${date} | \`${escapeCell(item.term)}\` | ${item.type} | ${escapeCell(item.author)} | ${item.title} | [item](${item.url}) · [HN](${item.discussionUrl}) |`
      );
    }
  }
  lines.push('');

  lines.push('## GitHub Open Issue Matches');
  lines.push('');
  if (github.skippedReason) {
    lines.push(`_${github.skippedReason}_`);
  } else if (github.items.length === 0) {
    lines.push('_No matching open GitHub issues found in window._');
  } else {
    lines.push('| Date | Repo | Query | Comments | Title | Link |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const issue of github.items) {
      const date = issue.createdAt ? issue.createdAt.slice(0, 10) : 'n/a';
      lines.push(
        `| ${date} | \`${issue.repo}\` | \`${escapeCell(issue.query)}\` | ${issue.comments} | ${issue.title} | [issue](${issue.url}) |`
      );
    }
  }
  lines.push('');

  const allErrors = [...hn.errors, ...github.errors];
  lines.push('## Diagnostics');
  lines.push('');
  if (allErrors.length === 0) {
    lines.push('- All configured sources completed cleanly.');
  } else {
    for (const err of allErrors) {
      lines.push(`- ${escapeCell(err)}`);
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
  const { dryRun, days, outPath } = parseArgs(process.argv.slice(2));
  const now = new Date();
  const generatedAt = now.toISOString();
  const sinceMs = now.getTime() - days * 86_400_000;
  const sinceUnix = Math.floor(sinceMs / 1000);
  const sinceDateIso = new Date(sinceMs).toISOString().slice(0, 10);

  let hn;
  let github;
  if (dryRun) {
    console.log(`[lead-scout] Dry run mode enabled (window=${days}d). Skipping network calls.`);
    ({ hn, github } = buildDryRunFixtures(generatedAt));
  } else {
    console.log(`[lead-scout] Scanning HN & GitHub leads since ${sinceDateIso} (${days}d window)...`);
    hn = await fetchHnLeads(sinceUnix);
    github = await fetchGitHubIssueLeads(sinceDateIso, process.env.GITHUB_TOKEN || '');
  }

  const markdown = renderMarkdown({ generatedAt, days, dryRun, hn, github });
  const resolvedOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, markdown, 'utf8');
  console.log(`[lead-scout] Wrote report to ${resolvedOut} (HN=${hn.items.length}, GitHub=${github.items.length}).`);

  if (!dryRun && process.env.LEAD_WEBHOOK_URL) {
    const summary = {
      source: 'gg-loop-tournament/lead-scout',
      generatedAt,
      days,
      hnCount: hn.items.length,
      githubIssueCount: github.items.length,
      errors: hn.errors.length + github.errors.length,
    };
    const result = await notifyWebhookIfConfigured(process.env.LEAD_WEBHOOK_URL, summary);
    console.log(`[lead-scout] Webhook notification: sent=${result.sent} (${result.reason})`);
  }
}

main().catch((err) => {
  console.error('[lead-scout] Fatal error:', err.message);
  process.exit(1);
});
