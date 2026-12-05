-- صندوق المدير (فاديا) مفصّل: الكاش تبعها لحالو + المستلم من كل جابي لحالو، والمجموع = صندوقها
-- من بعد آخر إقفال إلها: لما بتسكّر صندوقها، مربعات الجباة بترجع صفر
create or replace function public.motor_box_parts(p_slug text, p_token text, p_staff uuid default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; sf public.motor_staff%rowtype; since timestamptz; tot numeric; carried numeric; parts jsonb; ps numeric;
begin
  w := public._motor_who(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if p_staff is not null and p_staff::text is distinct from w->>'staff_id' and not coalesce((w->>'is_main')::boolean, false) then
    perform public._motor_err('forbidden'); end if;
  select * into sf from public.motor_staff where id = coalesce(p_staff, (w->>'staff_id')::uuid) and site_id = sid;
  if not found then perform public._motor_err('bad_staff'); end if;
  since := (select max(created_at) from public.motor_moves where staff_id = sf.id and account = 'collector' and extra->>'type' = 'staff_close');
  tot := coalesce((select sum(amount) from public.motor_payments where staff_id = sf.id and not to_main and method = 'cash' and not voided), 0)
       - coalesce((select sum(amount) from public.motor_moves where staff_id = sf.id and account = 'collector'), 0);
  carried := case when since is null then 0 else
       coalesce((select sum(amount) from public.motor_payments where staff_id = sf.id and not to_main and method = 'cash' and not voided and created_at <= since), 0)
     - coalesce((select sum(amount) from public.motor_moves where staff_id = sf.id and account = 'collector' and created_at <= since), 0) end;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'amount', x.amt) order by x.amt desc, x.name), '[]'::jsonb), coalesce(sum(x.amt),0)
    into parts, ps
    from (select s.id, s.name, coalesce((select -sum(m.amount) from public.motor_moves m
                   where m.staff_id = sf.id and m.account = 'collector' and m.extra->>'type' = 'staff_receive'
                     and m.extra->>'from_staff' = s.id::text and m.created_at > coalesce(since, '-infinity'::timestamptz)), 0) amt
            from public.motor_staff s
           where s.site_id = sid and s.id <> sf.id and s.role = 'collector'
             and ((s.is_active and s.can_collect) or exists (select 1 from public.motor_moves m where m.staff_id = sf.id and m.extra->>'type' = 'staff_receive'
                                          and m.extra->>'from_staff' = s.id::text and m.created_at > coalesce(since, '-infinity'::timestamptz)))) x;
  return jsonb_build_object('staff', sf.name, 'since', since, 'total', round(tot,2), 'carried', round(carried,2),
                            'own', round(tot - ps, 2), 'parts', parts);
end $$;
revoke all on function public.motor_box_parts(text,text,uuid) from public, anon;
grant execute on function public.motor_box_parts(text,text,uuid) to anon, authenticated;
