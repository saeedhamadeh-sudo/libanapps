-- ============================================================
--  Suyool: بوابة البطاقات (Visa / Mastercard) إلى جانب QR
--  يُشغَّل بعد upgrade-suyool.sql — آمن للتكرار، لا يحذف بيانات
-- ============================================================
alter table public.platform_settings add column if not exists suyool_mode text not null default 'card';

create or replace function public.set_platform_suyool(
  p_enabled boolean, p_merchant text, p_cert text, p_live boolean,
  p_url_desktop text, p_url_mobile text, p_url_status text, p_mode text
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
    suyool_mode        = case when p_mode = 'qr' then 'qr' else 'card' end,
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
    'mode',        s.suyool_mode,
    'url_desktop', s.suyool_url_desktop,
    'url_mobile',  s.suyool_url_mobile,
    'url_status',  s.suyool_url_status
  );
end $$;

revoke all on function public.set_platform_suyool(boolean,text,text,boolean,text,text,text,text) from public, anon;
grant execute on function public.set_platform_suyool(boolean,text,text,boolean,text,text,text,text) to authenticated;

select suyool_mode from public.platform_settings where id = 1;
