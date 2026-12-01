-- قالب رسالة قيمة الفاتورة قابل للتغيير لكل موقع (bill_notice القديم، أو bill_notice_v2 مع «الرصيد السابق»)
alter table public.motor_sites add column if not exists wc_bill_tpl text not null default 'bill_notice';
do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_inv_wa_claim(integer)'::regprocedure) into d;
  if position('wc_bill_tpl' in d) = 0 then
    d := replace(d, 's.wa_inv_confirm from public.motor_sites s', 's.wa_inv_confirm, s.wc_bill_tpl from public.motor_sites s');
    d := replace(d, '''balance'', r.cbal,', '''balance'', r.cbal, ''tpl'', st.wc_bill_tpl,');
    if position('st.wc_bill_tpl' in d) = 0 then raise exception 'patch'; end if;
    execute d;
  end if;
end $$;
-- بعد موافقة ميتا: update motor_sites set wc_bill_tpl = 'bill_notice_v2' where slug = 'ainwzien-motor';

-- v3: سعر الكيلو واط تحت قراءة العداد
do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_inv_wa_claim(integer)'::regprocedure) into d;
  if position('''kwh_price''' in d) = 0 then
    d := replace(d, '''tpl'', st.wc_bill_tpl,', '''tpl'', st.wc_bill_tpl, ''kwh_price'', r.kwh_price,');
    if position('''kwh_price''' in d) = 0 then raise exception 'patch'; end if;
    execute d;
  end if;
end $$;
