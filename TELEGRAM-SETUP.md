# Telegram meal notifications

The production Worker sends meals through the Telegram Bot API. It does not call ntfy. Existing meal collection and scheduled meal times are unchanged.

## One-time setup

1. Create a dedicated bot with [@BotFather](https://t.me/BotFather), using `/newbot`.
2. Install Telegram on both phones. Keep the bot token out of Git and ChatGPT messages.
3. In this checkout, run `npm.cmd install`, then:

```powershell
& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File .\setup-telegram.ps1
```

4. Paste the bot token into the hidden prompt. Choose 2 recipients. Each person opens the bot link printed by setup and presses Start.
5. Confirm the recipient numbers. If needed, authorize Cloudflare in the browser.

The helper validates the bot, recipients and current menu, stores TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_IDS as Cloudflare secrets, deploys with wrangler.cron.jsonc, registers the management credential, and sends one [TEST] meal through the actual Worker. Watch both phones for that message. A Telegram acceptance response confirms API acceptance, not that a popup appeared on each phone.

The helper will not remove another bot's webhook. Use a dedicated bot. Rerun setup if recipient enrollment times out. Do not run multiple setup instances for the same bot at the same time.

## Delivery behavior

- Each recipient has an independent date/meal delivery record. One recipient succeeding does not block delivery to another.
- Test records are separate from scheduled records. Old ntfy records are preserved but do not block Telegram.
- A Telegram message ID confirms acceptance. Explicit 429 rejections honor Telegram's retry_after, with existing scheduled-window retry checks.
- Network failures, unreadable replies and server failures have unknown delivery outcomes and are not blindly resent.
- The request sets disable_notification=false. Phone notification permissions, chat muting and Do Not Disturb still affect visible alerts.
- The old GitHub notification workflow is preview-only, with no scheduled sending. Cloudflare is the only sender.

## Inspection and preview

```powershell
node .\finish-worker-setup.mjs --inspect dinner
node .\finish-worker-setup.mjs --dry-run dinner
```

Inspect returns numbered recipient records without publishing a message. Dry-run fetches the current menu without publishing. The management API still uses the encrypted local ADMIN_TOKEN credential.

The existing schedule is breakfast 05:30/06:00 by season and calendar, lunch 10:30/11:00, dinner 17:00 KST. This transport migration does not change those times. Meal collection remains conditional on available dates and still needs the PC to run occasionally.

## Validation

`npm test` checks independent recipients, concurrent calls, duplicate prevention, old ntfy ledger isolation, probe isolation, 429 retry, partial failure, blocked bots and uncertain delivery. `npm run test:runtime` runs the Worker with a real workerd/SQLite Durable Object and mocked external APIs. Neither test suite sends real messages.
