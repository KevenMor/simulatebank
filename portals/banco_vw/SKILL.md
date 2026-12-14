---
name: mcp-banco-vw-simulacao
description: Como usar o MCP `banco_vw` (Banco Volkswagen) para pré-análise/simulação de financiamento de veículo na PPL Motors. Use quando precisar de parcelas por prazo, taxa e pré-análise do Banco VW. Só simulação; nunca cria proposta.
---

# MCP `banco_vw` — como usar

Servidor: `npm run mcp:banco_vw` (stdio) ou `npm run bank:http -- banco_vw` (HTTP, porta 8794, Bearer `MCP_API_TOKEN_BANCO_VW` ou `MCP_API_TOKEN`).
Estudo do portal: `docs/simulacao-financiamento/estudos-portais/vw.md`.

## Regras de ouro
1. **Só simulação.** Resultado é pré-análise, **nunca** "crédito aprovado". Status OK é `simulado`.
2. **Consulta o CPF real.** Use só com dados confirmados do cliente ou CPF de teste autorizado. Cache de 6 h; no máximo 1 consulta real por CPF a cada 60 s. `refazer: true` só se precisar ignorar o cache.
3. **Política de idade:** só veículos com **ano de fabricação ≥ 2014**. Abaixo disso o MCP devolve `recusado` sem chamar o portal (não é recusa de crédito).
4. **Campos extras obrigatórios** (além dos comuns): `nome`, `email`, `km` (quilometragem). Opcionais: `anoFabricacao` (padrão = ano do modelo), `garantiaFabrica`.
5. **Entrada:** o MCP usa a entrada informada. O portal não devolve entrada mínima por prazo; o ajuste automático ao mínimo **não está implementado** para o VW (mínimo ainda não mapeado). Padrão do portal é 30% de entrada.

## Tools
| Tool | Para quê |
|---|---|
| `banco_vw_simular` | Pré-análise (consulta CPF). |
| `banco_vw_status` | Estado do login/sessão (JWT), sem consultar CPF. |

## Como ler a resposta
- `status`: `simulado` · `recusado` (idade do veículo) · `resultado_desconhecido` (sem parcelas) · `erro`.
- `prazos[]` (todos os prazos: 12, 24, 36, 42, 48, 60): `parcela` (PMT sem agregados), `parcelaComSeguro` (inclui SPF Plus + AutoReparo Plus, que é o valor exibido no portal), `taxaMensal`, `iof`, `valorFinanciado`, `entradaUsada`, `tarifas` (cadastro/TAC, avaliação do bem, registro/SIRCOF), `totalAPagar`.
- `detalhes.preAnalise`: `decisao` ("Pré-aprovado" / "Sujeito à análise"), `aprovado`, `regua` (faixas de crédito).
- `detalhes.tabela`, `detalhes.tac`, `tarifaAvaliacao`, `sircof`, `agregados`, `avisos`.
- A tabela de taxas muda com ano, entrada (%) e prazo; o MCP consulta a tabela com o prazo de referência (48) e mapeia as faixas de prazo.

## Variáveis de ambiente (só os nomes; valores em `~/.config/simulador_mcp/credenciais.env`)
`VW_USER`, `VW_PASS`, `VW_STORE_CODE` (opcional), `VW_PROXY` (opcional), `VW_TIMEOUT_MS` (opcional).

## Limites e armadilhas
- Nunca acionar "Eu quero esse" / criar proposta. O MCP chama `gravarSimulacao`, que apenas registra a simulação no portal.
- O pacote de agregados (SPF Plus + AutoReparo Plus) é padrão da loja e entra na parcela; sem opção de remover no portal.
- TAC (1199), tarifa de avaliação (699) e SIRCOF (295,40) vêm da tabela quando presentes; senão usam os valores capturados.
- **Pendente:** validação ao vivo com veículo ≥ 2014 e CPF de teste (o Gol 2012/2013 CLK7F35 é barrado pela política); mapear retorno/incentivos e entrada mínima; prazos extras do modal "+ prazos".
- **Retorno/comissão (máximo):** em cada faixa de prazo o client escolhe o incentivo de maior `Valor` (retorno %) entre `Incentivos[]` (`retornoModo = "maximo"`, `prazos[].retornoPercent`). Observado ao vivo (14/12/2026): a tabela devolve um único incentivo por faixa com `Valor = 5` (taxa base = taxa cliente). O Configurador Sob Medida (outras combinações de retorno) ainda não foi mapeado.
