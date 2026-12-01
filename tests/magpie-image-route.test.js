'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRuntime } = require('../plugins/magpie/runtime');
const { poolLogin } = require('../plugins/magpie/pool-identity');
const { createMagpieProvider } = require('../plugins/magpie/provider');
const { CAPTURED_IMAGE_MODEL: drawer } = require('../src/image-model-config');
const { DirectAntigravityProvider } = require('../src/direct-provider');
const { createChatFetch } = require('../plugins/magpie/chat-fetch');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQ77gDAAJ9AZRCh53sAAAAAElFTkSuQmCC';
const base = 'https://agy-embedded.invalid/v1';
const json = body => ({ method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const draw = (loader, options) => loader.fetch(base + '/images/generations', json({model:drawer, prompt:'draw', ...options}));

test('Magpie lists the enabled account-granted drawer independently of its chat list, charges the real account, and preserves reference bytes', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-image-route-'));
  const runtime = await createRuntime({ dataDir });
  t.after(async () => { await runtime.close(); fs.rmSync(dataDir, { force: true, recursive: true }); });
  runtime.quota.stop();
  runtime.quota.refreshAccount = async () => {};
  runtime.proxies.upsert({id:'fixture', url:'http://127.0.0.1:1'});
  runtime.store.save({id:'a', enabled:true, accessToken:'fixture', email:'a@example.invalid'});
  runtime.pool.reload();
  runtime.proxies.bind('a', 'fixture');
  const actual = runtime.pool.entries.get('a').provider;
  let granted = true;
  actual.modelCatalog = () => ['gemini-test', drawer];
  actual.listModels = async () => ['gemini-test'];
  actual.imageModelCatalog = () => granted ? [drawer] : [];
  const calls = [];
  actual.generateImage = async (payload, options) => {
    calls.push(payload);
    assert.equal(options.singleAttempt, true);
    assert.throws(() => runtime.proxies.bind('a', null), {status:409});
    return { data: png, mimeType: 'image/png', usage: { input_tokens:10, output_tokens:2, total_tokens:12 } };
  };
  const provider = createMagpieProvider(async () => runtime, []);
  const list = () => provider.provider.models(null, {auth:poolLogin()});
  const loader = await provider.auth.loader(async () => poolLogin());
  const caps = (await list())[drawer].capabilities;
  assert.deepEqual(caps.output, {image:true, text:false});
  assert.deepEqual(caps.input, {text:true, image:true});
  const generated = await draw(loader, {size:'1536x1024', response_format:'b64_json'});
  assert.equal(generated.status, 200);
  const body = await generated.json();
  assert.deepEqual(body.data, [{b64_json:png, media_type:'image/png'}]);
  assert.equal(body.usage.output_tokens, 2);
  const form = new FormData();
  for (const [k,v] of Object.entries({model:drawer,prompt:'edit',n:'1',size:'1024x1536'})) form.append(k,v);
  form.append('image[]', new Blob([Buffer.from(png, 'base64')], {type:'image/png'}), 'synthetic.png');
  const edited = await loader.fetch(base+'/images/edits', {method:'POST', body:form});
  assert.equal(edited.status, 200);
  assert.deepEqual((await edited.json()).data[0], body.data[0]);
  assert.deepEqual(calls, [
    {prompt:'draw', model:drawer, images:[], aspectRatio:'3:2'},
    {prompt:'edit', model:drawer, images:[{mimeType:'image/png', data:png}], aspectRatio:'2:3'}
  ]);
  await runtime.log.flush();
  const rows = runtime.log.query({model:drawer}).items;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row=>row.output), [2,2]);
  assert.ok(rows.every(row=>row.account==='a' && row.status===200 && row.ttftMs==null));
  const quota = await provider.auth.loader(async () => ({metadata:{routingId:'a'}}));
  assert.equal((await draw(quota)).status, 403);
  assert.equal((await loader.fetch(base+'/chat/completions', json({model:drawer, messages:[]}))).status, 400);
  runtime.modelSettings.update(drawer, {enabled:false});
  assert.deepEqual(Object.keys(await list()), ['gemini-test']);
  assert.equal((await draw(loader)).status, 404);
  runtime.modelSettings.update(drawer, {enabled:true});
  granted = false;
  assert.deepEqual(Object.keys(await list()), ['gemini-test']);
  assert.equal((await draw(loader)).status, 403);
  assert.equal(calls.length, 2);
  granted = true;
  const acquire = runtime.pool.acquireManaged.bind(runtime.pool);
  runtime.pool.acquireManaged = async (...args) => {
    const lease = await acquire(...args);
    runtime.modelSettings.update(drawer, {enabled:false});
    return lease;
  };
  assert.equal((await draw(loader)).status, 404);
  runtime.pool.acquireManaged = acquire;
  runtime.modelSettings.update(drawer, {enabled:true});
  assert.equal(calls.length, 2);
  actual.generateImage = async () => ({data:'synthetic text', mimeType:'image/png'});
  assert.equal((await draw(loader)).status, 502);
  assert.equal(runtime.proxies.bindingUsers.size, 0);
});

test('invalid images requests never reach a provider', async () => {
  let calls = 0;
  const loader = {fetch:createChatFetch({dispatch:async()=>{ calls++; }}, async()=>poolLogin())};
  for (const opts of [{model:'gemini-test'}, {n:2}, {prompt:'  '}, {size:'0x0'}, {quality:'high'},
    {size:'1024x1536', aspect_ratio:'1:1'}, {images:['https://example.invalid/private']}]) {
    assert.equal((await draw(loader, opts)).status, 400, JSON.stringify(opts));
  }
  assert.equal((await draw(loader, {prompt:'x'.repeat(1024*1024)})).status, 413);
  const form = new FormData();
  form.append('model', drawer);
  form.append('prompt', 'edit');
  form.append('mask', new Blob(['fixture'], {type:'image/png'}), 'mask.png');
  const edited = await loader.fetch(base+'/images/edits', {method:'POST', body:form});
  assert.equal(edited.status, 400);
  assert.equal(calls, 0);
});

test('an embedded draw returns the first HTTP refusal and retry hint with no repeat or alternate endpoint', async () => {
  const requests = [];
  const upstream = new DirectAntigravityProvider({maxRetries:2, fetchImpl:async url => {
    requests.push(url);
    return new Response(JSON.stringify({error:{message:'temporarily unavailable'}}), {status:429, headers:{'retry-after':'65'}});
  }});
  upstream.access = async () => 'fixture';
  upstream.project = async () => 'fixture';
  await assert.rejects(upstream.generateImage({model:drawer, prompt:'draw'}, {singleAttempt:true}), {
    status:429, retryAfterMs:65000,
  });
  assert.equal(requests.length, 1);
});
