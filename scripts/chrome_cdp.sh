#!/usr/bin/env bash
# Abre um Chrome REAL com porta de depuração para o MCP do Itaú (o antifraude Charon trava o CPF no Chromium do Playwright).
# Perfil dedicado (obrigatório p/ --remote-debugging-port): ~/.config/simulador_mcp/chrome-cdp-profile
# Uso: scripts/chrome_cdp.sh [porta] [perfil]   e depois exporte ITAU_CDP_URL=http://127.0.0.1:<porta> (padrão 9222)
set -euo pipefail
PORT="${1:-9222}"
PROFILE="$HOME/.config/simulador_mcp/${2:-chrome-cdp-profile}"  # 2º arg opcional: nome do perfil (ex.: chrome-bradesco)
mkdir -p "$PROFILE"
if curl -fsS "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1; then
  echo "Chrome CDP já está de pé em :$PORT"; exit 0
fi
nohup "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port="$PORT" --remote-debugging-address=127.0.0.1 \
  --user-data-dir="$PROFILE" --no-first-run --no-default-browser-check \
  --window-size=1280,900 "about:blank" >/tmp/chrome_cdp.log 2>&1 &
for _ in $(seq 1 20); do
  curl -fsS "http://127.0.0.1:$PORT/json/version" >/dev/null 2>&1 && { echo "Chrome CDP pronto em :$PORT"; exit 0; }
  sleep 0.5
done
echo "Falhou ao abrir Chrome CDP (veja /tmp/chrome_cdp.log)"; exit 1
