import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import * as core from '../meal-core.mjs'
test('scheduled retry boundaries, rejection recovery and delivery safety',async()=>{
 let source=await readFile(new URL('../worker/index.mjs',import.meta.url),'utf8')
 source=source.replace("import { DurableObject } from 'cloudflare:workers'","class DurableObject { constructor(ctx,env) {this.ctx=ctx;this.env=env} }")
 source=source.replace("import { plan, notification, scheduledMeal } from '../meal-core.mjs'","const {plan,notification,scheduledMeal}=globalThis.__retryCore")
 globalThis.__retryCore=core
 const module=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))
 const originalFetch=globalThis.fetch, originalNow=Date.now
 const target=Date.parse('2026-11-30T17:00:00+09:00')
 let now=target, publishes=0, invoked=0, mode='short', serial=Promise.resolve()
 const records=new Map()
 const storage={get:async key=>records.get(key),put:async(key,value)=>records.set(key,value),transaction:fn=>{const p=serial.then(()=>fn(storage));serial=p.catch(()=>{});return p}}
 const sender=new module.Sender({storage},{MEALS_URL:'https://menus.test',NTFY_TOPIC:'a-valid-test-topic-1234'})
 const env={SENDER:{idFromName:()=>0,get:()=>({fetch:async(url,init)=>{invoked++;return sender.fetch(new Request(url,init))}})}}
 const key='2026-11-30/dinner'
 const reset=(kind)=>{records.clear();publishes=0;invoked=0;mode=kind;now=target}
 const run=(minutes)=>{now=target+minutes*60000+1000;return module.default.scheduled({scheduledTime:target+minutes*60000+500},env)}
 globalThis.fetch=async(url)=>{
  if(url!=='https://ntfy.sh')return Response.json({'2026-11-30':{dinner:['rice']},'2026-12-01':{dinner:['rice']}})
  publishes++
  if(mode==='timeout')throw Error('connection lost')
  if(mode==='http500')return new Response('',{status:500})
  if(mode==='long'||mode==='always'||(mode==='short'&&publishes===1)){
   return Response.json({code:42908},{status:429,headers:{'Retry-After':mode==='long'?'67298':'60','RateLimit':'"messages";r=0;t=60','RateLimit-Policy':'"messages";q=250;w=86400'}})
  }
  return Response.json({id:'accepted'},{headers:{RateLimit:'"messages";r=210;t=40000','RateLimit-Policy':'"messages";q=250;w=86400'}})
 }
 Date.now=()=>now
 try{
  await assert.rejects(run(0));assert.equal(records.get(key).status,'rejected')
  now=target+30000
  const early=await sender.fetch(new Request('https://sender',{method:'POST',body:JSON.stringify({meal:'dinner',scheduled:target})}))
  assert.equal((await early.json()).status,'deferred');assert.equal(publishes,1)
  await run(5);await run(10)
  assert.equal(publishes,2);assert.equal(records.get(key).status,'accepted');assert.equal(records.get(key).attempts,2)
  assert.equal(records.get(key).rateLimitPolicy,'"messages";q=250;w=86400')
  reset('long');await assert.rejects(run(0));await run(5);await run(10)
  assert.equal(publishes,1);assert.equal(records.get(key).retryDisposition,'retry-after-outside-window')
  assert.equal(records.get(key).deliveryWindowEnd,target+900000)
  const before=invoked;await run(15);assert.equal(invoked,before)
  reset('always');for(const minute of [0,5,10])await assert.rejects(run(minute))
  assert.equal(publishes,3);assert.equal(records.get(key).retryDisposition,'attempt-limit')
  reset('timeout');await assert.rejects(run(0));await run(5);assert.equal(publishes,1);assert.equal(records.get(key).status,'uncertain')
  reset('http500');await assert.rejects(run(0));await run(5);assert.equal(publishes,1)
  reset('ok');await run(0)
  now=target+86400000+1000
  await module.default.scheduled({scheduledTime:target+86400000},env)
  assert.equal(publishes,2);assert.equal(records.get('2026-12-01/dinner').status,'accepted')
 }finally{globalThis.fetch=originalFetch;Date.now=originalNow;delete globalThis.__retryCore}
})
