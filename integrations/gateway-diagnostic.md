Diagnóstico de imagens e ferramentas — 2026-12-01

Testes reais executados diretamente contra o fornecedor configurado, com credenciais mantidas no servidor e imagens sintéticas, sem conteúdo de clientes.

As seis rotas ativas não reconheceram a imagem enviada em Chat Completions: argon-4, gemini-4-hydrogen, gemini-4-neon, gpt-6-astra, claude-opus-5-5 e claude-opus-4-8. Retornaram HTTP 200 com respostas informando ausência de acesso visual. Algumas mencionaram receber somente um marcador de imagem.

O primeiro teste de OCR teve aviso de Fontconfig. Para eliminar essa variável, foi realizado outro teste com retângulos coloridos em PNG, sem fontes. Também falharam claude-opus-5-5, claude-opus-4-8 e argon-4 em Messages e gpt-6-astra em Responses. Duas alternativas do catálogo, gpt-4o e gemini-2.5-flash, também não reconheceram uma imagem de três cores em Chat Completions. Nenhuma rota alternativa foi ativada.

Esses resultados localizam uma falha no caminho do fornecedor, mas não revelam sua implementação interna nem comprovam a identidade dos modelos por trás dos identificadores do catálogo. Alterações no gateway da Six não restauram, por si só, uma imagem descartada depois do envio ao fornecedor.

Ferramentas: gemini-4-argon retornou tool_use nativo com argumentos corretos no teste de escolha forçada. Também passou no ciclo com escolha automática: solicitou read_probe para o registro alpha, recebeu tool_result e respondeu com o valor sintético ZX91Q7. Nenhuma ferramenta com efeitos reais foi executada. Isso não reproduz uma conversa longa, MCP ou a sessão afetada do aplicativo oficial.

Falhas locais corrigidas e cobertas por regressão:

O fallback basicContentOnly, próprio de Anthropic, era aplicado a Chat Completions após unsupported_content e transformava image_url em texto. Agora ele é restrito a Messages; outros formatos preservam a recusa em vez de reenviar sem imagem.

O fallback de saída estruturada agora limita o JSON à resposta final quando há ferramentas, preservando tools, tool_choice e histórico.

A proteção de thinking reconhece gemini-4-argon também com prefixo google/. Eventos SSE de erro são marcados como falha no consumo. O agregador SSE rejeita término incompleto e argumentos JSON inválidos, sem substituí-los por objeto vazio.

Validação local: 242 testes aprovados, TypeScript aprovado e build aprovado. O build emitiu avisos de configuração futura do Vite e tamanho de bundle.

Pendências: correção multimodal pelo fornecedor ou acesso a uma rota visual comprovadamente funcional; reprodução da sessão afetada no aplicativo oficial. Não converter texto arbitrário em ferramentas executáveis, não afirmar que o teste isolado resolve todas as sessões e não anunciar visão restaurada sem novo teste real.