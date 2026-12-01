-- رسائل قيمة الفاتورة: ما بتنبعت للفواتير تحت حد أدنى (عين وزين: 5$)
alter table public.motor_sites add column if not exists wa_inv_min numeric not null default 0;
update public.motor_sites set wa_inv_min = 5 where slug = 'ainwzien-motor';
do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_inv_wa_claim(integer)'::regprocedure) into d;
  if position('wa_inv_min' in d) = 0 then
    d := replace(d, 's.wa_inv_confirm, s.wc_bill_tpl from public.motor_sites s', 's.wa_inv_confirm, s.wc_bill_tpl, s.wa_inv_min from public.motor_sites s');
    d := replace(d, E'              and (i.price_fixed or i.wa_ok or not st.wa_inv_confirm)\n',
                    E'              and (i.price_fixed or i.wa_ok or not st.wa_inv_confirm)\n              and i.amount >= coalesce(st.wa_inv_min, 0)\n');
    if position('st.wa_inv_min' in d) = 0 then raise exception 'patch'; end if;
    execute d;
  end if;
end $$;

-- كمان: ما بتنبعت إذا رصيد الزبون الحالي تحت الحد الأدنى
do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_inv_wa_claim(integer)'::regprocedure) into d;
  if position('c.balance >= coalesce(st.wa_inv_min' in d) = 0 then
    d := replace(d, E'              and i.amount >= coalesce(st.wa_inv_min, 0)\n',
                    E'              and i.amount >= coalesce(st.wa_inv_min, 0) and c.balance >= coalesce(st.wa_inv_min, 0)\n');
    if position('c.balance >= coalesce(st.wa_inv_min' in d) = 0 then raise exception 'patch'; end if;
    execute d;
  end if;
end $$;
