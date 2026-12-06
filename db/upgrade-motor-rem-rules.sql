-- قواعد التذكير (النهائية):
-- 1) إعادة التعيين شهرياً (كل 1 الشهر) تلقائياً.
-- 2) ما نذكّر الي دفع بعد أول هذا الشهر (بعد صدور آخر فاتورة) حتى لو بقي عليه.
--    الي دفع بالدورة الماضية وعليه دين: مبلا بنذكّرو.
-- 3) التذكير فقط للرصيد أكبر من 5$ (5 وما دون: لا).
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_rem_wa_claim(integer)'::regprocedure) into d;
  d := replace(d, 'c.balance > 0',
    E'c.balance > 0 and not exists (select 1 from public.motor_payments p where p.customer_id = c.id and not p.voided and p.created_at >= date_trunc(''month'', today)::timestamp at time zone ''Asia/Beirut'')');
  d := replace(d, 'c.balance >= coalesce(st.wa_rem_min, 0)', 'c.balance > coalesce(st.wa_rem_min, 0)');
  if position('motor_payments p where p.customer_id = c.id' in d) = 0 or position('c.balance > coalesce(st.wa_rem_min, 0)' in d) = 0 then raise exception 'patch'; end if;
  execute d; end $$;
