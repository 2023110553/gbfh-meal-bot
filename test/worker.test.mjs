import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import * as core from '../meal-core.mjs'

test('Telegram recipient ledger, previews, partial failure, retry and uncertain delivery', async () => {
  globalThis.__mealCore = core
  const source = (await readFile(new URL('../worker/index.mjs', import.meta.url), 'utf8'))
    .replace("import { DurableObject } from 'cloudflare:workers'", 'class DurableObject { constructor(ctx, env) { this.ctx=ctx; this.env=env } }')
    .replace("import { plan, notification, scheduledMeal } from '../meal-core.mjs'", 'const { plan, notification, scheduledMeal }=globalThis.__mealCore')
  const { Sender, default: worker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
  const records = new Map()
  let serial = Promise.resolve()
  const storage = { get: async k => records.get(k), put: async (k,v) => records.set(k,v), transaction: fn => {
    const next=serial.then(()=>fn(storage)); serial=next.catch(()=>{}); return next
  } }
  const token='123456789:fake_token_for_unit_test_only_123456'
  const env={ ADMIN_TOKEN:'test-admin', TELEGRAM_BOT_TOKEN:token, TELEGRAM_CHAT_IDS:'101,202', MEALS_URL:'https://menus.test' }
  const sender=new Sender({storage},env)
  env.SENDER={idFromName:()=>0,get:()=>({fetch:(url,init)=>sender.fetch(new Request(url,init))})}
  const originalFetch=globalThis.fetch, originalNow=Date.now
  let now=Date.parse('2026-12-18T06:00:01+09:00')
  Date.now=()=>now
  const date=core.kstDate(now)
  let calls=[], mode='ok', missing=false
  globalThis.fetch=async (url,options)=>{
    if(url==='https://menus.test')return Response.json(missing?{}:{[date]:{breakfast:['밥','(원산지:국내산)'],lunch:['rice'],dinner:['rice']}})
    assert.equal(new URL(url).hostname,'api.telegram.org')
    assert.equal(new URL(url).pathname,`/bot${token}/sendMessage`)
    const body=JSON.parse(options.body);calls.push(body)
    assert.equal(body.disable_notification,false)
    assert.equal(options.method,'POST')
    if(mode==='network'&&body.chat_id==='202')throw Error('secret '+token)
    if(mode==='malformed')return new Response('not-json')
    if(mode==='bad-ok')return Response.json({ok:true,result:{}})
    if(mode==='server-error')return Response.json({ok:false,error_code:500},{status:500})
    if(mode==='rate'&&body.chat_id==='202')return Response.json({ok:false,error_code:429,parameters:{retry_after:60}},{status:429})
    if(mode==='blocked'&&body.chat_id==='202')return Response.json({ok:false,error_code:403},{status:403})
    return Response.json({ok:true,result:{message_id:calls.length}})
  }
  const run=async(body={})=>{const response=await worker.fetch(new Request('https://worker',{method:'POST',headers:{Authorization:'Bearer test-admin'},body:JSON.stringify({meal:'breakfast',dryRun:false,...body})}),env);return {http:response.status,body:await response.json()}}
  const key=id=>`telegram/v1/${date}/breakfast/${id}`
  const reset=()=>{records.clear();calls=[];mode='ok';missing=false}
  try{
    assert.equal((await run({dryRun:true})).body.recipientCount,2);assert.equal(calls.length,0);assert.equal(records.size,0)
    records.set(`${date}/breakfast`,{status:'rejected',ntfyCode:42908})
    const batch=await Promise.all(Array.from({length:10},()=>run()))
    assert.equal(calls.length,2);assert.equal(records.get(key('101')).status,'accepted');assert.equal(records.get(key('202')).status,'accepted')
    assert.equal((await run()).body.status,'duplicate');assert.equal(calls.length,2)
    const before=JSON.stringify([...records]);const inspection=await run({inspect:true})
    assert.equal(inspection.body.records.length,2);assert.equal(JSON.stringify([...records]),before);assert.equal(calls.length,2)
    assert.equal((await run({probe:true})).body.status,'accepted');assert.equal(calls.length,4)
    assert.ok(calls.at(-1).text.startsWith('[TEST]'));assert.equal((await run({probe:true})).body.status,'duplicate')
    reset();mode='rate'
    const rejected=await run({probe:true,retryRejected:true});assert.equal(rejected.http,502)
    assert.equal(rejected.body.results[0].status,'accepted');assert.equal(rejected.body.results[1].telegramCode,429)
    await run({probe:true,retryRejected:true});assert.equal(calls.length,2)
    now+=61000;mode='ok';assert.equal((await run({probe:true,retryRejected:true})).body.status,'accepted')
    assert.equal(calls.length,3);assert.equal(calls.filter(x=>x.chat_id==='101').length,1)
    reset();mode='network';assert.equal((await run()).body.status,'uncertain');mode='ok'
    assert.equal((await run()).http,502);assert.equal(calls.length,2);assert.equal(records.get(key('202')).status,'uncertain')
    assert.ok(!JSON.stringify([...records]).includes(token))
    reset();mode='blocked';assert.equal((await run()).body.results[1].telegramCode,403);await run();assert.equal(calls.length,2)
    for(const kind of ['malformed','bad-ok','server-error']){reset();mode=kind;assert.equal((await run()).body.status,'uncertain');await run();assert.equal(calls.length,2)}
    reset();missing=true;assert.equal((await run()).http,409);assert.equal(calls.length,0);assert.equal(records.size,0)
    reset();env.TELEGRAM_BOT_TOKEN='invalid';assert.equal((await run()).body.stage,'telegram-config');assert.equal(calls.length,0);env.TELEGRAM_BOT_TOKEN=token
    reset();env.TELEGRAM_CHAT_IDS='101,101';assert.equal((await run()).body.status,'accepted');assert.equal(calls.length,1);env.TELEGRAM_CHAT_IDS='101,202'
    reset();now=Date.parse('2026-12-18T06:00:01+09:00')
    await worker.scheduled({scheduledTime:now},env);await worker.scheduled({scheduledTime:now+5*60000},env);assert.equal(calls.length,2)
    const prior=calls.length;await worker.scheduled({scheduledTime:now+15*60000},env);assert.equal(calls.length,prior)
    const unauth=await worker.fetch(new Request('https://worker',{method:'POST'}),env);assert.equal(unauth.status,401)
  }finally{Date.now=originalNow;globalThis.fetch=originalFetch;delete globalThis.__mealCore}
})
