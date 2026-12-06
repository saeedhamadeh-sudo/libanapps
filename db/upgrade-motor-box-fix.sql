-- كشف حساب الصندوق (عين وزين): المدير الأساسي بيقدر يعدّل خانات الملخّص (رصيد أول المدة، نقدي مقبوض،
-- مسلّم للمكتب، مجموع الصندوق، بحوزة الجابي، رصيد Whish، عدد العدادات...) بلا علامة صفراء ولا رجوع.
create table if not exists public.motor_box_fix (
  site_id uuid not null references public.motor_sites(id) on delete cascade,
  staff_id uuid not null, key text not null, value numeric not null,
  by_name text not null default '', at timestamptz not null default now(),
  primary key (site_id, staff_id, key));
alter table public.motor_box_fix enable row level security;
revoke all on public.motor_box_fix from anon, authenticated;

create or replace function public.motor_box_fix_set(p_slug text, p_token text, p_staff uuid, p_key text, p_value numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid;
begin
  w := public._motor_main(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if p_staff is null or coalesce(p_key,'') !~ '^[a-z_]{2,30}$' then perform public._motor_err('bad_data'); end if;
  if p_value is null then delete from public.motor_box_fix where site_id = sid and staff_id = p_staff and key = p_key;
  else
    if abs(p_value) > 100000000 then perform public._motor_err('bad_amount'); end if;
    insert into public.motor_box_fix (site_id, staff_id, key, value, by_name) values (sid, p_staff, p_key, round(p_value,2), w->>'name')
    on conflict (site_id, staff_id, key) do update set value = excluded.value, by_name = excluded.by_name, at = now();
  end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.motor_box_fix_set(text,text,uuid,text,numeric) from public, anon;
grant execute on function public.motor_box_fix_set(text,text,uuid,text,numeric) to anon, authenticated;

do $$ declare d text; begin
  select pg_get_functiondef('public.motor_collector_statement(text,text,uuid,date,date)'::regprocedure) into d;
  d := replace(d, E'    ''staff'', jsonb_build_object(''id'', sf.id, ''name'', sf.name, ''role'', sf.role),',
    E'    ''staff'', jsonb_build_object(''id'', sf.id, ''name'', sf.name, ''role'', sf.role),\n    ''fix'', coalesce((select jsonb_object_agg(key, value) from public.motor_box_fix where site_id = sid and staff_id = sf.id), ''{}''::jsonb),');
  if position('''fix''' in d) = 0 then raise exception 'patch'; end if;
  execute d; end $$;
