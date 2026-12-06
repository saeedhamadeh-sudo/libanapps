-- قواعد التذكير:
-- 1) إعادة التعيين شهرياً (كل 1 الشهر): الأهلية تعتمد reminded_at ضمن الشهر الحالي + rem_auto_per؛ بتنصفر تلقائياً أول الشهر.
-- 2) ما نذكّر الي دفع دفعة بالدورة الماضية (من أول الشهر الماضي ولتاريخه).
-- 3) ما نذكّر الي رصيدو أقل من 5$ (wa_rem_min=5).
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_rem_wa_claim(integer)'::regprocedure) into d;
  d := replace(d, 'c.balance > 0',
    E'c.balance > 0 and not exists (select 1 from public.motor_payments p where p.customer_id = c.id and not p.voided and p.created_at >= (date_trunc(''month'', today) - interval ''1 month'')::timestamp at time zone ''Asia/Beirut'')');
  if position('motor_payments p where p.customer_id = c.id' in d) = 0 then raise exception 'patch'; end if;
  execute d; end $$;
