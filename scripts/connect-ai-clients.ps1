<#
.SYNOPSIS
  Wires up Brain Locker for Claude Code and Codex CLI in one shot:
    - installs or updates global system instructions in ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md
    - registers the /mcp endpoint as an MCP server; you approve each app by signing in, in your browser

.USAGE
  iex "& { $(irm <raw-url>/scripts/connect-ai-clients.ps1) } -WorkerUrl https://YOUR-WORKER-URL"
#>

param(
  [string]$WorkerUrl
)

$ErrorActionPreference = "Stop"

$RawBase = "https://raw.githubusercontent.com/hodylabs/brainlocker/main"

if ([string]::IsNullOrWhiteSpace($WorkerUrl)) {
  $WorkerUrl = Read-Host "Enter the address of your Brain Locker (e.g. https://your-worker.workers.dev)"
}

$WorkerUrl = $WorkerUrl.TrimEnd("/")

if ($WorkerUrl -notmatch '^(https://|http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$))') {
  Write-Error "Worker URL must start with https:// (got: $WorkerUrl)"
  exit 1
}

$McpUrl = "$WorkerUrl/mcp"

Write-Host "Worker URL: $WorkerUrl"
Write-Host "MCP endpoint: $McpUrl"
Write-Host ""

function Resolve-InstructionBlockHelper {
  $localHelper = Join-Path $PSScriptRoot "instruction-block.mjs"
  if (Test-Path $localHelper) {
    return $localHelper
  }

  $tmp = [System.IO.Path]::GetTempFileName()
  Invoke-RestMethod -Uri "$RawBase/scripts/instruction-block.mjs" -OutFile $tmp
  return $tmp
}

$InstructionBlockHelper = Resolve-InstructionBlockHelper
$RemoveTempHelper = $InstructionBlockHelper -ne (Join-Path $PSScriptRoot "instruction-block.mjs")

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "node is required to install or update Brain Locker instructions."
  exit 1
}

function Apply-Instructions {
  param(
    [string]$TargetFile,
    [string]$SourcePath,
    [string]$Label
  )

  $dir = Split-Path -Parent $TargetFile
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  if (-not (Test-Path $TargetFile)) { New-Item -ItemType File -Path $TargetFile -Force | Out-Null }

  try {
    $body = Invoke-RestMethod -Uri "$RawBase/$SourcePath" -ErrorAction Stop
  } catch {
    Write-Warning "[$Label] Could not fetch instruction body from $RawBase/$SourcePath - skipping."
    return
  }

  try {
    $action = $body | node $InstructionBlockHelper $TargetFile
  } catch {
    Write-Warning "[$Label] Failed to update instructions in $TargetFile - skipping."
    return
  }

  switch ($action) {
    "updated" {
      Write-Host "[$Label] Updated instructions in $TargetFile"
    }
    "updated-legacy" {
      Write-Host "[$Label] Updated instructions in $TargetFile (replaced legacy block; backup at ${TargetFile}.bak)"
    }
    "appended-legacy-kept" {
      Write-Host "[$Label] Appended instructions to $TargetFile"
      Write-Host "[$Label] An older Brain Locker block is still in that file. We could not tell where it ended, so nothing was deleted - please remove the old copy by hand."
    }
    "appended" {
      Write-Host "[$Label] Appended instructions to $TargetFile"
    }
    default {
      Write-Host "[$Label] Installed instructions in $TargetFile"
    }
  }
}

Write-Host "-- Global instructions --"
Apply-Instructions -TargetFile (Join-Path $env:USERPROFILE ".claude\CLAUDE.md") -SourcePath "AI_Instructions/CLAUDE_INSTRUCTIONS.md" -Label "Claude Code"
Apply-Instructions -TargetFile (Join-Path $env:USERPROFILE ".codex\AGENTS.md") -SourcePath "AI_Instructions/CODEX_INSTRUCTIONS.md" -Label "Codex CLI"

if ($RemoveTempHelper -and (Test-Path $InstructionBlockHelper)) {
  Remove-Item -Force $InstructionBlockHelper
}
Write-Host ""

Write-Host "-- MCP server registration (you sign in from your browser) --"

if (Get-Command claude -ErrorAction SilentlyContinue) {
  $alreadyRegistered = $false
  try { claude mcp get brainlocker *> $null; $alreadyRegistered = ($LASTEXITCODE -eq 0) } catch { $alreadyRegistered = $false }

  if ($alreadyRegistered) {
    Write-Host "[Claude Code] 'brainlocker' MCP server is already registered - skipping."
  } else {
    try {
      claude mcp add --transport http --scope user brainlocker $McpUrl
      if ($LASTEXITCODE -ne 0) { throw "claude mcp add exited with code $LASTEXITCODE" }
      Write-Host "[Claude Code] Registered 'brainlocker'. Now sign in: claude mcp login brainlocker"
    } catch {
      Write-Warning "[Claude Code] Failed to register 'brainlocker' - you can add it manually with:`n  claude mcp add --transport http --scope user brainlocker `"$McpUrl`""
    }
  }
} else {
  Write-Host "[Claude Code] 'claude' CLI not found on PATH - skipping."
}

if (Get-Command codex -ErrorAction SilentlyContinue) {
  $alreadyRegistered = $false
  try { codex mcp get brainlocker *> $null; $alreadyRegistered = ($LASTEXITCODE -eq 0) } catch { $alreadyRegistered = $false }

  if ($alreadyRegistered) {
    Write-Host "[Codex CLI] 'brainlocker' MCP server is already registered - skipping."
  } else {
    try {
      codex mcp add brainlocker --url $McpUrl
      if ($LASTEXITCODE -ne 0) { throw "codex mcp add exited with code $LASTEXITCODE" }
      Write-Host "[Codex CLI] Registered 'brainlocker' and started the sign-in."
    } catch {
      Write-Warning "[Codex CLI] Failed to register 'brainlocker' - you can add it manually with:`n  codex mcp add brainlocker --url `"$McpUrl`"`nIf it was added but the sign-in failed, run:`n  codex mcp login brainlocker"
    }
  }
} else {
  Write-Host "[Codex CLI] 'codex' CLI not found on PATH - skipping."
}

Write-Host ""
Write-Host "-- Done --"
Write-Host "Reminders:"
Write-Host "  - Each app opens Brain Locker in your browser. Sign in there the way you always do, with your"
Write-Host "    passkey or your company sign-in, check that the page names the app you are connecting, and"
Write-Host "    approve it. No password or key goes into the app."
Write-Host "    To sign in later or again:"
Write-Host "      claude mcp login brainlocker"
Write-Host "      codex mcp login brainlocker"
Write-Host "  - Also using Cursor? Paste AI_Instructions/CURSOR_INSTRUCTIONS.md into Customize -> Rules as a user rule,"
Write-Host "    or run this in a project folder to add the rule to that project only:"
Write-Host '    New-Item -ItemType Directory -Force -Path ".cursor\rules" | Out-Null'
Write-Host "    Invoke-WebRequest -Uri `"$RawBase/.cursor/rules/brainlocker-memory.mdc`" -OutFile `".cursor\rules\brainlocker-memory.mdc`""
Write-Host "  - Also using the ChatGPT or Claude apps? Paste AI_Instructions/CHATGPT_INSTRUCTIONS.md into ChatGPT's"
Write-Host "    Settings -> Personalization -> Custom instructions, and AI_Instructions/CLAUDE_INSTRUCTIONS.md into the"
Write-Host "    instructions field in Claude's settings. ChatGPT Free and Go take 1,500 characters, too few for that file."
Write-Host "  - Also using the Gemini app? Paste AI_Instructions/GEMINI_INSTRUCTIONS.md into Settings -> Personal Intelligence ->"
Write-Host "    Instructions for Gemini."
Write-Host "  - Run this script again after you update Brain Locker, to refresh the instructions."
