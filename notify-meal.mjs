import { readFile } from 'node:fs/promises'
import { kstDate, notification } from './meal-core.mjs'

// The Worker owns all actual delivery and duplicate protection.
if (!process.argv.includes('--preview')) throw Error('Use finish-worker-setup.mjs for delivery, or pass --preview here.')
const meal = process.env.MEAL
if (!['breakfast','lunch','dinner'].includes(meal)) throw Error('Set MEAL to breakfast, lunch or dinner.')
const date = kstDate(Date.now())
const data = JSON.parse(await readFile(new URL('./meals.json', import.meta.url), 'utf8'))
const message = notification(data, date, meal)
if (!message) throw Error(`No menu for ${date} (${meal}).`)
console.log(message.title, message.message)
