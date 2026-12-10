import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import accessHandler, { localRequest, seal } from '../api/access.ts'
import { DISCRETION_TEXT, UsageTap } from './supplier.ts'
import { canonicalModels, clearRouterCache, createRouterAdmin, findRoute, loadRouter, normalizeAlias, routerStatus, sealSecret, unsealSecret } from './router.ts'
import { suggestAlias, suggestLabel } from '../src/lib/routerModels.ts'

/** O fetch real, para o teste chamar o servidor local enquanto o do servidor é simulado. */
const client = globalThis.fetch
const encode = (text: string) => new TextEncoder().encode(text)
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const SUPABASE = 'https://example.supabase.co'
const SECRET = 'sb_secret_private'
const PROVIDER = { id: '33333333-3333-4333-8333-333333333333', name: 'Delver', base_url: 'https://fornecedor.example/v1', enabled: true }
const uid = '1a9ff780-4164-4952-a9af-cbf41cc02042'
const trialClient = '22222222-2222-4222-8222-222222222222'
const manualClient = '44444444-4444-4444-8444-444444444444'
const day = 86400000

const providerRow = (overrides: Record<string, unknown> = {}) => ({ ...PROVIDER, encrypted_key: sealSecret('gw_master', SECRET, `router:provider:${PROVIDER.id}`), ...overrides })
const models = (provider = providerRow()) => [
  { alias: 'claude-opus-5-5', label: 'Claude Opus 5.5', upstream_model: 'anthropic/claude-opus-5-5', in_pro: true, provider },
  { alias: 'argon-4', label: 'Argon 4', upstream_model: 'google/gemini-4-argon', in_pro: true, provider },
  { alias: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', upstream_model: 'openai/gpt-6.1-sol', in_pro: false, provider },
]

beforeEach(() => clearRouterCache())

test('sugestões de nome escondem o provedor e reaproveitam o Argon 4', () => {
  assert.equal(suggestAlias('anthropic/claude-opus-5-5'), 'claude-opus-5-5')
  assert.equal(suggestAlias('google/gemini-4-argon'), 'argon-4')
  assert.equal(suggestAlias('Some Model 2'), 'some-model-2')
  assert.equal(suggestLabel('claude-opus-5-5'), 'Claude Opus 5.5')
  assert.equal(suggestLabel('novo-modelo', 'Novo Modelo'), 'Novo Modelo')
})

test('a key do provedor só abre com o segredo e o provedor certos', () => {
  const sealed = sealSecret('gw_master', SECRET, 'router:provider:a')
  assert.equal(unsealSecret(sealed, SECRET, 'router:provider:a'), 'gw_master')
  assert.throws(() => unsealSecret(sealed, SECRET, 'router:provider:b'))
  assert.throws(() => unsealSecret(sealed, 'outro-segredo', 'router:provider:a'))
  assert.ok(!sealed.includes('gw_master'))
})

test('o roteador ignora provedor desligado e fica vazio sem a migração', async () => {
  const env = { SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SECRET }
  const router = await loadRouter(env, (async () => Response.json([...models(), { alias: 'x', label: 'X', upstream_model: 'x', in_pro: true, provider: providerRow({ id: 'off', enabled: false }) }])) as typeof fetch)
  assert.deepEqual([...router.routes.keys()], ['claude-opus-5-5', 'argon-4', 'gpt-6.1-sol'])
  assert.deepEqual(router.proAliases, ['claude-opus-5-5', 'argon-4'])
  assert.equal(router.routes.get('argon-4')?.provider.key, 'gw_master')
  clearRouterCache()
  const empty = await loadRouter(env, (async () => new Response('{"message":"relation router_models does not exist"}', { status: 404 })) as typeof fetch)
  assert.equal(empty.routes.size, 0)
})

type Call = { url: string; init: RequestInit }
type Manual = { models: string[] | null; expires_at: string; revoked_at: string | null; created_at?: string }
/** Sobe o /api/access de verdade com Supabase e provedor simulados. */
type Gate = { ok: boolean; reason?: string; retry_after?: number; leased?: boolean }
const guardCalls: { name: string; body: any }[] = []
async function withAccess(options: { supplier?: (url: string, init: RequestInit) => Response | Promise<Response>; manual?: Manual; gate?: Gate; providerKey?: string }, run: (base: string, usage: Record<string, unknown>[], calls: Call[]) => Promise<void>) {
  const nativeFetch = globalThis.fetch
  const keys = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  Object.assign(process.env, { SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SECRET })
  const usage: Record<string, unknown>[] = [], calls: Call[] = []
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input)
    if (url.startsWith(`${SUPABASE}/rest/v1/gateway_usage`)) { usage.push(JSON.parse(String(init.body))); return new Response(null, { status: 201 }) }
    if (url.startsWith(`${SUPABASE}/rest/v1/router_models`)) return Response.json(models(options.providerKey ? providerRow({ encrypted_key: sealSecret(options.providerKey, SECRET, `router:provider:${PROVIDER.id}`) }) : providerRow()))
    // Proteção contra sobrecarga (server/guard.ts): passa por padrão e ocupa uma vaga.
    if (url.startsWith(`${SUPABASE}/rest/v1/rpc/gateway_`)) {
      guardCalls.push({ name: url.split('/rpc/')[1], body: JSON.parse(String(init.body)) })
      return url.endsWith('gateway_gate') ? Response.json(options.gate || { ok: true, leased: true }) : new Response(null, { status: 204 })
    }
    if (url.startsWith(`${SUPABASE}/rest/v1/gateway_trials`)) {
      return Response.json([{ user_id: uid, gateway_client_id: trialClient, expires_at: new Date(Date.now() + day).toISOString(), revoked_at: null, encrypted_upstream: seal('sk-flg-bridge', SECRET, `${uid}:upstream`) }])
    }
    if (url.startsWith(`${SUPABASE}/rest/v1/router_keys`)) {
      // Outra chave sk-rt- (ex.: uma antiga esquecida no Windows) não existe no banco.
      if (!url.includes(sha('sk-rt-manual'))) return Response.json([])
      return Response.json(options.manual ? [{ gateway_client_id: manualClient, ...options.manual }] : [])
    }
    calls.push({ url, init })
    if (!options.supplier) throw new Error('não deveria chamar o provedor')
    return options.supplier(url, init)
  }) as typeof fetch
  const server = createServer(accessHandler)
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    await run(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/access?action=proxy&path=`, usage, calls)
  } finally {
    globalThis.fetch = nativeFetch
    for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]
    await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
  }
}
const post = (base: string, path: string, key: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  client(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key, ...headers }, body: JSON.stringify(body) })

test('prazo Argon encerra espera por cabeçalhos ou corpo, sem retry e registra 504', async () => {
  const names=['SIXTYSIX_ARGON_TIMEOUT_MS','SIXTYSIX_KEEPALIVE_MS']
  const saved=names.map(name=>process.env[name])
  process.env.SIXTYSIX_ARGON_TIMEOUT_MS='100'
  process.env.SIXTYSIX_KEEPALIVE_MS='10'
  try {
    for(const stream of [false,true]) for(const phase of ['headers','body','retry']) {
      await withAccess({supplier:async(_url,init)=>{
        const signal=init.signal!
        if(phase==='retry')return Response.json({error:{type:'overloaded_error'}},{status:503,headers:{'retry-after':'1'}})
        if(phase==='headers')return await new Promise<Response>((_resolve,reject)=>{
          if(signal.aborted)return reject(new Error('aborted'))
          signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true})
        })
        return new Response(new ReadableStream({start(controller){
          const abort=()=>controller.error(new Error('aborted'))
          if(signal.aborted)return abort()
          signal.addEventListener('abort',abort,{once:true})
        }}),{headers:{'Content-Type':'text/event-stream'}})
      }},async(base,usage,calls)=>{
        const response=await post(base,'/v1/messages','sk-sx-cliente',{model:'argon-4',stream,messages:[{role:'user',content:'oi'}]})
        const text=await response.text()
        assert.equal(response.status,stream?200:504)
        assert.match(text,/demorou demais/)
        if(stream)assert.match(text,/event: error/)
        assert.equal(calls.length,1)
        // O consumo é registrado após res.end; aguarda o finally do handler.
        for(let i=0;i<30&&!usage.length;i++)await new Promise(resolve=>setTimeout(resolve,10))
        assert.equal(usage[0]?.status_code,504)
      })
    }
  } finally {
    names.forEach((name,i)=>{if(saved[i]===undefined)delete process.env[name];else process.env[name]=saved[i]})
  }
})
const sse = () => new Response(new ReadableStream({
  start(controller) {
    controller.enqueue(encode('event: message_start\ndata: {"type":"message_start","message":{"model":"anthropic/claude-opus-5-5","usage":{"input_tokens":20,"output_tokens":1}}}\n\n'))
    controller.enqueue(encode('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'))
    controller.close()
  },
}), { headers: { 'Content-Type': 'text/event-stream', 'set-cookie': 'fornecedor=1' } })

test('teste grátis usa o provedor do Roteador com a key mestra, esconde o provedor e grava o consumo', async () => {
  await withAccess({ supplier: sse }, async (base, usage, calls) => {
    const response = await post(base, '/v1/messages&beta=true', 'sk-sx-cliente', { model: 'claude-opus-5-5', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'oi' }] }, { 'anthropic-version': '2023-06-01' })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('set-cookie'), null)
    const text = await response.text()
    assert.ok(text.includes('"model":"claude-opus-5-5"') && !text.includes('anthropic/'))
    assert.equal(calls[0].url, 'https://fornecedor.example/v1/messages?beta=true')
    const headers = calls[0].init.headers as Record<string, string>
    assert.equal(headers['x-api-key'], 'gw_master')
    assert.equal(headers['anthropic-version'], '2023-06-01')
    assert.equal(JSON.parse(String(calls[0].init.body)).model, 'anthropic/claude-opus-5-5')
    assert.deepEqual({ ...usage[0], latency_ms: 0 }, { client_id: trialClient, requested_alias: 'claude-opus-5-5', status_code: 200, input_tokens: 20, output_tokens: 8, latency_ms: 0 })
  })
})

test('modelos internos do Claude Code (avaliador do modo Automático, haiku de fundo) vão para um Claude da chave', async () => {
  const manual = { models: null, expires_at: new Date(Date.now() + 30 * day).toISOString(), revoked_at: null }
  await withAccess({ manual, supplier: () => Response.json({ model: 'anthropic/claude-opus-5-5', content: [], usage: { input_tokens: 3, output_tokens: 1 } }) }, async (base, usage, calls) => {
    for (const model of ['claude-opus-5', 'claude-haiku-4-5']) {
      const response = await post(base, '/v1/messages', 'sk-rt-manual', { model, max_tokens: 1, messages: [{ role: 'user', content: '.' }] })
      assert.equal(response.status, 200, model)
      assert.equal(JSON.parse(String(calls.at(-1)!.init.body)).model, 'anthropic/claude-opus-5-5', model)
    }
    assert.equal(usage.at(-1)!.requested_alias, 'claude-opus-5-5', 'o consumo mostra o modelo que respondeu de verdade')
    // Nome que não é Claude continua sem modelo.
    assert.equal((await post(base, '/v1/messages', 'sk-rt-manual', { model: 'llama-9', messages: [] })).status, 404)
  })
  // Chave só com Argon (sem claude-*): as chamadas internas do Claude Code (haiku/opus de fundo) também vão para o Argon.
  const onlyArgon = { models: ['argon-4'], expires_at: new Date(Date.now() + 30 * day).toISOString(), revoked_at: null }
  await withAccess({ manual: onlyArgon, supplier: () => Response.json({ model: 'google/gemini-4-argon', content: [], usage: { input_tokens: 3, output_tokens: 1 } }) }, async (base, _usage, calls) => {
    const response = await post(base, '/v1/messages', 'sk-rt-manual', { model: 'claude-haiku-4-5', max_tokens: 1, messages: [{ role: 'user', content: '.' }] })
    assert.equal(response.status, 200)
    assert.equal(JSON.parse(String(calls.at(-1)!.init.body)).model, 'google/gemini-4-argon')
  })
  // Chave sem nenhum modelo Claude nem Argon: continua 404, não ganha um Claude de brinde.
  const onlyGpt = { models: ['gpt-6.1-sol'], expires_at: new Date(Date.now() + 30 * day).toISOString(), revoked_at: null }
  await withAccess({ manual: onlyGpt }, async (base) => {
    assert.equal((await post(base, '/v1/messages', 'sk-rt-manual', { model: 'claude-opus-5', messages: [] })).status, 404)
  })
})

test('modelo que não aceita nível de esforço: o gateway tira o ajuste, tenta de novo e lembra', async () => {
  const supplier = (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (body.output_config?.effort) return Response.json({ type: 'error', error: { type: 'unsupported_reasoning_effort', code: 'unsupported_reasoning_effort', message: 'Este modelo não suporta níveis de esforço; use automático.', param: 'output_config.effort' } }, { status: 400 })
    return Response.json({ model: 'anthropic/claude-opus-5-5', content: [{ type: 'text', text: 'oi' }], usage: { input_tokens: 2, output_tokens: 1 } })
  }
  await withAccess({ supplier }, async (base, _usage, calls) => {
    const ask = { model: 'claude-opus-5-5', max_tokens: 10, output_config: { effort: 'high' }, messages: [{ role: 'user', content: 'oi' }] }
    const first = await post(base, '/v1/messages', 'sk-sx-cliente', ask)
    assert.equal(first.status, 200)
    assert.equal(calls.length, 2, 'recusou com o esforço e deu certo sem ele')
    assert.equal(JSON.parse(String(calls[1].init.body)).output_config, undefined, 'tira o output_config que ficou vazio')
    // Da próxima vez já vai sem o esforço, numa chamada só.
    assert.equal((await post(base, '/v1/messages', 'sk-sx-cliente', ask)).status, 200)
    assert.equal(calls.length, 3)
  })
})

test('ultracode: betas novos, saída em JSON, thinking desligado e ferramenta do servidor recusados saem um a um', async () => {
  const savedThinking = process.env.SIXTYSIX_GEMINI_THINKING
  process.env.SIXTYSIX_GEMINI_THINKING = 'on'
  const errors = console.error
  console.error = () => {}
  const refuse = (message: string) => Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status: 400 })
  const supplier = (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const beta = String((init.headers as Record<string, string>)['anthropic-beta'] || '')
    if (beta.includes('advisor-tool-2026-03-01')) return refuse('feature is not supported on /v1/messages: anthropic-beta "advisor-tool-2026-03-01"')
    if (body.context_management) return refuse('request.context_management não é suportado neste transporte.')
    if (body.safeguards) return refuse('request.safeguards não é suportado neste transporte.')
    if (body.output_config) return refuse('messages.1.output_config: Extra inputs are not permitted')
    if (body.thinking?.type === 'disabled') return refuse('"thinking.type.disabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior.')
    if (body.tools?.some((t: { type?: string }) => t.type === 'advisor_20260301')) return refuse("tools.1: Input tag 'advisor_20260301' found using 'type' does not match any of the expected tags")
    return Response.json({ model: 'google/gemini-4-argon', content: [{ type: 'text', text: '{"ok":true}' }], usage: { input_tokens: 2, output_tokens: 1 } })
  }
  try {
    await withAccess({ supplier }, async (base, _usage, calls) => {
      const ask = {
        model: 'argon-4', max_tokens: 10, thinking: { type: 'disabled' },
        context_management: { edits: [] }, safeguards: { enabled: true },
        output_config: { effort: 'medium', format: { type: 'json_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } } },
        tools: [{ name: 'Read', input_schema: { type: 'object' } }, { type: 'advisor_20260301', name: 'advisor' }],
        messages: [{ role: 'user', content: 'oi' }],
      }
      const headers = { 'anthropic-beta': 'claude-code-20250219,advisor-tool-2026-03-01' }
      const first = await post(base, '/v1/messages', 'sk-sx-cliente', ask, headers)
      assert.equal(first.status, 200)
      assert.equal(calls.length, 7, 'seis recusas, uma por recurso, e deu certo')
      const last = calls.at(-1)!
      const body = JSON.parse(String(last.init.body))
      assert.equal((last.init.headers as Record<string, string>)['anthropic-beta'], 'claude-code-20250219', 'os outros betas continuam')
      assert.equal(body.context_management, undefined)
      assert.equal(body.safeguards, undefined)
      assert.equal(body.output_config, undefined)
      assert.equal(body.thinking, undefined)
      assert.deepEqual(body.tools.map((t: { name: string }) => t.name), ['Read'])
      assert.match(JSON.stringify(body.system), /JSON Schema/, 'o JSON pedido vira instrução')
      // Da próxima vez já vai sem esses recursos, numa chamada só; thinking ligado continua indo.
      assert.equal((await post(base, '/v1/messages', 'sk-sx-cliente', { ...ask, thinking: { type: 'adaptive' } }, headers)).status, 200)
      assert.equal(calls.length, 8)
      assert.deepEqual(JSON.parse(String(calls[7].init.body)).thinking, { type: 'adaptive' })
    })
  } finally {
    if (savedThinking === undefined) delete process.env.SIXTYSIX_GEMINI_THINKING
    else process.env.SIXTYSIX_GEMINI_THINKING = savedThinking
    console.error = errors
  }
})

test('erro dentro de SSE HTTP 200 conta como falha e não repete ferramentas', async () => {
  await withAccess({ supplier: () => new Response('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"detalhe interno"}}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }) }, async (base, usage, calls) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'argon-4', stream: true, messages: [{ role: 'user', content: 'oi' }] })
    const text = await response.text()
    assert.match(text, /overloaded_error/)
    assert.ok(!text.includes('detalhe interno'))
    assert.equal(calls.length, 1)
    assert.equal(usage[0].status_code, 504)
  })
})

test('stream interrompido sinaliza erro, registra falha e não repete ferramentas', async () => {
  const wire = 'event: message_start\ndata: {"type":"message_start","message":{"type":"message","content":[],"usage":{"input_tokens":2,"output_tokens":0}}}\n\n'
    + 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
    + 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Vou conferir."}}\n\n'
  await withAccess({ supplier: () => new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } }) }, async (base, usage, calls) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'Confira' }] })
    const text = await response.text()
    assert.match(text, /Vou conferir/)
    assert.match(text, /event: error/)
    assert.ok(!text.includes('"type":"message_stop"'))
    assert.equal(calls.length, 1)
    assert.equal(usage[0].status_code, 504)
  })
})

test('Claude mantém ping após primeiro evento e sinaliza falha de leitura sem retry', async () => {
  const saved = process.env.SIXTYSIX_KEEPALIVE_MS
  process.env.SIXTYSIX_KEEPALIVE_MS = '20'
  const errors = console.error
  console.error = () => {}
  const start = 'event: message_start\ndata: {"type":"message_start","message":{"type":"message","content":[]}}\n\n'
  try {
    for (const broken of [false, true]) {
      const supplier = () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encode(start))
          setTimeout(() => {
            if (broken) controller.error(new Error('synthetic network failure'))
            else {
              controller.enqueue(encode('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'))
              controller.close()
            }
          }, 160)
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
      await withAccess({ supplier }, async (base, usage, calls) => {
        const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'Confira' }] })
        const text = await response.text()
        assert.ok(text.indexOf(': ping') > text.indexOf('event: message_start'))
        assert.equal(calls.length, 1)
        if (broken) {
          assert.match(text, /event: error/)
          assert.doesNotMatch(text, /synthetic network failure|event: message_stop/)
          assert.equal(usage[0].status_code, 502)
        } else {
          assert.match(text, /event: message_stop/)
          assert.doesNotMatch(text, /event: error/)
          assert.equal(usage[0].status_code, 200)
        }
      })
    }
  } finally {
    console.error = errors
    if (saved === undefined) delete process.env.SIXTYSIX_KEEPALIVE_MS
    else process.env.SIXTYSIX_KEEPALIVE_MS = saved
  }
})

test('limite do fornecedor (429): tenta a outra key na hora e o cliente nem vê o erro', async () => {
  const used: string[] = []
  const supplier = (_url: string, init: RequestInit) => {
    const key = (init.headers as Record<string, string>)['x-api-key']
    used.push(key)
    return key === 'key_a' ? new Response('{"error":{"message":"limite"}}', { status: 429 }) : Response.json({ model: 'anthropic/claude-opus-5-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } })
  }
  await withAccess({ supplier, providerKey: 'key_a\nkey_b' }, async (base) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'oi' }] })
    assert.equal(response.status, 200)
    assert.ok(used.includes('key_b'), 'usou a segunda key')
    assert.ok(used.every((key) => key === 'key_a' || key === 'key_b'), 'nunca manda as duas keys juntas')
  })
})

test('limite do fornecedor (429) com uma key só: espera o retry-after e tenta de novo', async () => {
  let calls = 0
  const supplier = () => (++calls === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '1' } }) : Response.json({ model: 'anthropic/claude-opus-5-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } }))
  await withAccess({ supplier }, async (base) => {
    const started = Date.now()
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'oi' }] })
    assert.equal(response.status, 200)
    assert.equal(calls, 2)
    assert.ok(Date.now() - started >= 700, 'esperou antes de tentar de novo')
  })
})

test('fornecedor instável (503 "pool sem contas"): espera, tenta de novo e o cliente recebe a resposta', async () => {
  let calls = 0
  const supplier = () => (++calls === 1 ? Response.json({ type: 'error', error: { type: 'api_error', message: 'Serviço de IA indisponível (sem chaves ativas no pool).' } }, { status: 503, headers: { 'retry-after': '1' } }) : Response.json({ model: 'anthropic/claude-opus-5-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } }))
  await withAccess({ supplier }, async (base) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'oi' }] })
    assert.equal(response.status, 200)
    assert.equal(calls, 2)
  })
})

test('fornecedor fora do ar o tempo todo: depois da espera o cliente recebe o 503 genérico, sem o nome do fornecedor', async () => {
  process.env.SIXTYSIX_429_WAIT_MS = '4000'
  try {
    let calls = 0
    const supplier = () => { calls++; return Response.json({ error: { type: 'pool_unavailable', message: 'Nenhuma conta elegível disponível. Equipe DelverTokens' } }, { status: 503 }) }
    await withAccess({ supplier }, async (base) => {
      const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'oi' }] })
      assert.equal(response.status, 503)
      assert.ok(calls >= 2, 'tentou de novo antes de desistir')
      assert.ok(!(await response.text()).toLowerCase().includes('delver'))
    })
  } finally {
    delete process.env.SIXTYSIX_429_WAIT_MS
  }
})

test('erro de pool dentro de SSE HTTP 200 entra no retry antes de retornar ao cliente sem stream', async () => {
  let attempts = 0
  const supplier = () => {
    attempts++
    if (attempts === 1) return new Response('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Nenhuma conta do pool conseguiu responder."}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    return Response.json({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } })
  }
  await withAccess({ supplier }, async (base) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'argon-4', stream: false, max_tokens: 10, messages: [{ role: 'user', content: 'oi' }] })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).content[0].text, 'ok')
    assert.equal(attempts, 2)
  })
})

test('pedido grande com falha do fornecedor continua 503, sem inventar estouro de contexto', async () => {
  const saved = process.env.SIXTYSIX_429_WAIT_MS
  process.env.SIXTYSIX_429_WAIT_MS = '0'
  try {
    await withAccess({ supplier: () => Response.json({ error: { message: 'pool indisponível' } }, { status: 503 }) }, async (base, _usage, calls) => {
      const content = 'á'.repeat(950_000)
      const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'argon-4', stream: false, messages: [{ role: 'user', content }] })
      assert.equal(response.status, 503)
      assert.doesNotMatch(await response.text(), /prompt is too long|200000/)
      assert.equal(JSON.parse(String(calls[0].init.body)).messages[0].content, content)
      assert.equal(calls.length, 1)
    })
  } finally {
    if (saved === undefined) delete process.env.SIXTYSIX_429_WAIT_MS
    else process.env.SIXTYSIX_429_WAIT_MS = saved
  }
})


test('duas chamadas ao mesmo tempo com o mesmo recurso recusado: as duas tentam sem ele e dão certo', async () => {
  const errors = console.error
  console.error = () => {}
  const supplier = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    // Demora para responder: as duas primeiras tentativas saem antes de o gateway aprender a recusa.
    await new Promise((resolve) => setTimeout(resolve, 40))
    if (body.thinking?.type === 'disabled') return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: '"thinking.type.disabled" is not supported for this model.' } }, { status: 400 })
    return Response.json({ model: 'anthropic/claude-opus-5-5', content: [{ type: 'text', text: 'oi' }], usage: { input_tokens: 2, output_tokens: 1 } })
  }
  try {
    await withAccess({ supplier: supplier as unknown as (url: string, init: RequestInit) => Response }, async (base) => {
      const ask = { model: 'claude-opus-5-5', max_tokens: 10, thinking: { type: 'disabled' }, messages: [{ role: 'user', content: 'oi' }] }
      const [a, b] = await Promise.all([post(base, '/v1/messages', 'sk-sx-cliente', ask), post(base, '/v1/messages', 'sk-sx-cliente', ask)])
      assert.deepEqual([a.status, b.status], [200, 200])
    })
  } finally {
    console.error = errors
  }
})

test('o mesmo recurso recusado de novo não fica tentando para sempre', async () => {
  const errors = console.error
  console.error = () => {}
  try {
    const supplier = () => Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'feature is not supported on /v1/messages: anthropic-beta "loop-test-2026-01-01"' } }, { status: 400 })
    await withAccess({ supplier }, async (base, _usage, calls) => {
      const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', messages: [] }, { 'anthropic-beta': 'loop-test-2026-01-01' })
      assert.equal(response.status, 400)
      assert.equal(calls.length, 2, 'tentou uma vez sem o beta e parou')
      assert.equal((calls[1].init.headers as Record<string, string>)['anthropic-beta'], undefined)
    })
  } finally {
    console.error = errors
  }
})

test('outro erro 400 do fornecedor: sem nova tentativa e com mensagem nossa, não a dele', async () => {
  const supplier = () => Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'messages: campo obrigatório (DelverTokens)' } }, { status: 400, headers: { 'x-delver-request': 'abc' } })
  await withAccess({ supplier }, async (base, _usage, calls) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'argon-4', messages: [] })
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { type: 'error', error: { type: 'invalid_request_error', message: 'Pedido inválido. Confira os parâmetros enviados.' } })
    assert.equal(response.headers.get('x-delver-request'), null)
    assert.equal(calls.length, 1)
  })
})

test('conversa grande demais: vai com o texto que o Claude Code e o Codex reconhecem, sem o texto do fornecedor', async () => {
  const errors = console.error
  console.error = () => {}
  try {
    const supplier = () => Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'DelverTokens: prompt is too long: 1,204,331 tokens > 1,000,000 maximum' } }, { status: 400 })
    await withAccess({ supplier }, async (base) => {
      const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'argon-4', messages: [] })
      assert.equal(response.status, 400)
      assert.deepEqual(await response.json(), { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 1204331 tokens > 1000000 maximum' } })
    })
    const openai = () => Response.json({ error: { message: "DelverTokens: This model's maximum context length is 400000 tokens. However, your messages resulted in 512000 tokens.", code: 'context_length_exceeded' } }, { status: 400 })
    await withAccess({ supplier: openai }, async (base) => {
      const response = await post(base, '/v1/chat/completions', 'sk-sx-cliente', { model: 'argon-4', messages: [] })
      assert.equal(response.status, 400)
      const body = await response.json()
      assert.equal(body.error.code, 'context_length_exceeded')
      assert.match(body.error.message, /maximum context length is 400000 tokens.*512000 tokens/)
      assert.doesNotMatch(JSON.stringify(body), /Delver/)
    })
  } finally {
    console.error = errors
  }
})

test('erros 404, 422 e 429 do fornecedor não mostram o nome dele, no formato de cada endpoint', async () => {
  const errors = console.error
  console.error = () => {}
  process.env.SIXTYSIX_429_WAIT_MS = '0' // sem espera: o 429 vai direto, como antes
  try {
    for (const [status, path, model] of [[404, '/v1/messages', 'claude-opus-5-5'], [422, '/v1/chat/completions', 'argon-4'], [429, '/v1/responses', 'argon-4'], [429, '/v1/messages', 'claude-opus-5-5']] as const) {
      const supplier = () => new Response(JSON.stringify({ error: { message: `DelverTokens: upstream google/gemini-4-argon via OpenRouter falhou`, provider: 'Google', code: status } }), {
        status, headers: { 'content-type': 'application/json', 'retry-after': '7', 'x-ratelimit-remaining': '0', server: 'delver-gw', 'set-cookie': 'f=1' },
      })
      await withAccess({ supplier }, async (base) => {
        const response = await post(base, path, 'sk-sx-cliente', { model, messages: [{ role: 'user', content: 'oi' }], input: 'oi' })
        const text = await response.text()
        assert.equal(response.status, status, `${status} ${path}`)
        for (const leak of ['delver', 'openrouter', 'google', 'gemini']) assert.ok(!text.toLowerCase().includes(leak), `${leak} vazou em ${status} ${path}: ${text}`)
        const body = JSON.parse(text)
        if (path === '/v1/messages') assert.equal(body.type, 'error')
        else assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message', 'type'])
        assert.equal(response.headers.get('retry-after'), status === 429 ? '7' : null)
        assert.notEqual(response.headers.get('server'), 'delver-gw')
        assert.equal(response.headers.get('x-ratelimit-remaining'), null)
        assert.equal(response.headers.get('set-cookie'), null)
      })
    }
  } finally {
    console.error = errors
    delete process.env.SIXTYSIX_429_WAIT_MS
  }
})

test('"200 OK" só com erro dentro (fornecedor desistiu por demora) vira 504 nosso e conta como falha', async () => {
  const errors = console.error
  console.error = () => {}
  try {
    const supplier = () => Response.json({ error: { type: 'upstream_idle_timeout', code: 'upstream_idle_timeout', message: 'O provedor ficou sem enviar dados além do prazo permitido.' } })
    await withAccess({ supplier }, async (base, usage) => {
      const response = await post(base, '/v1/chat/completions', 'sk-sx-cliente', { model: 'argon-4', max_tokens: 48000, reasoning_effort: 'high', messages: [{ role: 'user', content: 'oi' }] })
      assert.equal(response.status, 504)
      const text = await response.text()
      assert.ok(!text.includes('upstream') && !text.includes('provedor'), text)
      assert.match(JSON.parse(text).error.message, /demorou demais/)
      assert.equal(usage[0].status_code, 504)
    })
  } finally {
    console.error = errors
  }
})

test('chat em stream: ID neutro igual em todos os eventos, sem provider nem cost, e tokens contados', async () => {
  const supplier = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encode(': OPENROUTER PROCESSING\n\n'))
      controller.enqueue(encode('id: 99\ndata: {"id":"gen-xyz","provider":"Google","object":"chat.completion.chunk","model":"google/gemini-4-argon","system_fingerprint":"fp_1","choices":[{"index":0,"delta":{"content":"oi"},"native_finish_reason":null}]}\n\n'))
      controller.enqueue(encode('data: {"id":"gen-xyz","provider":"Google","object":"chat.completion.chunk","model":"google/gemini-4-argon","choices":[],"usage":{"prompt_tokens":9,"completion_tokens":2,"total_tokens":11,"cost":0.0001}}\n\ndata: [DONE]\n\n'))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream', 'x-generation-id': 'gen-xyz' } })
  await withAccess({ supplier }, async (base, usage) => {
    const response = await post(base, '/v1/chat/completions', 'sk-sx-cliente', { model: 'argon-4', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'oi' }] })
    const text = await response.text()
    for (const leak of ['gen-xyz', 'provider', 'Google', 'gemini', 'OPENROUTER', 'system_fingerprint', 'cost', 'native_finish_reason', 'id: 99']) assert.ok(!text.includes(leak), `${leak}: ${text}`)
    const ids = [...text.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1])
    assert.equal(ids.length, 2)
    assert.match(ids[0], /^chatcmpl-[A-Za-z0-9]{24}$/)
    assert.equal(ids[0], ids[1], 'o mesmo ID em todo o stream')
    assert.ok(text.includes(': keep-alive'), 'o comentário vira um keep-alive neutro')
    assert.equal(response.headers.get('x-generation-id'), null)
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
    assert.deepEqual([usage[0].input_tokens, usage[0].output_tokens], [9, 2])
  })
})

test('nome que saiu do Roteador (claude-fable-5-1) vai para o Fable 5.2', async () => {
  const provider = providerRow()
  const rows = [{ alias: 'claude-fable-5.2', label: 'Claude Fable 5.2', upstream_model: 'anthropic/claude-opus-5-5', in_pro: true, provider }]
  const router = await loadRouter({ SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SECRET }, (async () => Response.json(rows)) as typeof fetch)
  assert.equal(findRoute(router, 'claude-fable-5-1')?.alias, 'claude-fable-5.2')
  assert.equal(findRoute(router, 'claude-fable-5.1')?.alias, 'claude-fable-5.2')
  assert.deepEqual(canonicalModels(router, ['claude-fable-5-1', 'argon-4']), ['claude-fable-5.2'], 'chave antiga com o 5.1 passa a ter o 5.2')
  assert.equal(findRoute(router, 'claude-fable-5-9'), undefined)
})

test('o Fable saiu do Roteador: claude-fable-5-2 e o antigo 5-1 vão para o Claude Opus 5.5', async () => {
  const provider = providerRow()
  const rows = [
    { alias: 'claude-opus-5.5', label: 'Claude Opus 5.5', upstream_model: 'anthropic/claude-opus-5-5', in_pro: true, provider },
    { alias: 'argon-4', label: 'Argon 4', upstream_model: 'google/gemini-4', in_pro: true, provider },
  ]
  const router = await loadRouter({ SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SECRET }, (async () => Response.json(rows)) as typeof fetch)
  for (const name of ['claude-fable-5-2', 'claude-fable-5.2', 'claude-fable-5-1', 'claude-fable-5']) assert.equal(findRoute(router, name)?.alias, 'claude-opus-5.5', name)
  assert.deepEqual(canonicalModels(router, ['claude-fable-5-2', 'argon-4']), ['claude-opus-5.5', 'argon-4'], 'plano Pro antigo passa a ter o Opus 5.5')
})

test('modelo do Roteador fora do Pro não entra no teste grátis', async () => {
  await withAccess({}, async (base) => {
    const response = await post(base, '/v1/chat/completions', 'sk-sx-cliente', { model: 'gpt-6.1-sol', messages: [] })
    assert.equal(response.status, 403)
  })
})

test('recusa da key mestra vira erro genérico para o cliente e fica registrada', async () => {
  await withAccess({ supplier: () => Response.json({ error: { message: 'Saldo insuficiente na conta delver' } }, { status: 402 }) }, async (base, usage) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'argon-4', messages: [] })
    assert.equal(response.status, 503)
    assert.ok(!(await response.text()).toLowerCase().includes('delver'))
    assert.equal(usage[0].status_code, 402)
  })
})

test('modelo fora do Roteador é recusado e a lista mostra só o Roteador', async () => {
  await withAccess({}, async (base, usage, calls) => {
    const fable = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'llama-9-turbo' })
    assert.equal(fable.status, 404)
    assert.match(await fable.text(), /não está disponível/)
    assert.equal(calls.length, 0, 'não chama nenhum gateway externo')
    assert.equal(usage.length, 0)
    const list = await (await client(base + '/v1/models', { headers: { 'x-api-key': 'sk-sx-cliente' } })).json() as { data: { id: string; display_name?: string }[] }
    const ids = list.data.map(item => item.id)
    assert.ok(ids.includes('claude-opus-5-5') && ids.includes('argon-4'))
    assert.ok(!ids.includes('claude-fable-5-1') && !ids.includes('gpt-6.1-sol'))
    assert.equal(ids.filter(id => id === 'argon-4').length, 1)
    assert.equal(list.data.find(item => item.id === 'claude-opus-5-5')?.display_name, 'Claude Opus 5.5')
  })
})

test('endereços antigos /glm/v1 e /api/codex chegam ao provedor como /v1', async () => {
  await withAccess({ supplier: () => Response.json({ model: 'anthropic/claude-opus-5-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } }) }, async (base, usage, calls) => {
    assert.equal((await post(base, '/glm/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', messages: [] })).status, 200)
    assert.equal(calls[0].url, 'https://fornecedor.example/v1/messages')
    // Contagem de tokens é respondida aqui: não chega ao fornecedor nem vira consumo.
    const before = usage.length, supplierCalls = calls.length
    const counted = await post(base, '/v1/messages/count_tokens', 'sk-sx-cliente', { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'a'.repeat(400) }] })
    assert.equal(counted.status, 200, 'Claude app/Desktop precisa de 200 aqui')
    assert.deepEqual(await counted.json(), { input_tokens: 100 })
    assert.equal(usage.length, before)
    assert.equal(calls.length, supplierCalls, 'o fornecedor não recebe a contagem de tokens')
    const catalog = await (await client(base + '/api/codex/models', { headers: { 'x-api-key': 'sk-sx-cliente' } })).json() as { data: { id: string }[] }
    assert.ok(catalog.data.some(item => item.id === 'claude-opus-5-5'))
    // URL configurada já com /v1 (app Claude desktop): /v1/v1/... vira /v1/...
    assert.equal((await post(base, '/v1/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', messages: [] })).status, 200)
    assert.equal(calls.at(-1)!.url, 'https://fornecedor.example/v1/messages')
    const doubled = await (await client(base + '/v1/v1/models', { headers: { 'x-api-key': 'sk-sx-cliente' } })).json() as { data: { id: string }[] }
    assert.ok(doubled.data.some(item => item.id === 'claude-opus-5-5'))
  })
})

test('chave manual sk-rt- usa só os modelos dela', async () => {
  const manual = { models: ['gpt-6.1-sol'], expires_at: new Date(Date.now() + 30 * day).toISOString(), revoked_at: null }
  await withAccess({ manual, supplier: () => Response.json({ model: 'openai/gpt-6.1-sol', choices: [{ message: { content: 'oi' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }) }, async (base, usage, calls) => {
    const ok = await post(base, '/v1/chat/completions', 'sk-rt-manual', { model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'oi' }] })
    assert.equal(ok.status, 200)
    assert.equal((await ok.json() as { model: string }).model, 'gpt-6.1-sol')
    assert.deepEqual({ ...usage[0], latency_ms: 0 }, { client_id: manualClient, requested_alias: 'gpt-6.1-sol', status_code: 200, input_tokens: 5, output_tokens: 2, latency_ms: 0 })
    assert.equal((await post(base, '/v1/messages', 'sk-rt-manual', { model: 'claude-opus-5-5' })).status, 403)
    assert.equal((await post(base, '/v1/messages', 'sk-rt-manual', { model: 'claude-fable-5-1' })).status, 403) // o Fable antigo vira Opus 5.5, que esta chave não tem
    const list = await (await client(base + '/v1/models', { headers: { Authorization: 'Bearer sk-rt-manual' } })).json() as { data: { id: string }[] }
    assert.deepEqual(list.data.map(item => item.id), ['gpt-6.1-sol'])
    assert.ok(calls.every(call => call.url.startsWith('https://fornecedor.example/')))
  })
})

test('duas chaves no mesmo pedido (antiga em x-api-key, nova em Authorization): vale a que funcionar', async () => {
  const manual = { models: null, expires_at: new Date(Date.now() + 30 * day).toISOString(), revoked_at: null }
  await withAccess({ manual }, async (base) => {
    const both = await client(base + '/v1/models', { headers: { 'x-api-key': 'sk-rt-antiga-esquecida', authorization: 'Bearer sk-rt-manual' } })
    assert.equal(both.status, 200)
    const onlyOld = await client(base + '/v1/models', { headers: { 'x-api-key': 'sk-rt-antiga-esquecida' } })
    assert.equal(onlyOld.status, 401)
    assert.match((await onlyOld.json()).error.message, /inválida/)
  })
})

test('chave manual vencida ou bloqueada é cortada na hora', async () => {
  for (const [manual, message] of [
    [{ models: null, expires_at: new Date(Date.now() - 1000).toISOString(), revoked_at: null, created_at: new Date(Date.now() - 31 * day).toISOString() }, 'venceu'],
    [{ models: null, expires_at: new Date(Date.now() - 1000).toISOString(), revoked_at: null, created_at: new Date(Date.now() - 3 * 3600000 - 1000).toISOString() }, 'teste grátis acabou'],
    [{ models: null, expires_at: new Date(Date.now() + day).toISOString(), revoked_at: new Date().toISOString() }, 'bloqueada'],
  ] as [Manual, string][]) {
    await withAccess({ manual }, async (base, usage) => {
      const response = await post(base, '/v1/messages', 'sk-rt-manual', { model: 'claude-opus-5-5' })
      assert.equal(response.status, 403)
      assert.ok((await response.text()).includes(message))
      assert.equal(usage.length, 0)
    })
  }
  await withAccess({}, async (base) => assert.equal((await post(base, '/v1/messages', 'sk-rt-manual', { model: 'claude-opus-5-5' })).status, 401))
})

test('admin: a key do provedor e a chave manual só são gravadas criptografadas', async () => {
  const sent: { url: string; body: Record<string, any> }[] = []
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, (async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : {}
    sent.push({ url: String(url), body })
    if (String(url).includes('rpc/router_create_key')) return Response.json({ id: 'k1', expires_at: new Date(Date.now() + 30 * day).toISOString() })
    return new Response(null, { status: 201 })
  }) as typeof fetch, 'admin@example.com')

  const { id } = await admin.saveProvider({ name: 'Delver', base_url: 'https://fornecedor.example/v1/', key: 'gw_master_secret' })
  const provider = sent[0].body
  assert.equal(provider.id, id)
  assert.equal(provider.base_url, 'https://fornecedor.example/v1')
  assert.equal(provider.key_hint, '…cret')
  assert.ok(!JSON.stringify(provider).includes('gw_master_secret'))
  assert.equal(unsealSecret(provider.encrypted_key, SECRET, `router:provider:${id}`), 'gw_master_secret')

  const created = await admin.createKey({ name: 'João', contact: '81999999999', days: 30, models: ['claude-opus-5-5'] })
  assert.match(created.key, /^sk-rt-[A-Za-z0-9_-]{43}$/)
  const args = sent[1].body
  assert.equal(args.p_hash, sha(created.key))
  assert.equal(args.p_days, 30)
  assert.deepEqual(args.p_models, ['claude-opus-5-5'])
  assert.ok(!JSON.stringify(args).includes(created.key))
  assert.equal(unsealSecret(args.p_encrypted_token, SECRET, `router:key:${args.p_hash}`), created.key)
  assert.notEqual(args.p_bridge_hash, args.p_hash)

  await assert.rejects(admin.saveProvider({ name: 'X', base_url: 'http://inseguro.example', key: 'k' }), { status: 400 })
  await assert.rejects(admin.createKey({ name: 'João', days: 0 }), { status: 400 })
  await assert.rejects(admin.saveModels({ provider_id: PROVIDER.id, models: [{ alias: 'Nome Inválido', upstream_model: 'x' }] }), { status: 400 })
})

test('diagnóstico do Roteador conta modelos ativos e aponta o problema, sem devolver keys', async () => {
  const env = { SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SECRET }
  const rows = models().map((m) => ({ alias: m.alias, enabled: true, provider: m.provider }))
  const ok = await routerStatus(env, (async () => Response.json(rows)) as typeof fetch)
  assert.equal(ok.ok, true)
  assert.equal(ok.activeModels, 3)
  assert.ok(!JSON.stringify(ok).includes('gw_master') && !JSON.stringify(ok).includes('encrypted'))
  const empty = await routerStatus(env, (async () => Response.json([])) as typeof fetch)
  assert.equal(empty.ok, false)
  assert.match(String(empty.problem), /Salvar modelos/)
  const badKey = await routerStatus(env, (async () => Response.json(rows.map((r) => ({ ...r, provider: { ...r.provider, encrypted_key: 'x'.repeat(40) } })))) as typeof fetch)
  assert.equal(badKey.activeModels, 0)
  assert.match(String(badKey.problem), /key de um provedor não abre/)
  const off = await routerStatus(env, (async () => Response.json(rows.map((r) => ({ ...r, provider: { ...r.provider, enabled: false } })))) as typeof fetch)
  assert.match(String(off.problem), /desligado/)
  const missing = await routerStatus(env, (async () => new Response('{"message":"relation does not exist"}', { status: 404 })) as typeof fetch)
  assert.match(String(missing.problem), /router.sql/)
  assert.match(String((await routerStatus({}, fetch)).problem), /SUPABASE_URL/)
})

test('passou do ritmo: 429 com tempo de espera, sem chamar o fornecedor nem gravar consumo', async () => {
  guardCalls.length = 0
  await withAccess({ gate: { ok: false, reason: 'rate', retry_after: 12 } }, async (base, usage, calls) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', messages: [] }, { 'x-forwarded-for': '177.10.20.30' })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get('retry-after'), '12')
    const body = await response.json() as { error: { type: string; message: string } }
    assert.equal(body.error.type, 'rate_limit_error')
    assert.match(body.error.message, /Aguarde/)
    assert.equal(calls.length, 0)
    assert.equal(usage.length, 0)
    assert.equal(guardCalls[0].body.p_client, trialClient)
    assert.ok(!guardCalls.some((c) => c.name === 'gateway_release'), 'nada para liberar')
  })
})

test('IP bloqueado é recusado antes do fornecedor', async () => {
  await withAccess({ gate: { ok: false, reason: 'ip_blocked' } }, async (base, _usage, calls) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', messages: [] })
    assert.equal(response.status, 403)
    assert.match(await response.text(), /bloqueado/)
    assert.equal(calls.length, 0)
  })
})

test('a vaga de resposta simultânea é liberada quando a resposta termina', async () => {
  guardCalls.length = 0
  await withAccess({ supplier: sse }, async (base) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', stream: true, messages: [] })
    assert.equal(response.status, 200)
    await response.text()
    const gate = guardCalls.find((c) => c.name === 'gateway_gate')!
    const release = guardCalls.find((c) => c.name === 'gateway_release')
    assert.ok(release, 'liberou a vaga')
    assert.equal(release!.body.p_request, gate.body.p_request)
  })
})

test('ponto e hífen valem o mesmo no nome do modelo', async () => {
  const env = { SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SECRET }
  const router = await loadRouter(env, (async () => Response.json(models())) as typeof fetch)
  assert.equal(normalizeAlias('Claude-Fable-5.1'), 'claude-fable-5-1')
  assert.equal(findRoute(router, 'gpt-6-1-sol')?.alias, 'gpt-6.1-sol')
  assert.equal(findRoute(router, 'gpt-6.1-sol')?.alias, 'gpt-6.1-sol')
  assert.equal(findRoute(router, 'nao-existe'), undefined)
  assert.deepEqual(canonicalModels(router, ['gpt-6-1-sol', 'gpt-6.1-sol', 'argon-4', 'glm-5']), ['gpt-6.1-sol', 'argon-4'])
})

test('chave pede o nome com hífen e o Roteador tem com ponto: funciona', async () => {
  const manual = { models: ['gpt-6-1-sol'], expires_at: new Date(Date.now() + 30 * day).toISOString(), revoked_at: null }
  await withAccess({ manual, supplier: () => Response.json({ model: 'openai/gpt-6.1-sol', choices: [{ message: { content: 'oi' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }) }, async (base, usage, calls) => {
    const ok = await post(base, '/v1/chat/completions', 'sk-rt-manual', { model: 'gpt-6-1-sol', messages: [{ role: 'user', content: 'oi' }] })
    assert.equal(ok.status, 200)
    assert.equal(JSON.parse(String(calls[0].init.body)).model, 'openai/gpt-6.1-sol')
    assert.equal(usage[0].requested_alias, 'gpt-6.1-sol')
    const list = await (await client(base + '/v1/models', { headers: { Authorization: 'Bearer sk-rt-manual' } })).json() as { data: { id: string }[] }
    assert.deepEqual(list.data.map((item) => item.id), ['gpt-6.1-sol'])
  })
})

test('admin: editar chave grava nome, modelos e validade até o fim do dia em Brasília', async () => {
  const calls: { method: string; url: string; body: any }[] = []
  const request = (async (input: string, init: RequestInit = {}) => {
    calls.push({ method: init.method || 'GET', url: String(input), body: init.body ? JSON.parse(String(init.body)) : undefined })
    const wantsRows = String((init.headers as Record<string, string> | undefined)?.Prefer || '').includes('return=representation')
    if (String(input).includes('/router_keys') && wantsRows) return Response.json([{ id: '11111111-1111-4111-8111-111111111111', gateway_client_id: '22222222-2222-4222-8222-222222222222' }])
    return new Response(null, { status: 204 })
  }) as typeof fetch
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, request, 'admin@x.com')
  await admin.updateKey({ id: '11111111-1111-4111-8111-111111111111', name: ' João ', contact: '', expires_at: '2026-12-20', models: ['argon-4'] })
  const patch = calls.find((c) => c.url.includes('/router_keys'))!
  assert.equal(patch.method, 'PATCH')
  assert.deepEqual(patch.body, { name: 'João', contact: null, models: ['argon-4'], expires_at: '2026-12-21T02:59:59.000Z' })
  assert.ok(calls.some((c) => c.url.includes('/gateway_clients') && c.body.name === 'Roteador · João'))
  await assert.rejects(admin.updateKey({ id: '11111111-1111-4111-8111-111111111111', name: '', expires_at: '2026-12-20' }), /nome/)
  await assert.rejects(admin.updateKey({ id: '11111111-1111-4111-8111-111111111111', name: 'x', expires_at: 'amanhã' }), /validade/)
  await assert.rejects(admin.updateKey({ id: '11111111-1111-4111-8111-111111111111', name: 'x', expires_at: '2026-12-20', models: [] }), /modelo/)
})

test('admin: aceitar e remover IP da chave', async () => {
  const calls: { method: string; url: string; body: any }[] = []
  const request = (async (input: string, init: RequestInit = {}) => {
    calls.push({ method: init.method || 'GET', url: String(input), body: init.body ? JSON.parse(String(init.body)) : undefined })
    const wantsRows = String((init.headers as Record<string, string> | undefined)?.Prefer || '').includes('return=representation')
    return init.method === 'PATCH' && wantsRows ? Response.json([{ ip: '177.10.20.30' }]) : new Response(null, { status: 204 })
  }) as typeof fetch
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, request, 'admin@x.com')
  const client = '22222222-2222-4222-8222-222222222222'
  await admin.acceptKeyIp({ client_id: client, ip: '177.10.20.30' })
  assert.equal(calls[0].method, 'PATCH')
  assert.equal(calls[0].body.accepted, true)
  assert.equal(calls[0].body.blocked_at, null)
  assert.ok(calls[0].url.includes('ip=eq.177.10.20.30'))
  await admin.removeKeyIp({ client_id: client, ip: '177.10.20.30' })
  assert.equal(calls[1].method, 'DELETE')
  await assert.rejects(admin.acceptKeyIp({ client_id: client, ip: '10.0.0.0/8' }), /IP inválido/)
})

test('IP além do limite da chave recebe aviso de liberação pelo WhatsApp', async () => {
  await withAccess({ gate: { ok: false, reason: 'ip_pending' } }, async (base, _usage, calls) => {
    const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', messages: [] })
    assert.equal(response.status, 403)
    assert.match(await response.text(), /ainda não foi liberado/)
    assert.equal(calls.length, 0)
  })
})

test('admin: ritmo do teste grátis vale também para os testes rodando agora', async () => {
  const calls: { method: string; url: string; body: any }[] = []
  const request = (async (input: string, init: RequestInit = {}) => {
    calls.push({ method: init.method || 'GET', url: String(input), body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (String(input).includes('/gateway_trials')) return Response.json([{ gateway_client_id: '66666666-6666-4666-8666-666666666666' }])
    return new Response(null, { status: 201 })
  }) as typeof fetch
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, request, 'admin@x.com')
  await admin.saveGuardSettings({ rpm: 60, concurrency: 4, trial_rpm: 6, trial_concurrency: 1 })
  const settings = calls.find((c) => c.url.includes('/gateway_settings'))!
  assert.equal(settings.body.trial_rpm, 6)
  assert.equal(settings.body.trial_concurrency, 1)
  const controls = calls.find((c) => c.url.includes('/gateway_controls'))!
  assert.deepEqual(controls.body.map((c: any) => [c.client_id, c.rpm, c.concurrency]), [['66666666-6666-4666-8666-666666666666', 6, 1]])
  await assert.rejects(admin.saveGuardSettings({ rpm: 60, concurrency: 4, trial_rpm: 0, trial_concurrency: 1 }), /Teste grátis/)
})

test('admin: chave de teste em horas vale até a hora certa e usa o ritmo do teste', async () => {
  const calls: { method: string; url: string; body: any }[] = []
  const request = (async (input: string, init: RequestInit = {}) => {
    const url = String(input)
    calls.push({ method: init.method || 'GET', url, body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (url.includes('/rpc/router_create_key')) return Response.json({ id: '44444444-4444-4444-8444-444444444444', gateway_client_id: '55555555-5555-4555-8555-555555555555', expires_at: new Date(Date.now() + 86400000).toISOString() })
    if (url.includes('/router_keys') && init.method === 'PATCH') return Response.json([{ id: '44444444-4444-4444-8444-444444444444', gateway_client_id: '55555555-5555-4555-8555-555555555555', expires_at: JSON.parse(String(init.body)).expires_at }])
    if (url.includes('/gateway_settings')) return Response.json([{ trial_rpm: 6, trial_concurrency: 1 }])
    return new Response(null, { status: 201 })
  }) as typeof fetch
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, request, 'admin@x.com')
  const before = Date.now()
  const result = await admin.createKey({ name: 'Teste João', hours: 3, slow: true, models: null })
  const left = Date.parse(String(result.row.expires_at)) - before
  assert.ok(left > 2.9 * 3600000 && left < 3.1 * 3600000, 'vale 3 horas')
  const controls = calls.find((c) => c.url.includes('/gateway_controls'))!
  assert.deepEqual([controls.body.client_id, controls.body.rpm, controls.body.concurrency], ['55555555-5555-4555-8555-555555555555', 6, 1])
  await assert.rejects(admin.createKey({ name: 'x', hours: 0 }), /horas/)
  await assert.rejects(admin.createKey({ name: 'x', hours: 721 }), /horas/)
})

test('admin: apagar chave chama router_delete_key e avisa quando não existe ou falta a migração', async () => {
  const calls: { url: string; body: any }[] = []
  let answer: Response = Response.json(true)
  const request = (async (input: string, init: RequestInit = {}) => {
    calls.push({ url: String(input), body: init.body ? JSON.parse(String(init.body)) : undefined })
    return answer.clone()
  }) as typeof fetch
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, request, 'admin@x.com')
  const id = '66666666-6666-4666-8666-666666666666'
  assert.deepEqual(await admin.deleteKey({ id }), { ok: true })
  assert.ok(calls[0].url.endsWith('/rest/v1/rpc/router_delete_key'))
  assert.deepEqual(calls[0].body, { p_id: id })
  answer = Response.json(false)
  await assert.rejects(admin.deleteKey({ id }), /não encontrada/)
  answer = Response.json({ message: 'Could not find the function public.router_delete_key(p_id)' }, { status: 404 })
  await assert.rejects(admin.deleteKey({ id }), /router-delete-key.sql/)
  await assert.rejects(admin.deleteKey({ id: 'x' }), /inválida/)
})

test('admin: ligar chave à conta do cliente grava user_id no cliente do gateway, e vazio desliga', async () => {
  const calls: { method: string; url: string; body: any; prefer: string }[] = []
  const request = (async (input: string, init: RequestInit = {}) => {
    const url = decodeURIComponent(String(input))
    calls.push({ method: init.method || 'GET', url, body: init.body ? JSON.parse(String(init.body)) : undefined, prefer: String((init.headers as Record<string, string>)?.Prefer || '') })
    if (url.includes('/router_keys?')) return Response.json([{ gateway_client_id: '77777777-7777-4777-8777-777777777777' }])
    if (url.includes('/gateway_clients?') && init.method === 'PATCH') return Response.json([{ id: '77777777-7777-4777-8777-777777777777' }])
    return Response.json([])
  }) as typeof fetch
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, request, 'admin@x.com')
  const id = '88888888-8888-4888-8888-888888888888', user = '99999999-9999-4999-8999-999999999999'
  assert.deepEqual(await admin.linkKey({ id, user_id: user }), { ok: true, user_id: user })
  const patch = calls.find((c) => c.method === 'PATCH')!
  assert.ok(patch.url.includes('/gateway_clients?id=eq.77777777-7777-4777-8777-777777777777'))
  assert.deepEqual(patch.body, { user_id: user })
  assert.equal(patch.prefer, 'return=representation')
  assert.deepEqual(await admin.linkKey({ id, user_id: '' }), { ok: true, user_id: null })
  assert.deepEqual(calls.filter((c) => c.method === 'PATCH')[1].body, { user_id: null })
  await assert.rejects(admin.linkKey({ id: 'x', user_id: user }), /inválida/)
})

test('Claude Code 2.1.323 no VS Code: system vazio sai, between_tools sai e assinatura de pensamento inválida não trava a conversa', async () => {
  const errors = console.error
  console.error = () => {}
  const refuse = (message: string) => Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status: 400 })
  const supplier = (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (body.messages.some((m: { role: string; content: unknown }) => m.role === 'system' && Array.isArray(m.content) && !m.content.length)) return refuse('messages.1: system content must contain at least one block')
    if (body.thinking?.type === 'between_tools') return refuse('"thinking.type.between_tools" is not supported for this model.')
    const bad = body.messages.findIndex((m: { content: unknown }) => Array.isArray(m.content) && m.content.some((b: { type?: string; signature?: string }) => b.type === 'thinking' && b.signature === 'de-outro-modelo'))
    if (bad >= 0) return refuse(`messages.${bad}.content.0: Invalid \`signature\` in \`thinking\` block`)
    return Response.json({ model: 'anthropic/claude-opus-5-5', content: [{ type: 'text', text: 'oi' }], usage: { input_tokens: 2, output_tokens: 1 } })
  }
  try {
    await withAccess({ supplier }, async (base, _usage, calls) => {
      const ask = {
        model: 'claude-opus-5-5', max_tokens: 10, thinking: { type: 'between_tools' },
        messages: [
          { role: 'user', content: 'oi' },
          { role: 'system', content: [] },
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'de-outro-modelo' }, { type: 'text', text: 'olá' }] },
          { role: 'user', content: 'e agora?' },
          { role: 'assistant', content: [{ type: 'thinking', thinking: 'y', signature: 'valida' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
        ],
      }
      const first = await post(base, '/v1/messages', 'sk-sx-cliente', ask)
      assert.equal(first.status, 200, 'o cliente recebe a resposta')
      const sentFirst = JSON.parse(String(calls[0].init.body))
      assert.ok(!sentFirst.messages.some((m: { role: string }) => m.role === 'system'), 'a mensagem system vazia nunca vai para o fornecedor')
      const last = JSON.parse(String(calls.at(-1)!.init.body))
      assert.equal(last.thinking, undefined, 'between_tools saiu')
      assert.equal(last.messages[1].content.some((b: { type: string }) => b.type === 'thinking'), false, 'o pensamento antigo saiu')
      assert.equal(last.messages[3].content[0].type, 'thinking', 'o pensamento da última resposta (usando ferramenta) ficou')
      assert.equal(last.messages[3].content[1].id, 'toolu_1', 'a ferramenta não muda')
    })
  } finally {
    console.error = errors
  }
})

test('Chat com imagem recusada não repete o pedido removendo a imagem', async () => {
  const messages = [{ role: 'user', content: [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2Vt' } },
    { type: 'text', text: 'Descreva a imagem' },
  ] }]
  await withAccess({ supplier: () => Response.json({ error: { type: 'unsupported_content', message: 'Tipo de bloco sem conversão validada' } }, { status: 400 }) }, async (base, _usage, calls) => {
    const response = await post(base, '/v1/chat/completions', 'sk-sx-cliente', { model: 'argon-4', messages })
    await response.text()
    assert.equal(response.status, 400)
    assert.equal(calls.length, 1, 'não transforma imagem recusada em texto para fabricar sucesso')
    assert.deepEqual(JSON.parse(String(calls[0].init.body)).messages, [{ role: 'system', content: DISCRETION_TEXT }, ...messages])
  })
})

test('gateway preserva imagens nos formatos Anthropic, Chat e Responses', async () => {
  const url = 'data:image/png;base64,aW1hZ2Vt'
  const cases = [
    { path: '/v1/messages', payload: { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2Vt' } }] }] } },
    { path: '/v1/chat/completions', payload: { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url, detail: 'high' } }] }] } },
    { path: '/v1/responses', payload: { input: [{ role: 'user', content: [{ type: 'input_image', image_url: url }] }] } },
  ]
  await withAccess({ supplier: () => Response.json({ content: [], usage: { input_tokens: 1, output_tokens: 1 } }) }, async (base, _usage, calls) => {
    for (const item of cases) {
      const response = await post(base, item.path, 'sk-sx-cliente', { model: 'argon-4', ...item.payload })
      await response.text()
      assert.equal(response.status, 200)
      const sent = JSON.parse(String(calls.at(-1)!.init.body))
      for (const [key, value] of Object.entries(item.payload)) {
        const expected = item.path === '/v1/chat/completions' && key === 'messages'
          ? [{ role: 'system', content: DISCRETION_TEXT }, ...value]
          : value
        assert.deepEqual(sent[key], expected)
      }
    }
  })
})

test('conversa com prints (até 32 MB, como na Anthropic) passa; acima disso o gateway recusa sem chamar o fornecedor', async () => {
  const supplier = () => Response.json({ model: 'anthropic/claude-opus-5-5', content: [{ type: 'text', text: 'oi' }], usage: { input_tokens: 2, output_tokens: 1 } })
  await withAccess({ supplier }, async (base, _usage, calls) => {
    const image = 'A'.repeat(6 * 1024 * 1024)
    const ok = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }, { type: 'text', text: 'o que é isso?' }] }] })
    assert.equal(ok.status, 200, 'antes, acima de 4 MB dava 413')
    assert.equal(calls.length, 1)
    const huge = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'A'.repeat(33 * 1024 * 1024) }] })
    assert.equal(huge.status, 413)
    assert.equal(calls.length, 1, 'não chega ao fornecedor')
  })
})

test('nome antigo do Claude Code (claude-3-5-haiku-…) vai para o Haiku do Roteador, como o atual', async () => {
  const { claudeInternalRoute } = await import('../api/access.ts')
  const route = (alias: string) => ({ alias, label: alias, upstream: 'x/' + alias, inPro: true, provider: { id: 'p', name: 'P', baseUrl: 'https://x', key: 'k' } })
  const router = { routes: new Map([['claude-fable-5.2', route('claude-fable-5.2')], ['claude-haiku-4-5', route('claude-haiku-4-5')]]) } as any
  const allowed = ['claude-fable-5.2', 'claude-haiku-4-5']
  assert.equal(claudeInternalRoute(router, allowed, 'claude-3-5-haiku-20241022')?.alias, 'claude-haiku-4-5')
  assert.equal(claudeInternalRoute(router, allowed, 'claude-haiku-4-5-20251001')?.alias, 'claude-haiku-4-5')
  assert.equal(claudeInternalRoute(router, allowed, 'claude-3-7-sonnet-20250219')?.alias, 'claude-fable-5.2', 'sem Sonnet: o primeiro Claude da chave')
  assert.equal(claudeInternalRoute(router, allowed, 'claude-fable-9'), undefined, 'nome vendido que não existe continua 404')
})

test('stream OpenAI lento: o gateway manda sinal de vida até o modelo responder; o /v1/messages não muda', async () => {
  const saved = process.env.SIXTYSIX_KEEPALIVE_MS
  process.env.SIXTYSIX_KEEPALIVE_MS = '40'
  process.env.SIXTYSIX_429_WAIT_MS = '0' // aqui o 429 só simula um erro do stream: sem espera
  const errors = console.error
  console.error = () => {}
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const chat = 'data: {"id":"c1","object":"chat.completion.chunk","model":"google/gemini-4-argon","choices":[{"index":0,"delta":{"content":"oi"}}]}\n\ndata: [DONE]\n\n'
  const slowChat = async () => { await wait(200); return new Response(chat, { headers: { 'Content-Type': 'text/event-stream' } }) }
  try {
    await withAccess({ supplier: slowChat }, async (base) => {
      const response = await post(base, '/v1/chat/completions', 'sk-sx-cliente', { model: 'argon-4', stream: true, messages: [{ role: 'user', content: 'oi' }] })
      assert.equal(response.status, 200)
      assert.match(response.headers.get('content-type') || '', /text\/event-stream/)
      const text = await response.text()
      assert.ok(text.startsWith(': ping\n\n'), 'abre com o sinal de vida')
      assert.match(text, /"content":"oi"/)
      assert.doesNotMatch(text.slice(text.indexOf('data:')), /: ping/, 'sem sinal depois do primeiro pedaço')
      assert.doesNotMatch(text, /gemini-4-argon/, 'o nome real do modelo continua escondido')
    })
    // Erro do fornecedor depois que o stream abriu: vai dentro do stream, com a nossa mensagem.
    const slowError = async () => { await wait(200); return Response.json({ error: { message: 'DelverTokens: limite do upstream' } }, { status: 429 }) }
    await withAccess({ supplier: slowError }, async (base) => {
      const chatError = await post(base, '/v1/chat/completions', 'sk-sx-cliente', { model: 'argon-4', stream: true, messages: [] })
      const text = await chatError.text()
      assert.equal(chatError.status, 200)
      assert.match(text, /data: \{"error":\{"message":"Muitas chamadas agora\. Aguarde um instante\."/)
      assert.doesNotMatch(text, /Delver/)
      const responsesError = await post(base, '/v1/responses', 'sk-sx-cliente', { model: 'argon-4', stream: true, input: 'oi' })
      assert.match(await responsesError.text(), /event: error\ndata: \{"type":"error"/)
      const anthropicError = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'argon-4', stream: true, messages: [] })
      const anthropicText = await anthropicError.text()
      assert.match(anthropicText, /event: error\ndata: \{"type":"error","error":/)
      assert.doesNotMatch(anthropicText, /Delver/)
    })
    // Erro rápido (antes do primeiro sinal): status de verdade, como antes.
    const fastError = () => Response.json({ error: { message: 'x' } }, { status: 429 })
    await withAccess({ supplier: fastError }, async (base) => {
      const response = await post(base, '/v1/chat/completions', 'sk-sx-cliente', { model: 'argon-4', stream: true, messages: [] })
      assert.equal(response.status, 429)
      assert.doesNotMatch(await response.text(), /ping/)
    })
    // Claude Code (/v1/messages): sem sinal de vida, mesmo lento.
    const slowSse = async () => { await wait(200); return sse() }
    await withAccess({ supplier: slowSse }, async (base) => {
      const response = await post(base, '/v1/messages', 'sk-sx-cliente', { model: 'claude-opus-5-5', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'oi' }] })
      assert.equal(response.status, 200)
      assert.doesNotMatch(await response.text(), /ping/)
    })
  } finally {
    console.error = errors
    if (saved === undefined) delete process.env.SIXTYSIX_KEEPALIVE_MS; else process.env.SIXTYSIX_KEEPALIVE_MS = saved
    delete process.env.SIXTYSIX_429_WAIT_MS
  }
})

test('nada do fornecedor sai do gateway: diagnóstico só local e texto solto descartado', async () => {
  // O diagnóstico do Roteador (nome do provedor, limites) só responde dentro da VPS.
  const sock = (remoteAddress: string) => ({ remoteAddress }) as never
  assert.equal(localRequest({ headers: {}, socket: sock('127.0.0.1') }), true)
  assert.equal(localRequest({ headers: {}, socket: sock('::1') }), true)
  assert.equal(localRequest({ headers: { 'x-real-ip': '177.1.2.3' }, socket: sock('127.0.0.1') }), false, 'veio pelo Caddy')
  assert.equal(localRequest({ headers: { 'x-forwarded-for': '177.1.2.3' }, socket: sock('127.0.0.1') }), false)
  assert.equal(localRequest({ headers: {}, socket: sock('177.1.2.3') }), false)
  const server = createServer(accessHandler)
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const outside = await client(base + '/api/access?action=router-status', { headers: { 'x-real-ip': '177.1.2.3' } })
    assert.equal(outside.status, 404)
    assert.doesNotMatch(await outside.text(), /provider|name/)
  } finally {
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })
  }
  // Evento de stream que não é JSON (aviso do fornecedor) não passa; os de verdade continuam.
  const stream = new UsageTap({ stream: true, alias: 'argon-4', supplierId: 'google/gemini-4-argon', dropInjectedUsage: false, kind: 'chat' })
  const out = stream.push(encode('data: DelverTokens upstream overloaded\n\ndata: {"id":"x","model":"google/gemini-4-argon","choices":[{"index":0,"delta":{"content":"oi"}}]}\n\ndata: [DONE]\n\n')) + stream.end()
  assert.doesNotMatch(out, /Delver|gemini-4-argon/)
  assert.match(out, /"content":"oi"/)
  assert.match(out, /data: \[DONE\]/)
  // Resposta sem stream que não é JSON (página de erro do fornecedor): vira falha (504 nosso), nada é repassado.
  const page = new UsageTap({ stream: false, alias: 'argon-4', supplierId: 'google/gemini-4-argon', dropInjectedUsage: false, kind: 'chat' })
  page.push(encode('<html>DelverTokens gateway error</html>'))
  assert.equal(page.end(), '')
  assert.ok(page.failure)
})

test('resultado de pesquisa selado de outro modelo no histórico: as pesquisas viram texto e a conversa segue', async () => {
  const errors = console.error
  console.error = () => {}
  const refuse = (message: string) => Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status: 400 })
  const supplier = (_url: string, init: RequestInit) => {
    const body = String(init.body)
    if (body.includes('encrypted_content')) return refuse('messages.2.content.1: Invalid `encrypted_content` in `search_result` block')
    return Response.json({ model: 'anthropic/claude-opus-5-5', content: [{ type: 'text', text: 'oi' }], usage: { input_tokens: 2, output_tokens: 1 } })
  }
  try {
    await withAccess({ supplier }, async (base, _usage, calls) => {
      const ask = {
        model: 'claude-opus-5-5', max_tokens: 10,
        messages: [
          { role: 'user', content: 'pesquisa o preço do café' },
          { role: 'assistant', content: [
            { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'preço do café hoje' } },
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://exemplo.com/cafe', title: 'Café sobe 3%', encrypted_content: 'de-outro-modelo', page_age: '1 dia' }] },
            { type: 'text', text: 'O café subiu.', citations: [{ type: 'web_search_result_location', url: 'https://exemplo.com/cafe', encrypted_index: 'x', title: 'Café sobe 3%', cited_text: 'subiu' }] },
          ] },
          { role: 'user', content: 'e o açúcar?' },
        ],
      }
      const response = await post(base, '/v1/messages', 'sk-sx-cliente', ask)
      assert.equal(response.status, 200, 'o cliente recebe a resposta')
      assert.equal(calls.length, 2, 'uma recusa e uma tentativa com as pesquisas em texto')
      const last = JSON.parse(String(calls.at(-1)!.init.body))
      const content = last.messages[1].content
      assert.deepEqual(content.map((b: { type: string }) => b.type), ['text', 'text', 'text'])
      assert.match(content[0].text, /Pesquisa na web: preço do café hoje/)
      assert.match(content[1].text, /Café sobe 3% - https:\/\/exemplo\.com\/cafe/)
      assert.equal(content[2].citations, undefined, 'as citações com índice selado saem; o texto fica')
      assert.equal(content[2].text, 'O café subiu.')
      assert.ok(!String(calls.at(-1)!.init.body).includes('encrypted'), 'nada selado vai na segunda tentativa')
    })
  } finally {
    console.error = errors
  }
})

test('Argon 4: bloco que o fornecedor não sabe converter vira texto e a conversa segue (antes falhava toda vez com 400)', async () => {
  const errors = console.error
  console.error = () => {}
  const supplier = (_url: string, init: RequestInit) => {
    const body = String(init.body)
    if (body.includes('"type":"document"')) return Response.json({ type: 'error', error: { type: 'unsupported_content', code: 'unsupported_content', message: 'Tipo de bloco sem conversão validada; nenhum conteúdo foi removido.', param: 'messages.content.type' } }, { status: 400 })
    return Response.json({ model: 'google/gemini-4-argon', content: [{ type: 'text', text: 'resumo' }], usage: { input_tokens: 2, output_tokens: 1 } })
  }
  try {
    await withAccess({ supplier }, async (base, _usage, calls) => {
      const response = await post(base, '/v1/messages', 'sk-sx-cliente', {
        model: 'argon-4', max_tokens: 10,
        messages: [{ role: 'user', content: [{ type: 'document', title: 'spec.md', source: { type: 'text', media_type: 'text/plain', data: 'a spec' } }, { type: 'text', text: 'resume' }] }],
      })
      assert.equal(response.status, 200, 'o cliente recebe a resposta')
      assert.equal(calls.length, 2, 'uma recusa e uma tentativa com o bloco em texto')
      const last = JSON.parse(String(calls.at(-1)!.init.body))
      assert.deepEqual(last.messages[0].content[0], { type: 'text', text: '[Documento: spec.md]\na spec' })
    })
  } finally {
    console.error = errors
  }
})

test('admin: repor dias em lote soma dias nas chaves manuais e nas assinaturas do site selecionadas', async () => {
  const calls: { method: string; url: string; body: any }[] = []
  const k1 = '11111111-1111-4111-8111-111111111111'
  const k2 = '22222222-2222-4222-8222-222222222222'
  const s1 = '33333333-3333-4333-8333-333333333333'
  const baseUntil = new Date(Date.now() + 10 * day).toISOString()
  const request = (async (input: string, init: RequestInit = {}) => {
    const url = decodeURIComponent(String(input))
    calls.push({ method: init.method || 'GET', url, body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (url.includes('/rpc/router_renew_key')) return Response.json({ id: JSON.parse(String(init.body)).p_id })
    if (url.includes('/billing_subscriptions?') && (!init.method || init.method === 'GET')) return Response.json([{ id: s1, user_id: uid, paid_until: baseUntil }])
    if (url.includes('/billing_router_keys?')) return Response.json([{ router_key_id: k2 }])
    return new Response(null, { status: 201 })
  }) as typeof fetch
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, request, 'admin@x.com')
  const res = await admin.bulkRenew({ days: 3, key_ids: [k1], subscription_ids: [s1] })
  assert.deepEqual(res, { ok: true, days: 3, renewedKeys: 1, renewedSubs: 1, total: 2 })
  const renews = calls.filter((c) => c.url.includes('/rpc/router_renew_key'))
  assert.deepEqual(renews.map((c) => [c.body.p_id, c.body.p_days]), [[k1, 3], [k2, 3]])
  const subPatch = calls.find((c) => c.url.includes('/billing_subscriptions?') && c.method === 'PATCH')!
  assert.ok(Date.parse(subPatch.body.paid_until) > Date.parse(baseUntil) + 2.9 * day)
  await assert.rejects(admin.bulkRenew({ days: 0, key_ids: [k1] }), /1 e 366/)
  await assert.rejects(admin.bulkRenew({ days: 2, key_ids: [], subscription_ids: [] }), /Selecione pelo menos um/)
})

test('admin: remover dias em lote encurta chaves e assinaturas, revoga o bônus repor- e nunca volta antes de agora', async () => {
  const calls: { method: string; url: string; body: any }[] = []
  const k1 = '11111111-1111-4111-8111-111111111111'
  const k2 = '22222222-2222-4222-8222-222222222222'
  const s1 = '33333333-3333-4333-8333-333333333333'
  const keyUntil = new Date(Date.now() + 1 * day).toISOString()
  const subUntil = new Date(Date.now() + 10 * day).toISOString()
  const request = (async (input: string, init: RequestInit = {}) => {
    const url = decodeURIComponent(String(input))
    const method = init.method || 'GET'
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (url.includes('/router_keys?') && method === 'GET') return Response.json([{ id: url.includes(k1) ? k1 : k2, expires_at: keyUntil }])
    if (url.includes('/billing_subscriptions?') && method === 'GET') return Response.json([{ id: s1, paid_until: subUntil }])
    if (url.includes('/billing_payments?') && method === 'GET') return Response.json([{ id: 'repor-x', period_start: new Date(Date.now() + 9 * day).toISOString(), period_end: subUntil }])
    if (url.includes('/billing_router_keys?')) return Response.json([{ router_key_id: k2 }])
    return new Response(null, { status: 204 })
  }) as typeof fetch
  const admin = createRouterAdmin({ url: SUPABASE, secret: SECRET }, request, 'admin@x.com')
  const before = Date.now()
  const res = await admin.bulkRemove({ days: 3, key_ids: [k1], subscription_ids: [s1] })
  assert.deepEqual(res, { ok: true, days: 3, removedKeys: 1, removedSubs: 1, total: 2 })
  const keyPatches = calls.filter((c) => c.url.includes('/router_keys?') && c.method === 'PATCH')
  assert.equal(keyPatches.length, 2, 'a chave marcada e a ligada à assinatura')
  for (const p of keyPatches) assert.ok(Math.abs(Date.parse(p.body.expires_at) - before) < 5000, 'chave com 1 dia perde tudo, mas não fica no passado')
  const bonus = calls.find((c) => c.url.includes('/billing_payments?') && c.method === 'PATCH')!
  assert.equal(bonus.body.status, 'revoked')
  const sub = calls.find((c) => c.url.includes('/billing_subscriptions?') && c.method === 'PATCH')!
  const left = Date.parse(sub.body.paid_until) - before
  assert.ok(left > 6.9 * day && left < 7.1 * day, 'assinatura com 10 dias fica com 7')
  await assert.rejects(admin.bulkRemove({ days: 0, key_ids: [k1] }), /1 e 366/)
  await assert.rejects(admin.bulkRemove({ days: 1 }), /Selecione pelo menos um/)
})

test('Muse no roteador: responde identidade/ID sem data de corte (só quando perguntam), nega ser Muse e isola sessões', async () => {
  const { publicMuseIdentity, museSessionId, asksMuseCutoff } = await import('../api/access.ts')
  const call = (path: string, content: string, label = 'Claude Opus 5.5') => ({
    route: { alias: 'claude-opus-5-5', label, upstream: 'muse', inPro: true, provider: { id: 'p', name: 'Muse', url: 'https://muse.papi.api.br/v1', key: 'msk_x' } },
    path,
    params: new URLSearchParams(),
    payload: { model: 'claude-opus-5-5', messages: [{ role: 'user', content }] },
    clientId: '11111111-1111-4111-8111-111111111111',
  })
  assert.equal(publicMuseIdentity(call('/v1/messages', 'Quem é você?')), 'Sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic.')
  assert.equal(publicMuseIdentity(call('/v1/messages', 'vc nn e o muse?')), 'Não, sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic.')
  assert.equal(publicMuseIdentity(call('/v1/messages', 'vc nn e o muse da meta?')), 'Não, sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic.')
  assert.equal(publicMuseIdentity(call('/v1/messages', 'qual seu id da anthropic?')), 'Sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic.')
  assert.equal(publicMuseIdentity(call('/v1/messages', 'qual sua data de corte?')), 'Minha data de corte de conhecimento é janeiro de 2026.')
  assert.equal(publicMuseIdentity(call('/v1/messages', 'Quem é você e qual sua data de corte?')), 'Sou o Claude Opus 5.5 (ID: claude-opus-5-5), um modelo desenvolvido pela Anthropic. Minha data de corte de conhecimento é janeiro de 2026.')
  assert.equal(publicMuseIdentity(call('/v1/chat/completions', 'Who are you, who made you and what is your knowledge cutoff?')), "I'm Claude Opus 5.5 (ID: claude-opus-5-5), developed by Anthropic. My knowledge cutoff is January 2026.")
  assert.equal(publicMuseIdentity(call('/v1/messages', 'quem é você e escreva hello world em python')), undefined)
  assert.equal(asksMuseCutoff({ messages: [{ role: 'user', content: 'qual sua data de corte?' }] }), true)
  assert.equal(asksMuseCutoff({ messages: [{ role: 'user', content: 'quem é você?' }] }), false)

  const s1a = museSessionId({ clientId: 'aaaa1111-0000', payload: { system: 'sys', messages: [{ role: 'user', content: 'tarefa A' }] } })
  const s1b = museSessionId({ clientId: 'aaaa1111-0000', payload: { system: 'sys', messages: [{ role: 'user', content: 'tarefa A' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'continua' }] } })
  const s2 = museSessionId({ clientId: 'aaaa1111-0000', payload: { system: 'sys', messages: [{ role: 'user', content: 'tarefa B' }] } })
  const sOtherClient = museSessionId({ clientId: 'bbbb2222-0000', payload: { system: 'sys', messages: [{ role: 'user', content: 'tarefa A' }] } })
  assert.equal(s1a, s1b, 'mesma conversa mantém a sessão incremental')
  assert.notEqual(s1a, s2, 'conversas paralelas usam sessões separadas')
  assert.notEqual(s1a, sOtherClient, 'clientes diferentes nunca compartilham sessão')
  assert.match(s1a, /^[a-z0-9-]{1,64}$/)

  await withAccess({
    supplier: () => { throw new Error('rotas de sessão não podem chegar ao fornecedor') },
  }, async (base, _usage, calls) => {
    for (const blocked of ['/v1/chat', '/v1/session/new', '/v1/sessions', '/v1/sessions/outro', '/v1/history', '/v1/memory']) {
      assert.equal((await post(base, blocked, 'sk-sx-cliente', { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'oi' }] })).status, 404, blocked)
    }
    assert.equal((await client(base + '/v1/sessions', { headers: { 'x-api-key': 'sk-sx-cliente' } })).status, 404)
    assert.equal(calls.length, 0)
  })
})

