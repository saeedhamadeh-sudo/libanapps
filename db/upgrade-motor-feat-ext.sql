-- feat_ext: ميزات خاصة بمولد عين وزين فقط، ما بتوصل للزبائن الجدد:
--   • التقرير الشهري المفصّل (tab mdetail)
--   • التحكّم برصيد Whish (تعديل الرصيد + تسوية) وإخفاء تسويات Whish من الكشف
alter table public.motor_sites add column if not exists feat_ext boolean not null default false;
update public.motor_sites set feat_ext = true where slug = 'ainwzien-motor';
