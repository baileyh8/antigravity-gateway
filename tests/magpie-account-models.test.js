'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { accountModels } = require('../plugins/magpie/account-models');

test('the login catalog uses its bound exit and only the granted chat models', async () => {
  const login = { metadata: { routingId: 'slot' } };
  const entry = { account:{enabled:true}, supportedModels:new Set(['gemini-test','image-only']),
    provider:{modelInfo: () => ({ displayName:'Test',maxTokens:650000,maxOutputTokens:8192,supportsThinking:true })} };
  const pool = { entries:new Map([['slot',entry]]), isAccountHealthy:() => true, isCurrentEntry:() => true,
    discoverEntryModels:async candidate => {
      assert.equal(candidate,entry);
      assert.equal(held,true);
      return ['gemini-test','withdrawn'];
    } };
  let held = false;
  const proxies = { boundProxy: id => id === 'slot' && 'exit', holdBinding: (id, exit) => {
    assert.deepEqual([id,exit], ['slot','exit']);
    held = true;
    return () => { held = false; };
  } };
  assert.deepEqual(await accountModels(pool,proxies,login), {
    'gemini-test':{name:'Test',limit:{context:650000,output:8192},capabilities:{input:{text:true,image:false,video:false}},reasoning:true}
  });
  assert.equal(held,false);
  pool.isCurrentEntry = () => false;
  assert.deepEqual(await accountModels(pool,proxies,login), {});
  assert.equal(held,false);
  pool.discoverEntryModels = () => assert.fail('unexpected discovery');
  proxies.boundProxy = () => null;
  assert.deepEqual(await accountModels(pool,proxies,login), {});
  assert.deepEqual(await accountModels(pool,proxies,null), {});
});
