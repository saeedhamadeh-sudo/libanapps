-- فاتورة عداد/اشتراك ما بتنزل تحت الصفر: إذا الحسم أكبر من الفاتورة، الحسم بينقص لقد الفاتورة (المبلغ = 0)
-- (كانت فاتورة بحسم ثابت 30$ وقيمتها 29.05$ عم تطلع -0.95$ وتنزّل رصيد الزبون)
-- التريغر بيصحّح الفاتورة وبيرجّع الفرق على رصيد الزبون، فكل الدوال (قراءة، تحديد سعر، تعديل قراءة…) بتمشي صح
create or replace function public._motor_inv_no_neg()
returns trigger language plpgsql security definer set search_path = public as $$
declare fix numeric;
begin
  if new.kind in ('meter','fixed') and not coalesce(new.voided,false) and coalesce(new.amount,0) < 0 then
    fix := -new.amount;
    new.amount := 0;
    new.discount := greatest(coalesce(new.discount,0) - fix, 0);
    new.balance_after := coalesce(new.balance_after,0) + fix;
    update public.motor_customers set balance = balance + fix where id = new.customer_id;
  end if;
  return new;
end $$;
drop trigger if exists motor_inv_no_neg on public.motor_invoices;
create trigger motor_inv_no_neg before insert or update of amount on public.motor_invoices
  for each row execute function public._motor_inv_no_neg();

-- تصحيح الفواتير السالبة الموجودة
update public.motor_invoices set amount = amount where kind in ('meter','fixed') and not voided and amount < 0;

-- التقرير المفصّل: فواتير الصفر (حسم 100%) بتنعدّ كمان، متل صفحة العدادات
create or replace function public._motor_inv_unpaid(p_site uuid)
returns table (invoice_id uuid, customer_id uuid, period text, kind text, amount numeric, unpaid numeric)
language sql stable security definer set search_path = public as $$
  select i.id, i.customer_id, i.period, i.kind, i.amount,
         least(i.amount, greatest(0, c.balance - coalesce(sum(i.amount) over (partition by i.customer_id order by i.created_at desc, i.no desc
                                                         rows between unbounded preceding and 1 preceding), 0)))
    from public.motor_invoices i join public.motor_customers c on c.id = i.customer_id
   where i.site_id = p_site and not i.voided and i.amount >= 0 and c.deleted_at is null
$$;
revoke all on function public._motor_inv_unpaid(uuid) from public, anon, authenticated;
