---
name: mcp-pan-simulacao
description: Como usar o MCP `pan` (go!PAN Veículos, Banco Pan) para pré-análise/simulação de financiamento de veículo na PPL Motors. Use quando precisar de parcelas por prazo (24/36/48/60x) e valor financiado do Pan para um CPF. Só simulação; nunca cria proposta.
---

# MCP `pan` — como usar

Servidor: `npm run mcp:pan` (stdio) ou `npm run bank:http -- pan` (HTTP, porta 8796, Bearer `MCP_API_TOKEN_PAN` ou `MCP_API_TOKEN`).
Estudo do portal: `docs/simulacao-financiamento/estudos-portais/pan.md`.
Roda com navegador (Playwright): o portal não tem API pública; o MCP dirige o fluxo da tela.

## Regras de ouro
1. **Só simulação.** Resultado é pré-análise, **nunca** "crédito aprovado". Status OK é `simulado`.
2. **Consulta o CPF real e cria registros no Pan.** Cada execução ao vivo gera **uma proposta nova** no painel "Comparador de ofertas" e **uma consulta SCR**. Use só com dados confirmados do cliente ou CPF de teste autorizado. Cache de 6 h; no máximo 1 consulta real por CPF a cada 60 s. `refazer: true` só se for indispensável (cria outra proposta/SCR).
3. **Nunca clicar em "Continuar".** O MCP só lê o cartão de oferta; não avança para a ficha/proposta.
4. **Entrada não é ajustada automaticamente.** O Pan não informa entrada mínima nem motivo da recusa, então não há valor-alvo para reajustar. Uma recusa vira `recusado` com `sugestoes` explicando que testar entrada maior é nova consulta (nova proposta + SCR) e deve ser decisão consciente.
5. **Retorno:** o Pan não tem seletor de retorno (verificado no comparador, no ▼ dos prazos, no detalhe da proposta e em Configurações). O retorno é fixo por loja (contrato); o MCP lê `Retorno` (R$) e `Taxa de retorno` (%) do detalhe da proposta, somente leitura, em `detalhes.retornoValor` / `detalhes.retornoPercent` (`retornoModo = "padrao-portal"`). Validado: 3,60% = R$ 791,64 sobre financiado R$ 21.990. TC e taxa mensal não são expostas; `taxaMensal` fica vazio.

## Tools
| Tool | Para quê |
|---|---|
| `pan_simular` | Pré-análise (consulta CPF, cria proposta no Pan). |
| `pan_status` | Estado do login/sessão, sem consultar CPF. |

Entrada de `pan_simular`: `cpf`, `telefone` (DDD + número; o Pan exige o celular), `nascimento` (DD/MM/AAAA), `placa`, `anoModelo`, `preco` (valor de venda), `entrada`, `uf` (opcional, padrão SP), `refazer` (opcional).

## Como ler a resposta
- `status`: `simulado` (cartão com parcelas aprovadas) · `recusado` (modal "Proposta recusada" ou nenhuma parcela aprovada) · `resultado_desconhecido` (nem oferta nem recusa legível) · `erro`.
- `prazos[]` (todos os que o Pan aprova, tipicamente 24, 36, 48 e 60): `prazo`, `parcela`, `valorFinanciado`, `entradaUsada`, `entradaAjustada` (sempre `false`), `totalAPagar` (= parcela × prazo, sem a entrada).
- `valorFinanciado`: o "Financiado" do cartão (cai para preço − entrada se não vier).
- `detalhes`: `propostaId` (número do cartão, ex.: 160923508), `fipe` (FIPE que o Pan resolveu pela placa), `entradaPercent` (% do valor de venda), `entradaUsada`, `avisos`.
- Prazo sem parcela aprovada é omitido; nunca mostre prazo com status diferente de "Aprovado".

## Variáveis de ambiente (só os nomes; valores em `~/.config/simulador_mcp/credenciais.env`)
`PAN_USER`, `PAN_PASS`, `PAN_PROXY` (opcional), `PAN_TIMEOUT_MS` (opcional), `PAN_DEBUG` (opcional; grava dumps em `/tmp/pan_resultado_<ts>.{txt,html,png}`).

## Limites e armadilhas
- A máscara monetária do Pan trata os dígitos digitados como **reais** (`36900` → R$ 36.900,00). O client já digita assim; não passe centavos.
- O banner de cookies (OneTrust) é escondido por CSS injetado na página do comparador.
- O login às vezes fica parado em `/login` (transitório): repetir após alguns segundos; o erro traz diagnóstico.
- O Pan pode alertar "Não existem lojas disponíveis para realizar a simulação" — falar com o operador/comercial Pan (loja 142070 PPL MOTORS).
- Exemplo validado (CPF de teste autorizado, Gol 1.0 2012/2013, preço 29.990, entrada 8.000, SP): 24x R$ 1.645,69 · 36x R$ 1.311,15 · 48x R$ 1.196,65 · 60x R$ 1.190,09; financiado R$ 21.990 (entrada 27%); FIPE R$ 37.078.
- **Pendente:** entrada mínima, taxa por prazo (não aparecem no portal); acúmulo de propostas por execução (cada simulação cria uma proposta 'Crédito Aprovado' na lista).
- **Retorno/comissão:** `padrao-portal` — não há controle editável; o valor máximo permitido é o único que o contrato da loja oferece.
