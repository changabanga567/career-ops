/**
 * handoff.mjs — pure helpers for handoff-sync.mjs: the shared-repo workflow where
 * a lead finder writes inbox/leads.md, a form finisher writes handoff/results.md,
 * and this checkout writes everything else. No fs, no network.
 *
 * Both input files are written by other tools and are untrusted data: only lines
 * in the documented shape are read, and only http(s) employer URLs are accepted.
 */

import { normalizeUrl, isAggregatorUrl } from '../url-key.mjs';

const LEAD_RE = /^\s*-\s*\[[ xX]\]\s*(https?:\/\/\S+)\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]*)(?:\|\s*posted:\s*(\d{4}-\d{2}-\d{2}))?/;

/** Leads from inbox/leads.md: employer URLs only (aggregators such as LinkedIn are dropped). */
export function parseInboxLeads(text) {
  const leads = [];
  const rejected = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = LEAD_RE.exec(raw);
    if (!m) continue;
    const url = m[1].replace(/[>)\].,]+$/, '');
    if (!normalizeUrl(url)) { rejected.push({ url, why: 'not a valid URL' }); continue; }
    if (isAggregatorUrl(url)) { rejected.push({ url, why: 'aggregator URL, not the employer' }); continue; }
    const clean = (s) => String(s ?? '').replace(/[|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    leads.push({ url, company: clean(m[2]), title: clean(m[3]), location: clean(m[4]), posted: m[5] ?? null });
  }
  return { leads, rejected };
}

/** Pipeline line in the shape daily-job-run reads. */
export function leadLine(lead) {
  return `- [ ] ${lead.url} | ${lead.company} | ${lead.title} | ${lead.location}${lead.posted ? ` | posted: ${lead.posted}` : ''}`;
}

/**
 * Insert leads whose URL key is not already known under "## Pending".
 * `known` is a Set of normalizeUrl() keys (pipeline, tracker, evaluated leads).
 */
export function mergeLeads(pipelineText, leads, known) {
  const seen = new Set(known);
  const fresh = [];
  for (const lead of leads) {
    const key = normalizeUrl(lead.url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    fresh.push(lead);
  }
  if (!fresh.length) return { text: pipelineText, added: [] };
  const lines = String(pipelineText ?? '').split('\n');
  let at = lines.findIndex((l) => /^##\s+Pending\b/i.test(l));
  if (at === -1) { lines.unshift('## Pending'); at = 0; }
  lines.splice(at + 1, 0, ...fresh.map(leadLine));
  return { text: lines.join('\n'), added: fresh };
}

const RESULT_RE = /^\s*#?(\d{1,5})\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*submitted:\s*(yes|no)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*(.*)$/i;

/** Result lines from handoff/results.md, in file order. */
export function parseResults(text) {
  const out = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = RESULT_RE.exec(raw);
    if (!m) continue;
    out.push({ num: Number(m[1]), company: m[2].trim(), role: m[3].trim(), submitted: m[4].toLowerCase() === 'yes', date: m[5], note: m[6].replace(/\s+/g, ' ').trim().slice(0, 200), key: raw.trim() });
  }
  return out;
}

/** Apply-log statuses that mean "a person or a second tool has to finish this". */
export const BLOCKED_STATUSES = new Set(['submit_unconfirmed', 'auth_failed', 'needs_input', 'needs_code', 'captcha', 'not_confirmed', 'skipped_bot_blocked', 'bot_blocked', 'needs_verification', 'error', 'review_blocked']);
const DONE_TRACKER = /^(applied|responded|assessment|interview|offer|hired|rejected|discarded|skip)$/i;

/**
 * Latest apply-log entry per report, kept when it is still blocked, the tracker
 * row is still open, and the attempt is recent (the daily run retries every open
 * job, so an entry older than a few days is one the run has stopped attempting). `rows` are tracker rows
 * ({ reportNum, company, role, status, score }).
 */
export function blockedJobs(logEntries, rows, { today, maxAgeDays = 3, minScore = 0 } = {}) {
  const latest = new Map();
  for (const e of logEntries) {
    if (!e || !e.report || !e.at) continue;
    const prev = latest.get(String(e.report));
    if (!prev || e.at > prev.at) latest.set(String(e.report), e);
  }
  const byReport = new Map(rows.filter((r) => r.reportNum != null).map((r) => [String(r.reportNum), r]));
  const cutoff = today ? Date.parse(`${today}T00:00:00Z`) - maxAgeDays * 86_400_000 : 0;
  const jobs = [];
  for (const [report, e] of latest) {
    if (!BLOCKED_STATUSES.has(e.status)) continue;
    if (Date.parse(e.at) < cutoff) continue;
    const row = byReport.get(report);
    if (!row || DONE_TRACKER.test(String(row.status).trim())) continue;
    const score = parseFloat(row.score);
    if (Number.isFinite(score) && score < minScore) continue;
    const questions = [].concat(e.questions ?? []).map((q) => String(q).replace(/\s+/g, ' ').trim()).filter(Boolean);
    // A form that rejected Submit names the required fields it still wants: those are questions too.
    for (const err of [].concat(e.errors ?? [])) {
      for (const m of String(err).matchAll(/Missing entry for required field:\s*([^\n]+?)(?=\s*Missing entry for required field:|$)/g)) questions.push(m[1].trim());
    }
    const unique = [...new Set(questions)];
    questions.length = 0;
    questions.push(...unique);
    jobs.push({ report: Number(report), company: row.company, role: row.role, url: e.url, status: e.status, questions, errors: [].concat(e.errors ?? []).map(String), needsPerson: questions.length > 0 });
  }
  return jobs.sort((a, b) => Number(a.needsPerson) - Number(b.needsPerson) || b.report - a.report);
}

const WHY = {
  submit_unconfirmed: 'Check application history before any retry',
  auth_failed: 'Check sign-in manually',
  needs_code: 'security code',
  captcha: 'Human verification required. Check receipt first, then open the employer form manually',
  not_confirmed: 'Submit clicked but no confirmation (likely CAPTCHA or security code)',
  skipped_bot_blocked: 'board refuses automated browsers; needs a visible browser',
  bot_blocked: 'board refuses automated browsers; needs a visible browser',
  needs_verification: 'account verification email',
  error: 'form did not load for the automated browser',
  review_blocked: 'an answer failed the fact check; fill by hand',
};

/** handoff/blocked.md for the form finisher. `linkFor(url)` may return a better form URL. */
export function renderBlocked(jobs, { today, linkFor = (u) => u } = {}) {
  const out = ['# Blocked applications — written ONLY by the cloud session', '', `Updated ${today}. Codex: work top to bottom; report each in \`handoff/results.md\` using the tracker # shown.`, ''];
  const section = (title, list) => {
    out.push(`## ${title}`, '');
    if (!list.length) out.push('_None right now._', '');
    list.forEach((j, i) => {
      out.push(`${i + 1}. #${j.report} ${j.company} — ${j.role}`, `   ${linkFor(j.url)}`);
      if (j.needsPerson) for (const q of j.questions) out.push(`   ASK EBAAD: ${q}`);
      else out.push(`   Blocked by: ${WHY[j.status] ?? j.status}${j.errors.length ? ` (${j.errors[0].slice(0, 120)})` : ''}`);
      out.push('');
    });
  };
  section('Manual review required. Check submission history before retrying', jobs.filter((j) => !j.needsPerson));
  section('ASK EBAAD first, then review', jobs.filter((j) => j.needsPerson));
  return `${out.join('\n').trimEnd()}\n`;
}
