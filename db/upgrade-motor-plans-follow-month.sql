-- أنواع الاشتراك بتمشي على سعر الشهر: شلنا سعر الكيلو الخاص من اشتراكات عين وزين،
-- والسعر العام بيتحدّث لحالو مع آخر شهر بينحط سعرو
update public.motor_plans set kwh_price = null
 where site_id = (select id from public.motor_sites where slug = 'ainwzien-motor') and kwh_price is not null;

do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_month_price_set(text,text,text,numeric)'::regprocedure) into d;
  if position('follow_month' in d) = 0 then
    d := replace(d, E'  for i in select * from public.motor_invoices\n',
      E'  -- follow_month: السعر العام بيمشي مع آخر شهر محدّد سعرو\n  if p_period >= coalesce((select max(period) from public.motor_month_prices where site_id = sid), p_period) then\n    update public.motor_sites set kwh_price = p_price where id = sid;\n  end if;\n  for i in select * from public.motor_invoices\n');
    if position('follow_month' in d) = 0 then raise exception 'patch'; end if;
    execute d;
  end if;
end $$;
