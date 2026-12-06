-- الكشف الشهري العام (motor_month_report): إرجاع fix (تعديلات العرض) ليقدر المدير الأساسي يعدّل خانات الملخّص
-- (رصيد أول الشهر، قيمة الفاتورة، تسويات/رصيد سابق، المدفوع، Whish، الرصيد آخر الشهر، الاستهلاك) — عين وزين، بلا علامة صفراء
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_month_report(text,text,text)'::regprocedure) into d;
  d := replace(d, E'return jsonb_build_object(''period'', per, ''rows'',',
    E'return jsonb_build_object(''period'', per, ''fix'', coalesce((select jsonb_object_agg(key, value) from public.motor_mrep_fix where site_id = sid and period = per), ''{}''::jsonb), ''rows'',');
  if position('''fix''' in d) = 0 then raise exception 'patch'; end if;
  execute d; end $$;
