-- فاتورة الدورة بتبيّن بنود فواتير المبيعات يلي ما انْدفعت (من بعد فاتورة الدورة الماضية)
-- المبيعات بتضل فاتورة لحالها (رصيد الزبون ما بيتغيّر) — بس بتنعرض على فاتورة الدورة: مثلاً اشتراك+استهلاك 25$ + عداد 10$
alter table public.motor_invoices add column if not exists sales jsonb;

create or replace function public._motor_bill_sales(p_cust uuid, p_before timestamptz, p_bal numeric, p_self uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare since timestamptz; r record; cov numeric := coalesce(p_bal,0); un numeric; out jsonb := '[]'::jsonb;
begin
  select max(created_at) into since from public.motor_invoices
   where customer_id = p_cust and not voided and kind in ('meter','fixed') and created_at < p_before and id is distinct from p_self;
  -- الرصيد قبل الفاتورة بيغطّي الأحدث أول (الدفعات بتسكّر الأقدم)
  for r in select i.id, i.no, i.created_at, i.amount, i.items from public.motor_invoices i
            where i.customer_id = p_cust and not i.voided and i.kind = 'sale' and i.amount > 0
              and i.created_at < p_before and i.created_at > coalesce(since, '-infinity'::timestamptz)
            order by i.created_at desc loop
    un := least(r.amount, greatest(cov, 0)); cov := cov - r.amount;
    if un > 0.005 then
      out := out || jsonb_build_array(jsonb_build_object('no', r.no, 'at', r.created_at, 'amount', r.amount, 'unpaid', round(un,2),
               'items', case when jsonb_typeof(r.items) = 'array' then r.items else '[]'::jsonb end));
    end if;
  end loop;
  out := (select coalesce(jsonb_agg(x order by (x->>'at')), '[]'::jsonb) from jsonb_array_elements(out) x);
  return case when jsonb_array_length(out) = 0 then null else out end;
end $$;
revoke all on function public._motor_bill_sales(uuid,timestamptz,numeric,uuid) from public, anon, authenticated;

create or replace function public._motor_inv_sales_trg()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.kind in ('meter','fixed') and new.sales is null and not coalesce(new.imported,false) then
    new.sales := public._motor_bill_sales(new.customer_id, coalesce(new.created_at, now()), new.balance_before, new.id);
  end if;
  return new;
end $$;
drop trigger if exists motor_inv_sales on public.motor_invoices;
create trigger motor_inv_sales before insert on public.motor_invoices
  for each row execute function public._motor_inv_sales_trg();

-- فواتير الدورة الحالية (غير المستوردة) — تعبئة لمرة وحدة
update public.motor_invoices i set sales = public._motor_bill_sales(i.customer_id, i.created_at, i.balance_before, i.id)
 where i.kind in ('meter','fixed') and not i.voided and not coalesce(i.imported,false) and i.sales is null
   and i.created_at > now() - interval '45 days';

-- كشف الحساب بيرجّع المبيعات مع الفاتورة (للطباعة من الكشف)
do $$
declare d text;
begin
  select pg_get_functiondef(p.oid) into d from pg_proc p where p.proname = 'motor_statement' and p.pronamespace = 'public'::regnamespace limit 1;
  if position('''sales'',i.sales' in d) = 0 then
    d := replace(d, '''items'',i.items,', '''items'',i.items,''sales'',i.sales,');
    if position('''sales'',i.sales' in d) = 0 then raise exception 'statement patch'; end if;
    execute d;
  end if;
end $$;
