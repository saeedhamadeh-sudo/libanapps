-- LibanApps — تعديل مدة التجربة المجانية لأي برنامج من لوحة /super (تبويب «الأسعار والباقات»)
-- إضافة فقط: دالة جديدة، لا تغيّر أي بيانات موجودة. آمن للتشغيل أكثر من مرة.
create or replace function public.admin_set_trial(p_code text, p_days integer)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  update public.products set trial_days = greatest(0, least(60, coalesce(p_days, 0))) where code = p_code;
  if not found then raise exception 'unknown product: %', p_code; end if;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.admin_set_trial(text, integer) from public, anon;
grant execute on function public.admin_set_trial(text, integer) to authenticated;
