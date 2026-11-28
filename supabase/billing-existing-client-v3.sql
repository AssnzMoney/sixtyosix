-- Regra de cliente atual (v3). Rodar no SQL Editor do Supabase.
-- Cliente atual = quem pagou abaixo do preço cheio do plano (preços antigos R$ 79,99 / 94,99 / 119,99 ou já renova
-- no preço de cliente atual), ou tem chave manual (WhatsApp) criada antes do lançamento dos preços novos (27/11 21:31).
-- Quem pagou o preço cheio (ex.: R$ 319,90) continua no preço cheio.
begin;
create or replace function public.billing_is_existing_client(p_user_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.billing_subscriptions s where s.user_id = p_user_id and (s.paid_until is not null or s.provider_status in ('authorized','approved')) and s.amount_cents < public.billing_plan_amount_cents(s.plan_code, false))
  or exists(select 1 from public.billing_payments p join public.billing_subscriptions s on s.id = p.subscription_id where s.user_id = p_user_id and p.status = 'approved' and p.amount_cents < public.billing_plan_amount_cents(s.plan_code, false))
  or exists(select 1 from public.gateway_clients c join public.router_keys k on k.gateway_client_id = c.id where c.user_id = p_user_id and k.expires_at - k.created_at >= interval '23 hours' and k.created_at < timestamptz '2026-11-28 00:31:40+00');
$$;
revoke all on function public.billing_is_existing_client(uuid) from public, anon, authenticated;
grant execute on function public.billing_is_existing_client(uuid) to service_role;
commit;