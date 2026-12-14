---
name: mcp-daycoval-simulacao
description: Como usar o MCP `daycoval` (Portal Financeira Veículos / Daycoval) para pré-análise/simulação de financiamento de veículo na PPL Motors. Use quando precisar de parcelas por prazo (24 a 60x) por marca/modelo, sem CPF. Só simulação; nunca cria proposta.
---

# MCP `daycoval` — como usar

Servidor: `npm run mcp:daycoval` (stdio) ou `npm run bank:http -- daycoval` (HTTP, porta 8799, Bearer `MCP_API_TOKEN_DAYCOVAL` ou `MCP_API_TOKEN`).
Estudo do portal: `docs/simulacao-financiamento/estudos-portais/portal-financeira.md`.
Roda com navegador (Playwright). Promotora Abilio Eduardo, loja 040209 PPL MOTORS.

## Regras de ouro
1. **Só simulação.** Resultado é pré-análise, **nunca** "crédito aprovado". Status OK é `simulado`.
2. **Não pede CPF** (sem consulta SCR): o resultado não considera o perfil do cliente, só nascimento, UF e veículo.
3. **Entrada insuficiente não é recusa:** o portal exige no mínimo 20% do valor; o MCP ajusta automaticamente para o mínimo (`entradaAjustada: true`) e avisa em `sugestoes`.
4. **Só veículos ≥ 2020** (catálogo do portal). Ano menor é simulado como 2020, com aviso.
5. **Marca e modelo por extenso são obrigatórios** (`marcaTexto`, `modeloTexto`); sem eles devolve `erro` com sugestão (não é recusa).
6. **Retorno máximo:** o MCP testa todas as combinações Produto × Tabela e devolve a MAIOR parcela (maior retorno) por prazo. Verificado ao vivo (14/12/2026): cada Produto hoje só expõe 1 Tabela — não há seletor de retorno editável no portal; `retornoModo = "maximo"` reflete que já é o único valor disponível, não uma escolha.

## Tools
| Tool | Para quê |
|---|---|
| `daycoval_simular` | Pré-análise por veículo. |
| `daycoval_status` | Estado do login/sessão, sem simular. |

Entrada: `nascimento` (DD/MM/AAAA), `anoModelo`, `marcaTexto`, `modeloTexto`, `versaoTexto?`, `preco`, `entrada`, `uf`, `refazer?`.

## Como ler a resposta
- `status`: `simulado` · `resultado_desconhecido` (nenhum cartão legível) · `erro`.
- `prazos[]` (tipicamente 24, 36, 42, 48, 60): `prazo`, `parcela`, `entradaMinima`, `entradaUsada`, `entradaAjustada`, `valorFinanciado`, `totalAPagar` (= parcela × prazo). `taxaMensal` não é exposta.
- `detalhes`: `valorMercado`, `entradaMinima`, `entradaUsada`, `tabelas` (por produto/tabela: prazos e renda mínima), `prazoOrigem`.
- "Renda mínima" por prazo vem em `tabelas`.

## Variáveis de ambiente (só os nomes; valores em `~/.config/simulador_mcp/credenciais.env`)
`PORTALFIN_USER`, `PORTALFIN_PASS`, `PORTALFIN_VENDEDOR`, `PORTALFIN_PROXY` (opcional), `PORTALFIN_TIMEOUT_MS`, `PORTALFIN_DEBUG`, `PORTALFIN_MAX_COMBOS` (padrão 8).

## Limites e armadilhas
- Máscara monetária: o client limpa com `fill("")` e digita centavos, conferindo o valor lido.
- Não exibe taxa, retorno, tarifa nem IOF — não invente.
- Aviso "Botão 'Recalcular parcela' não encontrado" é inofensivo (cálculo automático).
- Exemplo validado (Gol 2020, preço 45.000, entrada 5.000 → 9.000, financiado 36.000, SP): 24x 2.349,72 · 36x 1.774,87 · 42x 1.675,06 · 48x 1.582,48 · 60x 1.480,77.
- **Pendente:** taxa (não visível); validar outras categorias (Pesados, Motos, Jurídica) quanto a múltiplas Tabelas por Produto.
- **Retorno/comissão:** investigado ao vivo (14/12/2026, Chevrolet Onix 2021, categoria Leves): cada Produto ("LEVES PF DIGITAL JC", "UTILITARIO PF DIGITAL JC") expõe exatamente 1 Tabela — sem seletor de retorno editável, sem concorrência entre tabelas para o mesmo produto. O client mantém a lógica de pegar a maior parcela por prazo entre as combinações testadas (`detalhes.retornoModo = "maximo"`), para o caso de outra categoria/ano expor mais de uma Tabela por Produto.
