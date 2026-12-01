'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RequestLog } = require('../src/request-log');

test('activity scopes Shanghai calendar days, counts each request once, excludes missing TTFT and preserves totals across pages', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'agy-activity-'));
  const until = Date.parse('2026-12-01T00:00:10+08:00');
  const log = new RequestLog({configDir:dir, now:()=>until});
  t.after(async()=>{await log.stop();fs.rmSync(dir,{recursive:true,force:true});});
  const base = {days:1, until, page:1, size:1, account:'', failuresOnly:false};
  const record = (id, at, status, ttftMs, account='a') => log.record({
    requestId:id, at, model:'m', account, status, ttftMs,latencyMs:10,
    usage: status===200?{input_tokens:10,output_tokens:2,thinking_tokens:5,cache_read_tokens:8,total_tokens:17}:undefined
  });
  record('before-midnight',until-10_001,200,4);
  record('success-at-midnight',until-10_000,200,0);
  record('unknown-ttft',until-500,200,null,'b');
  record('failure',until-200,429,null);
  const all = await log.activityAsync(base);
  assert.equal(all.summary.totals.requests,3);
  assert.equal(all.summary.totals.success,2);
  assert.equal(all.summary.totals.tokens,34);
  assert.equal(all.summary.totals.output,14);
  assert.equal(all.summary.totals.cached,16);
  assert.equal(all.summary.totals.ttftSamples,1);
  assert.equal(all.summary.failures.requests,1);
  assert.equal(all.summary.failures.ttftSamples,0);
  assert.equal(all.items[0].id,'failure');
  const second=await log.activityAsync({...base,page:2});
  assert.equal(second.items[0].id,'unknown-ttft');
  assert.deepEqual(second.summary,all.summary);
  const failures=await log.activityAsync({...base,failuresOnly:true});
  assert.equal(failures.summary.totals.requests,3);
  assert.equal(failures.items[0].id,'failure');
  const account=await log.activityAsync({...base,account:'b'});
  assert.equal(account.summary.totals.requests,1);
  assert.equal(account.summary.totals.ttftSamples,0);
  assert.deepEqual(account.summary.trend.map(p=>p.requests),[1]);
  assert.equal((await log.activityAsync({...base,days:7})).summary.totals.requests,4);
});

test('large ranges count beyond the legacy 20k list scan without returning all rows', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agy-activity-large-'));
  const now=Date.now(),log=new RequestLog({configDir:dir,now:()=>now});
  t.after(async()=>{await log.stop();fs.rmSync(dir,{recursive:true,force:true});});
  fs.mkdirSync(log.directory,{recursive:true});
  const start=now-1000, d=new Date(start);
  const day=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  const row=JSON.stringify({ts:start,status:200,model:'m',account:'a',input:1,ttftMs:null})+'\n';
  fs.writeFileSync(path.join(log.directory,day+'.jsonl'),row.repeat(20005));
  const data=await log.activityAsync({days:7,account:'',page:1,size:10,until:now});
  assert.equal(data.items.length,10);
  assert.equal(data.summary.totals.requests,20005);
  assert.equal(data.summary.models[0].requests,20005);
  assert.equal(data.summary.trend.reduce((s,b)=>s+b.requests,0),20005);
});
