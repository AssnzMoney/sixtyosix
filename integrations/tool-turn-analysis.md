Análise de encerramento prematuro de ferramentas

Base inspecionada: c403d26. Esta análise não implementa continuação automática.

Uma resposta com texto, stop_reason=end_turn e message_stop é válida no transporte mesmo quando o texto apenas promete agir. UsageTap repassa essa resposta e não registra falha. O cliente não recebe tool_use e não tem uma ação nativa para executar. Os testes em server/tool-turn.test.ts caracterizam esse comportamento; passarem não significa que a tarefa do usuário foi concluída.

Na reprodução real registrada, a rota claude-opus-5-5 primeiro solicitou Read. Na segunda resposta, retornou apenas “I'll read the referenced files now.” com end_turn, após cerca de 54 segundos. O pedido seguinte de continuação retornou api_error após cerca de 42 segundos. A tarefa ficou incompleta. Na mesma rodada, claude-opus-4-8 completou o ciclo em três respostas.

A consulta posterior ao banco mostrou claude-opus-5-5 apontando para claude-opus-5-5. Uma bateria anterior registrou esse apelido apontando para gemini-4-argon. Não atribuir a reprodução mais recente ao Gemini nem inferir identidade real a partir do apelido. Não foi determinado nesta análise quando ou por quem o mapeamento mudou.

Pontos de extensão: supplierRequestBody monta a requisição; proxySupplier faz o transporte e os retries HTTP; UsageTap repassa eventos imediatamente. O agregador anthropicStreamToMessage valida respostas coletadas. Nenhum desses componentes conhece com segurança a conclusão semântica da tarefa nem se o cliente executou uma ferramenta anteriormente enviada.

Uma instrução preventiva para usar ferramentas nativas, respeitando planos e confirmações, é menos invasiva que continuação automática, mas exige teste comparativo e não oferece garantia. Alterar tool_choice para forçar ferramentas globalmente impediria respostas finais legítimas e não é uma correção adequada.

Recuperação candidata, ainda não implementada: opt-in por rota, no máximo uma tentativa, orçamento de tempo e tamanho, preservação das instruções e permissões originais. Não recuperar respostas que pedem confirmação, recusam a ação, atingem limite de tokens, contêm erro ou já emitiram ferramentas. Não interpretar XML/JSON textual como comando. Uma heurística de promessa é ambígua e não deve ser ativada globalmente sem medir falsos positivos.

Para substituir uma resposta antes de encerrá-la, seria necessário reter eventos antes de enviá-los ao cliente, ou implementar uma composição de streams com índices, IDs e consumo corretos. Isso introduz latência e memória e precisa preservar cancelamento, backpressure e sinais de vida. Uma chamada nova pode gerar ferramentas diferentes, mesmo sem repetir as anteriores; ausência de tool_use não é prova suficiente de segurança.

Validação necessária antes de ativação: transporte fragmentado, ferramentas paralelas, cancelamento durante recuperação, respostas finais, citações de sintaxe de ferramenta, modo planejamento, confirmação pendente, ferramenta de servidor com efeitos, limite de memória, contagem das duas chamadas e erro na tentativa adicional. Comparar também a mesma tarefa e o mesmo mapeamento no cliente oficial e na API.

As proteções de streaming publicadas em c403d26 continuam distintas: detectam ausência de message_stop, mantêm sinais de vida durante o stream e sinalizam falhas de leitura. Elas não corrigem end_turn semanticamente prematuro nem indisponibilidade do fornecedor.