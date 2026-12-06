-- ============================================================
--  LibanApps Chat (8): اشتراك سنوي (السعر من /super) + استحقاق سابق لتفعيل واتساب
--  - الباقة صارت سنوية (365 يوم)، والتجديد بيمدّد نفس الاشتراك
--  - لكل زبون: رقم واتساب + مبلغ استحقاق سابق يحدده المدير من /super
--  - إذا عليه استحقاق > 0 ما بيفتح البرنامج (حتى لو الاشتراك مفعّل) لحتى يدفع
--  إضافي فقط — لا يحذف أي بيانات
-- ============================================================

-- 1) الباقة: سنوية
update public.plans
   set days = 365,
       renew_price_usd = nullif(price_usd, 0),
       name_ar = 'LibanApps Chat — اشتراك سنوي',
       name_en = 'LibanApps Chat — yearly subscription',
       features_ar = array['محادثات واتساب (WhatChimp) من المتصفح وتطبيق الأندرويد',
                           'إرسال واستقبال الصور والفيديو والرسائل الصوتية',
                           'مدير أساسي ومدراء بصلاحيات',
                           'استيراد المحادثات القديمة',
                           'اشتراك سنوي'],
       features_en = array['WhatsApp (WhatChimp) chats in the browser and Android app',
                           'Send and receive photos, video and voice notes',
                           'Main manager and managers',
                           'Import old conversations',
                           'Yearly subscription']
 where product_code = 'chat';

create or replace function public.admin_chat_product(p_price numeric, p_active boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  update public.plans set price_usd = greatest(0, coalesce(p_price, price_usd)),
         renew_price_usd = nullif(greatest(0, coalesce(p_price, price_usd)), 0), days = 365,
         is_active = coalesce(p_active, is_active) and coalesce(p_price, price_usd) > 0
   where product_code = 'chat';
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.admin_chat_product(numeric, boolean) from public, anon;
grant execute on function public.admin_chat_product(numeric, boolean) to authenticated;

-- 2) الاستحقاق السابق (واحد لكل زبون)
create table if not exists public.wa_debts (
  client_id    uuid primary key references public.clients(id) on delete cascade,
  wa_number    text not null default '',
  amount       numeric(12,2) not null default 0 check (amount >= 0),
  paid_total   numeric(12,2) not null default 0,
  last_paid_at timestamptz,
  updated_at   timestamptz not null default now()
);
alter table public.wa_debts enable row level security;   -- بلا policies: الوصول فقط عبر الدوال

create or replace function public._wa_debt(p_client uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce((select amount from public.wa_debts where client_id = p_client), 0);
$$;
revoke all on function public._wa_debt(uuid) from public, anon, authenticated;

-- آخر اشتراك chat للزبون (للتاريخ والتجديد)
create or replace function public._wa_sub(p_client uuid)
returns public.subscriptions language sql stable security definer set search_path = public as $$
  select * from public.subscriptions where client_id = p_client and product_code = 'chat'
   order by (status = 'active') desc, expires_at desc limit 1;
$$;
revoke all on function public._wa_sub(uuid) from public, anon, authenticated;

-- مفعّل = اشتراك فعّال + بلا استحقاق سابق
create or replace function public._wa_licensed(p_inbox uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.wa_inboxes i join public.subscriptions s on s.client_id = i.client_id
                  where i.id = p_inbox and s.product_code = 'chat' and s.status = 'active' and s.expires_at > now())
     and coalesce((select d.amount from public.wa_inboxes i join public.wa_debts d on d.client_id = i.client_id where i.id = p_inbox), 0) <= 0;
$$;
revoke all on function public._wa_licensed(uuid) from public, anon, authenticated;

-- المدير: تحديد الرقم والمبلغ (0 = لا يوجد استحقاق)
create or replace function public.admin_chat_debt_set(p_client uuid, p_number text, p_amount numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  if p_client is null or not exists (select 1 from public.clients where id = p_client) then raise exception 'client not found'; end if;
  insert into public.wa_debts (client_id, wa_number, amount, updated_at)
  values (p_client, regexp_replace(coalesce(p_number,''), '\D', '', 'g'), greatest(0, round(coalesce(p_amount,0), 2)), now())
  on conflict (client_id) do update set wa_number = excluded.wa_number, amount = excluded.amount, updated_at = now();
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.admin_chat_debt_set(uuid, text, numeric) from public, anon;
grant execute on function public.admin_chat_debt_set(uuid, text, numeric) to authenticated;

-- دفع الاستحقاق (عملية شراء product_code = 'chat_debt')
create or replace function public._wa_debt_paid(p_id bigint, p_txn text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare p public.purchases%rowtype;
begin
  select * into p from public.purchases where id = p_id for update;
  if not found then raise exception 'purchase not found'; end if;
  if p.status = 'paid' then return jsonb_build_object('ok', true, 'already', true); end if;
  update public.purchases set status = 'paid', paid_at = now(), whish_txn_id = p_txn where id = p.id;
  update public.wa_debts set amount = greatest(0, amount - p.amount_usd), paid_total = paid_total + p.amount_usd,
         last_paid_at = now(), updated_at = now()
   where client_id = p.client_id;
  return jsonb_build_object('ok', true, 'debt_paid', true, 'product', 'chat_debt');
end $$;
revoke all on function public._wa_debt_paid(bigint, text) from public, anon, authenticated;

-- provision_purchase: عمليات chat_debt بتروح لـ_wa_debt_paid (كل مسارات الدفع بتمر من هون)
do $$
declare d text;
begin
  select pg_get_functiondef('public.provision_purchase(bigint,text)'::regprocedure) into d;
  if position('_wa_debt_paid' in d) = 0 then
    d := regexp_replace(d,
      '(if p\.status = ''paid'' then\s*return jsonb_build_object\(''ok'', true, ''already'', true, ''subscription_id'', p\.subscription_id\);\s*end if;)',
      E'\\1\n  if p.product_code = ''chat_debt'' then return public._wa_debt_paid(p.id, p_txn); end if;');
    if position('_wa_debt_paid' in d) = 0 then raise exception 'provision_purchase patch failed'; end if;
    execute d;
  end if;
end $$;

-- 3) سياق الشراء من التطبيق: حالة الاشتراك + التاريخ + الاستحقاق
create or replace function public.wa_buy_ctx(p_token text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare s public.wa_sessions%rowtype; u public.wa_users%rowtype; ib public.wa_inboxes%rowtype; c public.clients%rowtype;
        sb public.subscriptions; d public.wa_debts%rowtype;
begin
  select * into s from public.wa_sessions where token_hash = encode(digest(coalesce(p_token,''),'sha256'),'hex') and expires_at > now();
  if not found then perform public._wa_err('auth'); end if;
  select * into u from public.wa_users where id = s.user_id;
  select * into ib from public.wa_inboxes where id = s.inbox_id;
  if not u.is_active or not ib.is_active then perform public._wa_err('auth'); end if;
  select * into c from public.clients where id = ib.client_id;
  sb := public._wa_sub(c.id);
  select * into d from public.wa_debts where client_id = c.id;
  return jsonb_build_object('inbox_id', ib.id, 'role', u.role, 'client_id', c.id, 'user_id', c.user_id,
    'licensed', public._wa_licensed(ib.id),
    'sub_id', sb.id, 'sub_status', sb.status, 'expires_at', sb.expires_at,
    'sub_active', coalesce(sb.status = 'active' and sb.expires_at > now(), false),
    'debt', coalesce(d.amount, 0), 'debt_number', coalesce(d.wa_number, ''),
    'plan', (select jsonb_build_object('id', id, 'price', price_usd, 'days', days, 'name', name_ar) from public.plans
              where product_code = 'chat' and is_active and price_usd > 0 limit 1));
end $$;
revoke all on function public.wa_buy_ctx(text) from public, anon, authenticated;
grant execute on function public.wa_buy_ctx(text) to service_role;

-- 4) داخل التطبيق: تاريخ انتهاء الاشتراك
create or replace function public.wa_me(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; cid uuid;
begin
  w := public._wa_who(p_token);
  select client_id into cid from public.wa_inboxes where id = (w->>'inbox_id')::uuid;
  return jsonb_build_object('me', w, 'inbox', public._wa_inbox_json((w->>'inbox_id')::uuid),
    'users', case when w->>'role' = 'main' then coalesce((select jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name, 'username', u.username, 'role', u.role, 'is_active', u.is_active) order by u.created_at)
                   from public.wa_users u where u.inbox_id = (w->>'inbox_id')::uuid), '[]'::jsonb) end,
    'unread', coalesce((select sum(unread) from public.wa_chats where inbox_id = (w->>'inbox_id')::uuid), 0),
    'expires_at', (public._wa_sub(cid)).expires_at);
end $$;

-- 5) صفحة الحساب: نفس الشي + التاريخ والاستحقاق
create or replace function public.wa_my_inbox(p_new_code boolean default false)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare cid uuid; ib public.wa_inboxes%rowtype; code text; cname text; has_main boolean; sb public.subscriptions; d public.wa_debts%rowtype;
begin
  select id, name into cid, cname from public.clients where user_id = auth.uid() limit 1;
  if cid is null then perform public._wa_err('auth'); end if;
  select * into ib from public.wa_inboxes where client_id = cid order by created_at limit 1;
  if not found then
    select i.* into ib from public.wa_inboxes i join public.motor_sites m on m.id = i.motor_site_id where m.client_id = cid limit 1;
    if found then update public.wa_inboxes set client_id = cid where id = ib.id;
    else
      insert into public.wa_inboxes (name, client_id, motor_site_id)
      values (coalesce(nullif(cname,''),'WhatsApp'), cid, (select id from public.motor_sites where client_id = cid limit 1))
      returning * into ib;
    end if;
  end if;
  has_main := exists (select 1 from public.wa_users where inbox_id = ib.id and role = 'main' and is_active);
  if not has_main or p_new_code then
    code := upper(substr(encode(gen_random_bytes(6),'hex'), 1, 8));
    update public.wa_inboxes set setup_hash = encode(digest(code,'sha256'),'hex'), setup_expires = now() + interval '30 days' where id = ib.id;
  end if;
  sb := public._wa_sub(cid);
  select * into d from public.wa_debts where client_id = cid;
  return jsonb_build_object('licensed', public._wa_licensed(ib.id), 'id', ib.id, 'name', ib.name, 'has_main', has_main, 'setup_code', code,
    'plan', (select jsonb_build_object('id', id, 'price', price_usd, 'name', name_ar) from public.plans where product_code = 'chat' and is_active limit 1),
    'sub_active', coalesce(sb.status = 'active' and sb.expires_at > now(), false), 'expires_at', sb.expires_at,
    'debt', coalesce(d.amount, 0), 'debt_number', coalesce(d.wa_number, ''),
    'users', (select count(*) from public.wa_users where inbox_id = ib.id),
    'chats', (select count(*) from public.wa_chats where inbox_id = ib.id));
end $$;
revoke all on function public.wa_my_inbox(boolean) from public, anon;
grant execute on function public.wa_my_inbox(boolean) to authenticated;

-- 6) لائحة /super: تاريخ الانتهاء + الاستحقاق
create or replace function public.admin_chat_list()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  return coalesce((select jsonb_agg(x order by (x->>'sub_at') desc nulls last, x->>'client') from (
    select jsonb_build_object(
      'client_id', c.id, 'client', c.name, 'business', c.business, 'phone', c.phone,
      'sub_id', s.id, 'status', s.status, 'sub_at', s.created_at, 'price', s.price_usd, 'notes', s.notes,
      'expires_at', s.expires_at, 'plan', s.plan,
      'active', (s.status = 'active' and s.expires_at > now()),
      'debt', coalesce(d.amount, 0), 'debt_number', coalesce(d.wa_number, ''), 'debt_paid', coalesce(d.paid_total, 0), 'debt_paid_at', d.last_paid_at,
      'inbox', i.name, 'inbox_at', i.created_at,
      'users', (select count(*) from public.wa_users u where u.inbox_id = i.id),
      'chats', (select count(*) from public.wa_chats ch where ch.inbox_id = i.id),
      'last_at', (select max(last_at) from public.wa_chats ch where ch.inbox_id = i.id)) as x
    from public.clients c
    left join lateral (select * from public.subscriptions s where s.client_id = c.id and s.product_code = 'chat' order by (s.status = 'active') desc, s.expires_at desc limit 1) s on true
    left join lateral (select * from public.wa_inboxes i where i.client_id = c.id order by i.created_at limit 1) i on true
    left join public.wa_debts d on d.client_id = c.id
    where s.id is not null or i.id is not null or d.client_id is not null) t), '[]'::jsonb);
end $$;
revoke all on function public.admin_chat_list() from public, anon;
grant execute on function public.admin_chat_list() to authenticated;
