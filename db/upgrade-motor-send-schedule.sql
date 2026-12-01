-- جدولة الإرسال (المدير الأساسي): تاريخ ووقت بدء رسائل قيمة الفاتورة وتذكير الدفع (بتوقيت بيروت) + الكمية اليومية لكل واحد
alter table public.motor_sites add column if not exists wa_inv_start timestamptz;
alter table public.motor_sites add column if not exists wa_inv_daily int not null default 225;
alter table public.motor_sites add column if not exists wa_rem_start timestamptz;
alter table public.motor_sites add column if not exists wa_rem_daily int not null default 225;
alter table public.motor_sites add column if not exists wa_rem_from time not null default '07:00';

-- إمتى بيبلش إرسال فواتير دورة p_per: التاريخ يلي حدّدو المدير (إذا قريب من وقت فوترتها)، وإلا 1 الشهر يلي بعدها بوقت البدء اليومي
create or replace function public._motor_inv_send_from(p_site uuid, p_per text)
returns timestamptz language sql stable security definer set search_path = public as $$
  select case when s.wa_inv_start is not null
               and (s.wa_inv_start at time zone 'Asia/Beirut')::date between public._motor_bill_from(p_per) - 20 and public._motor_bill_from(p_per) + 27
              then s.wa_inv_start
              else (public._motor_bill_from(p_per) + s.wa_inv_from) at time zone 'Asia/Beirut' end
  from public.motor_sites s where s.id = p_site;
$$;
-- إمتى بيبلش تذكير هالشهر: التاريخ المحدّد إذا بنفس الشهر، وإلا يوم wa_rem_day بوقت wa_rem_from
create or replace function public._motor_rem_send_from(p_site uuid)
returns timestamptz language sql stable security definer set search_path = public as $$
  select case when s.wa_rem_start is not null
               and to_char(s.wa_rem_start at time zone 'Asia/Beirut', 'YYYY-MM') = to_char(public._motor_today(), 'YYYY-MM')
              then s.wa_rem_start
              else (date_trunc('month', public._motor_today())::date + (least(greatest(s.wa_rem_day,1),28) - 1) + s.wa_rem_from) at time zone 'Asia/Beirut' end
  from public.motor_sites s where s.id = p_site;
$$;

create or replace function public.motor_send_schedule_set(p_slug text, p_token text, p_kind text, p_start timestamptz, p_daily int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; tm time;
begin
  w := public._motor_main(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if p_daily is null or p_daily < 1 or p_daily > 5000 then perform public._motor_err('bad_amount'); end if;
  tm := case when p_start is null then null else (p_start at time zone 'Asia/Beirut')::time end;
  if p_kind = 'inv' then
    update public.motor_sites set wa_inv_start = p_start, wa_inv_daily = p_daily, wa_inv_from = coalesce(tm, wa_inv_from) where id = sid;
  elsif p_kind = 'rem' then
    update public.motor_sites set wa_rem_start = p_start, wa_rem_daily = p_daily, wa_rem_from = coalesce(tm, wa_rem_from),
           wa_rem_day = coalesce(extract(day from (p_start at time zone 'Asia/Beirut'))::int, wa_rem_day) where id = sid;
  else perform public._motor_err('bad_data'); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.motor_send_schedule_set(text,text,text,timestamptz,int) from public;
grant execute on function public.motor_send_schedule_set(text,text,text,timestamptz,int) to anon, authenticated;

do $$
declare d text;
begin
  -- فواتير: بداية من التاريخ المحدّد + كمية يومية (عدد فواتير انبعتت آخر 24 ساعة)
  select pg_get_functiondef('public.motor_inv_wa_claim(integer)'::regprocedure) into d;
  if position('wa_inv_daily' in d) = 0 then
    d := replace(d, 'declare st record; r record; q jsonb; num text; out jsonb := ''[]''::jsonb; n integer := 0;',
                    'declare st record; r record; q jsonb; num text; out jsonb := ''[]''::jsonb; n integer := 0; m integer; sent24 integer;');
    d := replace(d, 's.wc_bill_tpl, s.wa_inv_min from public.motor_sites s', 's.wc_bill_tpl, s.wa_inv_min, s.wa_inv_daily from public.motor_sites s');
    d := replace(d, 'and public._motor_today() >= public._motor_bill_from(i.period)))', 'and now() >= public._motor_inv_send_from(st.id, i.period)))');
    d := replace(d, E'               loop\n    for r in select i.*',
      E'               loop\n    select count(*) into sent24 from public.motor_invoices x where x.site_id = st.id and x.kind in (''meter'',''fixed'') and x.wa_sent_at > now() - interval ''24 hours'';\n    m := 0;\n    for r in select i.*');
    d := replace(d, E'      exit when n >= p_limit;\n      num := public._motor_wa_num(r.mobile_cc, r.mobile);\n      if num = '''' then update public.motor_invoices',
      E'      exit when n >= p_limit or sent24 + m >= coalesce(st.wa_inv_daily, 225);\n      num := public._motor_wa_num(r.mobile_cc, r.mobile);\n      if num = '''' then update public.motor_invoices');
    d := replace(d, E'        ''balance'', r.cbal, ''tpl'', st.wc_bill_tpl,', E'        ''balance'', r.cbal, ''tpl'', st.wc_bill_tpl,');
    d := replace(d, E'      n := n + 1;\n    end loop;\n    exit when n >= p_limit;', E'      n := n + 1; m := m + 1;\n    end loop;\n    exit when n >= p_limit;');
    if position('_motor_inv_send_from' in d) = 0 or position('sent24 + m' in d) = 0 or position('m := m + 1' in d) = 0 or position('sent24 from' in d) = 0 then raise exception 'inv patch'; end if;
    execute d;
  end if;
  -- تذكير: من التاريخ المحدّد (أو يوم 10)، لمدة 7 أيام، بكمية يومية
  select pg_get_functiondef('public.motor_rem_wa_claim(integer)'::regprocedure) into d;
  if position('wa_rem_daily' in d) = 0 then
    d := replace(d, 'per text := to_char(public._motor_today(), ''YYYY-MM''); di jsonb;', 'per text := to_char(public._motor_today(), ''YYYY-MM''); di jsonb; m integer; sent24 integer; sf timestamptz;');
    d := replace(d, 's.wa_rem_min, s.wc_rem_tpl from public.motor_sites s', 's.wa_rem_min, s.wc_rem_tpl, s.wa_rem_daily, s.wa_rem_from from public.motor_sites s');
    d := replace(d, E'               and extract(day from today) between s.wa_rem_day and s.wa_rem_day + 4\n               and (now() at time zone ''Asia/Beirut'')::time between s.wa_inv_from and s.wa_inv_to loop',
      E'               and now() >= public._motor_rem_send_from(s.id) and now() < public._motor_rem_send_from(s.id) + interval ''3 days''\n               and (now() at time zone ''Asia/Beirut'')::time between s.wa_rem_from and s.wa_inv_to loop\n    select count(*) into sent24 from public.motor_customers x where x.site_id = st.id and x.reminded_at > now() - interval ''24 hours'';\n    m := 0;');
    d := replace(d, E'      exit when n >= p_limit;\n      num := public._motor_wa_num(r.mobile_cc, r.mobile);\n      if num = '''' then update public.motor_customers',
      E'      exit when n >= p_limit or sent24 + m >= coalesce(st.wa_rem_daily, 225);\n      num := public._motor_wa_num(r.mobile_cc, r.mobile);\n      if num = '''' then update public.motor_customers');
    d := replace(d, E'      n := n + 1;\n    end loop;', E'      n := n + 1; m := m + 1;\n    end loop;');
    if position('_motor_rem_send_from' in d) = 0 or position('sent24 + m' in d) = 0 or position('m := m + 1' in d) = 0 then raise exception 'rem patch'; end if;
    execute d;
  end if;
end $$;

-- التاريخ والوقت بيوصلوا نص «YYYY-MM-DDTHH:MM» وبينحسبوا بتوقيت بيروت
drop function if exists public.motor_send_schedule_set(text,text,text,timestamptz,int);
create or replace function public.motor_send_schedule_set(p_slug text, p_token text, p_kind text, p_start text, p_daily int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; tm time; st timestamptz;
begin
  w := public._motor_main(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if p_daily is null or p_daily < 1 or p_daily > 5000 then perform public._motor_err('bad_amount'); end if;
  st := case when coalesce(p_start,'') = '' then null else (p_start::timestamp at time zone 'Asia/Beirut') end;
  tm := case when st is null then null else (st at time zone 'Asia/Beirut')::time end;
  if p_kind = 'inv' then
    update public.motor_sites set wa_inv_start = st, wa_inv_daily = p_daily, wa_inv_from = coalesce(tm, wa_inv_from) where id = sid;
  elsif p_kind = 'rem' then
    update public.motor_sites set wa_rem_start = st, wa_rem_daily = p_daily, wa_rem_from = coalesce(tm, wa_rem_from),
           wa_rem_day = coalesce(extract(day from (st at time zone 'Asia/Beirut'))::int, wa_rem_day) where id = sid;
  else perform public._motor_err('bad_data'); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.motor_send_schedule_set(text,text,text,text,int) from public;
grant execute on function public.motor_send_schedule_set(text,text,text,text,int) to anon, authenticated;

-- نسخة نهائية: يوم بالشهر + ساعة (بيتكرر كل شهر)، بلا تاريخ كامل
alter table public.motor_sites add column if not exists wa_inv_day int not null default 1;
update public.motor_sites set wa_inv_start = null, wa_rem_start = null;
create or replace function public._motor_inv_send_from(p_site uuid, p_per text)
returns timestamptz language sql stable security definer set search_path = public as $$
  select ((public._motor_bill_from(p_per) + (least(greatest(s.wa_inv_day,1),28) - 1)) + s.wa_inv_from) at time zone 'Asia/Beirut'
  from public.motor_sites s where s.id = p_site;
$$;
create or replace function public._motor_rem_send_from(p_site uuid)
returns timestamptz language sql stable security definer set search_path = public as $$
  select (date_trunc('month', public._motor_today())::date + (least(greatest(s.wa_rem_day,1),28) - 1) + s.wa_rem_from) at time zone 'Asia/Beirut'
  from public.motor_sites s where s.id = p_site;
$$;
drop function if exists public.motor_send_schedule_set(text,text,text,text,int);
create or replace function public.motor_send_schedule_set(p_slug text, p_token text, p_kind text, p_day int, p_time text, p_daily int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; tm time;
begin
  w := public._motor_main(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if p_daily is null or p_daily < 1 or p_daily > 5000 then perform public._motor_err('bad_amount'); end if;
  if p_day is null or p_day < 1 or p_day > 28 then perform public._motor_err('bad_day'); end if;
  tm := coalesce(nullif(p_time,'')::time, '07:00');
  if p_kind = 'inv' then
    update public.motor_sites set wa_inv_day = p_day, wa_inv_from = tm, wa_inv_daily = p_daily where id = sid;
  elsif p_kind = 'rem' then
    update public.motor_sites set wa_rem_day = p_day, wa_rem_from = tm, wa_rem_daily = p_daily where id = sid;
  else perform public._motor_err('bad_data'); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.motor_send_schedule_set(text,text,text,int,text,int) from public;
grant execute on function public.motor_send_schedule_set(text,text,text,int,text,int) to anon, authenticated;

-- التذكير: ما في حد أقصى للأيام — بيكمّل كل يوم بالكمية المحددة لحتى يخلصوا (ضمن نفس الشهر)
do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_rem_wa_claim(integer)'::regprocedure) into d;
  d := replace(d, ' and now() < public._motor_rem_send_from(s.id) + interval ''7 days''', '');
  d := replace(d, ' and now() < public._motor_rem_send_from(s.id) + interval ''3 days''', '');
  execute d;
end $$;
