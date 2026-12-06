-- رصيد الصندوق الان = رصيد أول المدة + المقبوض هذا الشهر (المقبوض = تعديل cm إن وُجد، وإلا دفعات الشهر الحالي)
-- motor_cash_statement: إرجاع collected_month. motor_dashboard: إضافة cash_box_now (للمدير الأساسي، عين وزين)
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_cash_statement(text,text,date,date)'::regprocedure) into d;
  d := replace(d, E'''opening'', public._motor_cash_bal(sid, (f::timestamp at time zone ''Asia/Beirut'')),',
    E'''collected_month'', coalesce((select value from public.motor_mrep_fix mf where mf.site_id = sid and mf.period = to_char(date_trunc(''month'', (now() at time zone ''Asia/Beirut'')::date) - interval ''2 months'',''YYYY-MM'') and mf.key = ''cm''),\n                         (select sum(amount) from public.motor_payments where site_id = sid and not voided and (created_at at time zone ''Asia/Beirut'')::date >= date_trunc(''month'', (now() at time zone ''Asia/Beirut'')::date)), 0),\n    ''opening'', public._motor_cash_bal(sid, (f::timestamp at time zone ''Asia/Beirut'')),');
  if position('''collected_month''' in d) = 0 then raise exception 'cash patch'; end if;
  execute d;
  select pg_get_functiondef('public.motor_dashboard(text,text)'::regprocedure) into d;
  d := replace(d, E'    ''collected_month'', coalesce(case when not mine and coalesce(st.feat_ext,false) then',
    E'    ''cash_box_now'', case when mine or not coalesce(st.feat_ext,false) then null else\n        coalesce((select value from public.motor_box_fix where site_id = sid and staff_id = ''00000000-0000-0000-0000-000000000000'' and key = ''opening''), public._motor_cash_bal(sid, (m0::timestamp at time zone ''Asia/Beirut'')))\n      + coalesce((select value from public.motor_mrep_fix f where f.site_id = sid and f.period = to_char(date_trunc(''month'', today) - interval ''2 months'',''YYYY-MM'') and f.key = ''cm''),\n          (select sum(amount) from public.motor_payments where site_id = sid and not voided and (created_at at time zone ''Asia/Beirut'')::date >= m0), 0) end,\n    ''collected_month'', coalesce(case when not mine and coalesce(st.feat_ext,false) then');
  if position('''cash_box_now''' in d) = 0 then raise exception 'dash patch'; end if;
  execute d;
end $$;
