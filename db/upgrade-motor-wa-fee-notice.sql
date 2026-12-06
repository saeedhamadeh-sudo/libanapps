-- تنبيه فروقات اشتراك الواتساب الرسمي: popup يظهر للمدير/المدير الأساسي عند تسجيل الدخول،
-- مُتحكَّم به من لوحة /super (تشغيل عند الاستحقاق، إيقاف عند الدفع). flag على المولّد.
alter table public.motor_sites add column if not exists wa_fee_notice boolean not null default false;

create or replace function public.super_motor_wa_fee(p_slug text, p_on boolean default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v boolean;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;   -- مشرف المنصّة فقط
  update public.motor_sites
     set wa_fee_notice = coalesce(p_on, not wa_fee_notice)               -- null = تبديل
   where slug = lower(coalesce(p_slug,''))
   returning wa_fee_notice into v;
  if v is null then raise exception 'site_not_found'; end if;
  return jsonb_build_object('ok', true, 'on', v);
end $$;
revoke all on function public.super_motor_wa_fee(text,boolean) from public, anon;
grant execute on function public.super_motor_wa_fee(text,boolean) to anon, authenticated;
