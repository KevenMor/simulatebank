---
name: mcp-c6-simulacao
description: Como usar o MCP `c6` (C6 Auto) para simular financiamento de veículo para um cliente da PPL Motors. Use quando precisar de parcelas, prazos, entrada mínima, seguros ou retorno do C6. Só simulação; nunca cria proposta.
---

# MCP `c6` — como usar

Servidor: `npm run mcp:c6` (stdio) ou `npm run bank:http -- c6` (HTTP, porta 8791, Bearer `MCP_API_TOKEN_C6` ou `MCP_API_TOKEN`).
Documentação completa das regras do banco: `docs/simulacao-financiamento/workers/c6/SKILL.md` e `docs/simulacao-financiamento/estudos-portais/c6.md`.

## Regras de ouro
1. **Só simulação.** O resultado é pré-análise/simulação, **nunca** diga "crédito aprovado". Status OK é `simulado`.
2. **Consulta o CPF real.** Use só com dados confirmados do cliente ou CPF de teste autorizado. Cache de 6 h; no máximo 1 consulta real por CPF a cada 60 s. Use `refazer: true` só se precisar ignorar o cache.
3. **Entrada abaixo do mínimo não é recusa.** O MCP ajusta sozinho ao mínimo do banco (`entradaAjustada: true`, `entradaUsada`) e avisa em `sugestoes`.
4. **Retorno sempre no máximo** (comissão de 6%); não é preciso informar nada.
5. **Apresente TODOS os prazos** que vierem em `prazos[]` — o C6 libera só os que o cliente comporta.

## Tools
| Tool | Para quê |
|---|---|
| `c6_simular` | Simula o financiamento (consulta CPF). |
| `c6_status` | Estado do login/token, sem consultar CPF. Use para checar se o MCP está de pé. |
| `c6_resumo_propostas` | Totais de propostas por etapa no painel (leitura, sem CPF). |

### Entrada de `c6_simular`
| Campo | Formato |
|---|---|
| `cpf` | 11 dígitos, com ou sem pontuação |
| `telefone` | DDD + número |
| `nascimento` | `DD/MM/AAAA` |
| `placa` | placa do veículo |
| `anoModelo` | `AAAA` (ano do **modelo**) |
| `preco` | preço do veículo em R$ |
| `entrada` | entrada do cliente em R$ |
| `uf` | opcional (padrão `C6_UF`) |
| `refazer` | opcional |

## Como ler a resposta
- `status`: `simulado` (ok) · `recusado` (C6 recusou o crédito; `motivo` traz política/razões) · `resultado_desconhecido` · `erro`.
- `prazos[]`, um item por prazo liberado. Campos principais:
  - `parcela` — parcela do financiamento; `parcelaComSeguro` — parcela + Proteção Financeira + Proteção Premiada Pacote 2 (padrão do portal). Assistência Veicular é opcional e fica fora desse total.
  - `entradaMinima`, `entradaRecomendada` (informativa, nunca imposta), `entradaUsada`, `entradaAjustada`.
  - `valorFinanciado`, `valorLiberado`, `totalFinanciado`, `totalAPagar`.
  - `retornoPercent`, `retornoValor` (comissão da loja).
  - `iof`, `iofAdicional`, `tarifas{cadastro, avaliacaoBem, registroContrato, total}`, `taxaMensal`.
  - `primeiraParcela`, `ultimaParcela`.
  - `seguros{protecaoFinanceira, protecaoPremiada[], assistenciaVeicular[]}` — valores por parcela para o cliente escolher.
- `avisos` (em `detalhes`): prazos omitidos (ex.: entrada mínima = 100% do preço), ajustes de entrada.

## Apresentando ao cliente
1. Mostre todos os prazos lado a lado: parcela e parcela com seguro.
2. Se `entradaAjustada`, explique que o C6 exige entrada mínima de R$ X (`entradaUsada`) e cite a recomendada (`entradaRecomendada`) como opção.
3. Seguros são opcionais para o cliente; mostre o valor com e sem.
4. `retornoValor` é interno da PPL: **não mostrar ao cliente**.

## Variáveis de ambiente (só os nomes; valores no `.env`/cofre)
`C6_USER`, `C6_PASS`, `C6_UF`, `C6_STORE_CODE` (67100), `C6_RETORNO` (opcional), `C6_TARIFA_CADASTRO` (opcional, padrão 890), `C6_PROXY` (opcional).

## Limites e armadilhas
- Nunca acionar CONTINUAR no portal (cria proposta). O MCP chama a API direto; o navegador só serve para leitura.
- Cloudflare bloqueia `curl`; não tente chamar a API fora do client.
- Tarifa de cadastro (TC): cobrada só se o C6 indicar `charge`; senão 0.
- Exemplo validado: Gol 1.0 2012/2013, preço 29.990, entrada pedida 8.000 → ajustada a 8.997; 12/24/36/48x = 2.347,07 / 1.330,94 / 1.029,54 / 887,16 (60x omitido).
- **Retorno/comissão (máximo, aplicado):** o MCP usa a comissão máxima do portal (`comissaoMaxima`, 6%) por padrão. `C6_RETORNO` (percentual) sobrescreve; vazio ou `max` = máximo. `detalhes.retornoModo` = `maximo`|`manual`; `retornoPercent`/`retornoValor` por prazo.
