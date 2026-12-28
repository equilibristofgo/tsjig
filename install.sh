#!/usr/bin/env bash
set -euo pipefail

# tsjig installer (SDKMAN-style)
# Usage:
#   ./install.sh [workspace_path]
#   ./install.sh --workspace /path/to/repo [--version latest|X.Y.Z] [--init-roo] [--local] [--update] [--uninstall]

VERSION="latest"
WORKSPACE=""
INIT_ROO=0
FORCE_LOCAL=0
UPDATE=0
UNINSTALL=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --workspace|-w) WORKSPACE="$2"; shift 2 ;;
    --version|-v)   VERSION="$2"; shift 2 ;;
    --init-roo)     INIT_ROO=1; shift ;;
    --local)        FORCE_LOCAL=1; shift ;;
    --update|-u)    UPDATE=1; shift ;;
    --uninstall)    UNINSTALL=1; shift ;;
    --help|-h)
      echo "Usage: install.sh [--workspace <path>] [--version latest|X.Y.Z] [--init-roo] [--local] [--update] [--uninstall]"
      exit 0
      ;;
    *)
      if [[ -z "$WORKSPACE" ]]; then
        WORKSPACE="$1"; shift
      else
        echo "Unknown argument: $1" >&2; exit 2
      fi
      ;;
  esac
done

WORKSPACE="${WORKSPACE:-$PWD}"

ok()   { printf "  \033[32m✓\033[0m %s\n" "$1"; }
warn() { printf "  \033[33m!\033[0m %s\n" "$1"; }
fail() { printf "  \033[31m✗\033[0m %s\n" "$1"; }

if [[ "$UNINSTALL" -eq 1 ]]; then
  CONTINUE_MCP="${WORKSPACE}/.continue/mcpServers/tsjig.yaml"
  echo ""
  echo "╔══════════════════════════════════════════════╗"
  echo "║             tsjig uninstaller                ║"
  echo "╚══════════════════════════════════════════════╝"
  echo ""

  if [[ -f "$CONTINUE_MCP" ]]; then
    rm -f "$CONTINUE_MCP"
    ok "Removed Continue MCP config: ${CONTINUE_MCP}"
  else
    warn "Continue MCP config not found: ${CONTINUE_MCP}"
  fi

  echo ""
  echo "Uninstall complete."
  echo ""
  exit 0
fi

if [[ "$UPDATE" -eq 1 ]]; then
  echo ""
  echo "╔══════════════════════════════════════════════╗"
  echo "║               tsjig updater                  ║"
  echo "╚══════════════════════════════════════════════╝"
  echo ""
  if [[ "$FORCE_LOCAL" -eq 1 && -f "${SCRIPT_DIR}/package.json" ]] && command -v npm >/dev/null 2>&1; then
    (cd "$SCRIPT_DIR" && npm run build)
    ok "Rebuilt tsjig from local checkout"
    exit 0
  fi
  if command -v npx >/dev/null 2>&1; then
    npx --yes "tsjig@${VERSION}" --help >/dev/null 2>&1 || true
    ok "Updated tsjig@${VERSION} via npx cache"
    exit 0
  fi
  fail "Could not update tsjig (npx not found)."
  exit 1
fi

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║       tsjig installer (SDKMAN-style)         ║"
echo "╚══════════════════════════════════════════════╝"
echo ""

echo "1) Checking prerequisites..."
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
ok "Platform: ${OS}/${ARCH}"

for tool in git node npm npx; do
  if command -v "$tool" >/dev/null 2>&1; then
    ok "$tool $(${tool} --version 2>/dev/null | head -n 1)"
  else
    [[ "$tool" == "git" ]] && warn "git not found" || fail "$tool not found (install Node.js 20+)"
  fi
done

echo ""
echo "2) Checking tsjig CLI & configuring workspace: ${WORKSPACE}"
INIT_ARGS=(--init --workspace "$WORKSPACE")
[[ "$INIT_ROO" -eq 1 ]] && INIT_ARGS+=(--init-roo)

if [[ "$FORCE_LOCAL" -eq 1 && -f "${SCRIPT_DIR}/dist/src/cli/main.js" ]]; then
  INIT_ARGS+=(--init-local)
  ok "Using local checkout: ${SCRIPT_DIR}/dist/src/cli/main.js"
  node "${SCRIPT_DIR}/dist/src/cli/main.js" "${INIT_ARGS[@]}"
elif [[ -f "${SCRIPT_DIR}/dist/src/cli/main.js" ]]; then
  INIT_ARGS+=(--init-local)
  warn "Using local prebuilt dist/ (pass published npm version via npx tsjig@latest when released)"
  node "${SCRIPT_DIR}/dist/src/cli/main.js" "${INIT_ARGS[@]}"
else
  npx --yes tsjig@latest "${INIT_ARGS[@]}"
fi

echo ""
echo "Done! Continue MCP config created in ${WORKSPACE}/.continue/mcpServers/tsjig.yaml"
echo ""
