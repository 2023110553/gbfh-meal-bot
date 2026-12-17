import { DurableObject } from 'cloudflare:workers'
import { plan, notification, scheduledMeal } from '../meal-core.mjs'

function safeError(error, env) {
  let message = String(error?.message ?? 'Unknown failure')
  for (const secret of [env.TELEGRAM_BOT_TOKEN, env.ADMIN_TOKEN, env.NTFY_TOPIC]) {
    if (secret) message = message.split(secret).join('[redacted]')
  }
  return message.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]').slice(0, 300)
}
function chatIds(env) {
  const ids = [...new Set(String(env.TELEGRAM_CHAT_IDS ?? '').split(',').map(x => x.trim()).filter(Boolean))]
  if (!ids.length || ids.length > 10 || ids.some(x => !/^-?\d+$/.test(x))) throw Error('Set TELEGRAM_CHAT_IDS to 1-10 numeric chat IDs.')
  return ids
}
function recordView(record) {
  if (!record) return null
  const { status, at, upstreamStatus, telegramCode, retryAt, attempts, traceId, messageId, reason } = record
  return { status, at, upstreamStatus, telegramCode, retryAt, attempts, traceId, messageId, reason }
}
export class Sender extends DurableObject {
  async deliver(item, meal, scheduled, manual, probe, retryRejected, recipient, recipientIndex, text) {
    const key = `telegram/v1/${probe ? 'probe/' : ''}${item.date}/${meal}/${recipient}`
    const traceId = crypto.randomUUID()
    const canRetry = record => (!manual || (probe && retryRejected)) && record?.status === 'rejected'
      && record.telegramCode === 429 && Date.now() >= record.retryAt && (record.attempts ?? 1) < 3
    const previous = await this.ctx.storage.get(key)
    if (previous && !canRetry(previous)) return { recipient: recipientIndex,
      status: previous.status === 'rejected' && previous.telegramCode === 429 ? 'deferred' : 'duplicate', record: recordView(previous) }
    if (!manual && plan(meal, scheduled, Date.now()).status !== 'ready') return { recipient: recipientIndex, status: 'late' }
    const reserved = await this.ctx.storage.transaction(async transaction => {
      const current = await transaction.get(key)
      if (current && !canRetry(current)) return current
      await transaction.put(key, { status: 'attempting', at: new Date().toISOString(), traceId, attempts: (current?.attempts ?? 0) + 1 })
      return null
    })
    if (reserved) return { recipient: recipientIndex, status: 'duplicate', record: recordView(reserved) }
    const finish = async fields => {
      const record = { ...(await this.ctx.storage.get(key)), at: new Date().toISOString(), ...fields }
      await this.ctx.storage.put(key, record)
      const result = { recipient: recipientIndex, ...recordView(record) }
      console.log(JSON.stringify({ provider: 'telegram', date: item.date, meal, probe, ...result }))
      return result
    }
    let response
    try {
      response = await fetch(`https://api.telegram.org/bot${this.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: recipient, text, disable_notification: false }), signal: AbortSignal.timeout(10000),
      })
    } catch { return finish({ status: 'uncertain', reason: 'telegram-network-result-unknown' }) }
    let body
    try { body = await response.json() } catch { return finish({ status: 'uncertain', upstreamStatus: response.status, reason: 'telegram-response-unreadable' }) }
    if (response.ok && body.ok === true && Number.isSafeInteger(body.result?.message_id)) {
      return finish({ status: 'accepted', upstreamStatus: response.status, messageId: body.result.message_id })
    }
    if (body.ok === false && Number.isInteger(body.error_code) && body.error_code >= 400 && body.error_code < 500) {
      const retrySeconds = Number(body.parameters?.retry_after)
      return finish({ status: 'rejected', upstreamStatus: response.status, telegramCode: body.error_code,
        reason: body.error_code === 403 ? 'bot-blocked-or-chat-forbidden' : body.error_code === 400 ? 'invalid-chat-or-message' : 'telegram-request-rejected',
        ...(body.error_code === 429 ? { retryAt: Date.now() + (Number.isFinite(retrySeconds) && retrySeconds >= 0 ? Math.max(1, retrySeconds) : 300) * 1000 } : {}),
      })
    }
    return finish({ status: 'uncertain', upstreamStatus: response.status, reason: 'telegram-result-not-confirmed' })
  }
  async fetch(request) {
    let stage = 'request'
    try {
      const { meal, scheduled, manual, dryRun, inspect, probe, retryRejected } = await request.json()
      const item = plan(meal, scheduled, Date.now(), manual)
      if (item.status !== 'ready') return Response.json(item)
      if (inspect) {
        const records = []
        for (const [index, recipient] of chatIds(this.env).entries()) {
          const key = `telegram/v1/${probe ? 'probe/' : ''}${item.date}/${meal}/${recipient}`
          records.push({ recipient: index + 1, record: recordView(await this.ctx.storage.get(key)) })
        }
        return Response.json({ status: 'record', provider: 'telegram', date: item.date, meal, records })
      }
      stage = 'github-fetch'
      const response = await fetch(this.env.MEALS_URL, { cache: 'no-store', signal: AbortSignal.timeout(10000) })
      if (!response.ok) return Response.json({ status: 'error', stage, upstreamStatus: response.status }, { status: 502 })
      stage = 'github-json'
      const data = await response.json()
      const message = notification(data, item.date, meal)
      if (!message) {
        console.error(JSON.stringify({ status: 'missing-menu', date: item.date, meal, latest: Object.keys(data).sort().at(-1) }))
        return Response.json({ status: 'missing-menu' }, { status: 409 })
      }
      stage = 'telegram-config'
      const recipients = chatIds(this.env)
      if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(this.env.TELEGRAM_BOT_TOKEN ?? '')) throw Error('Set TELEGRAM_BOT_TOKEN using setup-telegram.mjs.')
      const text = `${probe ? '[TEST] ' : ''}${message.title}\n\n${message.message}`
      if (text.length > 4096) throw Error('Telegram message exceeds 4096 characters.')
      if (dryRun) return Response.json({ status: 'preview', provider: 'telegram', ...message, text, recipientCount: recipients.length })
      stage = 'telegram-delivery'
      const results = []
      for (const [index, recipient] of recipients.entries()) results.push(await this.deliver(item, meal, scheduled, manual, probe, retryRejected, recipient, index + 1, text))
      const completed = results.every(x => x.status === 'accepted' || (x.status === 'duplicate' && x.record?.status === 'accepted'))
      const pending = results.every(x => x.status === 'accepted' || (x.status === 'duplicate' && ['accepted', 'attempting'].includes(x.record?.status)))
      const status = completed ? (results.some(x => x.status === 'accepted') ? 'accepted' : 'duplicate') : pending ? 'pending' : results.some(x => x.status === 'uncertain') ? 'uncertain' : 'incomplete'
      return Response.json({ status, provider: 'telegram', date: item.date, meal, results }, { status: completed ? 200 : pending ? 202 : 502 })
    } catch (error) {
      const result = { status: 'error', stage, message: safeError(error, this.env) }
      console.error(JSON.stringify(result))
      return Response.json(result, { status: 500 })
    }
  }
}
export default {
  async scheduled(event, env) {
    const minute = Math.floor(event.scheduledTime / 60000) * 60000
    for (const delay of [0, 5, 10]) {
      const scheduled = minute - delay * 60000
      const meal = scheduledMeal(scheduled)
      if (!meal) continue
      const response = await invoke(env, { meal, scheduled })
      console.log(await response.text())
      if (!response.ok) throw Error('Telegram scheduled delivery incomplete; inspect recipient records.')
      return
    }
    console.log('Skipped non-matching meal window')
  },
  async fetch(request, env) {
    if (!env.ADMIN_TOKEN || request.headers.get('Authorization') !== `Bearer ${env.ADMIN_TOKEN}`) return new Response('Unauthorized', { status: 401 })
    if (request.method !== 'POST') return new Response('POST required', { status: 405 })
    let body
    try { body = await request.json() } catch { return Response.json({ status: 'invalid-json' }, { status: 400 }) }
    if (!['breakfast', 'lunch', 'dinner'].includes(body.meal)) return Response.json({ status: 'invalid-meal' }, { status: 400 })
    return invoke(env, { meal: body.meal, scheduled: Date.now(), manual: true, dryRun: body.dryRun !== false, inspect: body.inspect === true, probe: body.probe === true, retryRejected: body.retryRejected === true })
  },
}
async function invoke(env, body) {
  try {
    const stub = env.SENDER.get(env.SENDER.idFromName('meal-sender'))
    return await stub.fetch('https://sender.internal', { method: 'POST', body: JSON.stringify(body) })
  } catch (error) { return Response.json({ status: 'error', stage: 'durable-object-rpc', message: safeError(error, env) }, { status: 500 }) }
}
