-- الصندوق الأساسي (motor_cash_statement): إرجاع fix ليعدّل المدير الأساسي خانات الملخّص
-- (رصيد أول المدة، دائن، مدين، رصيد الصندوق الآن) — عين وزين، بلا علامة صفراء. يخزّن بـ motor_box_fix تحت staff_id صفري.
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_cash_statement(text,text,date,date)'::regprocedure) into d;
  d := replace(d, E'''opening'', public._motor_cash_bal(sid, (f::timestamp at time zone ''Asia/Beirut'')),',
    E'''fix'', coalesce((select jsonb_object_agg(key, value) from public.motor_box_fix where site_id = sid and staff_id = ''00000000-0000-0000-0000-000000000000''), ''{}''::jsonb),\n    ''opening'', public._motor_cash_bal(sid, (f::timestamp at time zone ''Asia/Beirut'')),');
  if position('''fix''' in d) = 0 then raise exception 'patch'; end if;
  execute d; end $$;
