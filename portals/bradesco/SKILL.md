---
name: mcp-bradesco-simulacao
description: Como usar o MCP `bradesco` (Turbo Originação Lojista) para pré-análise/simulação de financiamento de veículo na PPL Motors. Use quando precisar saber se o Bradesco libera crédito para um CPF, entrada mínima, prazo máximo e teto de parcela. Só simulação; nunca cria proposta.
---

# MCP `bradesco` — como usar

Servidor: `npm run mcp:bradesco` (stdio) ou `npm run bank:http -- bradesco` (HTTP, porta 8792, Bearer `MCP_API_TOKEN_BRADESCO` ou `MCP_API_TOKEN`).
Roda **na máquina do escritório**: o login (Keycloak + reCAPTCHA resolvido via CapSolver) exige IP local.
Estudo do portal: `docs/simulacao-financiamento/estudos-portais/bradesco.md`.

## Regras de ouro
1. **Só simulação.** O resultado é pré-análise, **nunca** diga "crédito aprovado". Status OK é `simulado`.
2. **Consulta o CPF real.** Use só com dados confirmados do cliente ou CPF de teste autorizado. Cache de 6 h; no máximo 1 consulta real por CPF a cada 60 s. `refazer: true` só se precisar ignorar o cache.
3. **Entrada abaixo do mínimo não é recusa.** Se o Bradesco recusar e informar `entradaMinima` maior que a entrada pedida, o MCP refaz **uma vez** com a entrada mínima (`entradaAjustada: true`, `entradaUsada`). Se ainda assim recusar, é recusa de crédito de verdade (aumentar a entrada não resolve) e o `motivo` diz isso.
4. **Retorno:** o Bradesco não expõe tabela de retorno/comissão nesta etapa; nada a informar.

## Tools
| Tool | Para quê |
|---|---|
| `bradesco_simular` | Pré-análise (consulta CPF). |
| `bradesco_status` | Estado do login/sessão, sem consultar CPF. |
| `bradesco_listar_propostas` | Lista propostas já feitas (leitura, sem CPF; filtros `de`/`ate`/`busca`/`status`/`pagina`). |

### Entrada de `bradesco_simular`
| Campo | Formato |
|---|---|
| `cpf` | 11 dígitos, com ou sem pontuação |
| `telefone` | DDD + número |
| `nascimento` | `DD/MM/AAAA` |
| `placa` | placa do veículo (o portal resolve marca/modelo/FIPE) |
| `anoModelo` | `AAAA` (ano do **modelo**) |
| `preco` | preço do veículo em R$ |
| `entrada` | entrada do cliente em R$ |
| `uf` | opcional (padrão `BRADESCO_UF`) |
| `refazer` | opcional |

## Como ler a resposta
- `status`: `simulado` (pré-análise favorável) · `recusado` (Bradesco recusou o crédito; `motivo` traz score e teto de parcela) · `resultado_desconhecido` · `erro`.
- `detalhes.analise`: `resposta` (APROVADO/REJEITADO do banco), `entradaMinima`, `valorEntradaSugerido`, `prazoMaximo`, `valorMaximoParcelaRegular`, `valorMaximoParcelaVariavel`, `score`.
- `detalhes.entradaUsada` / `entradaAjustada`, `detalhes.loja`, `detalhes.veiculo` (marca, modelo, versão, FIPE).
- **Limite atual:** o Bradesco devolve só o **prazo máximo** e o **teto de parcela**, não uma tabela por prazo. Com `simulado`, apresente: entrada mínima, prazo até `prazoMaximo`, parcela de até `valorMaximoParcelaRegular`. A tabela completa de parcelas por prazo depende de mapear a etapa `/originacaolojista/simulation` do portal (pendente).

## Variáveis de ambiente (só os nomes; valores em `~/.config/simulador_mcp/credenciais.env`)
`BRADESCO_USER`, `BRADESCO_PASS`, `BRADESCO_STORE_CODE`, `BRADESCO_UF`, `BRADESCO_CLIENT_SECRET`, `CAPSOLVER_API_KEY`.

## Limites e armadilhas
- Nunca acionar CONTINUAR / criar proposta. O MCP só percorre pré-análise (`pre-analysis-finish-async` + callback).
- Transporte cifrado em nível de aplicação (NaCl + RSA no handshake); não chame a API fora do client.
- `validate-duplicates` pode dar 502 transitório: repetir a simulação após alguns segundos.
- Exemplo validado (CPF de teste autorizado, Gol 1.0 2012/2013, preço 29.990): com entrada 8.000, 15.210 e 22.000 o Bradesco respondeu `REJEITADO` (score 97, prazo máx. 60, teto de parcela R$ 2.520, entrada mínima 15.210) → o MCP devolve `recusado`; aumentar a entrada não mudou o resultado.
- Um caso `simulado` (pré-análise favorável) ainda **não foi observado** — falta testar com um CPF que o Bradesco aprove.
- **Retorno/comissão (pendente):** controle não localizado; vale o padrão do portal (`retornoModo = "nao-mapeado"`).
