import {trackerFit} from './fit.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function postingKey(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)greenhouse\.io$/.test(u.hostname)) {
      const m = /^\/([^/]+)\/jobs\/(\d+)/.exec(u.pathname);
      const id = m?.[2] || u.searchParams.get('token') || u.searchParams.get('gh_jid');
      if (id) return 'gh:' + id;
    }
    const id = u.searchParams.get('gh_jid');
    if (id) return 'gh:' + id;
    return u.hostname + u.pathname.replace(/\/(apply|login)(\/.*)?$/i, '').replace(/\/$/, '');
  } catch { return String(url); }
}
export function centralDay(date = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone:'America/Chicago' }).format(date);
}
export function remaining(limit, used) {
  const n = Number(limit);
  if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid daily.apply_limit');
  return Math.max(0, Math.min(50, n) - used);
}
const clean = value => String(value ?? '').replace(/\s+/g,' ').trim();
const labelOf = q => clean(q).replace(/ \[options: .*?\]$/, '');
export function reviewed(root, job) {
  if (!job.report) return [];
  const f = join(root,'data','auto-apply','reviewed.json');
  if (!existsSync(f)) return [];
  const doc = JSON.parse(readFileSync(f,'utf8'));
  if (doc.version !== 1 || !Array.isArray(doc.answers)) throw Error('Invalid reviewed.json');
  return doc.answers.filter(a => Number(a.report) === Number(job.report) && postingKey(a.url) === postingKey(job.url)
    && typeof a.answer === 'string' && a.answer.trim() && labelOf(a.question)
    && !/[\r\n]|\|\||^(each|bracket):|[{}]/i.test(a.answer.trim()));
}
export function exactAnswer(rows, label) {
  const hits = rows.filter(a => labelOf(a.question) === clean(label));
  return hits.length === 1 ? hits[0].answer.trim() : null;
}
export function salaryChoice(field) {
  return !['text','textarea'].includes(field.kind) && /\b(salary|compensation|pay|wages?|ote)\b/i.test(field.label)
    && !/\b(pay attention|pay for|pay period)\b/i.test(field.label);
}
export function selectQueue(root, jobs, opts) {
  const history = new Map(), held = new Set(), signInFailures = new Map(), seen = new Set(), ready = [], fresh = [];
  for (const name of ['log.jsonl','ats-log.jsonl']) {
    const file = join(root,'data','auto-apply',name);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file,'utf8').split('\n')) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (!e?.url || !e.at) continue;
      const key = postingKey(e.url);
      if (['not_confirmed','submit_unconfirmed','submitted','already_applied','needs_code','captcha','bot_blocked','skipped_bot_blocked'].includes(e.status)) held.add(key);
      // Each retry is another wrong password, and enough of them lock the account.
      signInFailures.set(key, e.status === 'auth_failed' ? (signInFailures.get(key) ?? 0) + 1 : 0);
      if (!history.has(key) || Date.parse(e.at) >= Date.parse(history.get(key).at)) history.set(key,e);
    }
  }
  const file=join(root,'data','auto-apply','fit-checks.json');
  const checks=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):[];
  for (const job of jobs) {
    const key = postingKey(job.url), last = history.get(key);
    const fit=trackerFit(root,job,checks);
    if(fit.why.length){console.log('  Hold #'+job.report+' '+fit.why.join(', '));continue}
    if (seen.has(key)) continue;
    seen.add(key);
    if (!opts.force && held.has(key)) continue;
    if (!opts.force && signInFailures.get(key) >= 2) {
      console.log(`  Hold #${job.report} sign-in failed ${signInFailures.get(key)} times in a row; fix the password, then run it with --url`);
      continue;
    }
    if (!opts.force && last?.status === 'needs_input' && !opts.answers) {
      const rows = reviewed(root,job);
      const complete = last.questions?.length && last.questions.every(q => exactAnswer(rows,q));
      if (complete && rows.some(a=>Date.parse(a.savedAt)>Date.parse(last.at))) ready.push(job);
      else if (Date.now()-Date.parse(last.at) >= 86400000) fresh.push(job);
      continue;
    }
    fresh.push(job);
  }
  const queue = ready.concat(fresh);
  console.log('Queue: '+ready.length+' answered, '+fresh.length+' other eligible, '+(jobs.length-queue.length)+' held or duplicate');
  return opts.limit ? queue.slice(0,opts.limit) : queue;
}
