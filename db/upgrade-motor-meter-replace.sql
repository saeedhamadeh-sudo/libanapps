-- تبديل عداد الزبون: بنحط قراءة العداد الجديد، وبيبيّن بكشف الحساب سطر «تم تركيب عداد جديد» (بلا تأثير على الرصيد)،
-- والقراءة الجاية بتنحسب من قيمة العداد الجديد.
create or replace function public.motor_meter_replace(p_slug text, p_token text, p_customer uuid, p_value numeric, p_meter_no text default '', p_old numeric default null, p_note text default '')
returns jsonb language plpgsql security definer set search_path = public as $$
declare w jsonb; sid uuid; c public.motor_customers%rowtype; seq integer; inv public.motor_invoices%rowtype; lastv numeric; txt text;
begin
  w := public._motor_admin(p_slug, p_token); sid := (w->>'site_id')::uuid;
  if p_value is null or p_value < 0 then perform public._motor_err('bad_value'); end if;
  select * into c from public.motor_customers where id = p_customer and site_id = sid and deleted_at is null for update;
  if not found then perform public._motor_err('customer_not_found'); end if;
  select value into lastv from public.motor_readings where customer_id = c.id order by created_at desc limit 1;
  lastv := coalesce(c.next_prev, lastv, c.initial_reading, 0);
  txt := 'تم تركيب عداد جديد — قراءة العداد الجديد: ' || (case when p_value = trunc(p_value) then trunc(p_value)::text else p_value::text end)
      || ' (العداد القديم: ' || (case when coalesce(p_old, lastv) = trunc(coalesce(p_old, lastv)) then trunc(coalesce(p_old, lastv))::text else coalesce(p_old, lastv)::text end) || ')'
      || case when coalesce(trim(p_meter_no),'') <> '' then ' · رقم العداد: ' || trim(p_meter_no) else '' end
      || case when coalesce(trim(p_note),'') <> '' then ' — ' || trim(p_note) else '' end;
  update public.motor_sites set invoice_seq = invoice_seq + 1 where id = sid returning invoice_seq into seq;
  insert into public.motor_invoices (site_id, no, customer_id, period, kind, amount, balance_before, balance_after, note, staff_id, staff_name, wa_sent_at)
  values (sid, seq, c.id, to_char(public._motor_today(), 'YYYY-MM'), 'adjust', 0, c.balance, c.balance, left(txt, 500), (w->>'staff_id')::uuid, w->>'name', now())
  returning * into inv;
  update public.motor_customers set next_prev = p_value,
         meter_no = case when coalesce(trim(p_meter_no),'') <> '' then trim(p_meter_no) else meter_no end, updated_at = now()
   where id = c.id;
  return jsonb_build_object('ok', true, 'invoice', to_jsonb(inv) - 'site_id', 'old', lastv);
end $$;
revoke all on function public.motor_meter_replace(text,text,uuid,numeric,text,numeric,text) from public;
grant execute on function public.motor_meter_replace(text,text,uuid,numeric,text,numeric,text) to anon, authenticated;
