#!/usr/bin/env bash
# Wires up Brain Locker for Claude Code and Codex CLI in one shot:
#   - installs or updates global system instructions in ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md
#   - registers the /mcp endpoint as an MCP server; you approve each app by signing in, in your browser
#
# Usage:
#   curl -fsSL <raw-url>/scripts/connect-ai-clients.sh | bash -s -- https://YOUR-WORKER-URL

set -euo pipefail

RAW_BASE="https://raw.githubusercontent.com/hodylabs/brainlocker/main"

WORKER_URL="${1:-}"

if [[ -z "$WORKER_URL" ]]; then
  read -rp "Enter the address of your Brain Locker (e.g. https://your-worker.workers.dev): " WORKER_URL
fi

# Trim trailing slash(es)
while [[ "$WORKER_URL" == */ ]]; do WORKER_URL="${WORKER_URL%/}"; done

HTTPS_OR_LOCAL='^(https://|http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$))'
if [[ ! "$WORKER_URL" =~ $HTTPS_OR_LOCAL ]]; then
  echo "Error: worker URL must start with https:// (got: $WORKER_URL)" >&2
  exit 1
fi

MCP_URL="${WORKER_URL}/mcp"

echo "Worker URL: $WORKER_URL"
echo "MCP endpoint: $MCP_URL"
echo

fetch() {
  curl -fsSL "$1"
}

resolve_instruction_block_helper() {
  local script_path="${BASH_SOURCE[0]:-}"
  if [[ -n "$script_path" && "$script_path" != "-" && -f "$script_path" ]]; then
    local local_helper
    local_helper="$(cd "$(dirname "$script_path")" && pwd)/instruction-block.mjs"
    if [[ -f "$local_helper" ]]; then
      INSTRUCTION_BLOCK_HELPER="$local_helper"
      return
    fi
  fi

  INSTRUCTION_BLOCK_HELPER="$(mktemp)"
  fetch "${RAW_BASE}/scripts/instruction-block.mjs" > "$INSTRUCTION_BLOCK_HELPER"
  FETCHED_INSTRUCTION_BLOCK_HELPER="$INSTRUCTION_BLOCK_HELPER"
}

FETCHED_INSTRUCTION_BLOCK_HELPER=""
INSTRUCTION_BLOCK_HELPER=""
resolve_instruction_block_helper
if [[ -n "$FETCHED_INSTRUCTION_BLOCK_HELPER" ]]; then
  trap 'rm -f "$FETCHED_INSTRUCTION_BLOCK_HELPER"' EXIT
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required to install or update Brain Locker instructions." >&2
  exit 1
fi

# ─── Install or refresh instructions ────────────────────────────────────────
apply_instructions() {
  local target_file="$1"
  local source_path="$2"
  local label="$3"

  mkdir -p "$(dirname "$target_file")"
  touch "$target_file"

  local body
  if ! body="$(fetch "${RAW_BASE}/${source_path}")"; then
    echo "[$label] Could not fetch instruction body from ${RAW_BASE}/${source_path} — skipping." >&2
    return
  fi

  local action
  if ! action="$(printf '%s' "$body" | node "$INSTRUCTION_BLOCK_HELPER" "$target_file")"; then
    echo "[$label] Failed to update instructions in $target_file — skipping." >&2
    return
  fi

  case "$action" in
    updated)
      echo "[$label] Updated instructions in $target_file"
      ;;
    updated-legacy)
      echo "[$label] Updated instructions in $target_file (replaced legacy block; backup at ${target_file}.bak)"
      ;;
    appended)
      echo "[$label] Appended instructions to $target_file"
      ;;
    appended-legacy-kept)
      echo "[$label] Appended instructions to $target_file"
      echo "[$label] An older Brain Locker block is still in that file. We could not tell where it ended, so nothing was deleted — please remove the old copy by hand."
      ;;
    *)
      echo "[$label] Installed instructions in $target_file"
      ;;
  esac
}

echo "── Global instructions ──"
apply_instructions "$HOME/.claude/CLAUDE.md" "AI_Instructions/CLAUDE_INSTRUCTIONS.md" "Claude Code"
apply_instructions "$HOME/.codex/AGENTS.md" "AI_Instructions/CODEX_INSTRUCTIONS.md" "Codex CLI"
echo

# ─── Register the MCP server; signing in happens in the browser (OAuth) ────────────────────────────────────────────
echo "── MCP server registration (you sign in from your browser) ──"

if command -v claude >/dev/null 2>&1; then
  if claude mcp get brainlocker >/dev/null 2>&1; then
    echo "[Claude Code] 'brainlocker' MCP server is already registered — skipping."
  else
    if claude mcp add --transport http --scope user brainlocker "$MCP_URL"; then
      echo "[Claude Code] Registered 'brainlocker'. Now sign in: claude mcp login brainlocker"
    else
      echo "[Claude Code] Failed to register 'brainlocker'. You can add it by hand with:" >&2
      echo "  claude mcp add --transport http --scope user brainlocker \"$MCP_URL\"" >&2
    fi
  fi
else
  echo "[Claude Code] 'claude' CLI not found on PATH — skipping."
fi

if command -v codex >/dev/null 2>&1; then
  if codex mcp get brainlocker >/dev/null 2>&1; then
    echo "[Codex CLI] 'brainlocker' MCP server is already registered — skipping."
  else
    if codex mcp add brainlocker --url "$MCP_URL"; then
      echo "[Codex CLI] Registered 'brainlocker' and started the sign-in."
    else
      echo "[Codex CLI] Failed to register 'brainlocker'. You can add it by hand with:" >&2
      echo "  codex mcp add brainlocker --url \"$MCP_URL\"" >&2
      echo "If it was added but the sign-in failed, run:" >&2
      echo "  codex mcp login brainlocker" >&2
    fi
  fi
else
  echo "[Codex CLI] 'codex' CLI not found on PATH — skipping."
fi

echo
echo "── Done ──"
echo "Reminders:"
echo "  • Each app opens Brain Locker in your browser. Sign in there the way you always do, with your"
echo "    passkey or your company sign-in, check that the page names the app you are connecting, and"
echo "    approve it. No password or key goes into the app."
echo "    To sign in later or again:"
echo "      claude mcp login brainlocker"
echo "      codex mcp login brainlocker"
echo "  • Also using Cursor? Paste AI_Instructions/CURSOR_INSTRUCTIONS.md into Customize → Rules as a user rule,"
echo "    or run this in a project folder to add the rule to that project only:"
echo "    mkdir -p .cursor/rules && curl -fsSL ${RAW_BASE}/.cursor/rules/brainlocker-memory.mdc -o .cursor/rules/brainlocker-memory.mdc"
echo "  • Also using the ChatGPT or Claude apps? Paste AI_Instructions/CHATGPT_INSTRUCTIONS.md into ChatGPT's"
echo "    Settings → Personalization → Custom instructions, and AI_Instructions/CLAUDE_INSTRUCTIONS.md into the"
echo "    instructions field in Claude's settings. ChatGPT Free and Go take 1,500 characters, too few for that file."
echo "  • Also using the Gemini app? Paste AI_Instructions/GEMINI_INSTRUCTIONS.md into Settings → Personal Intelligence →"
echo "    Instructions for Gemini."
echo "  • Run this script again after you update Brain Locker, to refresh the instructions."
