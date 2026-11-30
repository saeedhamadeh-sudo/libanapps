-- تأكيد فاتورة قبل إرسال قيمتها: المدير الأساسي بيراجع الفاتورة (والفواتير السابقة)، بيكبس «تم التأكيد»
-- وبعدها بس بتنبعت (تلقائياً أو بالإيد). الإرسال التلقائي بيبلش بالزبائن يلي عليهن فاتورة وحدة، بعدين فاتورتين، بعدين أكتر.
alter table public.motor_invoices add column if not exists wa_ok boolean not null default false;
alter table public.motor_invoices add column if not exists wa_ok_by text not null default '';
alter table public.motor_sites add column if not exists wa_inv_confirm boolean not null default false;
update public.motor_sites set wa_inv_confirm = true where slug = 'ainwzien-motor';

drop function if exists public.motor_inv_confirm(text,text,uuid[],boolean);
create or replace function public.motor_inv_confirm(p_slug text, p_token text, p_ids jsonb, p_ok boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; n int;
begin
  w := public._motor_main(p_slug, p_token); sid := (w->>'site_id')::uuid;
  update public.motor_invoices set wa_ok = coalesce(p_ok, true), wa_ok_by = case when coalesce(p_ok, true) then w->>'name' else '' end,
         wa_auto_tries = case when coalesce(p_ok, true) and wa_sent_at is null then 0 else wa_auto_tries end
   where site_id = sid and id in (select (jsonb_array_elements_text(coalesce(p_ids,'[]'::jsonb)))::uuid) and not voided;
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'n', n);
end $$;
revoke all on function public.motor_inv_confirm(text,text,jsonb,boolean) from public;
grant execute on function public.motor_inv_confirm(text,text,jsonb,boolean) to anon, authenticated;

do $$
declare d text;
begin
  select pg_get_functiondef('public.motor_inv_wa_claim(integer)'::regprocedure) into d;
  if position('wa_inv_confirm' in d) = 0 then
    d := replace(d, 'select s.id, s.name, s.currency, s.wc_api_key, s.wa_limit, s.wa_reserve from public.motor_sites s',
                    'select s.id, s.name, s.currency, s.wc_api_key, s.wa_limit, s.wa_reserve, s.wa_inv_confirm from public.motor_sites s');
    d := replace(d, E'            order by i.created_at loop',
      E'              and (i.price_fixed or i.wa_ok or not st.wa_inv_confirm)\n            order by (select case when (x->>''older'')::boolean then 99 else (x->>''count'')::int end from public._motor_due_info(c.id) x), i.created_at loop');
    if position('st.wa_inv_confirm' in d) = 0 or position('_motor_due_info' in d) = 0 then raise exception 'claim patch'; end if;
    execute d;
  end if;
end $$;
