import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { postingKey, remaining, centralDay, exactAnswer, reviewed, salaryChoice, selectQueue } from '../lib/application-queue.mjs';
import { createResolver } from '../lib/workday-answers.mjs';
import { blockedJobs } from '../lib/handoff.mjs';
const link='https://job-boards.greenhouse.io/embed/job_app?for=demo&token=';
const job={report:15,url:link+'123'},other={report:16,url:link+'124'};
const q='Can you travel 20%?',row={...job,question:q+' [options: Yes / No]',answer:'No',savedAt:new Date().toISOString()};
test('same opening, different links',()=>assert.equal(postingKey(job.url),postingKey('https://boards.greenhouse.io/demo/jobs/123?src=demo')));
test('different embeds',()=>assert.notEqual(postingKey(job.url),postingKey(other.url)));
test('recount after Workday and enforce ceiling',()=>{assert.equal(remaining(50,47),3);assert.equal(remaining(50,50),0);assert.equal(remaining(100,51),0);assert.throws(()=>remaining(-1,0))});
test('Central midnight in both seasons',()=>{assert.equal(centralDay(new Date('2026-12-14T05:59Z')),'2026-12-13');assert.equal(centralDay(new Date('2026-07-14T05:00Z')),'2026-07-14')});
test('exact label only, no ambiguous fallback',()=>{assert.equal(exactAnswer([row],q),'No');assert.equal(exactAnswer([row],q.replace('20','30')),null);assert.equal(exactAnswer([row,row],q),null)});
test('sponsorship overrides a reviewed answer',()=>{const question='Will you require visa sponsorship?';const resolve=createResolver({config:{work_authorization:{needs_sponsorship:'No'}},reviewedAnswers:[row,{question,answer:'Yes'}]});assert.equal(resolve(question).answer,'No');assert.equal(resolve(q).source,'reviewed')});
test('salary choice differs from open field',()=>{assert.ok(salaryChoice({kind:'dropdown',label:'Desired salary'}));assert.ok(!salaryChoice({kind:'text',label:'Desired salary'}))});
test('manual status stays visible',()=>assert.equal(blockedJobs([{report:5,at:new Date().toISOString(),status:'submit_unconfirmed'}],[{reportNum:5,status:'Pending'}],{}).length,1));
test('select before slicing, hold uncertain, isolate answers and prioritize complete jobs',t=>{
 const root=mkdtempSync(join(tmpdir(),'queue-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const dir=join(root,'data','auto-apply');mkdirSync(dir,{recursive:true});
 const log=status=>writeFileSync(join(dir,'log.jsonl'),JSON.stringify({...job,status,questions:[q],at:new Date(Date.now()-60000).toISOString()}));
 log('needs_input');assert.deepEqual(selectQueue(root,[job,other],{limit:1}),[other]);
 writeFileSync(join(dir,'reviewed.json'),JSON.stringify({version:1,answers:[row]}));
 assert.deepEqual(reviewed(root,{...job,url:other.url}),[]);assert.deepEqual(reviewed(root,{...job,report:99}),[]);
 assert.deepEqual(selectQueue(root,[other,job],{limit:1}),[job]);
 for (const s of ['submitted','captcha','not_confirmed','submit_unconfirmed','needs_code']){log(s);assert.deepEqual(selectQueue(root,[job,other,other],{}),[other])}
});
test('two rejected sign-ins in a row hold the job so the account is not locked',t=>{
 const root=mkdtempSync(join(tmpdir(),'queue-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const dir=join(root,'data','auto-apply');mkdirSync(dir,{recursive:true});
 const log=(...all)=>writeFileSync(join(dir,'log.jsonl'),all.map((status,i)=>JSON.stringify({...job,status,at:new Date(Date.now()-(all.length-i)*60000).toISOString()})).join('\n'));
 log('auth_failed');assert.deepEqual(selectQueue(root,[job,other],{}),[job,other]);
 log('auth_failed','auth_failed');assert.deepEqual(selectQueue(root,[job,other],{}),[other]);
 assert.deepEqual(selectQueue(root,[job,other],{force:true}),[job,other]);
 log('auth_failed','auth_failed','error');assert.deepEqual(selectQueue(root,[job,other],{}),[job,other]);
});
