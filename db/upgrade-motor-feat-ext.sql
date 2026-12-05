-- feat_ext: ميزات خاصة بمولد عين وزين فقط، ما بتوصل للزبائن الجدد:
--   • التحكّم برصيد Whish (تعديل الرصيد + تسوية) وإخفاء تسويات Whish من الكشف
-- (التقرير الشهري المفصّل عام لكل الزبائن — مش مربوط بهالمفتاح)
alter table public.motor_sites add column if not exists feat_ext boolean not null default false;
update public.motor_sites set feat_ext = true where slug = 'ainwzien-motor';
