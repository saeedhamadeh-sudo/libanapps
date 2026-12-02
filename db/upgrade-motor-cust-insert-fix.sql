-- إضافة زبون جديد: motor_customer_save بيعمل insert من rowtype كامل، فأي عمود فاضي (null) بياخد قيمتو الافتراضية
-- (كل الأعمدة الإلزامية — مش بس الجديدة)
create or replace function public._motor_cust_defaults()
returns trigger language plpgsql as $$
begin
  new.alt_name := coalesce(new.alt_name, '');
  new.building := coalesce(new.building, '');
  new.floor := coalesce(new.floor, '');
  new.side := coalesce(new.side, '');
  new.box := coalesce(new.box, '');
  new.generator := coalesce(new.generator, '');
  new.breaker_no := coalesce(new.breaker_no, '');
  new.meter_no := coalesce(new.meter_no, '');
  new.barcode := coalesce(new.barcode, '');
  new.location_name := coalesce(new.location_name, '');
  new.location_code := coalesce(new.location_code, '');
  new.area := coalesce(new.area, '');
  new.area_code := coalesce(new.area_code, '');
  new.zone := coalesce(new.zone, '');
  new.category := coalesce(new.category, '');
  new.category2 := coalesce(new.category2, '');
  new.collector_name := coalesce(new.collector_name, '');
  new.stopped_by := coalesce(new.stopped_by, '');
  new.discount_desc := coalesce(new.discount_desc, '');
  new.addition_desc := coalesce(new.addition_desc, '');
  new.mobile := coalesce(new.mobile, '');
  new.mobile2 := coalesce(new.mobile2, '');
  new.phone := coalesce(new.phone, '');
  new.address := coalesce(new.address, '');
  new.email := coalesce(new.email, '');
  new.nationality := coalesce(new.nationality, '');
  new.notes := coalesce(new.notes, '');
  new.username := coalesce(new.username, '');
  new.bad_debt_by := coalesce(new.bad_debt_by, '');
  new.bad_debt_note := coalesce(new.bad_debt_note, '');
  new.rem_auto_per := coalesce(new.rem_auto_per, '');
  new.mobile_cc := coalesce(nullif(new.mobile_cc,''), '961');
  new.code := coalesce(new.code, 0);
  new.is_active := coalesce(new.is_active, true);
  new.charge_discount := coalesce(new.charge_discount, 0);
  new.charge_addition := coalesce(new.charge_addition, 0);
  new.initial_reading := coalesce(new.initial_reading, 0);
  new.balance := coalesce(new.balance, 0);
  new.archived := coalesce(new.archived, false);
  new.bad_debt := coalesce(new.bad_debt, false);
  new.charge_discount_pct := coalesce(new.charge_discount_pct, 0);
  new.rem_auto_tries := coalesce(new.rem_auto_tries, 0);
  new.created_at := coalesce(new.created_at, now());
  new.updated_at := coalesce(new.updated_at, now());
  return new;
end $$;
drop trigger if exists motor_cust_defaults on public.motor_customers;
create trigger motor_cust_defaults before insert or update on public.motor_customers
  for each row execute function public._motor_cust_defaults();
