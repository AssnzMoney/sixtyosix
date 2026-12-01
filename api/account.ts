import { createHash, randomBytes } from 'node:crypto'
import { PRO_BASE_MODELS, withPlanModels } from '../server/model-aliases.js'
import { canonicalModels, loadRouter } from '../server/router.js'
import { CONFIRMATION_TEXT_VERSION, deliveryConfirmationText, deliveryState, type DeliveryRow } from '../src/lib/deliveries.js'
import { emailConfig, type EmailConfig } from '../server/email.js'
import { createNotifier, userFromAuth } from '../server/notifications.js'
import { AutoKeyError, createAutoKeys } from '../server/auto-key.js'
import { authorName, createRank, RankError } from '../server/rank.js'

type Config = { url: string; secret: string; publicKey: string;billingConnected?:boolean }
type Client = { id: string; name: string; enabled: boolean; created_at: string; key_prefix: string | null;managed?:boolean;visible?:boolean;expires?:string|null;router?:boolean }
type Subscription = {id:string;plan_code:string;amount_cents:number;api_enabled:boolean;models:string[];paid_until:string|null;provider_status:string;created_at:string;entitled:boolean;billing_mode:string}
type PaidAccess = {subscription_id:string;gateway_client_id:string;token_prefix:string;paid_until:string|null;revoked_at:string|null;api_enabled:boolean;created_at:string;entitled:boolean;billing_mode:string}
type Trial = { gateway_client_id:string; token_prefix:string; created_at:string; expires_at:string; revoked_at:string|null }
type Usage = { id: number; client_id: string; requested_alias: string; status_code: number; input_tokens: number; output_tokens: number; latency_ms: number; created_at: string }
export class AccountError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
export function configuration(env = process.env): Config {
  const url = env.SUPABASE_URL?.replace(/\/+$/, '')
  const secret = env.SUPABASE_SERVICE_ROLE_KEY
  const publicKey = env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_PUBLISHABLE_KEY
  if (!url || !secret || !publicKey) throw new AccountError(503, 'A conexão do painel está sendo configurada. Tente novamente em instantes.')
  if (!url.startsWith('https://')) throw new AccountError(503, 'Configuração de conexão inválida.')
  return { url, secret, publicKey,billingConnected:Boolean(env.MERCADOPAGO_ACCESS_TOKEN&&env.MERCADOPAGO_WEBHOOK_SECRET) }
}

export function createAccountService(config: Config, request: typeof fetch = fetch, email: EmailConfig | null = null) {
  const headers = { apikey: config.secret, ...(!config.secret.startsWith('sb_secret_') ? { Authorization: `Bearer ${config.secret}` } : {}), 'Content-Type': 'application/json' }
  async function db<T>(resource: string, query: Record<string, string> = {}, method = 'GET', body?: unknown): Promise<T> {
    const response = await request(`${config.url}/rest/v1/${resource}?${new URLSearchParams(query)}`, {
      method, headers: { ...headers, Prefer: 'return=representation' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) {
      const code = (await response.json().catch(() => ({}))) as { code?: string }
      if (code.code === 'P0001') throw new AccountError(403, 'Acesso não disponível. Confira sua chave ou solicite a liberação do teste.')
      throw new AccountError(503, 'Não foi possível consultar sua conta. Tente novamente.')
    }
    const text = await response.text()
    return (text ? JSON.parse(text) : null) as T
  }
  async function identity(authorization: string | undefined) {
    if (!authorization?.startsWith('Bearer ') || authorization.length > 16000) throw new AccountError(401, 'Entre na sua conta para continuar.')
    const response = await request(`${config.url}/auth/v1/user`, {
      headers: { apikey: config.publicKey, Authorization: authorization }, signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw new AccountError(response.status >= 500 ? 503 : 401, 'Sua sessão não pôde ser validada. Entre novamente.')
    const user = await response.json() as { id?: string; is_anonymous?: boolean; email_confirmed_at?: string }
    if (!user.id || !uuid.test(user.id) || user.is_anonymous) throw new AccountError(401, 'Entre com uma conta válida.')
    if (!user.email_confirmed_at) throw new AccountError(403, 'Confirme seu e-mail para acessar as chaves e o consumo da sua conta.')
    return user.id
  }
  async function clients(userId: string) {
    return db<Client[]>('gateway_clients', { user_id: `eq.${userId}`, select: 'id,name,enabled,created_at,key_prefix', order: 'created_at.desc' })
  }
  return {
    async execute(method: string, path: string, authorization?: string, body: Record<string, unknown> = {}, query = new URLSearchParams(), meta: { ip?: string; userAgent?: string } = {}) {
      // Página do convite (/convite/CODIGO), sem login: só diz se o convite vale e quantos dias o indicado ganha.
      if (method === 'GET' && path === 'invite') {
        const code = (query.get('code') || '').trim().toLowerCase()
        if (!/^[a-z0-9][a-z0-9-]{2,29}$/.test(code)) return { valid: false }
        const rows = await db<{ enabled: boolean; referred_days?: number }[]>('affiliates', { code: `eq.${code}`, select: '*', limit: '1' }).catch(() => [])
        return rows[0]?.enabled ? { valid: true, referredDays: rows[0].referred_days ?? 0 } : { valid: false }
      }
      const userId = await identity(authorization)
      if (method === 'GET' && path === 'summary') {
        const from = query.get('from') || new Date(Date.now() - 29 * 86400000).toISOString().slice(0,10)
        const to = query.get('to') || new Date().toISOString().slice(0,10)
        if (![from,to].every(day => /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10) === day) || from > to || Date.parse(to) - Date.parse(from) > 365 * 86400000) throw new AccountError(400, 'Escolha um intervalo válido de até 366 dias.')
        const timezone = Number(query.get('timezone') || 0)
        if (!Number.isInteger(timezone) || Math.abs(timezone) > 840) throw new AccountError(400, 'Fuso horário inválido.')
        const asOf = query.get('asOf') || new Date().toISOString()
        if (!Number.isFinite(Date.parse(asOf)) || Date.parse(asOf) > Date.now() + 60000) throw new AccountError(400, 'Intervalo inválido.')
        const start = new Date(Date.parse(from) + timezone * 60000).toISOString()
        const end = new Date(Date.parse(to) + 86400000 + timezone * 60000).toISOString()
        const offset = Number(query.get('offset') || 0)
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw new AccountError(400, 'Página inválida.')
        // Só as chaves que funcionam hoje: as do Roteador ligadas a esta conta (validade e bloqueio vêm de router_keys)
        // e, logo abaixo, as dos planos do site. As antigas (sk-flg- e o teste automático) não aparecem mais.
        const linked = await clients(userId)
        const mine: Client[] = []
        if (linked.length) {
          const routerKeys = await db<{ gateway_client_id: string; expires_at: string; revoked_at: string | null }[]>('router_keys', {
            gateway_client_id: `in.(${linked.map(c => c.id).join(',')})`, select: 'gateway_client_id,expires_at,revoked_at',
          })
          for (const k of routerKeys) {
            const client = linked.find(c => c.id === k.gateway_client_id)
            if (!client) continue
            mine.push({ ...client, name: 'Chave SixtySix', enabled: !k.revoked_at && Date.parse(k.expires_at) > Date.now(), managed: true, expires: k.expires_at, router: true })
          }
        }
        const paid=await db<PaidAccess[]>('billing_key_access',{user_id:`eq.${userId}`,select:'subscription_id,gateway_client_id,token_prefix,paid_until,revoked_at,api_enabled,created_at,entitled'})
        const subscriptions=await db<Subscription[]>('billing_subscription_state',{user_id:`eq.${userId}`,select:'id,plan_code,amount_cents,api_enabled,models,paid_until,provider_status,created_at,entitled,billing_mode',order:'created_at.desc',limit:'50'})
        // A chave antiga da assinatura (sk-sp-) não é mais mostrada quando a conta já tem a chave do Roteador.
        const hasRouterKey=mine.length>0
        for(const access of paid)mine.push({id:access.gateway_client_id,name:'Assinatura · '+(access.api_enabled?'API':'Site'),enabled:access.entitled&&!access.revoked_at&&Boolean(access.paid_until&&Date.parse(access.paid_until)>Date.now()),created_at:access.created_at,key_prefix:access.token_prefix,managed:true,visible:access.api_enabled&&!hasRouterKey})
        const router=await loadRouter({SUPABASE_URL:config.url,SUPABASE_SERVICE_ROLE_KEY:config.secret},request)
        const selected=subscriptions.find(item=>item.entitled&&item.paid_until&&Date.parse(item.paid_until)>Date.now())||subscriptions[0]
        const planTitle:Record<string,string>={enterprise:'Enterprise',pro:'Pro',devApi:'Starter + API',dev:'Starter'}
        const subscription=selected?{id:selected.id,plan:selected.plan_code,name:planTitle[selected.plan_code]||'Starter',amount:selected.amount_cents/100,api:selected.api_enabled,models:canonicalModels(router,withPlanModels(selected.models,router.proAliases)),active:selected.entitled&&Boolean(selected.paid_until&&Date.parse(selected.paid_until)>Date.now()),expires:selected.paid_until,status:selected.provider_status,mode:selected.billing_mode}:null
        const usage = mine.length ? await db<Usage[]>('gateway_usage', {
          select: 'id,client_id,requested_alias,status_code,input_tokens,output_tokens,latency_ms,created_at',
          client_id: `in.(${mine.map(c => c.id).join(',')})`, and: `(created_at.gte.${start},created_at.lt.${end},created_at.lte.${new Date(asOf).toISOString()})`,
          order: 'created_at.desc,id.desc', limit: '1000', offset: String(offset),
        }) : []
        const existingClient = (await db<unknown>('rpc/billing_is_existing_client', {}, 'POST', { p_user_id: userId }).catch(() => false)) === true
        return { keys: mine.filter(c=>c.visible!==false).map(c => ({ id: c.id, name: c.name, prefix: c.key_prefix || 'Chave anterior', active: c.enabled, created: c.created_at,managed:Boolean(c.managed),expires:c.expires||null,revealable:Boolean(c.router) })), usage, hasMore: usage.length === 1000, subscription, billingConnected:Boolean(config.billingConnected), existingClient,
          trial:null }
      }
      // Chaves antigas do gateway (sk-flg-) foram desativadas: a chave agora sai do Roteador e é entregue pelo WhatsApp.
      // Afiliados (supabase/affiliates.sql). Quem não é afiliado, ou sem a migração, recebe só { enabled: false }.
      if (method === 'GET' && path === 'affiliate') {
        // select '*': funciona com ou sem supabase/affiliates-v2.sql (referred_days e source vêm de lá).
        const rows = await db<{ code: string; days_per_payment: number; enabled: boolean; referred_days?: number }[]>('affiliates', { user_id: `eq.${userId}`, select: '*', limit: '1' }).catch(() => [])
        const me = rows[0]
        if (!me?.enabled) return { enabled: false }
        const [referrals, rewards] = await Promise.all([
          db<{ referred_user_id: string; created_at: string }[]>('affiliate_referrals', { affiliate_user_id: `eq.${userId}`, select: 'referred_user_id,created_at', order: 'created_at.desc', limit: '1000' }).catch(() => []),
          db<{ referred_user_id: string | null; days: number; created_at: string; revoked_at: string | null; source?: string }[]>('affiliate_rewards', { affiliate_user_id: `eq.${userId}`, select: '*', order: 'created_at.desc', limit: '200' }).catch(() => []),
        ])
        const valid = rewards.filter(r => !r.revoked_at)
        return {
          enabled: true, code: me.code, link: `https://www.sixtysix.online/convite/${me.code}`, days: me.days_per_payment,
          referredDays: me.referred_days ?? 0,
          referred: referrals.length,
          // Venda pelo WhatsApp sem conta do cliente conta como uma pessoa a mais.
          paying: new Set(valid.filter(r => r.referred_user_id).map(r => r.referred_user_id)).size + valid.filter(r => !r.referred_user_id).length,
          totalDays: valid.reduce((sum, r) => sum + r.days, 0),
          rewards: rewards.slice(0, 30).map(r => ({ at: r.created_at, days: r.days, revoked: Boolean(r.revoked_at), whatsapp: r.source === 'manual' })),
        }
      }
      // Quem chegou pelo link de um afiliado: liga a conta a ele (só para quem ainda não é cliente).
      if (method === 'POST' && path === 'referral') {
        const code = typeof body.code === 'string' ? body.code.trim().toLowerCase() : ''
        if (!/^[a-z0-9][a-z0-9-]{2,29}$/.test(code)) throw new AccountError(400, 'Código de indicação inválido.')
        const result = await db<string>('rpc/affiliate_claim', {}, 'POST', { p_user_id: userId, p_code: code })
        return { result }
      }
      // Chave entregue pelo site (server/auto-key.ts): estado, ver a chave (registra a entrega) e trocar.
      if (path === 'site-key' || path === 'site-key-reveal' || path === 'site-key-rotate' || path === 'site-key-ips' || path === 'site-key-ip-remove' || path === 'key-reveal') {
        const keys = createAutoKeys({ SUPABASE_URL: config.url, SUPABASE_SERVICE_ROLE_KEY: config.secret }, request)
        try {
          if (method === 'POST' && path === 'key-reveal') return await keys.revealLinked(userId, body.id)
          if (method === 'GET' && path === 'site-key') return await keys.status(userId)
          if (method === 'GET' && path === 'site-key-ips') return await keys.ips(userId, meta)
          if (method === 'POST' && path === 'site-key-ip-remove') return await keys.removeIp(userId, body.ip)
          if (method === 'POST' && path === 'site-key-reveal') return await keys.reveal(userId, meta)
          if (method === 'POST' && path === 'site-key-rotate') return await keys.rotate(userId, meta)
        } catch (error) {
          if (error instanceof AutoKeyError) throw new AccountError(error.status, error.message)
          throw error
        }
      }
      // Rank do mês (server/rank.ts): tema, projetos, votos e campeões.
      if (path === 'rank' || path === 'rank-entry' || path === 'rank-vote' || path === 'rank-cover') {
        const rank = createRank({ SUPABASE_URL: config.url, SUPABASE_SERVICE_ROLE_KEY: config.secret }, request)
        try {
          if (method === 'GET' && path === 'rank') return await rank.overview(userId)
          if (method === 'POST' && path === 'rank-vote') return await rank.vote(userId, body.id)
          if (method === 'POST' && path === 'rank-cover') return await rank.uploadCover(userId, body.image)
          if (method === 'POST' && path === 'rank-entry') {
            const response = await request(`${config.url}/auth/v1/user`, { headers: { apikey: config.publicKey, Authorization: authorization! }, signal: AbortSignal.timeout(10000) })
            if (!response.ok) throw new AccountError(401, 'Sua sessão não pôde ser validada. Entre novamente.')
            const user = (await response.json()) as { id?: string; email?: string; user_metadata?: Record<string, unknown> }
            if (user.id !== userId) throw new AccountError(401, 'Sua sessão não pôde ser validada. Entre novamente.')
            return await rank.submit(userId, authorName(user.user_metadata || {}, user.email || ''), body)
          }
        } catch (error) {
          if (error instanceof RankError) throw new AccountError(error.status, error.message)
          throw error
        }
      }
      if (method === 'POST' && (path === 'claim' || path === 'keys')) {
        throw new AccountError(410, 'As chaves antigas foram desativadas. Peça sua chave pelo WhatsApp: (81) 99237-6036.')
      }
      // Revogar era só das chaves antigas. Para cancelar uma chave, o cliente fala com a gente.
      if (method === 'POST' && path === 'revoke') {
        throw new AccountError(410, 'Para cancelar sua chave, fale com a gente pelo WhatsApp: (81) 99237-6036.')
      }
      // Credenciais entregues pelo WhatsApp (só o final da chave; nunca o segredo). Só as da SixtySix: as antigas do fornecedor não aparecem.
      if (method === 'GET' && path === 'credentials') {
        let rows: DeliveryRow[]
        try {
          rows = await db<DeliveryRow[]>('credential_deliveries', {
            user_id: `eq.${userId}`,
            select: 'id,product,key_hint,base_url,model_id,delivered_at,expires_at,replaced_at,revoked_at,confirmed_at',
            order: 'delivered_at.desc', limit: '30',
          })
        } catch {
          return { available: false, credentials: [] }
        }
        return { available: true, credentials: rows.filter(row => /^https:\/\/(www\.)?sixtysix\.online(\/|$)/.test(String(row.base_url || ''))).map(row => ({ ...row, state: deliveryState(row) })) }
      }
      if (method === 'POST' && path === 'confirm-delivery') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!uuid.test(id)) throw new AccountError(400, 'Credencial inválida.')
        const rows = await db<DeliveryRow[]>('credential_deliveries', {
          id: `eq.${id}`, user_id: `eq.${userId}`,
          select: 'id,product,key_hint,base_url,model_id,delivered_at,expires_at,replaced_at,revoked_at,confirmed_at', limit: '1',
        })
        const row = rows[0]
        if (!row) throw new AccountError(404, 'Credencial não encontrada.')
        if (row.confirmed_at) return { confirmed_at: row.confirmed_at }
        const state = deliveryState(row)
        if (state !== 'pending') {
          throw new AccountError(409, state === 'replaced'
            ? 'Esta credencial foi substituída. Confirme a nova credencial.'
            : state === 'revoked' ? 'Esta credencial foi revogada.' : 'Esta credencial venceu. Fale com a gente no WhatsApp.')
        }
        const confirmed = await db<string | null>('rpc/account_confirm_delivery', {}, 'POST', {
          p_user_id: userId, p_id: id,
          p_ip: (meta.ip || '').slice(0, 64), p_user_agent: (meta.userAgent || '').slice(0, 300),
          p_text: deliveryConfirmationText(row.key_hint, row.base_url), p_version: CONFIRMATION_TEXT_VERSION,
        })
        if (!confirmed) throw new AccountError(409, 'Esta credencial não está mais ativa. Atualize o painel.')
        return { confirmed_at: confirmed }
      }
      // E-mail de boas-vindas ao concluir o cadastro (nome e WhatsApp). Enviado uma vez só.
      if (method === 'POST' && path === 'welcome') {
        const response = await request(`${config.url}/auth/v1/user`, {
          headers: { apikey: config.publicKey, Authorization: authorization! }, signal: AbortSignal.timeout(10000),
        })
        if (!response.ok) throw new AccountError(401, 'Sua sessão não pôde ser validada. Entre novamente.')
        const user = userFromAuth(await response.json())
        if (user.id !== userId) throw new AccountError(401, 'Sua sessão não pôde ser validada. Entre novamente.')
        return { email: await createNotifier(config, email, request).welcome(user) }
      }
      throw new AccountError(405, 'Operação não disponível.')
    },
  }
}

import type { IncomingMessage, ServerResponse } from 'node:http'

export default async function handler(req: IncomingMessage & { body?: Record<string, unknown> }, res: ServerResponse) {
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  try {
    const url = new URL(req.url || '/', 'http://localhost')
    const path = url.searchParams.get('action') || url.pathname.replace(/^\/api\/account\//, '')
    if (!['GET','POST'].includes(req.method || '')) throw new AccountError(405, 'Operação não disponível.')
    let body = req.body
    if (!body && req.method === 'POST') {
      let text = ''
      for await (const chunk of req) {
        text += chunk
        // A capa do rank (imagem já reduzida no navegador) é a única coisa grande que chega aqui.
        if (Buffer.byteLength(text) > (path === 'rank-cover' ? 1_300_000 : 4096)) throw new AccountError(413, path === 'rank-cover' ? 'Imagem muito grande. Use uma de até 900 KB.' : 'Solicitação muito grande.')
      }
      try { body = JSON.parse(text || '{}') } catch { throw new AccountError(400, 'Solicitação inválida.') }
    }
    if (body && (typeof body !== 'object' || Array.isArray(body))) throw new AccountError(400, 'Solicitação inválida.')
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    const meta = { ip: String(req.headers['x-real-ip'] || forwarded || ''), userAgent: String(req.headers['user-agent'] || '') }
    const data = await createAccountService(configuration(), fetch, emailConfig()).execute(req.method!, path, req.headers.authorization, body, url.searchParams, meta)
    res.statusCode = 200
    res.end(JSON.stringify(data))
  } catch (error) {
    res.statusCode = error instanceof AccountError ? error.status : 503
    res.end(JSON.stringify({ error: error instanceof AccountError ? error.message : 'Serviço temporariamente indisponível.' }))
  }
}
