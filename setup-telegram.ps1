$ErrorActionPreference = 'Stop'
$secure = Read-Host 'Paste the token from @BotFather (hidden)' -AsSecureString
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
$previousToken = $env:TELEGRAM_BOT_TOKEN
try {
    $env:TELEGRAM_BOT_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    & node (Join-Path $PSScriptRoot 'setup-telegram.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'Telegram setup did not finish. Read the message above.' }
} finally {
    $env:TELEGRAM_BOT_TOKEN = $previousToken
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
