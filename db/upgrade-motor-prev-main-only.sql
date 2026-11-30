-- ضبط العداد السابق (عدادات غلط من البرنامج القديم): المدير الأساسي بس
do $$
declare d text;
begin
  -- زر «العداد السابق» بلائحة الزبائن + الاستيراد من PDF البرنامج القديم
  select pg_get_functiondef('public.motor_set_prev(text,text,uuid,numeric)'::regprocedure) into d;
  execute replace(d, 'public._motor_admin(p_slug, p_token)', 'public._motor_main(p_slug, p_token)');
  select pg_get_functiondef('public.motor_set_prev_bulk(text,text,jsonb)'::regprocedure) into d;
  execute replace(d, 'public._motor_admin(p_slug, p_token)', 'public._motor_main(p_slug, p_token)');

  -- تعديل العداد: «العداد السابق» للأساسي بس (الحالي بيضل للمدير)
  select pg_get_functiondef('public.motor_reading_edit(text,text,uuid,numeric,text,numeric)'::regprocedure) into d;
  if position('prev_main_only' in d) = 0 then
    d := replace(d, E'  sid := (w->>''site_id'')::uuid;\n',
      E'  sid := (w->>''site_id'')::uuid;\n  if p_prev is not null and not coalesce((w->>''is_main'')::boolean, false)   -- prev_main_only\n     and p_prev is distinct from (select prev_value from public.motor_readings where id = p_reading) then perform public._motor_err(''main_only''); end if;\n');
    if position('prev_main_only' in d) = 0 then raise exception 'edit patch'; end if;
    execute d;
  end if;

  -- بطاقة الزبون: «العداد السابق (قبل أول قراءة)» بيتعدّل من الأساسي بس (المدير بيحطّو بس لزبون جديد)
  select pg_get_functiondef('public.motor_customer_save(text,text,jsonb)'::regprocedure) into d;
  if position('ir_main_only' in d) = 0 then
    d := replace(d, E'  c.initial_reading := coalesce(nullif(d->>''initial_reading'','''')::numeric, c.initial_reading, 0);',
      E'  c.initial_reading := case when coalesce((w->>''is_main'')::boolean, false) or c.initial_reading is null   -- ir_main_only\n                             then coalesce(nullif(d->>''initial_reading'','''')::numeric, c.initial_reading, 0) else c.initial_reading end;');
    if position('ir_main_only' in d) = 0 then raise exception 'save patch'; end if;
    execute d;
  end if;
end $$;
