---
name: mcp-bv-simulacao
description: Como usar o MCP `bv` (Parceiro BV) para simular financiamento de veículo na PPL Motors. Use para parcelas por prazo, entrada mínima e taxa do BV. Só simulação; nunca cria proposta.
---

# MCP `bv` — como usar

Servidor: `npm run mcp:bv` (stdio) ou `npm run bank:http -- bv` (HTTP, Bearer `MCP_API_TOKEN_BV` ou `MCP_API_TOKEN`).
Regras e mapeamento: `docs/simulacao-financiamento/workers/bv/SKILL.md` e `estudos-portais/bv.md`.

## Regras de ouro
1. **Só simulação.** Resultado é pré-análise; **nunca** diga "crédito aprovado". Status OK é `simulado`.
2. **Consulta o CPF real.** Use só com dados confirmados ou CPF de teste autorizado. Cache de 6 h, 1 consulta real por CPF a cada 60 s; `refazer: true` ignora o cache.
3. **Entrada abaixo do mínimo não é recusa.** O BV simula sempre com o mínimo dele (preço − valor de referência); o MCP marca `entradaAjustada`/`entradaUsada` e avisa em `sugestoes`.
4. **O BV só financia até o valor de referência** do veículo; por isso a entrada mínima costuma ser a diferença.
5. Apresente **todos** os prazos de `prazos[]`.

## Pré-requisito
O **bv-auth-server** (Chrome real no notebook do escritório) precisa estar no ar: `GET $BV_AUTH_URL/health` → 200. Sem ele: `resultado_desconhecido` com aviso. Cada simulação leva ~1–3 min.

## Tools
`bv_simular` (cpf, telefone, nascimento, placa, anoModelo, preco, entrada, uf?, km?, refazer?) e `bv_status`.

## Como ler a resposta
- `status`: `simulado` · `recusado` (BV recusou o crédito; a tabela de referência fica em `detalhes.tabelaReferencia` e **não** deve ser ofertada) · `resultado_desconhecido` · `erro`.
- `prazos[]`: `prazo`, `parcela`, `taxaMensal`, `entradaMinima`, `entradaUsada`, `entradaAjustada`, `valorFinanciado`, `valorLiberado`, `totalAPagar`.
- `detalhes`: `codigoSimulacao`, `decisao`, `notaCliente`, `versaoEscolhida`, `opcoesVersao` (a versão padrão é a 1ª "Completo"; o BV tem várias — confira se importa).

## Ainda não disponível no BV
Retorno/comissão, seguros, tarifas/IOF e 1ª/última parcela (não vêm na resposta atual) e parcela com entrada maior que o mínimo. Não prometa esses valores ao cliente.

## Variáveis de ambiente (só nomes)
`BV_USER`, `BV_PASS`, `BV_AUTH_URL`, `BV_URL`, `BV_PROXY` (opcional), `CAPSOLVER_API_KEY`, `BV_TIMEOUT_MS` (opcional).
- **Retorno/comissão (pendente):** o máximo depende do notebook em `BV_AUTH_URL` (`/simulate`); o MCP ainda não envia parâmetro de retorno (`retornoModo = "nao-mapeado"`).
