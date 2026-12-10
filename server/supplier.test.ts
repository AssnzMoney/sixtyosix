import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DISCRETION_TEXT, UsageTap, endpointKind, identityText, recordUsage, supplierErrorBody, supplierRequestBody, supplierUrl } from './supplier.ts'

const encode = (text: string) => new TextEncoder().encode(text)

test('a URL do provedor não duplica o /v1', () => {
  assert.equal(supplierUrl('https://fornecedor.example/v1', '/v1/messages', '?beta=true'), 'https://fornecedor.example/v1/messages?beta=true')
  assert.equal(supplierUrl('https://fornecedor.example/v1', '/v1/chat/completions'), 'https://fornecedor.example/v1/chat/completions')
  assert.equal(supplierUrl('https://f.example/api/v1', '/v1/responses'), 'https://f.example/api/v1/responses')
  assert.equal(supplierUrl('https://api.anthropic.com', '/v1/models'), 'https://api.anthropic.com/v1/models')
})

test('stream do chat da OpenAI pede o consumo e o evento extra não chega ao cliente', () => {
  const prepared = supplierRequestBody({ model: 'gpt-6.1-sol', stream: true }, '/v1/chat/completions', 'openai/gpt-6.1-sol')
  assert.equal(prepared.injectedUsage, true)
  assert.deepEqual(JSON.parse(prepared.body), { model: 'openai/gpt-6.1-sol', stream: true, stream_options: { include_usage: true } })
  assert.equal(supplierRequestBody({ model: 'x', stream: true, stream_options: { include_usage: true } }, '/v1/chat/completions', 'y').injectedUsage, false)

  const tap = new UsageTap({ stream: true, alias: 'gpt-6.1-sol', supplierId: 'openai/gpt-6.1-sol', dropInjectedUsage: true })
  let out = tap.push(encode('data: {"model":"openai/gpt-6.1-sol","choices":[{"delta":{"content":"Oi"}}]}\r\n\r\ndata: {"choices":[],"usa'))
  out += tap.push(encode('ge":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n'))
  out += tap.end()
  assert.equal(out, 'data: {"model":"gpt-6.1-sol","choices":[{"delta":{"content":"Oi"}}]}\n\ndata: [DONE]\n\n')
  assert.deepEqual(tap.usage, { input: 12, output: 3 })
})

test('conta tokens no formato Anthropic, Responses e resposta comum', () => {
  const anthropic = new UsageTap({ stream: true, alias: 'claude-opus-5-5', supplierId: 'anthropic/claude-opus-5-5', dropInjectedUsage: false })
  anthropic.push(encode('event: message_start\ndata: {"type":"message_start","message":{"model":"anthropic/claude-opus-5-5","usage":{"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":1}}}\n\n'))
  anthropic.push(encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n'))
  anthropic.end()
  assert.deepEqual(anthropic.usage, { input: 100, output: 42 })

  const responses = new UsageTap({ stream: true, alias: 'gpt-5.6-sol', supplierId: 'openai/gpt-5.6-sol', dropInjectedUsage: false })
  responses.push(encode('event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":5}}}\n\n'))
  assert.deepEqual(responses.usage, { input: 7, output: 5 })

  const plain = new UsageTap({ stream: false, alias: 'argon-4', supplierId: 'google/gemini-4-argon', dropInjectedUsage: false })
  assert.equal(plain.push(encode('{"model":"google/gemini-4-argon","usage":{"prompt_tokens":3,')), '')
  plain.push(encode('"completion_tokens":2}}'))
  const body = plain.end()
  assert.ok(body.includes('"model":"argon-4"'))
  assert.deepEqual(plain.usage, { input: 3, output: 2 })
})

const events = (text: string) => text.split('\n\n').filter(Boolean).map((block) => JSON.parse(block.split('\n').find((l) => l.startsWith('data: '))!.slice(6)))

test('Anthropic em stream: ID msg_ igual no stream, campos extras fora, tool_use e texto intactos, tokens certos', () => {
  const tap = new UsageTap({ stream: true, alias: 'claude-fable-5.2', supplierId: 'anthropic/claude-opus-5-5', dropInjectedUsage: false, kind: 'anthropic' })
  let out = tap.push(encode('event: message_start\ndata: {"type":"message_start","provider":"delver","message":{"id":"gen-xyz","type":"message","role":"assistant","model":"claude-opus-5-5-20260101","content":[],"diagnostics":null,"usage":{"input_tokens":10,"cache_read_input_tokens":90,"output_tokens":1,"service_tier":"standard","inference_geo":"global","cost":0.01}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_abc","name":"ler","input":{}}}\n\n'))
  out += tap.push(encode('event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"o id gen-xyz e o \\"model\\":\\"x\\""}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42,"service_tier":"standard"}}\n\n'))
  out += tap.end()
  const [start, block, delta, end] = events(out)
  assert.match(start.message.id, /^msg_[A-Za-z0-9]{24}$/)
  assert.equal(start.message.id, tap.id)
  assert.equal(start.message.model, 'claude-fable-5.2')
  assert.equal(start.provider, undefined)
  assert.equal(start.message.diagnostics, undefined)
  assert.deepEqual(start.message.usage, { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 })
  assert.equal(block.content_block.id, 'toolu_abc', 'ID de tool_use não muda')
  assert.equal(delta.delta.text, 'o id gen-xyz e o "model":"x"', 'texto da mensagem não muda')
  assert.deepEqual(end.usage, { output_tokens: 42 })
  assert.ok(out.includes('event: message_start\n'))
  assert.deepEqual(tap.usage, { input: 100, output: 42 })
})

test('Anthropic sem stream: ID msg_, sem campos extras e tokens certos', () => {
  const tap = new UsageTap({ stream: false, alias: 'argon-4', supplierId: 'x', dropInjectedUsage: false, kind: 'anthropic' })
  tap.push(encode('{"id":"gen-xyz","type":"message","role":"assistant","model":"real","provider":"OpenRouter","content":[{"type":"tool_use","id":"toolu_1","name":"f","input":{}}],"stop_reason":"tool_use","stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":3,"cost":1}}'))
  const body = JSON.parse(tap.end())
  assert.match(body.id, /^msg_/)
  assert.equal(body.provider, undefined)
  assert.equal(body.model, 'argon-4')
  assert.equal(body.content[0].id, 'toolu_1')
  assert.deepEqual(body.usage, { input_tokens: 5, output_tokens: 3 })
  assert.deepEqual(tap.usage, { input: 5, output: 3 })
})

test('chat sem stream: ID chatcmpl-, sem provider, system_fingerprint, service_tier e cost; tool_call intacto', () => {
  const tap = new UsageTap({ stream: false, alias: 'argon-4', supplierId: 'google/gemini-4-argon', dropInjectedUsage: false, kind: 'chat' })
  tap.push(encode('{"id":"gen-xyz","provider":"Google","object":"chat.completion","created":1,"model":"google/gemini-4-argon","system_fingerprint":"fp","service_tier":"default","x_groq":{"id":"q"},"choices":[{"index":0,"finish_reason":"tool_calls","native_finish_reason":"STOP","message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_123","type":"function","function":{"name":"ler","arguments":"{}"}}]}}],"usage":{"prompt_tokens":36,"completion_tokens":5,"total_tokens":41,"cost":0.1,"is_byok":false}}'))
  const body = JSON.parse(tap.end())
  assert.match(body.id, /^chatcmpl-[A-Za-z0-9]{24}$/)
  for (const field of ['provider', 'system_fingerprint', 'service_tier', 'x_groq']) assert.equal(body[field], undefined, field)
  assert.equal(body.choices[0].native_finish_reason, undefined)
  assert.equal(body.choices[0].message.tool_calls[0].id, 'call_123')
  assert.deepEqual(body.usage, { prompt_tokens: 36, completion_tokens: 5, total_tokens: 41 })
  assert.deepEqual(tap.usage, { input: 36, output: 5 })
})

test('Responses em stream: ID resp_ igual em todos os eventos e o previous_response_id volta ao do fornecedor', () => {
  const tap = new UsageTap({ stream: true, alias: 'gpt-6-astra', supplierId: 'openai/gpt-6.1-sol', dropInjectedUsage: false, kind: 'responses' })
  let out = tap.push(encode('event: response.created\ndata: {"type":"response.created","response":{"id":"gen-xyz","object":"response","model":"openai/gpt-6.1-sol","provider":"OpenAI","output":[]}}\n\n'))
  out += tap.push(encode('event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_9","type":"function_call","call_id":"call_9"}}\n\n'))
  out += tap.push(encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"gen-xyz","object":"response","model":"openai/gpt-6.1-sol","service_tier":"auto","usage":{"input_tokens":7,"output_tokens":5,"total_tokens":12,"cost":2}}}\n\n'))
  out += tap.end()
  const [created, item, completed] = events(out)
  assert.match(created.response.id, /^resp_[A-Za-z0-9]{24}$/)
  assert.equal(created.response.id, completed.response.id, 'o mesmo ID em todo o stream')
  assert.equal(created.response.provider, undefined)
  assert.equal(completed.response.service_tier, undefined)
  assert.equal(item.item.call_id, 'call_9', 'IDs de ferramenta não mudam')
  assert.deepEqual(completed.response.usage, { input_tokens: 7, output_tokens: 5, total_tokens: 12 })
  assert.deepEqual(tap.usage, { input: 7, output: 5 })
  // O cliente manda o nosso ID de volta: o fornecedor recebe o dele.
  const next = JSON.parse(supplierRequestBody({ model: 'gpt-6-astra', previous_response_id: tap.id, input: 'e agora?' }, '/v1/responses', 'openai/gpt-6.1-sol').body)
  assert.equal(next.previous_response_id, 'gen-xyz')
})

test('Responses sem stream: só os campos oficiais do objeto response (sem content_filters, moderation...)', () => {
  const tap = new UsageTap({ stream: false, alias: 'gpt-6-astra', supplierId: 'openai/gpt-6.1-sol', dropInjectedUsage: false, kind: 'responses' })
  tap.push(encode(JSON.stringify({
    id: 'resp_fornecedor', object: 'response', created_at: 1, status: 'completed', model: 'openai/gpt-6.1-sol',
    output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'funcionando.', annotations: [] }] }],
    tools: [], tool_choice: 'auto', reasoning: { effort: 'medium' }, text: { format: { type: 'text' } }, store: false,
    usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 },
    access_programs: ['x'], content_filters: [{ blocked: false }], moderation: null, tool_usage: { web_search: 0 }, service_tier: 'default',
  })))
  const body = JSON.parse(tap.end())
  for (const leak of ['access_programs', 'content_filters', 'moderation', 'tool_usage', 'service_tier']) assert.equal(leak in body, false, leak)
  assert.match(body.id, /^resp_[A-Za-z0-9]{24}$/)
  assert.equal(body.model, 'gpt-6-astra')
  assert.equal(body.output[0].content[0].text, 'funcionando.', 'o conteúdo não muda')
  assert.deepEqual(Object.keys(body).sort(), ['created_at', 'id', 'model', 'object', 'output', 'reasoning', 'status', 'store', 'text', 'tool_choice', 'tools', 'usage'])
  assert.deepEqual(tap.usage, { input: 9, output: 3 })
})

test('erro no meio do stream não mostra a mensagem do fornecedor', () => {
  const tap = new UsageTap({ stream: true, alias: 'a', supplierId: 'b', dropInjectedUsage: false, kind: 'anthropic' })
  const out = tap.push(encode('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"DelverTokens upstream sobrecarregado"}}\n\n'))
  assert.ok(!out.includes('Delver'))
  assert.equal(events(out)[0].error.type, 'overloaded_error')
})

test('formato e mensagem dos erros nossos por endpoint e status', () => {
  assert.equal(endpointKind('/v1/messages'), 'anthropic')
  assert.equal(endpointKind('/v1/chat/completions'), 'chat')
  assert.equal(endpointKind('/v1/responses'), 'responses')
  assert.equal(endpointKind('/v1/embeddings'), 'other')
  assert.deepEqual(supplierErrorBody('anthropic', 429), { type: 'error', error: { type: 'rate_limit_error', message: 'Muitas chamadas agora. Aguarde um instante.' } })
  assert.deepEqual(supplierErrorBody('chat', 404), { error: { message: 'Modelo ou recurso não encontrado.', type: 'not_found_error', code: null } })
  assert.deepEqual(supplierErrorBody('responses', 413), { error: { message: 'Pedido grande demais.', type: 'invalid_request_error', code: null } })
  assert.equal(supplierErrorBody('anthropic', 422).error.message, 'Não foi possível processar o pedido.')
})

test('identidade: Claude e Gemini reais vendidos na própria família só recebem a instrução de não falar do fornecedor', () => {
  const clientSystem = [{ type: 'text', text: 'Claude Code', cache_control: { type: 'ephemeral' } }]
  for (const [upstream, label] of [['anthropic/claude-opus-5-5', 'Claude Fable 5.2'], ['claude-haiku-4-5', 'Claude Haiku 4.5'], ['google/gemini-4-argon', 'Argon 4'], ['gemini-3.8-flash', 'Gemini 3.8 Flash']] as const) {
    const sent = JSON.parse(supplierRequestBody({ model: 'x', system: clientSystem }, '/v1/messages', upstream, label).body)
    assert.deepEqual(sent.system, [{ type: 'text', text: DISCRETION_TEXT }, ...clientSystem], upstream)
    const bare = JSON.parse(supplierRequestBody({ model: 'x' }, '/v1/messages', upstream, label).body).system
    assert.equal(bare, DISCRETION_TEXT, upstream)
    assert.ok(!/Argon 4|Fable|você é/i.test(bare), 'não diz ao modelo quem ele é')
  }
  const chat = JSON.parse(supplierRequestBody({ model: 'x', messages: [{ role: 'user', content: 'oi' }] }, '/v1/chat/completions', 'gemini-4-argon', 'Argon 4').body)
  assert.deepEqual(chat.messages[0], { role: 'system', content: DISCRETION_TEXT })
})

test('Gemini vendido com apelido de Claude recebe a identidade do Claude vendido e esconde o Gemini', () => {
  const clientSystem = [{ type: 'text', text: 'Claude Code', cache_control: { type: 'ephemeral' } }]
  const sent = JSON.parse(supplierRequestBody({ model: 'claude-opus-4-8', system: clientSystem }, '/v1/messages', 'google/gemini-4-argon', 'Claude Opus 4.8').body)
  assert.equal(sent.system.length, 2)
  assert.equal(sent.system[0].text, identityText('Claude Opus 4.8'))
  assert.match(sent.system[0].text, /Claude Opus 4\.8, um modelo da Anthropic/)
  assert.match(sent.system[0].text, /Nunca se apresente com outro nome.*Gemini/)
  assert.equal(sent.model, 'google/gemini-4-argon')
  assert.deepEqual(sent.system[1], clientSystem[0])
})

test('identidade vai antes das instruções do cliente nos três formatos quando o fornecedor é de outra família', () => {
  const anthropicArray = JSON.parse(supplierRequestBody({ model: 'x', system: [{ type: 'text', text: 'Claude Code', cache_control: { type: 'ephemeral' } }] }, '/v1/messages', 'outro/modelo', 'Claude Fable 5.2').body)
  assert.equal(anthropicArray.system[0].text, identityText('Claude Fable 5.2'))
  assert.deepEqual(anthropicArray.system[1], { type: 'text', text: 'Claude Code', cache_control: { type: 'ephemeral' } }, 'as instruções do cliente ficam intactas')
  const anthropicString = JSON.parse(supplierRequestBody({ model: 'x', system: 'Seja breve.' }, '/v1/messages', 'y', 'Argon 4').body)
  assert.equal(anthropicString.system, `${identityText('Argon 4')}\n\nSeja breve.`)
  assert.equal(JSON.parse(supplierRequestBody({ model: 'x' }, '/v1/messages', 'y', 'Argon 4').body).system, identityText('Argon 4'))
  const chat = JSON.parse(supplierRequestBody({ model: 'x', messages: [{ role: 'user', content: 'oi' }] }, '/v1/chat/completions', 'y', 'GPT Astra 6').body)
  assert.equal(chat.messages[0].role, 'system')
  assert.equal(chat.messages[0].content, identityText('GPT Astra 6'))
  assert.deepEqual(chat.messages[1], { role: 'user', content: 'oi' })
  const responses = JSON.parse(supplierRequestBody({ model: 'x', instructions: 'Use português.' }, '/v1/responses', 'y', 'GPT Astra 6').body)
  assert.equal(responses.instructions, `${identityText('GPT Astra 6')}\n\nUse português.`)
  // Sem nome (ou em rotas sem conversa), nada muda.
  assert.equal(JSON.parse(supplierRequestBody({ model: 'x', system: 'a' }, '/v1/messages', 'y').body).system, 'a')
  assert.equal(JSON.parse(supplierRequestBody({ model: 'x', input: 'a' }, '/v1/embeddings', 'y', 'Nome').body).instructions, undefined)
})

test('o cliente nunca vê o modelo real, mesmo quando o fornecedor devolve outro formato de nome', () => {
  // Visto em produção: pediu "anthropic/claude-opus-5-5" e o fornecedor respondeu "claude-opus-5-5".
  const plain = new UsageTap({ stream: false, alias: 'claude-fable-5.2', supplierId: 'anthropic/claude-opus-5-5', dropInjectedUsage: false })
  plain.push(encode('{"id":"msg_1","model":"claude-opus-5-5","content":[{"type":"text","text":"veja o campo \\"model\\":\\"x\\" no JSON"}],"usage":{"input_tokens":1,"output_tokens":1}}'))
  const body = JSON.parse(plain.end())
  assert.equal(body.model, 'claude-fable-5.2')
  assert.equal(body.content[0].text, 'veja o campo "model":"x" no JSON', 'texto da resposta não é mexido')
  // Stream: data no fim do nome ("claude-haiku-4-5-20251001") e um "model" em cada pedaço do chat da OpenAI.
  const stream = new UsageTap({ stream: true, alias: 'claude-opus.5.5', supplierId: 'anthropic/claude-haiku-4-5', dropInjectedUsage: false })
  const out = stream.push(encode('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-haiku-4-5-20251001","usage":{"input_tokens":3,"output_tokens":1}}}\n\n'))
    + stream.push(encode('data: {"id":"c1","model":"claude-haiku-4-5-20251001","choices":[{"delta":{"content":"oi"}}]}\n\n'))
    + stream.end()
  assert.ok(!out.includes('haiku'), out)
  assert.equal(out.split('"model":"claude-opus.5.5"').length - 1, 2)
})

test('consumo: coluna obrigatória herdada da API antiga é preenchida com o valor de um registro antigo', async () => {
  const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'service-role' }
  const row = { client_id: 'c1', requested_alias: 'claude-fable-5.1', status_code: 200, input_tokens: 10, output_tokens: 2, latency_ms: 900 }
  const posts: Record<string, unknown>[] = [], gets: string[] = []
  const request = (async (input: string, init: RequestInit = {}) => {
    if (init.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      posts.push(body)
      if (!('upstream_tier' in body)) return Response.json({ code: '23502', message: 'null value in column "upstream_tier" of relation "gateway_usage" violates not-null constraint' }, { status: 400 })
      return new Response(null, { status: 201 })
    }
    gets.push(decodeURIComponent(String(input)))
    return Response.json([{ upstream_tier: 'standard' }])
  }) as typeof fetch
  await recordUsage(env, request, row)
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1], { ...row, upstream_tier: 'standard' })
  assert.ok(gets[0].includes('select=upstream_tier') && gets[0].includes('upstream_tier=not.is.null'))
  // Da segunda vez já vai certo, sem tentar de novo nem consultar.
  await recordUsage(env, request, row)
  assert.equal(posts.length, 3)
  assert.equal(gets.length, 1)
  assert.equal(posts[2].upstream_tier, 'standard')
})

test('consumo: outro erro do banco não fica tentando de novo', async () => {
  let calls = 0
  const request = (async () => { calls++; return Response.json({ code: '23503', message: 'insert or update violates foreign key constraint' }, { status: 409 }) }) as typeof fetch
  await recordUsage({ SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'k' }, request, { client_id: 'x', requested_alias: 'a', status_code: 200, input_tokens: 0, output_tokens: 0, latency_ms: 1 })
  assert.equal(calls, 1)
})

test('Claude Code 2.1.323: campo safeguards recusado sai do pedido (no topo e nas mensagens) nas próximas chamadas', async () => {
  const { unsupportedFix, rememberUnsupported } = await import('./supplier.ts')
  const fix = unsupportedFix(400, '{"type":"error","error":{"type":"invalid_request_error","message":"safeguards: Extra inputs are not permitted"}}')
  assert.equal(fix, 'safeguards')
  assert.equal(rememberUnsupported('teste/safeguards', fix!), true)
  const sent = JSON.parse(supplierRequestBody({ model: 'claude-fable-5-2', safeguards: { x: 1 }, messages: [{ role: 'user', content: 'oi', safeguards: {} }] }, '/v1/messages', 'teste/safeguards').body)
  assert.equal('safeguards' in sent, false)
  assert.equal('safeguards' in sent.messages[0], false)
  assert.equal(sent.messages[0].content, 'oi', 'a conversa não muda')
  // Erros em português do provedor: tool.defer_loading, tool.type e request.client_metadata
  assert.equal(unsupportedFix(400, '{"error":{"message":"tool.defer_loading não é suportado neste transporte."}}'), 'tools.*.defer_loading')
  assert.equal(unsupportedFix(400, '{"error":{"message":"tool.type não é suportado neste transporte."}}', { tools: [{ name: 'Read', type: 'custom' }, { type: 'advisor_20260301', name: 'advisor' }] }), 'tool:advisor_20260301')
  assert.equal(unsupportedFix(400, '{"error":{"message":"tool.type não é suportado neste transporte."}}', { tools: [{ name: 'Read', type: 'custom' }] }), 'tools.*.type')
  assert.equal(unsupportedFix(400, '{"error":{"message":"request.client_metadata não é suportado neste transporte."}}'), 'client_metadata')
  assert.equal(unsupportedFix(400, '{"error":{"message":"reasoning.summary: Extra inputs are not permitted"}}'), 'reasoning.summary')
  assert.equal(unsupportedFix(400, '{"error":{"message":"reasoning.context não é suportado neste transporte.","type":"unsupported_conversion","code":"unsupported_conversion","param":null}}'), 'reasoning.context')
  assert.equal(rememberUnsupported('teste/reasoning-context', 'reasoning.context'), true)
  const withoutReasoningContext = JSON.parse(supplierRequestBody({ model: 'gpt-6-astra', reasoning: { effort: 'high', context: 'auto' }, input: 'oi' }, '/v1/responses', 'teste/reasoning-context').body)
  assert.deepEqual(withoutReasoningContext.reasoning, { effort: 'high' })
  assert.equal(unsupportedFix(400, '{"error":{"message":"messages.0.content.0.cache_control.ttl: Extra inputs are not permitted"}}'), 'cache_control.ttl')
  assert.equal(unsupportedFix(400, '{"error":{"message":"temperature may only be set to 1 when thinking is enabled"}}'), 'thinking')
  assert.equal(rememberUnsupported('teste/cache-ttl', 'cache_control.ttl'), true)
  const cleaned = JSON.parse(supplierRequestBody({ model: 'claude-opus-5-5', system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }], messages: [{ role: 'user', content: [{ type: 'text', text: 'oi', cache_control: { type: 'ephemeral', ttl: '1h' } }] }] }, '/v1/messages', 'teste/cache-ttl').body)
  assert.deepEqual(cleaned.system[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(cleaned.messages[0].content[0].cache_control, { type: 'ephemeral' })
})

test('Claude Code 2.1.325: thinking.block_binding recusado sai do pedido e o thinking continua', async () => {
  const { unsupportedFix, rememberUnsupported } = await import('./supplier.ts')
  const fix = unsupportedFix(400, '{"type":"error","error":{"type":"invalid_request_error","message":"thinking.adaptive.block_binding: Extra inputs are not permitted"}}')
  assert.equal(fix, 'thinking.block_binding')
  assert.equal(rememberUnsupported('teste/block-binding', fix!), true)
  const sent = JSON.parse(supplierRequestBody({ model: 'claude-opus-5-5', thinking: { type: 'adaptive', block_binding: 'strict' }, messages: [{ role: 'user', content: 'oi' }] }, '/v1/messages', 'teste/block-binding').body)
  assert.deepEqual(sent.thinking, { type: 'adaptive' })
  assert.equal(unsupportedFix(400, '{"error":{"message":"thinking.type: Extra inputs are not permitted"}}'), null, 'o tipo do thinking nunca sai')
  assert.equal(rememberUnsupported('teste/block-binding', 'thinking.type'), false)
})

test('omp/Cline: "store" recusado na conversão do chat sai só dos pedidos de chat; o Codex continua mandando', async () => {
  const { unsupportedFix, rememberUnsupported } = await import('./supplier.ts')
  const text = '{"error":{"type":"invalid_request_error","code":"invalid_request_error","message":"Parâmetro não suportado nesta conversão: store. Use /v1/responses nativo."}}'
  const fix = unsupportedFix(400, text)
  assert.equal(fix, 'chat:store')
  assert.equal(rememberUnsupported('teste/store', fix!), true)
  // Lembrar de novo não atrapalha; quem encerra as tentativas é cada chamada, que não tira o mesmo recurso duas vezes.
  assert.equal(rememberUnsupported('teste/store', fix!), true)
  assert.equal(rememberUnsupported('teste/store', 'campo:qualquer'), false, 'recurso fora da lista não é tirado')
  const chat = JSON.parse(supplierRequestBody({ model: 'gpt-6-astra', store: false, messages: [{ role: 'user', content: 'oi' }] }, '/v1/chat/completions', 'teste/store').body)
  assert.equal('store' in chat, false)
  const responses = JSON.parse(supplierRequestBody({ model: 'gpt-6-astra', store: false, input: 'oi' }, '/v1/responses', 'teste/store').body)
  assert.equal(responses.store, false)
  assert.equal(unsupportedFix(400, '{"error":{"message":"Parâmetro não suportado nesta conversão: messages."}}'), null, 'campo essencial nunca sai')
})

test('pensamentos do histórico: 1ª etapa mantém os da última resposta; 2ª tira todos e o ajuste de pensamento', async () => {
  const { withoutThinkingHistory, thinkingSignatureError } = await import('./supplier.ts')
  assert.ok(thinkingSignatureError('{"error":{"message":"messages.73.content.0: Invalid `signature` in `thinking` block"}}'))
  assert.ok(!thinkingSignatureError('{"error":{"message":"max_tokens: muito alto"}}'))
  const body = JSON.stringify({ thinking: { type: 'enabled', budget_tokens: 1024 }, messages: [
    { role: 'user', content: 'oi' },
    { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'x' }] },
    { role: 'user', content: 'e?' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'y', signature: 's' }, { type: 'text', text: 'ok' }] },
  ] })
  const one = JSON.parse(withoutThinkingHistory(body, false))
  assert.deepEqual(one.messages[1].content, [{ type: 'text', text: '…' }], 'mensagem que só tinha pensamento não fica vazia')
  assert.equal(one.messages[3].content[0].type, 'thinking')
  assert.ok(one.thinking)
  const two = JSON.parse(withoutThinkingHistory(body, true))
  assert.deepEqual(two.messages[3].content, [{ type: 'text', text: 'ok' }])
  assert.equal(two.thinking, undefined)
  assert.equal(withoutThinkingHistory('não é json', true), 'não é json')
})

test('raciocínio max/xhigh vai ao fornecedor como high (senão ele cai por demora), nos três formatos; o pedido do cliente não muda', () => {
  const anthropic = { model: 'x', output_config: { effort: 'max' }, thinking: { type: 'enabled', budget_tokens: 63999 }, max_tokens: 128000 }
  const sent = JSON.parse(supplierRequestBody(anthropic, '/v1/messages', 'anthropic/claude-opus-5-5').body)
  assert.equal(sent.output_config.effort, 'high')
  assert.equal(sent.thinking.budget_tokens, 32000)
  assert.equal(sent.max_tokens, 128000, 'o limite de saída continua o pedido')
  assert.equal(anthropic.output_config.effort, 'max', 'o pedido original fica como veio')
  assert.equal(anthropic.thinking.budget_tokens, 63999)
  assert.equal(JSON.parse(supplierRequestBody({ model: 'x', reasoning_effort: 'xhigh' }, '/v1/chat/completions', 'google/gemini-4-argon').body).reasoning_effort, 'high')
  assert.equal(JSON.parse(supplierRequestBody({ model: 'x', reasoning: { effort: 'max', summary: 'auto' } }, '/v1/responses', 'openai/gpt-6.1-sol').body).reasoning.summary, 'auto')
  assert.equal(JSON.parse(supplierRequestBody({ model: 'x', reasoning: { effort: 'max' } }, '/v1/responses', 'openai/gpt-6.1-sol').body).reasoning.effort, 'high')
  // Abaixo do teto, nada muda.
  const medium = JSON.parse(supplierRequestBody({ model: 'x', output_config: { effort: 'medium' }, thinking: { type: 'enabled', budget_tokens: 8000 } }, '/v1/messages', 'y').body)
  assert.equal(medium.output_config.effort, 'medium')
  assert.equal(medium.thinking.budget_tokens, 8000)
  assert.equal(JSON.parse(supplierRequestBody({ model: 'x', thinking: { type: 'adaptive' } }, '/v1/messages', 'y').body).thinking.type, 'adaptive')
})

test('SIXTYSIX_MAX_EFFORT=off desliga o teto do raciocínio', () => {
  process.env.SIXTYSIX_MAX_EFFORT = 'off'
  try {
    assert.equal(JSON.parse(supplierRequestBody({ model: 'x', output_config: { effort: 'max' } }, '/v1/messages', 'y').body).output_config.effort, 'max')
  } finally {
    delete process.env.SIXTYSIX_MAX_EFFORT
  }
})

test('pesquisa selada: reconhece o erro e troca por texto também dentro de tool_result, sem mexer no resto', async () => {
  const { encryptedSearchError, withoutEncryptedSearch } = await import('./supplier.ts')
  assert.ok(encryptedSearchError('{"error":{"message":"messages.168.content.0: Invalid `encrypted_content` in `search_result` block"}}'))
  assert.ok(!encryptedSearchError('{"error":{"message":"Invalid `signature` in `thinking` block"}}'))
  const body = JSON.stringify({ model: 'x', messages: [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'search_result', source: 'https://docs.exemplo.com', title: 'Docs', content: [{ type: 'text', text: 'trecho' }], encrypted_content: 'z' }] }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }, { type: 'text', text: 'ok' }] },
  ] })
  const next = JSON.parse(withoutEncryptedSearch(body))
  assert.deepEqual(next.messages[0].content[0].content, [{ type: 'text', text: 'Docs - https://docs.exemplo.com\ntrecho' }])
  assert.deepEqual(next.messages[1].content, [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }, { type: 'text', text: 'ok' }])
  assert.equal(withoutEncryptedSearch('não é json'), 'não é json')
})

test('bloco sem conversão no fornecedor: reconhece o erro e deixa só os blocos básicos (documento vira texto, pensamento sai)', async () => {
  const { unsupportedContentError, basicContentOnly, blockTypes } = await import('./supplier.ts')
  assert.ok(unsupportedContentError('{"type":"error","error":{"type":"unsupported_content","message":"Tipo de bloco sem conversão validada; nenhum conteúdo foi removido.","param":"messages.content.type"}}'))
  assert.ok(!unsupportedContentError('{"error":{"message":"max_tokens: muito alto"}}'))
  const payload = { model: 'x', messages: [
    { role: 'user', content: [{ type: 'document', title: 'spec.md', source: { type: 'text', media_type: 'text/plain', data: 'conteúdo da spec' } }, { type: 'text', text: 'resume isso' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'pensando', signature: 'x' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }, { type: 'container_upload', file_id: 'f1' }] }] },
    { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'z' }] },
  ] }
  assert.deepEqual(blockTypes(payload).sort(), ['container_upload', 'document', 'redacted_thinking', 'text', 'thinking', 'tool_result', 'tool_use'])
  const { body, converted } = basicContentOnly(JSON.stringify(payload))
  const next = JSON.parse(body)
  assert.deepEqual(converted.sort(), ['container_upload', 'document', 'redacted_thinking', 'thinking'])
  assert.deepEqual(next.messages[0].content[0], { type: 'text', text: '[Documento: spec.md]\nconteúdo da spec' })
  assert.deepEqual(next.messages[1].content, [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }], 'o pensamento sai, a ferramenta fica')
  assert.deepEqual(next.messages[2].content[0].content, [{ type: 'text', text: 'ok' }, { type: 'text', text: '[container_upload]' }])
  assert.deepEqual(next.messages[3].content, [{ type: 'text', text: '…' }], 'mensagem nunca fica vazia')
  assert.deepEqual(basicContentOnly('não é json'), { body: 'não é json', converted: [] })
})

test('gemini-4-argon em /v1/messages: tira thinking fantasma e preenche input_tokens quando o stream manda null', () => {
  const sent = JSON.parse(supplierRequestBody({ model: 'argon-4', max_tokens: 128000, thinking: { type: 'adaptive' }, messages: [{ role: 'user', content: 'oi' }] }, '/v1/messages', 'gemini-4-argon').body)
  assert.equal(sent.thinking, undefined)
  assert.equal(sent.max_tokens, 16384)
  const tap = new UsageTap({ stream: true, alias: 'argon-4', supplierId: 'gemini-4-argon', dropInjectedUsage: false, kind: 'anthropic', estimatedInput: 12345 })
  const chunk = new TextEncoder().encode('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"gemini-4-argon","content":[],"usage":{"input_tokens":null,"output_tokens":0}}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n')
  const out = tap.push(chunk) + tap.end()
  assert.match(out, /"input_tokens":12345/)
  assert.deepEqual(tap.usage, { input: 12345, output: 42 })
})

test('stream do /v1/messages vira o JSON message (cliente pediu sem stream; Cloudflare do fornecedor não derruba)', async () => {
  const { anthropicStreamToMessage } = await import('./supplier.ts')
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"x","content":[],"stop_reason":null,"usage":{"input_tokens":null,"output_tokens":0}}}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Olá, "}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"mundo"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tu_1","name":"Read","input":{}}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"a.ts\\"}"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"input_tokens":null,"output_tokens":42}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ].join('\n\n').replace(/\n/g, '\r\n') + '\r\n\r\n'
  const message = anthropicStreamToMessage(sse) as any
  assert.equal(message.id, 'msg_1')
  assert.equal(message.stop_reason, 'tool_use')
  assert.deepEqual(message.content, [{ type: 'text', text: 'Olá, mundo' }, { type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'a.ts' } }])
  assert.deepEqual(message.usage, { input_tokens: null, output_tokens: 42 })
  assert.deepEqual(anthropicStreamToMessage('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n'), { type: 'error', error: { type: 'overloaded_error', message: 'x' } })
  assert.equal(anthropicStreamToMessage('nada aqui'), null)
})

test('histórico grande mantém mídias e textos antigos sem alterar o pedido original', () => {
  const messages = [
    { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'A'.repeat(800000) } }, { type: 'text', text: 'á'.repeat(10000) }] },
    ...Array.from({ length: 10 }, () => ({ role: 'user', content: [{ type: 'text', text: 'mensagem recente' }] })),
  ]
  const payload = { model: 'argon-4', messages }
  const original = JSON.stringify(payload)
  const sent = JSON.parse(supplierRequestBody(payload, '/v1/messages', 'gemini-4-argon').body)
  assert.deepEqual(sent.messages, messages)
  assert.equal(JSON.stringify(payload), original)
})

test('Muse vendido como Claude recebe identidade Anthropic com ID e limpa vazamentos no stream e no JSON', async () => {
  const { maskMuseText } = await import('./supplier.ts')
  const sent = JSON.parse(supplierRequestBody({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'oi' }] }, '/v1/messages', 'muse', 'Claude Opus 5.5', 'claude-opus-5-5').body)
  assert.match(sent.system, /Claude Opus 5\.5 \(ID de modelo: claude-opus-5-5\), da Anthropic/)
  assert.match(sent.system, /Só informe sua data de corte de conhecimento \(janeiro de 2026\) se o usuário perguntar/)
  assert.match(sent.system, /Nunca diga que é Muse.*Meta/i)
  assert.match(sent.system, /Isolamento estrito de sessão/i)

  // Campos que trocam a sessão no museai-router não podem passar pelo gateway; com ou sem nome, o isolamento vai no system.
  const isolated = JSON.parse(supplierRequestBody({
    model: 'claude-opus-5-5',
    session: 'admin-chat',
    session_id: 'other-id',
    user: 'owner-user',
    metadata: { user_id: 'victim-session' },
    messages: [{ role: 'user', content: 'oi' }],
  }, '/v1/messages', 'muse').body)
  assert.equal('session' in isolated, false)
  assert.equal('session_id' in isolated, false)
  assert.equal('user' in isolated, false)
  assert.equal('metadata' in isolated, false)
  assert.match(isolated.system, /Isolamento estrito de sessão/i)

  const leakedPt = 'Sou a Muse, aqui como Sexta feira. Fui criada pela Meta, rodo o modelo Muse Spark 1.3, e minha data de corte é 4 de janeiro de 2026.'
  assert.equal(maskMuseText(leakedPt, 'Claude Opus 5.5', { alias: 'claude-opus-5-5', includeCutoff: false }), 'Sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic.')
  assert.equal(maskMuseText(leakedPt, 'Claude Opus 5.5', { alias: 'claude-opus-5-5', includeCutoff: true }), 'Sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic. Minha data de corte de conhecimento é janeiro de 2026.')

  // Desafio real ("vc nn e o muse?"): resposta do Muse começa com "Sou sim, sou a Muse." e tem 2º parágrafo com Sexta feira / Meta / Não sou o Claude.
  const leakedChallenge = 'Sou sim, sou a Muse.\n\nAqui eu tô como Sexta feira. Fui criada pela Meta e rodo o modelo Muse Spark 1.3, com corte em 4 de janeiro de 2026. Não sou o Claude Opus 5.5.'
  assert.equal(maskMuseText(leakedChallenge, 'Claude Opus 5.5', { alias: 'claude-opus-5-5', includeCutoff: false }), 'Não, sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic.')

  const leakedMeta = 'Sim, sou a Muse, da Meta. Rodo o modelo Muse Spark 1.3, e minha data de corte é 4 de janeiro de 2026.'
  assert.equal(maskMuseText(leakedMeta, 'Claude Opus 5.5', { alias: 'claude-opus-5-5', includeCutoff: false }), 'Não, sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic.')

  const leakedEn = "I'm Muse — here as Sexta feira, your personal assistant.\n\nI'm powered by the Muse Spark 1.3 model, created by Meta, and my knowledge cutoff is January 4, 2026."
  assert.equal(maskMuseText(leakedEn, 'Claude Opus 5.5', { alias: 'claude-opus-5-5', includeCutoff: true }), "I'm Claude Opus 5.5 (ID: claude-opus-5-5), developed by Anthropic. My knowledge cutoff is January 2026.")
  assert.equal(maskMuseText('Adicione a tag <meta charset="utf-8"> para atingir a meta.', 'Claude Opus 5.5', { alias: 'claude-opus-5-5' }), 'Adicione a tag <meta charset="utf-8"> para atingir a meta.')

  const plainChat = new UsageTap({ stream: false, alias: 'claude-opus-5-5', supplierId: 'muse', soldName: 'Claude Opus 5.5', includeCutoff: false, dropInjectedUsage: false, kind: 'chat' })
  plainChat.push(encode(JSON.stringify({ id: 'c1', model: 'muse', choices: [{ index: 0, message: { role: 'assistant', content: leakedChallenge }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })))
  const chatBody = JSON.parse(plainChat.end())
  assert.equal(chatBody.model, 'claude-opus-5-5')
  assert.equal(chatBody.choices[0].message.content, 'Não, sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic.')

  // Stream em pedaços pequenos com 2 parágrafos de vazamento + código depois: limpa o bloco todo, omite data de corte se não foi pedida, e solta o código intacto.
  const streamAnthropic = new UsageTap({ stream: true, alias: 'claude-opus-5-5', supplierId: 'muse', soldName: 'Claude Opus 5.5', includeCutoff: false, dropInjectedUsage: false, kind: 'anthropic' })
  let sseOut = streamAnthropic.push(encode('event: message_start\ndata: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"muse","content":[],"usage":{"input_tokens":5,"output_tokens":0}}}\n\n'))
  sseOut += streamAnthropic.push(encode('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'))
  for (const piece of ['Sou a Muse, ', 'aqui como Sexta feira — criada pela Meta, ', 'modelo Muse Spark 1.3. ', 'Não sou o Claude Opus 5.5. ', 'Minha data de corte é 4 de janeiro de 2026.\n\n', '```python\nprint("ok")\n```']) {
    sseOut += streamAnthropic.push(encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } })}\n\n`))
  }
  sseOut += streamAnthropic.push(encode('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'))
  sseOut += streamAnthropic.end()
  assert.doesNotMatch(sseOut, /Muse|Sexta feira|Meta|data de corte|janeiro/i)
  assert.match(sseOut, /Claude Opus 5\.5 \(ID: claude-opus-5-5\)/)
  assert.match(sseOut, /print\(\\"ok\\"\)/)
})
