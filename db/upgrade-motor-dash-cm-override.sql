-- لوحة المدير: «المقبوض هذا الشهر» بتتبع القيمة المعدّلة بالتقرير الشهري المفصّل (عين وزين، مفتاح cm لدورة قبل الي عم نجبي)
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_dashboard(text,text)'::regprocedure) into d;
  d := replace(d, E'    ''collected_month'', coalesce((select sum(amount) from public.motor_payments where site_id = sid and not voided\n                     and (created_at at time zone ''Asia/Beirut'')::date >= m0 and (not mine or staff_id = me)), 0),',
    E'    ''collected_month'', coalesce(case when not mine and coalesce(st.feat_ext,false) then (select value from public.motor_mrep_fix f where f.site_id = sid and f.period = to_char(date_trunc(''month'', today) - interval ''2 months'',''YYYY-MM'') and f.key = ''cm'') end, (select sum(amount) from public.motor_payments where site_id = sid and not voided and (created_at at time zone ''Asia/Beirut'')::date >= m0 and (not mine or staff_id = me)), 0),');
  execute d; end $$;
