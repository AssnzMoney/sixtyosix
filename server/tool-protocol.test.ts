import { test } from 'node:test'
import assert from 'node:assert/strict'
import { supplierRequestBody } from './supplier.ts'

test('Argon Messages preserva ferramentas, permissões e histórico ao orientar protocolo nativo', () => {
  const payload = {
    model: 'argon-4', system: 'Modo planejamento: peça confirmação antes de editar.',
    tools: [{ name: 'Read', input_schema: { type: 'object' } }],
    tool_choice: { type: 'none' },
    messages: [{ role: 'user', content: 'Mostre um exemplo JSON, sem executar.' }],
  }
  const original = JSON.stringify(payload)
  for (const upstream of ['gemini-4-argon', 'google/gemini-4-argon']) {
    const sent = JSON.parse(supplierRequestBody(payload, '/v1/messages', upstream).body)
    assert.deepEqual(sent.tools, payload.tools)
    assert.deepEqual(sent.tool_choice, payload.tool_choice)
    assert.deepEqual(sent.messages, payload.messages)
    assert.ok(sent.system.startsWith(payload.system))
    assert.match(sent.system, /mecanismo nativo/)
    assert.match(sent.system, /confirmações pendentes/)
    assert.match(sent.system, /Exemplos de código.*texto, não execução/)
    assert.match(sent.system, /Respostas finais.*não precisam chamar ferramentas/)
  }
  assert.equal(JSON.stringify(payload), original)
})

test('orientação não afeta Opus, outros protocolos nem pedidos sem ferramentas', () => {
  for (const [path, upstream, tools] of [
    ['/v1/messages', 'claude-opus-5-5', [{ name: 'Read' }]],
    ['/v1/chat/completions', 'gemini-4-argon', [{ name: 'Read' }]],
    ['/v1/messages', 'gemini-4-argon', []],
  ] as const) {
    const sent = JSON.parse(supplierRequestBody({ system: 'Original', tools }, path, upstream).body)
    assert.equal(sent.system, 'Original')
  }
})