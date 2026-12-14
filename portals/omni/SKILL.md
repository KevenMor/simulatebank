---
name: mcp-omni-simulacao
description: Como usar o MCP `omni` (Omni Mais / Omni Financeira) na PPL Motors. Simula financiamento de automóvel ponta a ponta (CPF → celular → placa → resultado) e devolve todos os prazos 12–60x como pré-análise. Use para simular, interpretar o resultado e entender as regras do portal.
---

# MCP `omni` — como usar

Servidor: `npm run mcp:omni` (stdio) ou `npm run bank:http -- omni` (HTTP, porta 8798, Bearer `MCP_API_TOKEN_OMNI` ou `MCP_API_TOKEN`).
Estudo do portal: `docs/simulacao-financiamento/estudos-portais/omni.md`.

## Regras de ouro
1. **Resultado = pré-análise, nunca "crédito aprovado".** `status: "simulado"` significa que o Omni devolveu oferta; o portal diz "Condições sujeitas à análise de crédito". Nunca prometa aprovação ao cliente.
2. **`recusado`** = o Omni respondeu "Infelizmente não temos uma oferta de crédito no momento" para o CPF (tela `/simulacao/negado`). `erro` / `resultado_desconhecido` = falha no fluxo, **não** é recusa do banco.
3. **WhatsApp ao cliente:** o passo "Celular" dispara um WhatsApp ao cliente (Open Finance). **Autorização permanente do responsável (14/12/2026)**: não precisa pedir confirmação. Use o celular do cliente simulado; em testes, 15981183440 ou 15998023871.
4. **Nunca cria proposta de verdade.** O MCP lê a tela de resultado e para: o botão laranja "Continuar" **não** é clicado. Mesmo assim, **cada execução cria uma proposta em status "Simulação"** no painel do Omni — minimize chamadas (o orquestrador faz cache de 6 h por CPF).
5. **Entrada insuficiente não é recusa.** O portal aceita entrada de R$ 0 até (cotação − R$ 2.000); o MCP ajusta o financiado para esse intervalo e avisa em `sugestoes`.

## Tools
| Tool | Para quê |
|---|---|
| `omni_simular` | Simulação completa. Entrada: CPF, telefone, placa, preço, entrada (demais campos do contrato comum são ignorados). Devolve `prazos` (12, 18, 24, 36, 48, 60x) com `parcela`, `valorFinanciado`, `totalAPagar`. |
| `omni_status` | Só faz login (não consulta CPF, não cria proposta). |

Duração típica: ~1,5–2 min (o CPF leva ~25 s de "Verificando os dados" e a tela de resultado ~8 s).

## Como ler o resultado
- `prazos[]`: vencimento da 1ª parcela em **30 dias** (padrão do portal). `detalhes.parcelasPorVencimento` traz também **15** e **60 dias** (a parcela sobe com o prazo da 1ª parcela).
- `detalhes.cotacao`: o Omni calcula **sempre pela cotação da placa**, ignorando o preço de venda. A entrada efetiva no portal = cotação − financiado.
- `valorFinanciado` = min(preço − entrada, cotação), com piso de R$ 2.000. Se o preço de venda for maior que a cotação, a diferença precisa ser coberta como entrada — o `sugestoes` explica.
- `sugestoes` inclui: entrada abaixo de 20% da cotação reduz a chance de aprovação; entrada ≥ 30% da cotação vem com "alta chance de aprovação".
- `detalhes.numeroProposta`: número da proposta "Simulação" criada no painel.

## Variáveis de ambiente (só os nomes; valores em `~/.config/simulador_mcp/credenciais.env`)
`OMNI_USER`, `OMNI_PASS`, `OMNI_PROXY` (opcional), `OMNI_TIMEOUT_MS` (opcional).

## Limites e armadilhas (mapeados ao vivo)
- Portal Angular com overlays CDK: o banner "Omni Vantagens" bloqueia cliques; o client o fecha em loop.
- Campos de moeda **concatenam** com o valor anterior: o client usa `fill("")` + digitar centavos + Tab. Não use Meta+A/Backspace.
- Máscara de CPF/telefone exige digitação real (`keyboard.type`), não `fill`.
- CPF que já tem proposta mostra "Iniciar nova simulação" — o client clica e espera mais ~25 s.
- Sem suporte a motos/pesados no client (só "Automóveis"); o fluxo é análogo, falta só mapear o tile.
- **Retorno máximo (validado ao vivo):** o seletor "★ N" ao lado de "Parcelamento" aceita 0–5. O client abre o seletor e escolhe **★ 5** (padrão do portal é ★ 0) antes de ler as parcelas; `detalhes.retornoEstrelas` e `detalhes.retornoEstrelasDisponiveis` mostram o que foi aplicado. Mais retorno = parcela maior (ex.: 60x ≈ R$ 3.192,90 em ★ 5 vs menor em ★ 0). Se o seletor não abrir, o MCP avisa em `sugestoes` e usa o padrão.
- **Não testado:** "Seguro e Assistências" e botões "Editar".
- As parcelas variam alguns reais entre execuções do mesmo caso (ex.: 60x R$ 2.894,99 vs R$ 2.891,79) — o portal recalcula taxas/tabelas; trate como estimativa.
