-- «إصدار جميع الفواتير» (المدير الأساسي): بيصدر فواتير العدادات المعلّقة لشهر محدّد سعرو فوراً، بلا ما ينطر 1 الشهر.
-- إذا ما انكبس، بتصدر لحالها بـ1 الشهر (_motor_issue_due). الإرسال التلقائي بيبلش 1 الشهر الساعة 7:00 الصبح.
create or replace function public.motor_issue_now(p_slug text, p_token text, p_period text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; x record; n integer := 0;
begin
  w := public._motor_main(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if coalesce(p_period,'') !~ '^\d{4}-(0[1-9]|1[0-2])$' then perform public._motor_err('bad_period'); end if;
  if public._motor_month_price(sid, p_period) is null then perform public._motor_err('price_required'); end if;
  for x in select r.id from public.motor_readings r
            where r.site_id = sid and r.inv_pending and left(r.period, 7) = p_period
            order by r.created_at loop
    perform public._motor_issue_reading(x.id, null);
    n := n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'issued', n, 'send_from', public._motor_bill_from(p_period));
end $$;
revoke all on function public.motor_issue_now(text,text,text) from public;
grant execute on function public.motor_issue_now(text,text,text) to anon, authenticated;

update public.motor_sites set wa_inv_from = '07:00' where wa_inv_from = '09:30';
alter table public.motor_sites alter column wa_inv_from set default '07:00';

-- تعديل العداد بيرجّع الفاتورة لدور الإرسال التلقائي (إذا كانت موقوفة لأنها غلط)
do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_reading_edit(text,text,uuid,numeric,text,numeric)'::regprocedure) into d;
  if position('wa_auto_tries' in d) = 0 then
    d := replace(d, 'balance_after = balance_after + delta,', 'balance_after = balance_after + delta, wa_auto_tries = case when wa_sent_at is null then 0 else wa_auto_tries end,');
    if position('wa_auto_tries' in d) = 0 then raise exception 'patch'; end if;
    execute d;
  end if;
end $$;
