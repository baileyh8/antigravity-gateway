// Local acceptance provider. Only synthetic logins and loopback proxy receipts.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { createHash } from 'node:crypto'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const { AccountStore, AccountPool, ProxyManager, createPoolDispatch, createMagpieProvider, buildDirectRequest, SchemaWorkerPool, nativeCloudCodeFetch, resolveNativeBinary } =
  createRequire(import.meta.url)('./core.cjs')
const dir = os.homedir()
const model = 'gemini-fixture'
const models = [model, 'claude-fixture']
const drawer = 'gemini-3.1-flash-image'
const fixturePNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQ77gDAAJ9AZRCh53sAAAAAElFTkSuQmCC'
const ids = ['A', 'B', 'C']
const schemas = new SchemaWorkerPool({}, fileURLToPath(new URL('./schema-worker.cjs', import.meta.url)))
const signature = Buffer.from(crypto.randomUUID()).toString('base64')
const record = (file, event) => fs.appendFileSync(path.join(dir, file), JSON.stringify(event) + '\n')
const store = new AccountStore({ configDir: dir })
let core

async function start() {
  const proxies = new ProxyManager({ configDir: dir, requireBinding: true })
  process.env.ANTIGRAVITY_NATIVE_TRANSPORT_PATH = resolveNativeBinary({
    packageDir: path.dirname(fileURLToPath(import.meta.url)), cacheDir: path.join(dir, 'native')
  })
  for (const id of ids) {
    const server = http.createServer((req, res) => {
      const tag = req.url.split('/').pop()
      record('exits.jsonl', { id, tag })
      res.end(id)
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    proxies.upsert({ id, url: 'http://127.0.0.1:' + server.address().port })
    proxies.bind(id, id)
  }
  const pool = new AccountPool({ store, proxyManager: proxies, providerFactory: account => ({
    listModels: async () => models,
    modelCatalog: () => account.id === 'B' ? [...models, drawer] : models,
    imageModelCatalog: () => account.id === 'B' ? [drawer] : [],
    async generateImage(request, {signal}) {
      if (account.id !== 'B' || request.model !== drawer) throw Error('wrong image grant')
      if (request.prompt.endsWith('-edit') && (request.images.length !== 1 || request.images[0].data !== fixturePNG)) {
        throw Error('reference bytes changed')
      }
      const response = await proxies.accountFetch(account.id, nativeCloudCodeFetch)(
        'http://cloudcode-pa.googleapis.com/test/' + encodeURIComponent(request.prompt), {signal})
      if (!response.ok || await response.text() !== account.id) throw Error('wrong image exit')
      return {model:drawer, data:fixturePNG, mimeType:'image/png', usage:{input_tokens:10,output_tokens:2,total_tokens:12}}
    },
    modelInfo: id => ({ maxTokens: 8192, maxOutputTokens: 128, supportsImages: id === model, supportsVideo: id === model }),
    send: async (normalized, _model, {signal}) => {
      const parts = normalized.messages.flatMap(message => message.parts)
      const receipt = parts.find(part => part.type === 'tool_result')
      const tag = receipt ? 'signed-continuation' : normalized.messages.at(-1).text
      record('admitted.jsonl', {id: account.id, tag})
      if (tag.startsWith('gate-')) {
        const until = Date.now() + 12000
        while (!fs.existsSync(path.join(dir, 'release'))) {
          signal.throwIfAborted()
          if (Date.now() > until) throw Error('test gate timed out')
          await new Promise(resolve => setTimeout(resolve, 15))
        }
      }
      const response = await proxies.accountFetch(account.id, nativeCloudCodeFetch)(
        'http://cloudcode-pa.googleapis.com/test/' + encodeURIComponent(tag), {signal})
      const actual = await response.text()
      if (!response.ok || actual !== account.id) throw Error('wrong bound exit')
      const usage = {input_tokens: 10, cache_read_tokens: 4, output_tokens: 2, total_tokens: 12}
      if (tag === 'image-input') {
        const media = parts.filter(p => p.type === 'media')
        if (media.length !== 1 || media[0].mediaType !== 'image/png' || !media[0].data) throw Error('expected one inline PNG')
        const digest = createHash('sha256').update(Buffer.from(media[0].data, 'base64')).digest('hex')
        return {text: digest, toolCalls: [], usage}
      }
      if (tag.startsWith('video-')) {
        const wire = buildDirectRequest(normalized, _model, 'fixture-project', 'fixture-video')
        const media = wire.request.contents.flatMap(message => message.parts).filter(part => part.inlineData)
        if (media.length !== 1 || media[0].inlineData.mimeType !== 'video/mp4') throw Error('expected one inline MP4')
        const digest = createHash('sha256').update(Buffer.from(media[0].inlineData.data, 'base64')).digest('hex')
        return {text: digest, toolCalls: [], usage}
      }
      if (tag === 'signed-tool') {
        return {text: '', toolCalls: [{id:'call_test',name:'read_meter',arguments:{slot:7},thoughtSignature:signature}],usage}
      }
      if (receipt) {
        const calls = parts.filter(p => p.type === 'tool_call')
        if (calls.length !== 1 || parts.filter(p => p.type === 'tool_result').length !== 1 ||
            calls[0].thoughtSignature !== signature || calls[0].arguments.slot !== 7 ||
            calls[0].name !== 'read_meter' || calls[0].id !== receipt.id || receipt.content !== 'fixture-ack') {
          throw Error('tool receipt or signature changed')
        }
      }
      return {text: actual, toolCalls: [], usage}
    }
  }) })
  let snapshots = {}
  const lookup = id => snapshots[id]
  pool.quotaManager = {peek: lookup, get: lookup, getSchedulingSnapshot: lookup}
  const routing = createPoolDispatch(pool, proxies)
  function loadQuotas() {
    const fractions = JSON.parse(fs.readFileSync(path.join(dir, 'quota.json'), 'utf8'))
    snapshots = Object.fromEntries(ids.map(id => [id, {groups:[{id:'gemini',
      buckets:['5h','weekly'].map((window, i) => ({window,remainingFraction:fractions[id][i]}))}, {id:'3p',buckets:[{window:'weekly',remainingFraction:.80}]}]}]))
  }
  const dispatch = routing.dispatch
  routing.dispatch = (...args) => { loadQuotas(); return dispatch(...args) }
  return {pool, proxies, schemas, routing, loadQuotas}
}

export const RoutingAcceptance = async () => { const provider = createMagpieProvider(async () => {
  const runtime = await (core ??= start())
  if (fs.existsSync(path.join(dir, 'quota.json'))) runtime.loadQuotas()
  return runtime
}, [{
  type:'api',label:'Test login',keyless:true,prompts:[{type:'text',key:'id',message:'Fixture ID'}],
  async authorize({id}) {
    if (![...ids,'POOL'].includes(id)) return {type:'failed'}
    if (id === 'POOL') return {type:'success',key:'fixture-pool',metadata:{email:'AGY 账号池',kind:'pool',routingId:'agy-account-pool'}}
    const email = id.toLowerCase() + '@example.invalid'
    store.save({id,email,enabled:true,accessToken:'synthetic'})
    return {type:'success',key:'fixture-'+id,metadata:{email,routingId:id}}
  }
}])
 const list = provider.provider.models
 provider.provider.models = async (...args) => {
   const result = await list(...args)
   record('catalog.jsonl',{kind:args[1]?.auth?.metadata,models:Object.keys(result),entries:core ? [...(await core).pool.entries.keys()] : []})
   return result
 }
 return provider
}
