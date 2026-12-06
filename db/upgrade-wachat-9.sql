-- LibanApps Chat (9): مبلغ الاستحقاق السابق ما بيطلع للزبون (بس إنو في استحقاق)
create or replace function public.wa_my_inbox(p_new_code boolean default false)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare cid uuid; ib public.wa_inboxes%rowtype; code text; cname text; has_main boolean; sb public.subscriptions; d public.wa_debts%rowtype;
begin
  select id, name into cid, cname from public.clients where user_id = auth.uid() limit 1;
  if cid is null then perform public._wa_err('auth'); end if;
  select * into ib from public.wa_inboxes where client_id = cid order by created_at limit 1;
  if not found then
    select i.* into ib from public.wa_inboxes i join public.motor_sites m on m.id = i.motor_site_id where m.client_id = cid limit 1;
    if found then update public.wa_inboxes set client_id = cid where id = ib.id;
    else
      insert into public.wa_inboxes (name, client_id, motor_site_id)
      values (coalesce(nullif(cname,''),'WhatsApp'), cid, (select id from public.motor_sites where client_id = cid limit 1))
      returning * into ib;
    end if;
  end if;
  has_main := exists (select 1 from public.wa_users where inbox_id = ib.id and role = 'main' and is_active);
  if not has_main or p_new_code then
    code := upper(substr(encode(gen_random_bytes(6),'hex'), 1, 8));
    update public.wa_inboxes set setup_hash = encode(digest(code,'sha256'),'hex'), setup_expires = now() + interval '30 days' where id = ib.id;
  end if;
  sb := public._wa_sub(cid);
  select * into d from public.wa_debts where client_id = cid;
  return jsonb_build_object('licensed', public._wa_licensed(ib.id), 'id', ib.id, 'name', ib.name, 'has_main', has_main, 'setup_code', code,
    'plan', (select jsonb_build_object('id', id, 'price', price_usd, 'name', name_ar) from public.plans where product_code = 'chat' and is_active limit 1),
    'sub_active', coalesce(sb.status = 'active' and sb.expires_at > now(), false), 'expires_at', sb.expires_at,
    'has_debt', coalesce(d.amount, 0) > 0, 'debt_number', coalesce(d.wa_number, ''),
    'users', (select count(*) from public.wa_users where inbox_id = ib.id),
    'chats', (select count(*) from public.wa_chats where inbox_id = ib.id));
end $$;
revoke all on function public.wa_my_inbox(boolean) from public, anon;
grant execute on function public.wa_my_inbox(boolean) to authenticated;
