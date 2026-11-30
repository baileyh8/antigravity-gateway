// Local acceptance provider. Only synthetic logins and loopback proxy receipts.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const { AccountStore, AccountPool, ProxyManager, createAccountRouting, nativeCloudCodeFetch, resolveNativeBinary } =
  createRequire(import.meta.url)('./core.cjs')
const dir = os.homedir()
const model = 'gemini-fixture'
const models = [model, 'claude-fixture']
const ids = ['A', 'B', 'C']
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
    send: async ({tag}, _model, {signal}) => {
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
      return {text: actual, toolCalls: [], usage: {input_tokens: 10, output_tokens: 2, total_tokens: 12}}
    }
  }) })
  let snapshots
  const lookup = id => snapshots[id]
  pool.quotaManager = {peek: lookup, get: lookup, getSchedulingSnapshot: lookup}
  const routing = createAccountRouting(pool, proxies)
  return {routing, loadQuotas() {
    const fractions = JSON.parse(fs.readFileSync(path.join(dir, 'quota.json'), 'utf8'))
    snapshots = Object.fromEntries(ids.map(id => [id, {groups:[{id:'gemini',
      buckets:['5h','weekly'].map((window, i) => ({window,remainingFraction:fractions[id][i]}))}, {id:'3p',buckets:[{window:'weekly',remainingFraction:.80}]}]}]))
  }}
}

function reply(body, text) {
  const usage = {prompt_tokens:10,completion_tokens:2,total_tokens:12}
  const base = {id:'chatcmpl-'+crypto.randomUUID(),model:body.model,created:Math.floor(Date.now()/1000)}
  if (!body.stream) return Response.json({...base,object:'chat.completion',choices:[{
    index:0,message:{role:'assistant',content:text},finish_reason:'stop'}],usage})
  const chunks = [{choices:[{index:0,delta:{role:'assistant',content:text},finish_reason:null}]},
    {choices:[{index:0,delta:{},finish_reason:'stop'}]},{choices:[],usage}]
  return new Response(chunks.map(c=>'data: '+JSON.stringify({...base,object:'chat.completion.chunk',...c})+'\n\n').join('')
    +'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
}

export const RoutingAcceptance = async () => ({
  config: async cfg => {
    cfg.provider ??= {}
    cfg.provider.agyembedded = {name:'AGY routing test',npm:'@ai-sdk/openai-compatible',
      api:'http://127.0.0.1:1/v1',models:Object.fromEntries(models.map(id=>[id,{name:id,limit:{context:8192,output:128}}]))}
  },
  auth: {
    provider:'agyembedded',
    methods:[{type:'api',label:'Test login',keyless:true,prompts:[{type:'text',key:'id',message:'Fixture ID'}],
      authorize:async ({id})=>{
        if (!ids.includes(id)) return {type:'failed'}
        const email = id.toLowerCase()+'@example.invalid'
        store.save({id,email,enabled:true,accessToken:'synthetic'})
        return {type:'success',key:'fixture-'+id,metadata:{email,routingId:id}}
      }}],
    async selectAccount(input) {
      const {routing,loadQuotas} = await (core ??= start())
      loadQuotas()
      const result = await routing.selectAccount(input)
      record('plans.jsonl',{session:input.session,model:input.model,status:result.status || 200})
      return result
    },
    async cancelSelection(ticket) { (await core)?.routing.cancelSelection(ticket) },
    loader: async getAuth => ({baseURL:'http://127.0.0.1:1/v1',fetch:async (_url, init)=>{
      const body=JSON.parse(init.body)
      const {routing}=await (core ??= start())
      const result=await routing.dispatch(getAuth,init.headers,{tag:body.messages.at(-1).content},body.model,{signal:init.signal})
      return reply(body,result.text)
    }})
  }
})
