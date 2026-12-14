---
name: mcp-santander-simulacao
description: Como usar o MCP `santander` (Pioneer Auto) para pré-análise/simulação de financiamento de veículo na PPL Motors. Use quando precisar saber se o Santander libera crédito para um CPF. Só simulação; nunca cria proposta.
---

# MCP `santander` — como usar

Servidor: `npm run mcp:santander` (stdio) ou `npm run bank:http -- santander` (HTTP, porta 8793, Bearer `MCP_API_TOKEN_SANTANDER` ou `MCP_API_TOKEN`).
Estudo do portal: `docs/simulacao-financiamento/estudos-portais/santander.md`.

## Regras de ouro
1. **Só simulação.** Resultado é pré-análise, **nunca** "crédito aprovado". Status OK é `simulado`.
2. **Consulta o CPF real.** Use só com dados confirmados do cliente ou CPF de teste autorizado. Cache de 6 h; no máximo 1 consulta real por CPF a cada 60 s. `refazer: true` só se precisar ignorar o cache.
3. **Entrada abaixo da recomendada não é recusa.** Se o Santander negar e informar `entryValueRecommended` maior que a entrada pedida, o MCP refaz **uma vez** com essa entrada (`entradaAjustada: true`, `entradaUsada`, `entradaInformada` em `detalhes`). Se ainda assim negar, a recusa é de crédito e a `sugestao` diz isso.
4. **Retorno máximo:** a comissão é escolhida por `commissionCode` na etapa de ofertas. **Ainda não mapeado**: depende de uma simulação aprovada (ver Limites).

## Tools
| Tool | Para quê |
|---|---|
| `santander_simular` | Pré-análise (consulta CPF). |
| `santander_status` | Estado do login/sessão, sem consultar CPF. |
| `santander_listar_propostas` | Lista propostas já feitas (leitura, sem CPF; `de`/`ate` DD-MM-AAAA, `busca`, `status`, `pagina`, `porPagina`). |

Entrada de `santander_simular`: `cpf`, `telefone`, `nascimento` (DD/MM/AAAA), `placa`, `anoModelo` (AAAA, ano do **modelo**), `preco`, `entrada`, `uf` (opcional), `refazer` (opcional).

## Como ler a resposta
- `status`: `simulado` · `recusado` (`motivo` traz a mensagem do banco) · `resultado_desconhecido` · `erro`.
- `detalhes.mensagens`: textos devolvidos pelo portal; `detalhes.veiculo`, `detalhes.loja`, `detalhes.propostaId`.
- Quando houve ajuste: `detalhes.entradaUsada`, `entradaAjustada`, `entradaInformada`.

## Variáveis de ambiente (só os nomes; valores em `~/.config/simulador_mcp/credenciais.env` e `santander_client.env`)
`SANTANDER_USER`, `SANTANDER_PASS`, `SANTANDER_APIREF_VISIT`, `SANTANDER_VISITOR_SECRET`, `SANTANDER_STORE_CODE`, `SANTANDER_PROXY`.

## Limites e armadilhas
- Nunca acionar CONTINUAR / criar proposta. O MCP só cria a simulação e lê `conditions`.
- Token dura ~6 h. Falha de login entra em quarentena de 5 min (`LOGIN_COOLDOWN_MS`) para não bloquear a conta.
- **Estado em 2026-12-14:** o login da API retornou HTTP 401 "Invalid user credentials" → a senha do usuário provavelmente expirou/foi trocada. Só o titular renova (não automatizar). Enquanto isso o MCP responde `erro`.
- **Pendente (precisa de login funcionando + CPF que o Santander aprove):** formato da oferta aprovada (tabela de prazos), `commissionCode`/retorno máximo, TC e tarifa de avaliação. Hoje uma resposta sem mensagem de negação vira `resultado_desconhecido` com `detalhes.respostaBruta`.
- Preço ~24% acima da FIPE gerou HTTP 400 na pré-análise (observado antes).
- **Retorno/comissão (pendente):** a Ofertas tem `commissionCode`/comissão (evento `commissionChanged`), mas `simulate()` não envia código; para o máximo, escolher a maior comissão. Bloqueado pelo 401 do login.
