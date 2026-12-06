-- التقرير الشهري المفصّل: إضافة رصيد Whish الحقيقي للبيانات (خانة Whish قابلة للتعديل بالواجهة)
-- خانة «تسويات / رصيد سابق» تعديل حر (mrep_fix key=adj)؛ ولوحة المدير «المقبوض هذا الشهر» قابلة للتعديل (key=cm)
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_month_detail(text,text,text)'::regprocedure) into d;
  d := replace(d, E'    ''fix'', coalesce((select jsonb_object_agg(key, value) from public.motor_mrep_fix where site_id = sid and period = per), ''{}''::jsonb)',
    E'    ''whish'', coalesce((select sum(amount) from public.motor_payments where site_id = sid and method = ''whish'' and not voided), 0)\n               + coalesce((select sum(case when kind = ''withdraw'' then -abs(amount) else amount end) from public.motor_moves where site_id = sid and account = ''whish''), 0),\n    ''fix'', coalesce((select jsonb_object_agg(key, value) from public.motor_mrep_fix where site_id = sid and period = per), ''{}''::jsonb)');
  if position('''whish'', coalesce' in d) = 0 then raise exception 'patch'; end if;
  execute d; end $$;
