-- التقرير الشهري المفصّل: فواتير الدورة، المقبوض منها، غير المقبوض + كشف، تقصير تحصيل الدورة الماضية،
-- كل المتأخرات (رصيد للمولد)، مبيعات الشهر، إعادة وصل الخط. المدير الأساسي بيقدر يغيّر الأرقام شكلياً (عرض بس).
create table if not exists public.motor_mrep_fix (
  site_id uuid not null references public.motor_sites(id) on delete cascade,
  period text not null, key text not null, value numeric not null,
  by_name text not null default '', at timestamptz not null default now(),
  primary key (site_id, period, key));
alter table public.motor_mrep_fix enable row level security;
revoke all on public.motor_mrep_fix from anon, authenticated;

-- غير المقبوض من كل فاتورة (FIFO: الدفعات بتسكّر الأقدم أول، فالرصيد الباقي بيغطّي الأحدث)
create or replace function public._motor_inv_unpaid(p_site uuid)
returns table (invoice_id uuid, customer_id uuid, period text, kind text, amount numeric, unpaid numeric)
language sql stable security definer set search_path = public as $$
  select i.id, i.customer_id, i.period, i.kind, i.amount,
         least(i.amount, greatest(0, c.balance - coalesce(sum(i.amount) over (partition by i.customer_id order by i.created_at desc, i.no desc
                                                         rows between unbounded preceding and 1 preceding), 0)))
    from public.motor_invoices i join public.motor_customers c on c.id = i.customer_id
   where i.site_id = p_site and not i.voided and i.amount > 0 and c.deleted_at is null
$$;
revoke all on function public._motor_inv_unpaid(uuid) from public, anon, authenticated;

create or replace function public.motor_month_detail(p_slug text, p_token text, p_period text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; per text := left(coalesce(p_period,''),7); prv text; m0 date; m1 date; out jsonb;
begin
  w := public._motor_admin(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if per !~ '^\d{4}-\d{2}$' then perform public._motor_err('bad_data'); end if;
  m0 := to_date(per || '-01', 'YYYY-MM-DD'); m1 := (m0 + interval '1 month')::date;
  prv := to_char(m0 - interval '1 month', 'YYYY-MM');
  drop table if exists _u;
  create temp table _u on commit drop as select * from public._motor_inv_unpaid(sid);
  select jsonb_build_object(
    'period', per, 'prev', prv,
    'bills',        (select jsonb_build_object('count', count(*), 'amount', coalesce(sum(amount),0), 'unpaid', coalesce(sum(unpaid),0),
                       'unpaid_count', count(*) filter (where unpaid > 0.005)) from _u where period = per and kind in ('meter','fixed')),
    'prev_bills',   (select jsonb_build_object('count', count(*), 'amount', coalesce(sum(amount),0), 'unpaid', coalesce(sum(unpaid),0),
                       'unpaid_count', count(*) filter (where unpaid > 0.005)) from _u where period = prv and kind in ('meter','fixed')),
    'unpaid_list',  coalesce((select jsonb_agg(x order by x.code) from (
                       select c.id, c.code, c.name, c.building, c.box, c.mobile_cc, c.mobile, c.bad_debt, sum(u.amount) amount, sum(u.unpaid) unpaid, c.balance
                         from _u u join public.motor_customers c on c.id = u.customer_id
                        where u.period = per and u.kind in ('meter','fixed') and u.unpaid > 0.005
                        group by c.id) x), '[]'::jsonb),
    'debt',         (select jsonb_build_object('count', count(*) filter (where balance > 0.005 and not bad_debt), 'amount', coalesce(sum(balance) filter (where balance > 0.005 and not bad_debt),0),
                       'bad_count', count(*) filter (where balance > 0.005 and bad_debt), 'bad_amount', coalesce(sum(balance) filter (where balance > 0.005 and bad_debt),0),
                       'credit_count', count(*) filter (where balance < -0.005), 'credit_amount', coalesce(-sum(balance) filter (where balance < -0.005),0))
                       from public.motor_customers where site_id = sid and deleted_at is null),
    'debt_old',     (select coalesce(sum(unpaid),0) from _u where kind in ('meter','fixed') and period < per),
    'aging',        coalesce((select jsonb_agg(x order by x.period desc) from (
                       select period, count(*) cnt, sum(amount) amount, sum(unpaid) unpaid, count(*) filter (where unpaid > 0.005) ucnt
                         from _u where kind in ('meter','fixed') and period <= per group by period) x where x.unpaid > 0.005 or x.period >= prv), '[]'::jsonb),
    'other_unpaid', (select jsonb_build_object('sale', coalesce(sum(unpaid) filter (where kind = 'sale'),0), 'old', coalesce(sum(unpaid) filter (where kind not in ('meter','fixed','sale')),0)) from _u),
    'sales',        (select jsonb_build_object('count', count(*), 'amount', coalesce(sum(amount),0),
                       'reconnect', coalesce(sum((select sum(coalesce((it->>'total')::numeric, (it->>'price')::numeric * coalesce((it->>'qty')::numeric,1)))
                                                     from jsonb_array_elements(case when jsonb_typeof(i.items)='array' then i.items else '[]'::jsonb end) it
                                                    where it->>'name' = 'إعادة وصل خط')),0),
                       'reconnect_count', count(*) filter (where exists (select 1 from jsonb_array_elements(case when jsonb_typeof(i.items)='array' then i.items else '[]'::jsonb end) it where it->>'name' = 'إعادة وصل خط')))
                       from public.motor_invoices i where i.site_id = sid and not i.voided and i.kind = 'sale' and i.period = per),
    'collected_month', (select jsonb_build_object('count', count(*), 'amount', coalesce(sum(amount),0)) from public.motor_payments
                         where site_id = sid and not voided and created_at >= (m0::timestamp at time zone 'Asia/Beirut') and created_at < (m1::timestamp at time zone 'Asia/Beirut')),
    'fix', coalesce((select jsonb_object_agg(key, value) from public.motor_mrep_fix where site_id = sid and period = per), '{}'::jsonb)
  ) into out;
  return out;
end $$;
revoke all on function public.motor_month_detail(text,text,text) from public, anon;
grant execute on function public.motor_month_detail(text,text,text) to anon, authenticated;

create or replace function public.motor_mrep_fix_set(p_slug text, p_token text, p_period text, p_key text, p_value numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid;
begin
  w := public._motor_main(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if left(coalesce(p_period,''),7) !~ '^\d{4}-\d{2}$' or coalesce(p_key,'') !~ '^[a-z_]{2,30}$' then perform public._motor_err('bad_data'); end if;
  if p_value is null then delete from public.motor_mrep_fix where site_id = sid and period = left(p_period,7) and key = p_key;
  else
    if abs(p_value) > 100000000 then perform public._motor_err('bad_amount'); end if;
    insert into public.motor_mrep_fix (site_id, period, key, value, by_name) values (sid, left(p_period,7), p_key, round(p_value,2), w->>'name')
    on conflict (site_id, period, key) do update set value = excluded.value, by_name = excluded.by_name, at = now();
  end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.motor_mrep_fix_set(text,text,text,text,numeric) from public, anon;
grant execute on function public.motor_mrep_fix_set(text,text,text,text,numeric) to anon, authenticated;

-- كشف كل مربع بالتقرير المفصّل (للطباعة / PDF)
create or replace function public.motor_month_detail_list(p_slug text, p_token text, p_period text, p_kind text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; per text := left(coalesce(p_period,''),7); prv text; m0 date; m1 date; out jsonb; k text := coalesce(p_kind,'');
begin
  w := public._motor_admin(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if per !~ '^\d{4}-\d{2}$' then perform public._motor_err('bad_data'); end if;
  m0 := to_date(per || '-01', 'YYYY-MM-DD'); m1 := (m0 + interval '1 month')::date;
  prv := to_char(m0 - interval '1 month', 'YYYY-MM');
  if k in ('bills','coll','unp','prev') then
    drop table if exists _u;
    create temp table _u on commit drop as select * from public._motor_inv_unpaid(sid);
    select coalesce(jsonb_agg(x order by x.code, x.no), '[]'::jsonb) into out from (
      select c.id, c.code, c.name, c.building, c.box, c.mobile_cc, c.mobile, i.no, (i.created_at at time zone 'Asia/Beirut')::date date,
             i.amount, i.amount - u.unpaid paid, u.unpaid "left", c.balance
        from _u u join public.motor_invoices i on i.id = u.invoice_id join public.motor_customers c on c.id = u.customer_id
       where u.kind in ('meter','fixed') and u.period = case when k = 'prev' then prv else per end
         and (k = 'bills' or (k = 'coll' and u.amount - u.unpaid > 0.005) or (k in ('unp','prev') and u.unpaid > 0.005))) x;
  elsif k = 'debt' then
    select coalesce(jsonb_agg(x order by x.amount desc), '[]'::jsonb) into out from (
      select c.id, c.code, c.name, c.building, c.box, c.mobile_cc, c.mobile, c.balance amount, (public._motor_due_info(c.id)->>'count')::int due
        from public.motor_customers c where c.site_id = sid and c.deleted_at is null and c.balance > 0.005 and not c.bad_debt) x;
  elsif k = 'cm' then
    select coalesce(jsonb_agg(x order by x.at), '[]'::jsonb) into out from (
      select c.id, c.code, c.name, c.building, c.box, c.mobile_cc, c.mobile, p.no, p.created_at at, (p.created_at at time zone 'Asia/Beirut')::date date,
             p.amount, p.method note, p.staff_name staff
        from public.motor_payments p join public.motor_customers c on c.id = p.customer_id
       where p.site_id = sid and not p.voided and p.created_at >= (m0::timestamp at time zone 'Asia/Beirut') and p.created_at < (m1::timestamp at time zone 'Asia/Beirut')) x;
  elsif k in ('sales','rec') then
    select coalesce(jsonb_agg(x order by x.at), '[]'::jsonb) into out from (
      select c.id, c.code, c.name, c.building, c.box, c.mobile_cc, c.mobile, i.no, i.created_at at, (i.created_at at time zone 'Asia/Beirut')::date date, i.staff_name staff,
             case when k = 'rec' then q.rec else i.amount - q.rec end amount, q.names note
        from public.motor_invoices i left join public.motor_customers c on c.id = i.customer_id,
        lateral (select coalesce(sum(coalesce((it->>'total')::numeric, (it->>'price')::numeric * coalesce((it->>'qty')::numeric,1))) filter (where it->>'name' = 'إعادة وصل خط'),0) rec,
                        string_agg(case when it->>'name' = 'إعادة وصل خط' and k <> 'rec' then null else (it->>'name') || coalesce(' ×' || nullif(it->>'qty','1'), '') end, '، ') names
                   from jsonb_array_elements(case when jsonb_typeof(i.items)='array' then i.items else '[]'::jsonb end) it) q
       where i.site_id = sid and not i.voided and i.kind = 'sale' and i.period = per
         and ((k = 'rec' and q.rec > 0) or (k = 'sales' and i.amount - q.rec > 0.005))) x;
  else perform public._motor_err('bad_data');
  end if;
  return out;
end $$;
revoke all on function public.motor_month_detail_list(text,text,text,text) from public, anon;
grant execute on function public.motor_month_detail_list(text,text,text,text) to anon, authenticated;
