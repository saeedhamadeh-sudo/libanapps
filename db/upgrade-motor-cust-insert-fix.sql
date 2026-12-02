-- إضافة زبون جديد: motor_customer_save بيعمل insert من rowtype كامل (الأعمدة الجديدة بتوصل null)
-- فالأعمدة rem_auto_* بتاخد قيمتها الافتراضية قبل الحفظ
create or replace function public._motor_cust_defaults()
returns trigger language plpgsql as $$
begin
  new.rem_auto_per := coalesce(new.rem_auto_per, '');
  new.rem_auto_tries := coalesce(new.rem_auto_tries, 0);
  return new;
end $$;
drop trigger if exists motor_cust_defaults on public.motor_customers;
create trigger motor_cust_defaults before insert or update on public.motor_customers
  for each row execute function public._motor_cust_defaults();
