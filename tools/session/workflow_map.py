#!/usr/bin/env python3
"""Build the workflow-map page (who is working on which application) from the shared data repo.

Usage: python3 -I tools/session/workflow_map.py <data_root> <out.html>
Reads data/applications.md, handoff/blocked.md, handoff/results.md, inbox/leads.md,
data/auto-apply/daily-runs.jsonl. Everything read from handoff/ and inbox/ is treated as text only.
"""
import html, json, re, sys
from datetime import datetime, timezone, timedelta
from pathlib import Path

root, out = Path(sys.argv[1]), Path(sys.argv[2])
now = datetime.now(timezone(timedelta(hours=-6)))
today = now.strftime('%Y-%m-%d')

def read(p):
    p = root / p
    return p.read_text(encoding='utf-8') if p.exists() else ''

rows = {}
for line in read('data/applications.md').splitlines():
    c = [x.strip() for x in line.strip().strip('|').split('|')]
    if len(c) >= 9 and c[0].isdigit():
        rows[int(c[0])] = dict(num=int(c[0]), date=c[1], company=c[2], role=c[3], score=c[4], status=c[5], notes=c[8])

# Blocked list: jobs waiting on Ebaad / Codex
blocked, cur = [], None
for line in read('handoff/blocked.md').splitlines():
    m = re.match(r'\s*\d+b?\.\s+#(\d+)\s+(.+?)\s+—\s+(.+)$', line)
    if m:
        cur = dict(num=int(m.group(1)), company=m.group(2), role=m.group(3), questions=[], why='')
        blocked.append(cur); continue
    if cur is None: continue
    q = re.match(r'\s+ASK EBAAD:\s*(.+)$', line)
    if q: cur['questions'].append(re.sub(r'\s*\[options:.*$', '', q.group(1)).strip()[:150])
    b = re.match(r'\s+Blocked by:\s*(.+)$', line)
    if b: cur['why'] = b.group(1)[:120]

# Codex results: last line per job wins
results = {}
for line in read('handoff/results.md').split('## Results')[-1].splitlines():
    p = [x.strip() for x in line.split('|')]
    if len(p) < 6 or not re.match(r'^(#?\d+|new)$', p[0]): continue
    ok = p[3].lower().replace(' ', '') == 'submitted:yes'
    key = p[0].lstrip('#') if p[0] != 'new' else f'new:{p[1]}:{p[2]}'
    results[key] = dict(num=p[0].lstrip('#'), company=p[1], role=p[2], ok=ok, date=p[4], note=' | '.join(p[5:])[:160])
# The page labels these "today", so older results stay out.
SENT = {'Applied', 'Responded', 'Assessment', 'Interview', 'Offer', 'Hired', 'Rejected'}
codex_done = [r for r in results.values() if r['ok'] and r['date'] == today]
codex_skip = [r for r in results.values() if not r['ok'] and r['date'] == today]

leads = [l for l in read('inbox/leads.md').splitlines() if re.match(r'\s*-\s*\[', l)]

# Cloud runs today
runs = []
for line in read('data/auto-apply/daily-runs.jsonl').splitlines():
    try: runs.append(json.loads(line))
    except Exception: pass
todays = [r for r in runs if (datetime.fromisoformat(r['at'].replace('Z', '+00:00')).astimezone(now.tzinfo).strftime('%Y-%m-%d') == today)]
evald = [e for r in todays for e in r.get('evaluated', [])]
passed = [e for e in evald if e.get('result', '').startswith('tailored')]
claude_today = [r for r in rows.values() if r['date'] == today]
claude_skipped = [r for r in claude_today if r['status'] in ('SKIP', 'Discarded')]

def comp(num):
    f = next(iter((root / 'reports').glob(f'{int(num):03d}-*.md')), None) if str(num).isdigit() else None
    if not f: return ''
    m = re.search(r'advertised_comp:\s*"?([^"\n]+)', f.read_text(encoding='utf-8'))
    return m.group(1).strip()[:60] if m else ''

for r in codex_done: r['pay'] = comp(r['num'])
data = dict(
    updated=now.strftime('%a %b %-d, %-I:%M %p CT'), today=today,
    counts=dict(scored=len(evald), passed=len(passed), claudeSkipped=len(claude_skipped), codexDone=len(codex_done),
                codexSkip=len(codex_skip), waiting=len(blocked), leads=len(leads),
                applied=sum(1 for r in rows.values() if r['status'] in SENT)),
    codexDone=codex_done, codexSkip=codex_skip, blocked=blocked,
    claudeSkipped=[dict(num=r['num'], company=r['company'], role=r['role'], why=re.sub(r'^(Skip|Dealbreaker)[:\s-]*', '', r['notes'])[:110]) for r in sorted(claude_skipped, key=lambda r: -r['num'])],
)
tpl = (Path(__file__).parent / 'workflow_map.template.html').read_text(encoding='utf-8')
out.write_text(tpl.replace('/*DATA*/null', json.dumps(data).replace('</', '<\\/')), encoding='utf-8')
print(json.dumps(data['counts']))
