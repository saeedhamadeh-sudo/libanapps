-- كشف الصندوق: خانة Whish تعرض رصيد Whish الحقيقي (كل القبض ناقص السحب/التسويات) للمدراء
-- بدل «مقبوض Whish (للعلم)» ليطابق رصيد Whish الظاهر بصفحة Whish وبلوحة المدير
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_collector_statement(text,text,uuid,date,date)'::regprocedure) into d;
  d := replace(d,
    E'    ''whish_total'', coalesce((select sum(amount) from public.motor_payments where staff_id = sf.id and method = ''whish''\n                   and not voided and (created_at at time zone ''Asia/Beirut'')::date between f and t), 0),',
    E'    ''whish_total'', coalesce((select sum(amount) from public.motor_payments where staff_id = sf.id and method = ''whish''\n                   and not voided and (created_at at time zone ''Asia/Beirut'')::date between f and t), 0),\n    ''whish_balance'', case when coalesce((w->>''is_admin'')::boolean,false) then\n        coalesce((select sum(amount) from public.motor_payments where site_id = sid and method = ''whish'' and not voided), 0)\n      + coalesce((select sum(case when kind = ''withdraw'' then -abs(amount) else amount end) from public.motor_moves where site_id = sid and account = ''whish''), 0)\n      else null end,');
  if position('''whish_balance''' in d) = 0 then raise exception 'patch'; end if;
  execute d; end $$;
