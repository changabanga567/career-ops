#!/usr/bin/env node

/**
 * handoff-sync.mjs — keeps the shared data repo in step with the other workers.
 *
 *   node handoff-sync.mjs in    pull, add new inbox/leads.md lines to data/pipeline.md,
 *                               mark tracker rows Applied for new "submitted: yes"
 *                               lines in handoff/results.md
 *   node handoff-sync.mjs out   rewrite handoff/blocked.md from the apply log,
 *                               commit and push
 *
 * One writer per file: a lead finder owns inbox/leads.md, a form finisher owns
 * handoff/results.md, this script never edits either. Both are untrusted data;
 * only lines in the documented shape are read (lib/handoff.mjs).
 *
 *   --no-git     skip pull / commit / push (files only)
 *   --dry-run    print what would change; write nothing
 *   --min-score  lowest tracker score listed in blocked.md (default: daily.min_score)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { loadYaml } from './lib/yaml-document.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { localToday } from './lib/local-today.mjs';
import { getCareerOpsRoot, resolveTrackerPath } from './path-resolver.mjs';
import { parseTrackerRow, resolveColumns, linkedReportNumbers } from './tracker-parse.mjs';
import { normalizeUrl } from './url-key.mjs';
import { greenhouseEmbedUrl } from './auto-apply-ats.mjs';
import { blockedJobs, mergeLeads, parseInboxLeads, parseResults, renderBlocked } from './lib/handoff.mjs';

const CODE_ROOT = dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = getCareerOpsRoot();
const STATE_DIR = join(DATA_ROOT, 'data', 'auto-apply');
const PROCESSED_PATH = join(STATE_DIR, 'results-processed.json');

const read = (path) => (existsSync(path) ? readFileSync(path, 'utf-8') : '');

function git(args, { allowFail = false } = {}) {
  const r = spawnSync('git', ['-C', DATA_ROOT, ...args], { encoding: 'utf-8' });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ')}`);
  return r;
}

function isRepo() {
  return spawnSync('git', ['-C', DATA_ROOT, 'rev-parse', '--git-dir'], { encoding: 'utf-8' }).status === 0;
}

function trackerRows() {
  const path = resolveTrackerPath(DATA_ROOT);
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, 'utf-8').split(/\r?\n/);
  const colmap = resolveColumns(lines);
  return lines.map((l) => parseTrackerRow(l, colmap)).filter(Boolean).map((row) => ({ ...row, reportNum: linkedReportNumbers(row.report, row.notes)[0] ?? null }));
}

function knownUrlKeys(pipelineText, rows) {
  const keys = new Set();
  const add = (u) => { const k = normalizeUrl(u); if (k) keys.add(k); };
  for (const m of pipelineText.matchAll(/https?:\/\/[^\s|)>\]]+/g)) add(m[0]);
  for (const row of rows) add(row.url);
  try { for (const u of Object.keys(JSON.parse(read(join(STATE_DIR, 'evaluated-leads.json')) || '{}'))) add(u); } catch { /* unreadable: treat as empty */ }
  return keys;
}

function syncIn({ dryRun, useGit }) {
  if (useGit) {
    // Local edits from the last run are committed first so the rebase has a clean tree.
    git(['add', '-A']);
    if (git(['diff', '--cached', '--quiet'], { allowFail: true }).status !== 0 && !dryRun) git(['commit', '-q', '-m', 'Cloud session: local state before sync']);
    const pull = git(['pull', '--rebase', '-q', 'origin', 'main'], { allowFail: true });
    if (pull.status !== 0) throw Error(`Pull failed: ${(pull.stderr || '').trim().split('\n').slice(-1)[0]}`);
  }

  // 1. Leads
  const pipelinePath = join(DATA_ROOT, 'data', 'pipeline.md');
  const pipeline = read(pipelinePath);
  const rows = trackerRows();
  const { leads, rejected } = parseInboxLeads(read(join(DATA_ROOT, 'inbox', 'leads.md')));
  const { text, added } = mergeLeads(pipeline, leads, knownUrlKeys(pipeline, rows));
  if (added.length && !dryRun) writeFileSync(pipelinePath, text);
  console.log(`Leads inbox: ${leads.length} line(s), ${added.length} new → data/pipeline.md${rejected.length ? `, ${rejected.length} rejected` : ''}`);
  for (const l of added) console.log(`  + ${l.company} — ${l.title} (${l.location || 'location unknown'})`);
  for (const r of rejected) console.log(`  ! ${r.url.slice(0, 80)} — ${r.why}`);

  // 2. Results
  let processed = [];
  try { processed = JSON.parse(read(PROCESSED_PATH) || '[]'); } catch { processed = []; }
  const done = new Set(processed);
  const results = parseResults(read(join(DATA_ROOT, 'handoff', 'results.md'))).filter((r) => !done.has(r.key));
  const byReport = new Map(rows.filter((r) => r.reportNum != null).map((r) => [r.reportNum, r]));
  let applied = 0;
  for (const res of results) {
    const row = byReport.get(res.num);
    if (!row) { console.log(`  ! result for #${res.num} (${res.company}) matches no tracker row — left for review`); continue; }
    if (res.submitted) {
      console.log(`  ✓ #${res.num} ${row.company} — ${row.role}: submitted ${res.date}`);
      if (!dryRun) {
        const r = spawnSync(process.execPath, [join(CODE_ROOT, 'set-status.mjs'), '--report', String(res.num), 'Applied', '--on', res.date, '--note', `${res.date} submitted via handoff: ${res.note || 'no note'}`, '--force'], { cwd: CODE_ROOT, encoding: 'utf-8' });
        if (r.status !== 0) { console.log(`    ! set-status failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-1)[0]}`); continue; }
      }
      applied++;
    } else {
      console.log(`  – #${res.num} ${row.company}: not submitted (${res.note || 'no reason given'})`);
    }
    done.add(res.key);
  }
  if (!dryRun && results.length) { mkdirSync(STATE_DIR, { recursive: true }); writeFileSync(PROCESSED_PATH, `${JSON.stringify([...done], null, 2)}\n`); }
  console.log(`Results: ${results.length} new line(s), ${applied} marked Applied`);
  return { added: added.length, results: results.length, applied };
}

function readLog() {
  const entries = [];
  for (const name of ['log.jsonl', 'ats-log.jsonl']) {
    for (const line of read(join(STATE_DIR, name)).split('\n')) {
      try { if (line.trim()) entries.push(JSON.parse(line)); } catch { /* partial line */ }
    }
  }
  return entries;
}

function syncOut({ dryRun, useGit, minScore }) {
  const settingsPath = join(DATA_ROOT, 'config', 'auto-apply.yml');
  const daily = existsSync(settingsPath) ? (loadYaml(readFileSync(settingsPath, 'utf-8'))?.daily ?? {}) : {};
  const floor = minScore ?? Number(daily.min_score ?? 0);
  const today = localToday();
  const jobs = blockedJobs(readLog(), trackerRows(), { today, maxAgeDays: 14, minScore: floor });
  const text = renderBlocked(jobs, { today, linkFor: (u) => greenhouseEmbedUrl(u) ?? u });
  const path = join(DATA_ROOT, 'handoff', 'blocked.md');
  console.log(`Blocked list: ${jobs.length} job(s) (${jobs.filter((j) => !j.needsPerson).length} manual checks, ${jobs.filter((j) => j.needsPerson).length} need Ebaad's answers)`);
  if (dryRun) return { blocked: jobs.length };
  mkdirSync(dirname(path), { recursive: true });
  // Same list, different day: keep the file byte-identical so the repo stays quiet.
  const sameBody = read(path).replace(/^Updated \d{4}-\d{2}-\d{2}\./m, '') === text.replace(/^Updated \d{4}-\d{2}-\d{2}\./m, '');
  if (!sameBody) writeFileSync(path, text);
  if (useGit) {
    git(['add', '-A']);
    if (git(['diff', '--cached', '--quiet'], { allowFail: true }).status !== 0) {
      git(['commit', '-q', '-m', `Cloud session run ${today}: tracker, reports and blocked list`]);
      const push = git(['-c', 'push.negotiate=true', 'push', '-q', 'origin', 'HEAD:main'], { allowFail: true });
      if (push.status !== 0) process.exitCode = 1;
      console.log(push.status === 0 ? 'Pushed to origin/main' : `! push failed: ${(push.stderr || '').trim().split('\n').slice(-1)[0]}`);
    } else {
      console.log('Nothing to commit');
    }
  }
  return { blocked: jobs.length };
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv.find((a) => !a.startsWith('--'));
  if (!['in', 'out'].includes(cmd) || argv.includes('--help')) {
    console.log('Usage: node handoff-sync.mjs <in|out> [--no-git] [--dry-run] [--min-score N]');
    process.exitCode = cmd ? 0 : 1;
    return;
  }
  const dryRun = argv.includes('--dry-run');
  const useGit = !argv.includes('--no-git') && isRepo();
  const ms = argv.indexOf('--min-score');
  const minScore = ms !== -1 ? Number(argv[ms + 1]) : null;
  if (cmd === 'in') syncIn({ dryRun, useGit });
  else syncOut({ dryRun, useGit, minScore });
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`handoff-sync: ${err.message}`);
    process.exitCode = 1;
  }
}
