import { test } from 'node:test'
import assert from 'node:assert/strict'
import { anthropicStreamToMessage, UsageTap } from './supplier.ts'

const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
function textTurn(text: string) {
  return [
    { type: 'message_start', message: { type: 'message', role: 'assistant', content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' },
  ].map(event).join('')
}

// Caracterização: validade do transporte não comprova conclusão da tarefa.
test('promessa com end_turn é repassada como texto, sem inventar ferramenta', () => {
  const text = "I'll read the referenced files now."
  const wire = textTurn(text)
  const tap = new UsageTap({ stream: true, alias: 'test', supplierId: 'test', kind: 'anthropic', dropInjectedUsage: false })
  const output = tap.push(new TextEncoder().encode(wire)) + tap.end()
  const message = anthropicStreamToMessage(output)
  assert.equal(tap.failure, null)
  assert.equal(message?.stop_reason, 'end_turn')
  assert.deepEqual(message?.content, [{ type: 'text', text }])
})

test('XML escrito pelo modelo não vira chamada executável no gateway', () => {
  const text = '<invoke name="Read"><parameter name="file_path">/sandbox/a.txt</parameter></invoke>'
  const tap = new UsageTap({ stream: true, alias: 'test', supplierId: 'test', kind: 'anthropic', dropInjectedUsage: false })
  const output = tap.push(new TextEncoder().encode(textTurn(text))) + tap.end()
  const message = anthropicStreamToMessage(output)
  assert.equal(message?.stop_reason, 'end_turn')
  assert.deepEqual(message?.content, [{ type: 'text', text }])
  assert.ok(!message?.content.some((block: { type: string }) => block.type === 'tool_use'))
})

test('pedido de confirmação e resposta final legítima preservam end_turn', () => {
  for (const text of ['Posso prosseguir com a alteração?', 'A análise terminou; nenhuma alteração é necessária.']) {
    const message = anthropicStreamToMessage(textTurn(text))
    assert.equal(message?.stop_reason, 'end_turn')
    assert.deepEqual(message?.content, [{ type: 'text', text }])
  }
})