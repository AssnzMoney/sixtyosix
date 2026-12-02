import { test } from 'node:test'
import assert from 'node:assert/strict'
import { anthropicStreamToMessage, rememberUnsupported, supplierRequestBody, UsageTap } from './supplier.ts'

const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
const start = event({ type: 'message_start', message: { type: 'message', content: [], stop_reason: null } })
const finish = event({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }) + event({ type: 'message_stop' })

test('repasse ao vivo sinaliza EOF sem message_stop, inclusive stream vazio', () => {
  for (const wire of ['', start, start + event({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })]) {
    const tap = new UsageTap({ stream: true, alias: 'test', supplierId: 'test', kind: 'anthropic', dropInjectedUsage: false })
    const out = tap.push(new TextEncoder().encode(wire)) + tap.end()
    assert.equal(tap.failure, 'stream encerrado sem message_stop')
    assert.match(out, /event: error/)
    assert.ok(!out.includes('"type":"message_stop"'))
  }
})

test('repasse aceita message_stop fragmentado e não duplica erro do fornecedor', () => {
  const wire = (start + finish).replace(/\n/g, '\r\n').trimEnd()
  const tap = new UsageTap({ stream: true, alias: 'test', supplierId: 'test', kind: 'anthropic', dropInjectedUsage: false })
  let out = ''
  for (const byte of new TextEncoder().encode(wire)) out += tap.push(new Uint8Array([byte]))
  out += tap.end()
  assert.equal(tap.failure, null)
  assert.ok(!out.includes('event: error'))
  assert.match(out, /"type":"message_stop"/)
  const failed = new UsageTap({ stream: true, alias: 'test', supplierId: 'test', kind: 'anthropic', dropInjectedUsage: false })
  const error = failed.push(new TextEncoder().encode(event({ type: 'error', error: { type: 'api_error', message: 'interno' } }))) + failed.end()
  assert.equal((error.match(/"type":"error"/g) ?? []).length, 1)
  assert.ok(failed.failure)
})

test('fallback de JSON com ferramentas limita o formato à resposta final e preserva o protocolo nativo', () => {
  const model = 'regression-json-native-tools'
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
  const payload = {
    system: [{ type: 'text', text: 'Instrução original' }],
    output_config: { format: { type: 'json_schema', schema } },
    tools: [{ name: 'Read', input_schema: { type: 'object' } }],
    tool_choice: { type: 'auto' },
    messages: [{ role: 'user', content: 'Confira o arquivo' }],
  }
  const original = JSON.stringify(payload)
  const native = JSON.parse(supplierRequestBody(payload, '/v1/messages', model).body)
  assert.deepEqual(native.system, payload.system, 'não injeta fallback se o formato é aceito')
  rememberUnsupported(model, 'output_config.format')
  const sent = JSON.parse(supplierRequestBody(payload, '/v1/messages', model).body)
  assert.deepEqual(sent.tools, payload.tools)
  assert.deepEqual(sent.tool_choice, payload.tool_choice)
  assert.deepEqual(sent.messages, payload.messages)
  assert.deepEqual(sent.system[0], payload.system[0])
  assert.match(sent.system[1].text, /somente à resposta final em texto/)
  assert.match(sent.system[1].text, /mecanismo nativo/)
  assert.ok(sent.system[1].text.endsWith(JSON.stringify(schema)))
  assert.equal(JSON.stringify(payload), original)
  const withoutTools = JSON.parse(supplierRequestBody({ ...payload, tools: [] }, '/v1/messages', model).body)
  assert.match(withoutTools.system[1].text, /^Responda somente com um objeto JSON/)
})

test('Gemini com prefixo recebe a mesma proteção de thinking e respeita opt-in', () => {
  const saved = process.env.SIXTYSIX_GEMINI_THINKING
  try {
    delete process.env.SIXTYSIX_GEMINI_THINKING
    const payload = { thinking: { type: 'adaptive' }, messages: [] }
    for (const id of ['gemini-4-argon', 'google/gemini-4-argon']) {
      assert.equal(JSON.parse(supplierRequestBody(payload, '/v1/messages', id).body).thinking, undefined)
    }
    assert.deepEqual(payload.thinking, { type: 'adaptive' })
    assert.deepEqual(JSON.parse(supplierRequestBody(payload, '/v1/messages', 'claude-test').body).thinking, payload.thinking)
    process.env.SIXTYSIX_GEMINI_THINKING = 'on'
    assert.deepEqual(JSON.parse(supplierRequestBody(payload, '/v1/messages', 'google/gemini-4-argon').body).thinking, payload.thinking)
  } finally {
    if (saved === undefined) delete process.env.SIXTYSIX_GEMINI_THINKING
    else process.env.SIXTYSIX_GEMINI_THINKING = saved
  }
})

test('erro SSE fica marcado como falha sem expor o detalhe ao cliente', () => {
  const tap = new UsageTap({ stream: true, alias: 'test', supplierId: 'test', kind: 'anthropic', dropInjectedUsage: false })
  const out = tap.push(new TextEncoder().encode(event({ type: 'error', error: { type: 'overloaded_error', message: 'detalhe interno' } }))) + tap.end()
  assert.ok(tap.failure)
  assert.ok(!out.includes('detalhe interno'))
  assert.match(out, /overloaded_error/)
})

test('agregador recusa stream interrompido e JSON SSE inválido', () => {
  assert.equal(anthropicStreamToMessage(start)?.type, 'error')
  assert.equal(anthropicStreamToMessage(start + 'data: {\n\n' + finish)?.type, 'error')
})

test('agregador preserva argumentos válidos e nunca substitui JSON inválido por objeto vazio', () => {
  const block = event({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'Read', input: {} } })
  const stop = event({ type: 'content_block_stop', index: 0 })
  const delta = (partial_json: string) => event({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } })
  for (const input of ['{', 'null', '[]']) {
    assert.equal(anthropicStreamToMessage(start + block + delta(input) + stop + finish)?.type, 'error')
  }
  assert.equal(anthropicStreamToMessage(start + block + finish)?.type, 'error')
  const result = anthropicStreamToMessage(start + block + delta('{"path":"a.ts"}') + stop + finish)
  assert.deepEqual(result?.content[0].input, { path: 'a.ts' })
  assert.equal(result?.stop_reason, 'tool_use')
})