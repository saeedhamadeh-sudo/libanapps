-- ============================================================
--  بوابة Suyool لشراء الاشتراكات وتجديدها على libanapps.com
--  (إلى جانب Whish — الزبون يختار طريقة الدفع)
--  الملف آمن للتشغيل أكثر من مرة، ولا يحذف أي بيانات
-- ============================================================

-- ---------- 1) إعدادات المنصة ----------
alter table public.platform_settings add column if not exists suyool_enabled     boolean not null default false;
alter table public.platform_settings add column if not exists suyool_merchant_id text not null default '';
alter table public.platform_settings add column if not exists suyool_certificate text not null default '';
alter table public.platform_settings add column if not exists suyool_live        boolean not null default false;
alter table public.platform_settings add column if not exists suyool_url_desktop text not null default '';
alter table public.platform_settings add column if not exists suyool_url_mobile  text not null default '';
alter table public.platform_settings add column if not exists suyool_url_status  text not null default '';

-- ---------- 2) المشتريات: طريقة الدفع وبيانات عملية Suyool ----------
alter table public.purchases add column if not exists pay_method     text not null default 'whish';
alter table public.purchases add column if not exists suyool_tran_id text;
alter table public.purchases add column if not exists suyool_ts      bigint;
alter table public.purchases add column if not exists suyool_ref     text;
create index if not exists purchases_suyool_tran_idx on public.purchases (suyool_tran_id);

-- ---------- 3) حفظ إعدادات Suyool (للمشرف فقط، الشهادة لا تُرجَع أبداً) ----------
create or replace function public.set_platform_suyool(
  p_enabled boolean, p_merchant text, p_cert text, p_live boolean,
  p_url_desktop text, p_url_mobile text, p_url_status text
) returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  update public.platform_settings set
    suyool_enabled     = coalesce(p_enabled, false),
    suyool_merchant_id = case when coalesce(p_merchant,'') = '' then suyool_merchant_id else trim(p_merchant) end,
    suyool_certificate = case when coalesce(p_cert,'') = '' then suyool_certificate else trim(p_cert) end,
    suyool_live        = coalesce(p_live, false),
    suyool_url_desktop = trim(coalesce(p_url_desktop,'')),
    suyool_url_mobile  = trim(coalesce(p_url_mobile,'')),
    suyool_url_status  = trim(coalesce(p_url_status,'')),
    updated_at         = now()
  where id = 1;
end $$;

create or replace function public.platform_suyool_status()
returns jsonb language plpgsql security definer set search_path = public as $$
declare s public.platform_settings%rowtype;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  select * into s from public.platform_settings where id = 1;
  return jsonb_build_object(
    'enabled',     s.suyool_enabled,
    'merchant_id', s.suyool_merchant_id,
    'has_cert',    s.suyool_certificate <> '',
    'live',        s.suyool_live,
    'url_desktop', s.suyool_url_desktop,
    'url_mobile',  s.suyool_url_mobile,
    'url_status',  s.suyool_url_status
  );
end $$;

revoke all on function public.set_platform_suyool(boolean,text,text,boolean,text,text,text) from public, anon;
revoke all on function public.platform_suyool_status() from public, anon;
grant execute on function public.set_platform_suyool(boolean,text,text,boolean,text,text,text) to authenticated;
grant execute on function public.platform_suyool_status() to authenticated;

-- تحقّق: لازم يطلع 7 أعمدة
select column_name from information_schema.columns
where table_schema='public' and table_name='platform_settings' and column_name like 'suyool%';
