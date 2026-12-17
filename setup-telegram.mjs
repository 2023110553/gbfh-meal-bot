import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { kstDate, notification } from './meal-core.mjs'

const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token ?? '')) throw Error('Run setup-telegram.ps1 and paste the BotFather token into its hidden prompt.')
const cwd = fileURLToPath(new URL('.', import.meta.url))
const wrangler = fileURLToPath(new URL('./node_modules/wrangler/bin/wrangler.js', import.meta.url))
if (!existsSync(wrangler)) throw Error('Run npm.cmd install first.')
function redact(value) { return String(value ?? '').split(token).join('[redacted]').replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[redacted]') }
async function api(method, body = {}) {
  let response, data
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    })
    data = await response.json()
  } catch { throw Error(`Telegram ${method}: network request failed. No automatic resend.`) }
  if (!response.ok || data.ok !== true) throw Error(`Telegram ${method} rejected (${data.error_code ?? response.status}): ${redact(data.description)}`)
  return data.result
}
function cli(args, input) {
  const result = spawnSync(process.execPath, [wrangler, ...args], { cwd, input, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0 || result.error) {
    console.error(redact(result.stderr)); console.error(redact(result.stdout))
    throw Error(`Cloudflare ${args[0]} failed. Existing setup is not confirmed.`)
  }
  if (args[0] === 'deploy' || args[0] === 'whoami' || args[0] === 'login') console.log(redact(result.stdout))
  return result.stdout
}

const readline = createInterface({ input: process.stdin, output: process.stdout })
try {
  const me = await api('getMe')
  const webhook = await api('getWebhookInfo')
  if (webhook.url) throw Error('This bot already uses a webhook. Create a dedicated meal bot; existing webhooks will not be removed.')
  console.log(`Bot verified: @${me.username}`)
  const recipientInput = (await readline.question('Number of people receiving private messages [2]: ')).trim() || '2'
  if (!/^[1-9]$/.test(recipientInput)) throw Error('Enter a number from 1 to 9.')
  const count = Number(recipientInput)
  console.log(`Each person: open https://t.me/${me.username} and press Start. Waiting up to 5 minutes.`)
  const candidates = new Map()
  let offset = 0
  const deadline = Date.now() + 5 * 60000
  while (candidates.size < count && Date.now() < deadline) {
    const updates = await api('getUpdates', { offset, timeout: 0, allowed_updates: ['message'] })
    for (const update of updates) {
      offset = Math.max(offset, update.update_id + 1)
      const message = update.message
      if (message?.chat?.type !== 'private' || !/^\/start(?:@\w+)?(?:\s|$)/.test(message.text ?? '')) continue
      const chat = message.chat
      if (!candidates.has(String(chat.id))) console.log(`Connected candidate ${candidates.size + 1}: ${chat.first_name ?? ''} ${chat.username ? '@' + chat.username : ''}`)
      candidates.set(String(chat.id), chat)
    }
    if (candidates.size < count) await new Promise(resolve => setTimeout(resolve, 3000))
  }
  if (candidates.size < count) throw Error('Not everyone pressed Start. No Cloudflare configuration was changed. Run setup again after both people press Start.')
  const entries = [...candidates.entries()]
  console.log('Choose the people to receive meal notifications:')
  entries.forEach(([,chat],index) => console.log(`${index + 1}: ${chat.first_name ?? ''} ${chat.username ? '@' + chat.username : ''}`))
  const selectedInput = await readline.question(`Enter ${count} recipient number(s), separated by commas: `)
  const indices = [...new Set(selectedInput.split(',').map(x => x.trim()))]
  if (indices.length !== count || indices.some(x => !/^\d+$/.test(x) || !entries[Number(x) - 1])) throw Error('Recipient selection was invalid. No Cloudflare configuration changed.')
  const ids = indices.map(x => entries[Number(x) - 1][0])
  // Verify menus before changing the delivery service.
  const mealsResponse = await fetch('https://raw.githubusercontent.com/2023110553/gbfh-meal-bot/main/meals.json', { cache: 'no-store', signal: AbortSignal.timeout(15000) })
  if (!mealsResponse.ok) throw Error('Cannot load current meals. Delivery was not switched.')
  const meals = await mealsResponse.json()
  const date = kstDate(Date.now())
  const meal = ['breakfast', 'lunch', 'dinner'].find(value => notification(meals, date, value))
  if (!meal) throw Error(`No usable menu for ${date}. Run sync-meals.ps1 before setup. Delivery was not switched.`)
  const identity = cli(['whoami'])
  if (/not authenticated|not logged in/i.test(identity)) {
    console.log('Authorize Cloudflare in the browser that opens, then return here.')
    cli(['login'])
  }
  // Values go through stdin rather than command arguments or a committed file.
  cli(['secret', 'put', 'TELEGRAM_BOT_TOKEN', '--config', 'wrangler.cron.jsonc'], token + '\n')
  cli(['secret', 'put', 'TELEGRAM_CHAT_IDS', '--config', 'wrangler.cron.jsonc'], ids.join(',') + '\n')
  cli(['deploy', '--config', 'wrangler.cron.jsonc'])
  const child = spawnSync(process.execPath, ['finish-worker-setup.mjs', '--init', '--diagnose', meal], { cwd, encoding: 'utf8', windowsHide: true })
  console.log(redact(child.stdout))
  if (child.status !== 0 || child.error) {
    console.error(redact(child.stderr))
    throw Error('Telegram deployment finished, but the real Worker test was not confirmed. Keep this output for diagnosis.')
  }
  console.log(`SETUP_COMPLETE: ${count} recipients configured. Check both phones for the [TEST] meal message.`)
} catch (error) {
  console.error(redact(error.message))
  process.exitCode = 1
} finally { readline.close() }
