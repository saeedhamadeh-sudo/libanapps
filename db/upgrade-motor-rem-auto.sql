-- تذكير الدفع التلقائي: من يوم wa_rem_day (عين وزين: 10) الساعة 7:00، 225 باليوم لحد ما يخلصوا (لحد 5 أيام)
-- بس للي رصيدن ≥ wa_rem_min (5$)، ومرة وحدة بالشهر لكل زبون.
alter table public.motor_sites add column if not exists wa_rem_auto boolean not null default false;
alter table public.motor_sites add column if not exists wa_rem_day int not null default 10;
alter table public.motor_sites add column if not exists wa_rem_min numeric not null default 5;
alter table public.motor_sites add column if not exists wc_rem_tpl text not null default 'payment_reminder';
alter table public.motor_customers add column if not exists rem_auto_per text not null default '';
alter table public.motor_customers add column if not exists rem_auto_tries int not null default 0;
update public.motor_sites set wa_rem_auto = true, wa_rem_day = 10, wa_rem_min = 5 where slug = 'ainwzien-motor';

create or replace function public.motor_rem_wa_claim(p_limit integer default 40)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st record; r record; q jsonb; num text; out jsonb := '[]'::jsonb; n integer := 0;
        today date := public._motor_today(); per text := to_char(public._motor_today(), 'YYYY-MM'); di jsonb;
begin
  if coalesce(p_limit,0) <= 0 then return out; end if;
  for st in select s.id, s.name, s.currency, s.wc_api_key, s.wa_limit, s.wa_reserve, s.wa_rem_min, s.wc_rem_tpl from public.motor_sites s
             where s.wc_on and s.wa_rem_auto and coalesce(s.wc_api_key,'') <> ''
               and s.wc_rem_tpl <> 'payment_reminder'          -- القالب القديم فيه أسماء أشهر: ما في تلقائي إلا عالقالب الجديد
               and extract(day from today) between s.wa_rem_day and s.wa_rem_day + 4
               and (now() at time zone 'Asia/Beirut')::time between s.wa_inv_from and s.wa_inv_to loop
    for r in select c.* from public.motor_customers c
              where c.site_id = st.id and c.deleted_at is null and coalesce(c.mobile,'') <> '' and not coalesce(c.bad_debt, false)
                and c.balance >= coalesce(st.wa_rem_min, 0) and c.balance > 0
                and not (c.rem_auto_per = per and c.rem_auto_tries >= 3)
                and not (c.rem_auto_per = per and c.rem_auto_tries < 0)          -- -1 = انبعت هالشهر
                and (c.reminded_at is null or (c.reminded_at at time zone 'Asia/Beirut')::date < date_trunc('month', today)::date)
              order by c.code loop
      exit when n >= p_limit;
      num := public._motor_wa_num(r.mobile_cc, r.mobile);
      if num = '' then update public.motor_customers set rem_auto_per = per, rem_auto_tries = 3 where id = r.id; continue; end if;
      q := public.motor_wa_quota(st.id, num, greatest(st.wa_limit - st.wa_reserve, 1));
      exit when not coalesce((q->>'ok')::boolean, false);
      update public.motor_customers set rem_auto_per = per, rem_auto_tries = case when rem_auto_per = per then rem_auto_tries + 1 else 1 end where id = r.id;
      di := public._motor_due_info(r.id);
      out := out || jsonb_build_object('site_id', st.id, 'cust_id', r.id, 'qid', q->>'id', 'key', st.wc_api_key, 'to', num, 'tpl', st.wc_rem_tpl,
        'name', r.name, 'balance', r.balance, 'count', (di->>'count')::int + case when (di->>'older')::boolean then 1 else 0 end,
        'periods', di->'periods', 'older', di->'older', 'currency', st.currency, 'generator', st.name);
      n := n + 1;
    end loop;
    exit when n >= p_limit;
  end loop;
  return out;
end $$;
revoke all on function public.motor_rem_wa_claim(integer) from public, anon, authenticated;
grant execute on function public.motor_rem_wa_claim(integer) to service_role;

create or replace function public.motor_rem_wa_finish(p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare it jsonb; ok integer := 0;
begin
  for it in select * from jsonb_array_elements(coalesce(p_items,'[]'::jsonb)) loop
    if coalesce((it->>'ok')::boolean, false) then
      update public.motor_customers set reminded_at = now(), rem_auto_tries = -1
       where id = (it->>'cust_id')::uuid and site_id = (it->>'site_id')::uuid;
      ok := ok + 1;
    elsif it->>'qid' is not null then
      delete from public.motor_wa_sends where id = (it->>'qid')::bigint;
    end if;
  end loop;
  return jsonb_build_object('ok', ok);
end $$;
revoke all on function public.motor_rem_wa_finish(jsonb) from public, anon, authenticated;
grant execute on function public.motor_rem_wa_finish(jsonb) to service_role;
