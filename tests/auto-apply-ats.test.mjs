// tests/auto-apply-ats.test.mjs — URL handling, CLI and option matching for
// the Greenhouse / Lever / Ashby driver (auto-apply-ats.mjs).

import assert from 'assert/strict';
import { applicationUrl, boardSlug, employmentAnswer, greenhouseEmbedUrl, greenhouseFormUrl, isAtsUrl, parseCli, pickUnambiguous, strongMatch } from '../auto-apply-ats.mjs';
import { createResolver } from '../lib/workday-answers.mjs';
import { pass, fail } from './helpers.mjs';

console.log('\nAuto-apply (Greenhouse / Lever / Ashby)');

function check(name, fn) {
  try {
    fn();
    pass(name);
  } catch (err) {
    fail(`${name}: ${err.message}`);
  }
}

check('recognizes the three boards and nothing else', () => {
  assert.ok(isAtsUrl('https://job-boards.greenhouse.io/acme/jobs/123'));
  assert.ok(isAtsUrl('https://jobs.lever.co/acme/abc-def'));
  assert.ok(isAtsUrl('https://jobs.ashbyhq.com/acme/abc-def'));
  assert.ok(!isAtsUrl('https://acme.wd5.myworkdayjobs.com/site/job/x'));
});

check('application URL: Lever /apply, Ashby /application, Greenhouse unchanged', () => {
  assert.equal(applicationUrl('https://jobs.lever.co/acme/abc'), 'https://jobs.lever.co/acme/abc/apply');
  assert.equal(applicationUrl('https://jobs.lever.co/acme/abc/apply'), 'https://jobs.lever.co/acme/abc/apply');
  assert.equal(applicationUrl('https://jobs.ashbyhq.com/acme/abc/'), 'https://jobs.ashbyhq.com/acme/abc/application');
  assert.equal(applicationUrl('https://job-boards.greenhouse.io/acme/jobs/1'), 'https://job-boards.greenhouse.io/acme/jobs/1');
  assert.equal(boardSlug('https://job-boards.greenhouse.io/acme/jobs/1'), 'acme');
});

check('CLI: --url with --role and --answers; --headless implies no prompt', () => {
  const opts = parseCli(['--url', 'https://jobs.lever.co/a/b', '--pdf', 'x.pdf', '--role', 'Project Manager', '--answers', 'a.yml', '--headless']);
  assert.equal(opts.jobs[0].role, 'Project Manager');
  assert.equal(opts.answers, 'a.yml');
  assert.equal(opts.prompt, false);
  assert.throws(() => parseCli([]), /--url/);
});

check('ambiguous options are refused rather than guessed', () => {
  assert.equal(pickUnambiguous('Asian', ['East Asian', 'South Asian', 'White']), -1);
  assert.equal(pickUnambiguous('Male', ['Male', 'Female']), 0);
  assert.equal(pickUnambiguous('No', ['Yes', 'No']), 1);
});

check('long lists need every word: no "Alliant International University" for FIU', () => {
  assert.equal(strongMatch('Florida International University', 'Alliant International University'), false);
  assert.equal(strongMatch('Florida International University', 'Florida International University'), true);
  assert.equal(strongMatch('United States of America', 'United States +1'), true);
  assert.equal(strongMatch('United States of America', 'American Samoa +1'), false);
});

check('resolver: location, full legal name, start date, current employee', () => {
  const resolve = createResolver({
    config: { personal: { first_name: 'Ada', last_name: 'Lovelace', city: 'Arlington', state: 'Texas' }, work: { start_date: 'Immediately' } },
  });
  assert.equal(resolve('Current location').answer, 'Arlington, Texas');
  assert.equal(resolve('Full legal name').answer, 'Ada Lovelace');
  assert.equal(resolve('Please provide the date you can start.').answer, 'Immediately');
  assert.equal(resolve('Are you currently an employee with Acme (applying as an internal candidate)?').answer, 'No');
  assert.equal(resolve('Are you a referral from a current employee?'), null, 'no referral answer configured');
});

check('greenhouseEmbedUrl builds the Greenhouse-hosted form URL for a board posting', () => {
  assert.equal(greenhouseEmbedUrl('https://job-boards.greenhouse.io/stripe/jobs/8158082'), 'https://job-boards.greenhouse.io/embed/job_app?for=stripe&token=8158082');
  assert.equal(greenhouseEmbedUrl('https://boards.greenhouse.io/acme/jobs/12?gh_src=x'), 'https://job-boards.greenhouse.io/embed/job_app?for=acme&token=12');
  assert.equal(greenhouseEmbedUrl('https://job-boards.greenhouse.io/embed/job_app?for=acme&token=12'), null);
  assert.equal(greenhouseEmbedUrl('https://jobs.lever.co/acme/abc'), null);
  assert.equal(greenhouseEmbedUrl('not a url'), null);
});

check('employment block: cv.md jobs fill it; a job still held gets Current role and no end date', () => {
  const jobs = [
    { company: 'Acme', title: 'Project Manager', start: { mm: '02', yyyy: '2025' }, end: null, current: true },
    { company: 'Beta', title: 'Analyst', start: { mm: '05', yyyy: '2022' }, end: { mm: '02', yyyy: '2024' }, current: false },
  ];
  assert.equal(employmentAnswer('company-name-0  ', jobs).answer, 'Acme');
  assert.equal(employmentAnswer('start-date-month-0  ', jobs).answer, 'February');
  assert.equal(employmentAnswer('start-date-year-0  ', jobs).answer, '2025');
  assert.equal(employmentAnswer('current-role-0_1  ', jobs).answer, 'Yes');
  assert.equal(employmentAnswer('end-date-year-0  ', jobs).source, 'current-role');
  assert.equal(employmentAnswer('end-date-month-1  ', jobs).answer, 'February');
  assert.equal(employmentAnswer('current-role-1_1  ', jobs), null);
  assert.equal(employmentAnswer('title-2  ', jobs), null, 'no third job: leave it to the user');
  assert.equal(employmentAnswer('start-year--0  ', jobs), null, 'education dates are not a job start date');
  assert.equal(employmentAnswer('first_name  ', jobs), undefined);
});

check("a Greenhouse job on the company's own site opens its real form when the board is known", () => {
  const boards = { 'acme.com': 'acmeboard' };
  assert.equal(greenhouseFormUrl('https://www.acme.com/careers?gh_jid=123', boards), 'https://job-boards.greenhouse.io/embed/job_app?for=acmeboard&token=123');
  assert.equal(greenhouseFormUrl('https://other.com/jobs?gh_jid=123', boards), 'https://other.com/jobs?gh_jid=123');
  assert.equal(greenhouseFormUrl('https://job-boards.greenhouse.io/acme/jobs/1?gh_jid=1', boards), 'https://job-boards.greenhouse.io/acme/jobs/1?gh_jid=1');
  assert.equal(greenhouseFormUrl('https://jobs.lever.co/acme/abc', boards), 'https://jobs.lever.co/acme/abc');
  assert.equal(greenhouseFormUrl('', boards), '');
});
