---
name: mcp-creditas-simulacao
description: Como usar o MCP `creditas` (Creditas Autofin) na PPL Motors. Simula financiamento de veículo (CPF → placa → ofertas 24/36/48/60x) como pré-análise e devolve parcela, taxa, CET, IOF e seguro por prazo. Use para simular, interpretar o resultado e conhecer as regras do portal.
---

# MCP `creditas` — como usar

Servidor: `npm run mcp:creditas` (stdio) ou `npm run bank:http -- creditas` (HTTP, porta 8800, Bearer `MCP_API_TOKEN_CREDITAS` ou `MCP_API_TOKEN`).
Estudo do portal: `docs/simulacao-financiamento/estudos-portais/creditas.md`.

## Regras de ouro
1. **Resultado = pré-análise, nunca "crédito aprovado".** `status: "simulado"` significa que o portal devolveu ofertas; sujeitas à análise de crédito.
2. **`recusado`** = o Creditas respondeu "CPF não alcançou os requisitos para o financiamento" na etapa do CPF. `erro` / `resultado_desconhecido` = falha no fluxo, **não** é recusa do banco.
3. **Nunca cria financiamento.** O MCP lê a tela de simulação e para: **"Iniciar financiamento"** e "Simular novamente" **nunca** são clicados.
4. **Cada execução cria uma proposta `LAP-…` no painel** (já no passo do CPF, e dispara consulta SCR do cliente). Minimize chamadas; o orquestrador faz cache de 6 h por CPF.
5. **Entrada insuficiente não é recusa.** O Creditas impõe uma entrada mínima (calculada pelo portal); o MCP usa o mínimo e avisa em `sugestoes`.

## Tools
| Tool | Para quê |
|---|---|
| `creditas_simular` | Simulação completa. Entrada: CPF, placa, preço, entrada, UF (demais campos do contrato comum são ignorados). Devolve `prazos` (24, 36, 48, 60x) com `parcela`, `taxaMensal`, `valorFinanciado`, `totalAPagar`. |
| `creditas_status` | Só faz login (não consulta CPF, não cria proposta). |

Duração típica: ~2 min (a tela de ofertas carrega ~20 s em skeleton e o MCP abre "Mais detalhes" em cada prazo).

## Como ler o resultado
- `prazos[]`: `entradaMinima = entradaUsada` (a mínima do portal), `entradaAjustada: true` quando o pedido foi menor; `valorFinanciado` = "valor solicitado" do portal; `totalAPagar` = "valor total das parcelas".
- `detalhes.porPrazo[]`: `cet` e `taxaMes` (% ao mês), `totalFinanciado` (inclui tarifas + IOF + seguro), `iof`, `seguroPrestamista`, `totalParcelas`.
- `detalhes.tarifas`: cadastro (R$ 1.599,00), registro (R$ 295,41), avaliação de garantia (R$ 999,00) — valores vistos no caso mapeado.
- `detalhes.entradaMinima`, `entradaUsada`, `valorVenda`, `numeroProposta` (`LAP-<uuid>` criada no painel).
- **12x não existe** no Creditas; o adaptador avisa quando o prazo pedido não é oferecido.

## Variáveis de ambiente (só os nomes; valores em `~/.config/simulador_mcp/credenciais.env`)
`CREDITAS_USER`, `CREDITAS_PASS`, `CREDITAS_PROXY` (opcional), `CREDITAS_TIMEOUT_MS` (opcional). Depuração: `CREDITAS_DEBUG=1` salva screenshot em `/tmp/creditas_dbg.png` quando o fluxo falha.

## Limites e armadilhas (mapeados ao vivo)
- Placa: digitar + Tab e esperar ~8 s para o portal carregar o veículo; campo de preço é máscara de moeda (digitar só os dígitos, sem centavos).
- Overlays: pop-up de NPS (X / estrelas) bloqueia cliques — o client o fecha; o drawer "Mais detalhes" cobre os radios de prazo, por isso é lido e fechado antes de cada troca.
- Entrada abaixo do mínimo faz o portal reiniciar o fluxo; por isso o MCP sempre simula na entrada mínima.
- **Não testado:** entrada acima do mínimo (não aplicada; o adaptador avisa), "Renda mensal", motos.
- Os valores variam por caso (taxa, entrada mínima e seguro dependem de veículo, CPF e valores); não reutilize a tabela de um caso para outro.
- **Retorno máximo (validado ao vivo em 14/12/2026):** o retorno/comissão da loja é o dropdown **"Frota"** da tela de ofertas (chave `r_commission`, níveis 0–5, padrão do portal = 1). O client abre o dropdown, escolhe o **maior nível (5)**, espera a re-simulação e só então lê as parcelas. `detalhes.retornoModo = "maximo"`, com `retornoNivel`, `retornoNivelPadraoPortal` e `retornoNiveisDisponiveis`. Mais retorno = parcela maior (caso FPE2A22: 60x R$ 2.117,13 em Frota 1 → R$ 2.203,61 em Frota 5; taxa 3,04% → 3,23% a.m.). Override opcional: `CREDITAS_RETORNO=<0–5>` (`retornoModo = "manual"`). Se o dropdown falhar, o MCP avisa em `sugestoes` e usa o padrão (`padrao-portal`). O menu "Comissão" é só conciliação de NF.
