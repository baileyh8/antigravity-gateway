'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { AccountPool } = require('../src/account-pool');
const { AccountStore } = require('../src/account-store');
const { ExecutionSlots, WaitBudget } = require('../src/admission-control');
const { ProxyManager } = require('../src/proxy-manager');
const { createPoolDispatch } = require('../plugins/magpie/pool-dispatch');
const { poolLogin } = require('../plugins/magpie/pool-identity');
const { createMagpieProvider } = require('../plugins/magpie/provider');

const model = 'gemini-test';
function fixture(t, { handoffMs, send = async (id) => ({ text: id, toolCalls: [], usage: {} }) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-host-selection-'));
  const store = new AccountStore({ configDir: dir });
  const proxy = new ProxyManager({ configDir: dir, requireBinding: true });
  const quota = {};
  const visits = [];
  const discoveries = [];
  for (const [id, remaining] of [['a', .75], ['b', .4], ['c', .98]]) {
    store.save({ id, email: id + '@example.invalid', accessToken: 'fixture', enabled: true });
    proxy.upsert({ id, url: 'http://127.0.0.1:1' });
    proxy.bind(id, id);
    quota[id] = { groups: [{ id: 'gemini', buckets: [{ window: 'weekly', remainingFraction: remaining }] }] };
  }
  const pool = new AccountPool({ store, providerFactory: row => ({
    listModels: async () => { discoveries.push(row.id); return [model]; }, send: async (_request, _model, options) => { visits.push(row.id); return send(row.id, options); }
  }) });
  pool.quotaManager = { getSchedulingSnapshot: id => quota[id], get: id => quota[id], peek: id => quota[id] };
  pool.admission = new ExecutionSlots({ accountLimit: 5, limit: 60, budget: new WaitBudget() });
  const router = createPoolDispatch(pool, proxy);
  t.after(() => { router.close(); pool.stop(); fs.rmSync(dir, { force: true, recursive: true }); });
  const use = (session = 's', options = {}) => router.dispatch(async () => poolLogin(),
    { 'x-magpie-session': session }, {}, model, options);
  return { use, pool, proxy, quota, router, store, visits, discoveries };

}


test('pool native identity is the only generation entry, independent of headers or legacy host hooks', async t => {
  const f = fixture(t);
  for (const auth of [null,{metadata:{routingId:'a'}},{metadata:{kind:'pool',routingId:'a'}}]) {
    await assert.rejects(f.router.dispatch(async()=>auth,{'x-magpie-account-ticket':'spoof'}, {},model),{status:403,code:'quota_identity_only'});
  }
  assert.deepEqual(f.discoveries,[]);
  assert.deepEqual(f.visits,[]);
  const provider = createMagpieProvider(async()=>({pool:f.pool,proxies:f.proxy,routing:f.router}),[]);
  assert.equal(provider.auth.selectAccount,undefined);
  assert.equal(provider.auth.cancelSelection,undefined);
  assert.deepEqual(await provider.provider.models(null,{auth:{metadata:{routingId:'a'}}}),{});
  assert.deepEqual(await provider.auth.usage(async()=>poolLogin()),{user:'AGY 账号池',windows:[]});
  assert.equal((await f.use()).accountId,'c');
});

test('pool preserves 20/5 successful turn rotation and locks the selected fixed proxy', async t => {
  const {use,quota,pool,proxy} = fixture(t,{send:async id=>{
    assert.throws(()=>proxy.bind(id,'b'),{status:409});
    return {text:id,toolCalls:[],usage:{}};
  }});
  for (const turns of [20,5]) {
    if(turns===5) for(const id of ['a','b','c']) quota[id].groups[0].buckets[0].remainingFraction={a:.18,b:.15,c:.2}[id];
    for(let i=0;i<=turns;i++) assert.equal((await use('turns-'+turns)).accountId,i===turns?'a':'c');
  }
  assert.equal(pool.admission.active,0);
  assert.equal(proxy.bindingUsers.size,0);
});

test('quota-only, withdrawn, paused and unbound accounts never receive generation', async t => {
  const f=fixture(t);
  f.proxy.bind('c',null);
  f.pool.updateAccount('a',{enabled:false});
  assert.equal((await f.use()).accountId,'b');
  assert.deepEqual(f.discoveries,['b']);
  f.pool.recordModelCatalog(f.pool.entries.get('b'),[]);
  await assert.rejects(f.use(),{status:429});
  assert.deepEqual(f.visits,['b']);
});

test('first upstream refusal is returned once without rotating the account or retrying', async t=>{
  const {use,visits,pool,proxy} = fixture(t,{send:async()=>{throw Object.assign(new Error('fixture refusal'),{status:429,code:'direct_upstream_error',details:'Resource has been exhausted',retryAfterMs:65000})}});
  await assert.rejects(use(),{status:429,retryAfterMs:65000});
  assert.deepEqual(visits,['c']);
  assert.equal(pool.admission.active,0);
  assert.equal(proxy.bindingUsers.size,0);
});

test('queued pool calls recheck a paused account and shutdown cancels in-flight work',async t=>{
  let began;
  const ready=new Promise(r=>began=r);
  const f=fixture(t,{send:async(_id,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true}); began();
  })});
  f.pool.admission.limit=1;
  const active=f.use('active');
  await ready;
  const ctrl=new AbortController();
  const queued=f.use('queued',{signal:ctrl.signal});
  await new Promise(r=>setImmediate(r));
  assert.equal(f.pool.admission.waiters.length,1);
  ctrl.abort(); await assert.rejects(queued);
  f.router.close(); await assert.rejects(active);
  assert.equal(f.pool.admission.active,0);
  assert.equal(f.pool.admission.waiters.length,0);
  assert.equal(f.proxy.bindingUsers.size,0);
});

test('pool catalog unions granted models through bound exits and discards revoked snapshots',async t=>{
  const f=fixture(t);
  f.pool.entries.get('a').provider.modelInfo=()=>({maxTokens:650000,maxOutputTokens:8192});
  f.pool.entries.get('b').provider.modelInfo=()=>({maxTokens:1000000,maxOutputTokens:65536});
  f.proxy.bind('c',null);
  const provider=createMagpieProvider(async()=>({pool:f.pool,proxies:f.proxy}),[]);
  assert.deepEqual(await provider.provider.models(null,{auth:poolLogin()}),{
    [model]:{name:model,limit:{context:650000,output:8192},capabilities:{input:{text:true,image:false,video:false}}}
  });
  f.pool.entries.get('b').provider.listModels=async()=>{f.pool.updateAccount('a',{enabled:false});return []};
  assert.deepEqual(await provider.provider.models(null,{auth:poolLogin()}),{});
});

test('the public plugin hook declares image and video only from the common capabilities of routable grants', async t => {
  const f = fixture(t);
  const metadata = {
    a: { supportsImages: true, supportsVideo: true },
    b: { supportedMimeTypes: { 'image/jpeg': true, 'VIDEO/MP4': true } },
    c: { supportsImages: false, supportsVideo: false, supportedMimeTypes: { 'image/png': true, 'video/mp4': true } }
  };
  for (const [id, entry] of f.pool.entries) entry.provider.modelInfo = () => metadata[id];
  const provider = createMagpieProvider(async () => ({ pool: f.pool, proxies: f.proxy }), []);
  const caps = async () => (await provider.provider.models(null, { auth: poolLogin() }))[model].capabilities;
  assert.deepEqual(await caps(), { input: { text: true, image: false, video: false } });
  f.proxy.bind('c', null);
  assert.deepEqual(await caps(), { input: { text: true, image: true, video: true } });
  metadata.a = {supportsImages: true, supportedMimeTypes: { 'video/mp4': false, 'video/text/timestamp': true }};
  assert.deepEqual(await caps(), { input: { text: true, image: true, video: false } });
  metadata.a = {};
  assert.deepEqual(await caps(), { input: { text: true, image: false, video: false } });
});

test('video dispatch uses a grant supporting every included video MIME and rejects incompatible input before sending', async t => {
  const f = fixture(t);
  const metadata = {
    a: { supportedMimeTypes: { 'video/mp4': true, 'video/webm': true } },
    b: { supportsVideo: false, supportedMimeTypes: { 'video/mp4': true } },
    c: { supportsVideo: true, supportedMimeTypes: { 'video/webm': true, 'video/mp4': false } },
  };
  for (const [id, entry] of f.pool.entries) entry.provider.modelInfo = () => metadata[id];
  const send = (parts) => f.router.dispatch(async () => poolLogin(), {}, { messages: [{ role: 'user', parts }] }, model);
  const mp4 = { type:'media', mediaType:'video/mp4', data:'Zg==' };
  const webm = { type:'media', mediaType:'video/webm', data:'Zg==' };
  assert.equal((await send([webm])).accountId, 'c');
  assert.equal((await send([webm, { type:'tool_result', media:[mp4] }])).accountId, 'a');
  f.pool.updateAccount('a', { enabled:false });
  await assert.rejects(send([mp4]), {status:400, code:'unsupported_video_input'});
  assert.deepEqual(f.visits, ['c','a']);
});

test('a temporarily unavailable catalog retries after backoff and never admits an unknown grant',async t=>{
  const f=fixture(t);
  let now=Date.now(), discoveries=0;
  f.pool.now=()=>now;
  f.proxy.bind('a',null);
  f.proxy.bind('b',null);
  const entry=f.pool.entries.get('c');
  entry.provider.listModels=async()=>{
    if (++discoveries===1) throw new Error('temporarily unavailable');
    return [model];
  };
  await assert.rejects(f.use(),{status:429});
  await assert.rejects(f.use(),{status:429});
  assert.equal(discoveries,1);
  assert.deepEqual(f.visits,[]);
  now+=6000;
  assert.equal((await f.use()).accountId,'c');
  assert.equal(discoveries,2);
});
