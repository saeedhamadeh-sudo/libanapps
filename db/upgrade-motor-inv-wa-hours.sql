-- رسائل قيمة الفاتورة التلقائية بس بين 09:30 و20:00 بتوقيت بيروت (ما في إرسال بالليل)
alter table public.motor_sites add column if not exists wa_inv_from time not null default '09:30';
alter table public.motor_sites add column if not exists wa_inv_to time not null default '20:00';
do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_inv_wa_claim(integer)'::regprocedure) into d;
  if position('wa_inv_from' in d) = 0 then
    d := replace(d, E'where s.wc_on and s.wc_inv_auto and coalesce(s.wc_api_key,'''') <> ''''',
      E'where s.wc_on and s.wc_inv_auto and coalesce(s.wc_api_key,'''') <> ''''\n               and (now() at time zone ''Asia/Beirut'')::time between s.wa_inv_from and s.wa_inv_to');
    if position('wa_inv_from' in d) = 0 then raise exception 'patch'; end if;
    execute d;
  end if;
end $$;
