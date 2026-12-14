---
name: mcp-bbc-simulacao
description: MCP `bbc` (BBC Digital) — stub. Portal ainda não mapeado; sempre devolve erro explicativo. Use para saber o que falta antes de simular no BBC.
---

# MCP `bbc` — como usar

Servidor: `npm run mcp:bbc` (stdio) ou `npm run bank:http -- bbc` (HTTP, porta 8801).

## Estado
**Não implementado.** `bbc_simular` devolve `status: "erro"` com sugestões; nunca devolve parcelas.

## Para implementar
1. Credenciais do Gestor Web (conta.bbcdigital.com.br, aba "Gestor Web": CNPJ + e-mail + senha) em `~/.config/simulador_mcp/credenciais.env`: `BBC_URL`, `BBC_CNPJ`, `BBC_USER`, `BBC_PASS` (valores nunca no código).
2. Mapear o fluxo de simulação sem criar proposta; documentar em `docs/simulacao-financiamento/estudos-portais/bbc.md`.
3. Substituir o stub por client + adapter (padrão C6/Pan), com entrada ajustada ao mínimo e todos os prazos.
- **Retorno/comissão:** stub sem client; nada a aplicar até haver credenciais e mapeamento.
