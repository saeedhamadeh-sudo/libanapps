-- صلاحية ضبط العداد السابق (قبل أول قراءة) وتبديل العداد: صارت لأي مدير (فاديا)، مش المدير الأساسي بس
-- تبديل العداد (motor_meter_replace) والاستيراد (motor_import) أصلاً _motor_admin — بس الواجهة كانت مخفيّة؛ انفتحت للمدراء
do $$ declare d text; begin
  select pg_get_functiondef('public.motor_set_prev(text,text,uuid,numeric)'::regprocedure) into d;
  d := replace(d, 'public._motor_main(p_slug, p_token)', 'public._motor_admin(p_slug, p_token)'); execute d;
  select pg_get_functiondef('public.motor_set_prev_bulk(text,text,jsonb)'::regprocedure) into d;
  d := replace(d, 'public._motor_main(p_slug, p_token)', 'public._motor_admin(p_slug, p_token)'); execute d;
  select pg_get_functiondef('public.motor_customer_save(text,text,jsonb)'::regprocedure) into d;
  d := replace(d, 'when coalesce((w->>''is_main'')::boolean, false) or c.initial_reading is null',
                  'when coalesce((w->>''is_admin'')::boolean, false) or c.initial_reading is null'); execute d;
end $$;
