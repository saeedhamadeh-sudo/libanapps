-- ============================================================
--  LibanApps — برنامج «حصّة» (Hissa)   code = hissa
--  منصّة لأصحاب المحتوى التعليمي: نصوص، فيديوهات شرح، عروض (باوربوينت)
--
--  · الأستاذ عنده صفحة:     libanapps.com/h/<slug>   (+ دومين خاص اختياري)
--  · لوحة الأستاذ:          libanapps.com/h/<slug>/admin
--  · التلاميذ بيعملوا حساب (رقم الهاتف + كلمة مرور) بدون حساب Supabase
--  · الأستاذ بيحدد الباقات وأسعارها ومدتها (أسبوع/شهر/3 أشهر/سنة)
--    وشو بتشمل: نصوص / فيديو / عروض / كلّن
--  · الدفع: التلميذ بيحوّل على Whish ويكتب رقمه (ID) بالملاحظة،
--    تطبيق «Whish Auto» على تلفون الأستاذ بيقرا الإشعار وبيبعتو للمنصة،
--    الرصيد بينضاف للتلميذ والباقة بتتفعّل لحالها
--  · الملفات (فيديو + صور العروض) بمخزن خاص (hissa) — ما في رابط عام أبداً،
--    بتنخدم عبر الـWorker بروابط موقّعة قصيرة العمر لتلميذ مشترك فقط
--
--  آمن للتشغيل أكثر من مرة — ما بيحذف ولا بيغيّر بيانات موجودة.
--  شرط مسبق: schema.sql + upgrade-website.sql + upgrade-apps-tenancy.sql
--            + security-fixes-1.sql (فيها is_portal_user)
-- ============================================================

create extension if not exists "pgcrypto";

-- ============================================================
--  1) المنتج والباقة (سعر LibanApps للأستاذ — بيتغيّر من /super)
-- ============================================================
insert into public.products (code, name_ar, name_en, prefix) values
  ('hissa', 'حصّة — منصّة دروس واشتراكات', 'LibanApps Hissa', 'HISA')
on conflict (code) do nothing;

alter table public.products add column if not exists trial_days integer;
update public.products set trial_days = 7 where code = 'hissa' and trial_days is null;

alter table public.plans add column if not exists renew_price_usd numeric(10,2);

-- الباقات: شهر 30$ — 6 أشهر 149.99$ — سنة 299.99$ (التجديد بنفس السعر؛ كلّو بيتعدّل من /super)
do $$
declare f_ar text[] := array['صفحة باسمك: libanapps.com/h/اسمك + دومين خاص',
        'دروس نصوص، فيديوهات شرح، وعروض باوربوينت',
        'باقات أسبوعية / شهرية / سنوية بأسعارك أنت',
        'دفع تلقائي عبر Whish: الاشتراك بيتفعّل لحالو',
        'حماية المحتوى: بلا تنزيل ولا نسخ',
        'علامة مائية باسم ورقم كل مشترك',
        'تطبيق للتلاميذ على أندرويد وآيفون'];
        f_en text[] := array['Your own page: libanapps.com/h/yourname + custom domain',
        'Text lessons, explainer videos and PowerPoint slides',
        'Weekly / monthly / yearly packages at your prices',
        'Automatic Whish payments: subscriptions activate by themselves',
        'Content protection: no downloading or copying',
        'Watermark with each subscriber''s name and phone',
        'Installable app for students on Android and iPhone'];
begin
  if not exists (select 1 from public.plans where product_code = 'hissa') then
    insert into public.plans (product_code, name_ar, name_en, days, price_usd, renew_price_usd, badge_ar, features_ar, features_en, sort) values
      ('hissa', 'حصّة — شهر',      'Hissa — 1 month',  30,  30,     30,     null,       f_ar, f_en, 8),
      ('hissa', 'حصّة — 6 أشهر',   'Hissa — 6 months', 182, 149.99, 149.99, null,       f_ar, f_en, 9),
      ('hissa', 'حصّة — سنة',      'Hissa — 1 year',   365, 299.99, 299.99, 'الأوفر',   f_ar, f_en, 10);
  end if;
end $$;

-- ============================================================
--  2) الجداول
-- ============================================================
create table if not exists public.hissa_pages (
  id            uuid primary key default gen_random_uuid(),
  client_id     uuid not null references public.clients(id) on delete cascade,
  slug          text unique not null,
  title         text not null default '',
  subtitle      text not null default '',          -- المادة / الاختصاص
  bio           text not null default '',
  avatar_url    text not null default '',
  cover_url     text not null default '',
  color         text not null default '#4f46e5',
  default_lang  text not null default 'ar',
  currency      text not null default 'USD',       -- عملة الباقات والأرصدة
  lbp_rate      numeric(14,2) not null default 89500,  -- سعر الدولار لتحويلات Whish بالليرة
  whish_number  text not null default '',
  whish_name    text not null default '',
  pay_note      text not null default '',
  whatsapp      text not null default '',
  max_devices   integer not null default 2,
  allow_signup  boolean not null default true,
  wm_opacity    integer not null default 16,       -- شفافية العلامة المائية (%)
  next_code     integer not null default 1001,     -- رقم التلميذ (ID) التالي
  hide_brand    boolean not null default false,    -- من /super فقط
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists hissa_pages_client_idx on public.hissa_pages (client_id);
do $$ begin
  alter table public.hissa_pages add constraint hissa_pages_slug_format check (slug ~ '^[a-z0-9][a-z0-9-]{1,30}$');
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.hissa_pages add constraint hissa_pages_vals check (
        currency in ('USD','LBP') and default_lang in ('ar','en','fr')
    and max_devices between 1 and 5 and wm_opacity between 5 and 45 and lbp_rate > 0
    and color ~ '^#[0-9a-fA-F]{6}$'
    and char_length(title) <= 80 and char_length(subtitle) <= 120 and char_length(bio) <= 1500
    and char_length(pay_note) <= 600);
exception when duplicate_object then null; end $$;

create table if not exists public.hissa_packages (
  id          uuid primary key default gen_random_uuid(),
  page_id     uuid not null references public.hissa_pages(id) on delete cascade,
  name        text not null default '',
  description text not null default '',
  price       numeric(14,2) not null default 0,
  period      text not null default 'month',
  inc_text    boolean not null default true,
  inc_video   boolean not null default true,
  inc_slides  boolean not null default true,
  is_active   boolean not null default true,
  sort        integer not null default 0,
  created_at  timestamptz not null default now()
);
create index if not exists hissa_packages_page_idx on public.hissa_packages (page_id, sort);
alter table public.hissa_packages add column if not exists inc_audio boolean not null default true;
alter table public.hissa_packages drop constraint if exists hissa_packages_vals;
alter table public.hissa_packages add constraint hissa_packages_vals check (
        period in ('week','month','quarter','year') and price >= 0
    and (inc_text or inc_video or inc_slides or inc_audio)
    and char_length(name) between 1 and 80 and char_length(description) <= 500);

create table if not exists public.hissa_lessons (
  id          uuid primary key default gen_random_uuid(),
  page_id     uuid not null references public.hissa_pages(id) on delete cascade,
  section     text not null default '',
  kind        text not null default 'text',
  title       text not null default '',
  summary     text not null default '',
  body        text not null default '',            -- نص الدرس (للنوع text)
  video_path  text not null default '',
  video_mime  text not null default '',
  video_size  bigint not null default 0,
  slides      jsonb not null default '[]'::jsonb,  -- ["h-<page>/<lesson>/s001.jpg", ...]
  is_free     boolean not null default false,      -- درس مجاني (لأي تلميذ مسجّل)
  is_active   boolean not null default true,
  sort        integer not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists hissa_lessons_page_idx on public.hissa_lessons (page_id, sort);
-- مقاطع صوتية (سلسلة) لدرس «صوتيات» أو مع درس فيديو: [{"p":"h-…/x.mp3","t":"العنوان","m":"audio/mpeg","s":123}]
alter table public.hissa_lessons add column if not exists audios jsonb not null default '[]'::jsonb;
alter table public.hissa_lessons drop constraint if exists hissa_lessons_vals;
alter table public.hissa_lessons add constraint hissa_lessons_vals check (
        kind in ('text','video','slides','audio') and jsonb_typeof(slides) = 'array'
    and jsonb_typeof(audios) = 'array' and jsonb_array_length(audios) <= 100
    and jsonb_array_length(slides) <= 400
    and char_length(title) <= 150 and char_length(section) <= 80
    and char_length(summary) <= 500 and char_length(body) <= 200000);

create table if not exists public.hissa_students (
  id            uuid primary key default gen_random_uuid(),
  page_id       uuid not null references public.hissa_pages(id) on delete cascade,
  code          integer not null,
  full_name     text not null,
  phone         text not null,
  balance       numeric(14,2) not null default 0,
  want_package  uuid references public.hissa_packages(id) on delete set null,
  notes         text not null default '',
  is_active     boolean not null default true,
  last_login    timestamptz,
  created_at    timestamptz not null default now()
);
create unique index if not exists hissa_students_code_uq on public.hissa_students (page_id, code);
create unique index if not exists hissa_students_phone_uq on public.hissa_students (page_id, phone);
alter table public.hissa_students add column if not exists email text not null default '';
create unique index if not exists hissa_students_email_uq on public.hissa_students (page_id, lower(email)) where email <> '';
do $$ begin
  alter table public.hissa_students add constraint hissa_students_vals check (
        phone ~ '^[0-9]{6,15}$' and char_length(full_name) between 2 and 80 and char_length(notes) <= 500);
exception when duplicate_object then null; end $$;

-- كلمات المرور — بدون أي سياسة قراءة
create table if not exists public.hissa_student_secrets (
  student_id    uuid primary key references public.hissa_students(id) on delete cascade,
  password_hash text not null,
  failed_count  integer not null default 0,
  locked_until  timestamptz,
  updated_at    timestamptz not null default now()
);
-- التحقق بخطوتين (TOTP) — السر ما بينقرا إلا من الـWorker
alter table public.hissa_student_secrets add column if not exists totp_secret  text;
alter table public.hissa_student_secrets add column if not exists totp_pending text;
alter table public.hissa_student_secrets add column if not exists totp_on      boolean not null default false;

-- تذكرة قصيرة بين كلمة المرور / كود واتساب وبين رمز التحقق بخطوتين
create table if not exists public.hissa_2fa_tickets (
  ticket_hash text primary key,
  student_id  uuid not null references public.hissa_students(id) on delete cascade,
  label       text not null default '',
  via         text not null default 'pw',
  tries       integer not null default 0,
  expires_at  timestamptz not null default now() + interval '5 minutes'
);

create table if not exists public.hissa_sessions (
  token_hash  text primary key,
  student_id  uuid not null references public.hissa_students(id) on delete cascade,
  label       text not null default '',
  created_at  timestamptz not null default now(),
  last_seen   timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '90 days'
);
alter table public.hissa_sessions add column if not exists via text not null default 'pw';   -- pw | wa
alter table public.hissa_sessions add column if not exists device_hash text not null default '';
alter table public.hissa_2fa_tickets add column if not exists device text not null default '';

-- الأجهزة المربوطة بكل تلميذ: أول N أجهزة بتنربط، وأي جهاز جديد بعدها بينرفض
-- لحد ما الأستاذ يفك جهاز من اللوحة (مثلاً إذا التلميذ غيّر تلفونو)
create table if not exists public.hissa_bound_devices (
  id          uuid primary key default gen_random_uuid(),
  student_id  uuid not null references public.hissa_students(id) on delete cascade,
  device_hash text not null,
  label       text not null default '',
  created_at  timestamptz not null default now(),
  last_seen   timestamptz not null default now()
);
create unique index if not exists hissa_bound_devices_uq on public.hissa_bound_devices (student_id, device_hash);
create index if not exists hissa_sessions_student_idx on public.hissa_sessions (student_id, created_at);

create table if not exists public.hissa_subs (
  id            uuid primary key default gen_random_uuid(),
  page_id       uuid not null references public.hissa_pages(id) on delete cascade,
  student_id    uuid not null references public.hissa_students(id) on delete cascade,
  package_id    uuid references public.hissa_packages(id) on delete set null,
  package_name  text not null default '',
  inc_text      boolean not null default false,
  inc_video     boolean not null default false,
  inc_slides    boolean not null default false,
  price         numeric(14,2) not null default 0,
  starts_at     timestamptz not null default now(),
  expires_at    timestamptz not null,
  status        text not null default 'active',
  source        text not null default 'balance',
  created_at    timestamptz not null default now()
);
alter table public.hissa_subs add column if not exists inc_audio boolean not null default false;
create index if not exists hissa_subs_student_idx on public.hissa_subs (student_id, expires_at desc);
create index if not exists hissa_subs_page_idx on public.hissa_subs (page_id, created_at desc);
do $$ begin
  alter table public.hissa_subs add constraint hissa_subs_vals check (
    status in ('active','cancelled') and source in ('balance','manual'));
exception when duplicate_object then null; end $$;

create table if not exists public.hissa_payments (
  id            uuid primary key default gen_random_uuid(),
  page_id       uuid not null references public.hissa_pages(id) on delete cascade,
  student_id    uuid references public.hissa_students(id) on delete set null,
  amount        numeric(14,2) not null default 0,       -- بعملة الصفحة
  orig_amount   numeric(14,2) not null default 0,
  orig_currency text not null default '',
  source        text not null default 'whish',          -- whish | manual
  sender        text not null default '',
  note          text not null default '',
  raw           text not null default '',
  notif_key     text,
  status        text not null default 'matched',        -- matched | unmatched | ignored
  created_at    timestamptz not null default now()
);
create index if not exists hissa_payments_page_idx on public.hissa_payments (page_id, created_at desc);
create unique index if not exists hissa_payments_notif_uq on public.hissa_payments (page_id, notif_key)
  where notif_key is not null;

-- تلفونات Whish Auto المربوطة (السر ما بينقرا إلا من الـWorker)
create table if not exists public.hissa_devices (
  id          uuid primary key default gen_random_uuid(),
  page_id     uuid not null references public.hissa_pages(id) on delete cascade,
  token       text not null unique,
  secret      text not null,
  label       text not null default '',
  is_active   boolean not null default true,
  last_seen   timestamptz,
  last_app    text not null default '',
  created_at  timestamptz not null default now()
);
create index if not exists hissa_devices_page_idx on public.hissa_devices (page_id);

-- الدومين الخاص (Cloudflare for SaaS) — الكتابة عبر الـWorker فقط
create table if not exists public.hissa_domains (
  id             uuid primary key default gen_random_uuid(),
  page_id        uuid not null unique references public.hissa_pages(id) on delete cascade,
  domain         text not null unique,
  cf_hostname_id text,
  status         text not null default 'pending',
  cf_status      text not null default '',
  ssl_status     text not null default '',
  info           jsonb not null default '{}'::jsonb,
  verified_at    timestamptz,
  created_at     timestamptz not null default now()
);

-- دخول لوحة الأستاذ باسم مستخدم وكلمة مرور (الافتراضي admin / 0000) — مثل «وصلة»
--   الـWorker (/api/hissa/login) بيتحقق وبيعطي جلسة لحساب داخلي خاص بهالصفحة بس
--   (hissa-<page_id>@panel.libanapps.com) — ما إلو وصول لحساب الزبون ولا لباقي برامجه
create table if not exists public.hissa_panel (
  page_id      uuid primary key references public.hissa_pages(id) on delete cascade,
  username     text not null default 'admin',
  pass_hash    text not null,
  is_default   boolean not null default true,
  uid          uuid,
  fails        integer not null default 0,
  locked_until timestamptz,
  updated_at   timestamptz not null default now()
);
alter table public.hissa_panel add column if not exists wa_phone text not null default '';   -- دخول اللوحة بكود واتساب
create index if not exists hissa_panel_uid_idx on public.hissa_panel (uid);

create or replace function public.hissa_pages_panel_init()
returns trigger language plpgsql security definer set search_path = public, extensions as $$
begin
  insert into public.hissa_panel (page_id, pass_hash) values (new.id, crypt('0000', gen_salt('bf')))
  on conflict (page_id) do nothing;
  return new;
end $$;
drop trigger if exists hissa_pages_panel_init on public.hissa_pages;
create trigger hissa_pages_panel_init after insert on public.hissa_pages
  for each row execute function public.hissa_pages_panel_init();
insert into public.hissa_panel (page_id, pass_hash)
select p.id, crypt('0000', gen_salt('bf')) from public.hissa_pages p
on conflict (page_id) do nothing;

-- ============================================================
--  3) قفل الحقول
-- ============================================================
create or replace function public.hissa_pages_lock_fields()
returns trigger language plpgsql as $$
begin
  if not public.is_admin() then
    if new.slug <> old.slug then raise exception 'slug is locked'; end if;
    if new.client_id <> old.client_id then raise exception 'owner is locked'; end if;
    new.hide_brand := old.hide_brand;
  end if;
  if current_setting('hissa.sys', true) is distinct from '1' then
    new.next_code := old.next_code;
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists hissa_pages_lock on public.hissa_pages;
create trigger hissa_pages_lock before update on public.hissa_pages
  for each row execute function public.hissa_pages_lock_fields();

-- مسارات الملفات لازم تكون جوّا مجلّد الصفحة نفسها
create or replace function public.hissa_lessons_guard()
returns trigger language plpgsql as $$
declare pre text; x jsonb;
begin
  if tg_op = 'INSERT' then
    if (select count(*) from public.hissa_lessons where page_id = new.page_id) >= 2000 then
      raise exception 'lessons limit reached (2000)';
    end if;
  elsif new.page_id <> old.page_id then raise exception 'page is locked';
  end if;
  pre := 'h-' || new.page_id::text || '/';
  if new.video_path <> '' and left(new.video_path, length(pre)) <> pre then
    raise exception 'bad video path';
  end if;
  for x in select * from jsonb_array_elements(new.slides) loop
    if jsonb_typeof(x) <> 'string' or left(x #>> '{}', length(pre)) <> pre then
      raise exception 'bad slide path';
    end if;
  end loop;
  for x in select * from jsonb_array_elements(new.audios) loop
    if jsonb_typeof(x) <> 'object' or left(coalesce(x->>'p',''), length(pre)) <> pre then
      raise exception 'bad audio path';
    end if;
  end loop;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists hissa_lessons_guard on public.hissa_lessons;
create trigger hissa_lessons_guard before insert or update on public.hissa_lessons
  for each row execute function public.hissa_lessons_guard();

-- الأستاذ بيعدّل الاسم والهاتف والملاحظات والتفعيل — الرصيد والرقم عبر الدوال بس
create or replace function public.hissa_students_guard()
returns trigger language plpgsql as $$
begin
  if current_setting('hissa.sys', true) = '1' then return new; end if;
  if tg_op = 'INSERT' then raise exception 'use hissa_student_add'; end if;
  new.page_id := old.page_id; new.code := old.code; new.balance := old.balance;
  new.created_at := old.created_at;
  return new;
end $$;
drop trigger if exists hissa_students_guard on public.hissa_students;
create trigger hissa_students_guard before insert or update on public.hissa_students
  for each row execute function public.hissa_students_guard();

-- ============================================================
--  4) الصلاحيات (RLS)
-- ============================================================
create or replace function public.hissa_owned(pid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_admin()
      or (auth.uid() is not null and exists (
            select 1 from public.hissa_panel hp where hp.page_id = pid and hp.uid = auth.uid()))
      or (not public.is_portal_user() and exists (
            select 1 from public.hissa_pages p
            where p.id = pid and p.client_id = public.my_client_id()));
$$;

alter table public.hissa_pages           enable row level security;
alter table public.hissa_packages        enable row level security;
alter table public.hissa_lessons         enable row level security;
alter table public.hissa_students        enable row level security;
alter table public.hissa_student_secrets enable row level security;
alter table public.hissa_sessions        enable row level security;
alter table public.hissa_subs            enable row level security;
alter table public.hissa_payments        enable row level security;
alter table public.hissa_devices         enable row level security;
alter table public.hissa_domains         enable row level security;
alter table public.hissa_panel           enable row level security;
alter table public.hissa_2fa_tickets     enable row level security;
alter table public.hissa_bound_devices   enable row level security;

revoke all on public.hissa_student_secrets, public.hissa_sessions, public.hissa_devices, public.hissa_panel, public.hissa_2fa_tickets, public.hissa_bound_devices from anon, authenticated;
revoke all on public.hissa_pages, public.hissa_packages, public.hissa_lessons, public.hissa_students,
              public.hissa_subs, public.hissa_payments, public.hissa_domains from anon;

drop policy if exists own_hissa_pages on public.hissa_pages;
create policy own_hissa_pages on public.hissa_pages for all to authenticated
  using (public.hissa_owned(id))
  with check (public.is_admin() or public.hissa_owned(id)
              or (not public.is_portal_user() and public.owns(client_id)));

drop policy if exists own_hissa_packages on public.hissa_packages;
create policy own_hissa_packages on public.hissa_packages for all to authenticated
  using (public.hissa_owned(page_id)) with check (public.hissa_owned(page_id));

drop policy if exists own_hissa_lessons on public.hissa_lessons;
create policy own_hissa_lessons on public.hissa_lessons for all to authenticated
  using (public.hissa_owned(page_id)) with check (public.hissa_owned(page_id));

drop policy if exists own_hissa_students_sel on public.hissa_students;
create policy own_hissa_students_sel on public.hissa_students for select to authenticated
  using (public.hissa_owned(page_id));
drop policy if exists own_hissa_students_upd on public.hissa_students;
create policy own_hissa_students_upd on public.hissa_students for update to authenticated
  using (public.hissa_owned(page_id)) with check (public.hissa_owned(page_id));
drop policy if exists own_hissa_students_del on public.hissa_students;
create policy own_hissa_students_del on public.hissa_students for delete to authenticated
  using (public.hissa_owned(page_id));

drop policy if exists own_hissa_subs on public.hissa_subs;
create policy own_hissa_subs on public.hissa_subs for select to authenticated
  using (public.hissa_owned(page_id));

drop policy if exists own_hissa_payments on public.hissa_payments;
create policy own_hissa_payments on public.hissa_payments for select to authenticated
  using (public.hissa_owned(page_id));

drop policy if exists own_hissa_domains on public.hissa_domains;
create policy own_hissa_domains on public.hissa_domains for select to authenticated
  using (public.hissa_owned(page_id));

grant select, insert, update, delete on public.hissa_pages, public.hissa_packages, public.hissa_lessons to authenticated;
grant select, update, delete on public.hissa_students to authenticated;
grant select on public.hissa_subs, public.hissa_payments, public.hissa_domains to authenticated;

-- ============================================================
--  5) الترخيص والإنشاء
-- ============================================================
create or replace function public.hissa_license(pid uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare pg public.hissa_pages%rowtype; s public.subscriptions%rowtype;
begin
  select * into pg from public.hissa_pages where id = pid;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  select * into s from public.subscriptions
   where client_id = pg.client_id and product_code = 'hissa' and ref_slug = pg.slug
   order by expires_at desc limit 1;
  if not found then return jsonb_build_object('ok', false, 'reason', 'no_subscription'); end if;
  return jsonb_build_object(
    'ok',        (s.status = 'active' and s.expires_at > now()),
    'reason',    case when s.status <> 'active' then 'suspended'
                      when s.expires_at <= now() then 'expired' else 'active' end,
    'plan',      s.plan, 'trial', (s.plan = 'trial'), 'expires_at', s.expires_at,
    'subscription_id', s.id,
    'days_left', greatest(0, ceil(extract(epoch from (s.expires_at - now()))/86400))::int);
end $$;

create or replace function public.hissa_slug_available(p_slug text)
returns boolean language sql stable security definer set search_path = public as $$
  select lower(trim(coalesce(p_slug,''))) ~ '^[a-z0-9][a-z0-9-]{1,30}$'
     and lower(trim(p_slug)) not in ('admin','api','login','signup','account','super','libanapps','support','help','www','img','assets')
     and not exists (select 1 from public.hissa_pages where slug = lower(trim(p_slug)))
     and not exists (select 1 from public.subscriptions
                     where product_code = 'hissa' and ref_slug = lower(trim(p_slug)));
$$;

create or replace function public._make_hissa_page(p_client uuid, p_slug text, p_name text)
returns public.hissa_pages language plpgsql security definer set search_path = public as $$
declare c public.clients%rowtype; pg public.hissa_pages; ph text;
begin
  select * into c from public.clients where id = p_client;
  ph := regexp_replace(coalesce(c.phone,''),'\D','','g');
  insert into public.hissa_pages (client_id, slug, title, whatsapp, whish_number)
  values (p_client, p_slug, left(coalesce(nullif(trim(p_name),''), p_slug), 80), ph, ph)
  returning * into pg;
  -- باقة جاهزة كمثال (بيعدّلها الأستاذ أو بيحذفها)
  insert into public.hissa_packages (page_id, name, description, price, period, sort)
  values (pg.id, 'الباقة الكاملة', 'كل الدروس: نصوص، فيديوهات وعروض', 10, 'month', 1);
  return pg;
end $$;
revoke all on function public._make_hissa_page(uuid, text, text) from public, anon, authenticated;

create or replace function public.admin_new_hissa(
  p_client uuid, p_slug text, p_biz text, p_days integer, p_price numeric default 0
) returns jsonb language plpgsql security definer set search_path = public as $$
declare v_slug text; pg public.hissa_pages; s public.subscriptions;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  v_slug := lower(trim(coalesce(p_slug,'')));
  if v_slug !~ '^[a-z0-9][a-z0-9-]{1,30}$' then raise exception 'invalid slug'; end if;
  if not public.hissa_slug_available(v_slug) then raise exception 'slug taken'; end if;
  pg := public._make_hissa_page(p_client, v_slug, p_biz);
  insert into public.subscriptions (client_id, product_code, key, plan, expires_at, price_usd, ref_slug, notes)
  values (p_client, 'hissa', public.gen_license_key('hissa'),
          case when p_days <= 7 then 'trial' when p_days <= 31 then 'monthly' else 'yearly' end,
          now() + make_interval(days => greatest(1, p_days)),
          coalesce(p_price,0), v_slug, 'إصدار يدوي')
  returning * into s;
  return jsonb_build_object('ok', true, 'key', s.key, 'expires_at', s.expires_at, 'slug', v_slug);
end $$;

create or replace function public.start_hissa_trial(p_slug text, p_biz text default '')
returns jsonb language plpgsql security definer set search_path = public as $$
declare cid uuid; v_slug text; d integer; s public.subscriptions; pg public.hissa_pages;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select id into cid from public.clients where user_id = auth.uid();
  if cid is null then raise exception 'complete your profile first'; end if;
  if exists (select 1 from public.subscriptions where client_id = cid and product_code = 'hissa') then
    return jsonb_build_object('ok', false, 'reason', 'لديك اشتراك أو تجربة سابقة لهذا البرنامج');
  end if;
  v_slug := lower(trim(coalesce(p_slug,'')));
  if v_slug !~ '^[a-z0-9][a-z0-9-]{1,30}$' then
    return jsonb_build_object('ok', false, 'reason', 'يجب أن يكون الرابط بأحرف إنكليزية وأرقام وشَرطة، بطول بين 2 و31 حرفًا');
  end if;
  if not public.hissa_slug_available(v_slug) then
    return jsonb_build_object('ok', false, 'reason', 'هذا الرابط محجوز — اختر رابطًا آخر');
  end if;
  select coalesce(trial_days, 7) into d from public.products where code = 'hissa';
  if coalesce(d,0) <= 0 then
    return jsonb_build_object('ok', false, 'reason', 'التجربة المجانية غير متاحة حاليًا لهذا البرنامج');
  end if;
  pg := public._make_hissa_page(cid, v_slug, p_biz);
  insert into public.subscriptions (client_id, product_code, key, plan, expires_at, price_usd, ref_slug, notes)
  values (cid, 'hissa', public.gen_license_key('hissa'), 'trial',
          now() + make_interval(days => d), 0, v_slug, 'تجربة مجانية')
  returning * into s;
  return jsonb_build_object('ok', true, 'key', s.key, 'expires_at', s.expires_at,
                            'days', d, 'slug', v_slug, 'subscription_id', s.id);
end $$;

-- اشتراك بدون صفحة (بعد الشراء بـWhish) — منبني الصفحة أول ما تنفتح اللوحة
create or replace function public.ensure_hissa(p_slug text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_slug text; pg public.hissa_pages; cid uuid; s public.subscriptions; biz text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  v_slug := lower(trim(coalesce(p_slug,'')));
  select * into pg from public.hissa_pages where slug = v_slug;
  if found then
    if not public.hissa_owned(pg.id) then raise exception 'not allowed'; end if;
    return to_jsonb(pg);
  end if;
  cid := public.my_client_id();
  if cid is null then raise exception 'no client'; end if;
  select * into s from public.subscriptions
   where client_id = cid and product_code = 'hissa' and ref_slug = v_slug limit 1;
  if not found then raise exception 'no subscription for this page'; end if;
  select biz_name into biz from public.purchases
   where client_id = cid and product_code = 'hissa' and slug = v_slug order by id desc limit 1;
  select * into pg from public._make_hissa_page(cid, v_slug, coalesce(biz,''));
  return to_jsonb(pg);
end $$;

-- كود التفعيل (لصاحب الصفحة أو حساب اللوحة فقط)
create or replace function public.hissa_license_key(pid uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare pg public.hissa_pages%rowtype; s public.subscriptions%rowtype;
begin
  if not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  select * into pg from public.hissa_pages where id = pid;
  select * into s from public.subscriptions
   where client_id = pg.client_id and product_code = 'hissa' and ref_slug = pg.slug
   order by expires_at desc limit 1;
  if not found then return jsonb_build_object('key', null); end if;
  return jsonb_build_object('key', s.key, 'plan', s.plan, 'expires_at', s.expires_at, 'status', s.status);
end $$;

-- ===== دخول اللوحة (الـWorker فقط) =====
create or replace function public.hissa_panel_login(p_slug text, p_user text, p_pass text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare pg public.hissa_pages%rowtype; lp public.hissa_panel%rowtype;
begin
  select * into pg from public.hissa_pages where slug = lower(trim(coalesce(p_slug,'')));
  if not found then return jsonb_build_object('ok', false, 'reason', 'bad'); end if;
  select * into lp from public.hissa_panel where page_id = pg.id for update;
  if not found then
    insert into public.hissa_panel (page_id, pass_hash) values (pg.id, crypt('0000', gen_salt('bf')))
    returning * into lp;
  end if;
  if lp.locked_until is not null and lp.locked_until > now() then
    return jsonb_build_object('ok', false, 'reason', 'locked',
      'minutes', ceil(extract(epoch from (lp.locked_until - now())) / 60)::int);
  end if;
  if lower(trim(coalesce(p_user,''))) <> lower(lp.username)
     or lp.pass_hash <> crypt(coalesce(p_pass,''), lp.pass_hash) then
    update public.hissa_panel
       set fails = case when lp.fails + 1 >= 10 then 0 else lp.fails + 1 end,
           locked_until = case when lp.fails + 1 >= 10 then now() + interval '15 minutes' else null end
     where page_id = pg.id;
    return jsonb_build_object('ok', false, 'reason', 'bad', 'left', greatest(0, 9 - lp.fails));
  end if;
  update public.hissa_panel set fails = 0, locked_until = null where page_id = pg.id;
  return jsonb_build_object('ok', true, 'page_id', pg.id, 'uid', lp.uid, 'slug', pg.slug);
end $$;
revoke all on function public.hissa_panel_login(text, text, text) from public, anon, authenticated;
grant execute on function public.hissa_panel_login(text, text, text) to service_role;

create or replace function public.hissa_panel_set_uid(p_page uuid, p_uid uuid)
returns void language sql security definer set search_path = public as $$
  update public.hissa_panel set uid = p_uid where page_id = p_page;
$$;
revoke all on function public.hissa_panel_set_uid(uuid, uuid) from public, anon, authenticated;
grant execute on function public.hissa_panel_set_uid(uuid, uuid) to service_role;

create or replace function public.hissa_panel_info(p_page uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare lp public.hissa_panel%rowtype;
begin
  if not public.hissa_owned(p_page) then return null; end if;
  select * into lp from public.hissa_panel where page_id = p_page;
  return jsonb_build_object('username', coalesce(lp.username, 'admin'),
                            'is_default', coalesce(lp.is_default, true),
                            'wa_phone', coalesce(lp.wa_phone, ''),
                            'is_panel', (auth.uid() is not null and lp.uid = auth.uid()));
end $$;

-- تغيير اسم المستخدم/كلمة المرور. حساب اللوحة لازم يكتب كلمة المرور الحالية.
create or replace function public.hissa_panel_password(p_page uuid, p_current text, p_new text, p_username text default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare lp public.hissa_panel%rowtype; is_panel boolean; un text;
begin
  if not public.hissa_owned(p_page) then raise exception 'not allowed'; end if;
  if char_length(coalesce(p_new,'')) < 4 then return jsonb_build_object('ok', false, 'reason', 'short'); end if;
  un := lower(trim(coalesce(nullif(trim(p_username),''), 'admin')));
  if un !~ '^[a-z0-9._-]{3,30}$' then return jsonb_build_object('ok', false, 'reason', 'bad_username'); end if;
  select * into lp from public.hissa_panel where page_id = p_page for update;
  if not found then
    insert into public.hissa_panel (page_id, pass_hash) values (p_page, crypt('0000', gen_salt('bf')))
    returning * into lp;
  end if;
  is_panel := (auth.uid() is not null and lp.uid = auth.uid());
  if is_panel and lp.pass_hash <> crypt(coalesce(p_current,''), lp.pass_hash) then
    return jsonb_build_object('ok', false, 'reason', 'current');
  end if;
  update public.hissa_panel
     set username = un, pass_hash = crypt(p_new, gen_salt('bf')), is_default = (p_new = '0000'),
         fails = 0, locked_until = null, updated_at = now()
   where page_id = p_page;
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================
--  6) مساعدات داخلية
-- ============================================================
create or replace function public._hissa_days(p_period text)
returns integer language sql immutable as $$
  select case p_period when 'week' then 7 when 'quarter' then 90 when 'year' then 365 else 30 end;
$$;

create or replace function public._hissa_phone(p text)
returns text language sql immutable as $$
  -- أرقام فقط؛ 03xxxxxx / 71xxxxxx لبنانية بتصير 961…
  select case
    when d ~ '^00' then substr(d, 3)
    when d ~ '^0[0-9]{7}$' then '961' || substr(d, 2)
    when d ~ '^[0-9]{8}$' and d ~ '^(3|7|8)' then '961' || d
    else d end
  from (select regexp_replace(coalesce(p,''), '\D', '', 'g') as d) x;
$$;

create or replace function public._hissa_session(p_token text)
returns uuid language plpgsql security definer set search_path = public, extensions as $$
declare sid uuid; h text;
begin
  h := encode(digest(coalesce(p_token,''),'sha256'),'hex');
  select s.student_id into sid from public.hissa_sessions s
   where s.token_hash = h and s.expires_at > now() limit 1;
  if sid is not null then
    update public.hissa_sessions set last_seen = now()
     where token_hash = h and last_seen < now() - interval '5 minutes';
  end if;
  return sid;
end $$;
revoke all on function public._hissa_session(text) from public, anon, authenticated;

-- الأنواع المتاحة للتلميذ حالياً (من اشتراكاته الفعّالة)
create or replace function public._hissa_access(p_student uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'text',   coalesce(bool_or(inc_text), false),
    'video',  coalesce(bool_or(inc_video), false),
    'slides', coalesce(bool_or(inc_slides), false),
    'audio',  coalesce(bool_or(inc_audio), false),
    'until',  max(expires_at))
  from public.hissa_subs
  where student_id = p_student and status = 'active' and expires_at > now();
$$;
revoke all on function public._hissa_access(uuid) from public, anon, authenticated;

-- تفعيل/تمديد باقة: نفس الباقة الفعّالة بتتمدد، غير هيك اشتراك جديد
create or replace function public._hissa_activate(p_student uuid, p_package uuid, p_source text, p_price numeric)
returns public.hissa_subs language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; pk public.hissa_packages%rowtype; s public.hissa_subs;
        d integer;
begin
  select * into st from public.hissa_students where id = p_student;
  select * into pk from public.hissa_packages where id = p_package and page_id = st.page_id;
  if not found then raise exception 'package not found'; end if;
  d := public._hissa_days(pk.period);
  select * into s from public.hissa_subs
   where student_id = p_student and package_id = p_package and status = 'active' and expires_at > now()
   order by expires_at desc limit 1 for update;
  if found then
    update public.hissa_subs
       set expires_at = expires_at + make_interval(days => d),
           price = price + coalesce(p_price,0),
           inc_text = pk.inc_text, inc_video = pk.inc_video, inc_slides = pk.inc_slides, inc_audio = pk.inc_audio,
           package_name = pk.name
     where id = s.id returning * into s;
  else
    insert into public.hissa_subs (page_id, student_id, package_id, package_name, inc_text, inc_video, inc_slides, inc_audio,
                                   price, expires_at, source)
    values (st.page_id, p_student, pk.id, pk.name, pk.inc_text, pk.inc_video, pk.inc_slides, pk.inc_audio,
            coalesce(p_price,0), now() + make_interval(days => d), p_source)
    returning * into s;
  end if;
  return s;
end $$;
revoke all on function public._hissa_activate(uuid, uuid, text, numeric) from public, anon, authenticated;

-- إذا التلميذ طالب باقة ورصيده بيكفّي: منخصم ومنفعّل
create or replace function public._hissa_try_want(p_student uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; pk public.hissa_packages%rowtype;
begin
  select * into st from public.hissa_students where id = p_student for update;
  if st.want_package is null then return false; end if;
  select * into pk from public.hissa_packages where id = st.want_package and is_active;
  if not found then return false; end if;
  if st.balance < pk.price then return false; end if;
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set balance = balance - pk.price, want_package = null where id = st.id;
  perform public._hissa_activate(st.id, pk.id, 'balance', pk.price);
  return true;
end $$;
revoke all on function public._hissa_try_want(uuid) from public, anon, authenticated;

create or replace function public._hissa_new_student(p_page uuid, p_name text, p_phone text, p_password text)
returns public.hissa_students language plpgsql security definer set search_path = public, extensions as $$
declare st public.hissa_students; c integer; ph text;
begin
  ph := public._hissa_phone(p_phone);
  if ph !~ '^[0-9]{6,15}$' or ph like '972%' then raise exception 'bad_phone'; end if;
  if char_length(trim(coalesce(p_name,''))) < 2 then raise exception 'bad_name'; end if;
  if length(coalesce(p_password,'')) < 6 then raise exception 'short_password'; end if;
  if exists (select 1 from public.hissa_students where page_id = p_page and phone = ph) then
    raise exception 'phone_taken';
  end if;
  perform set_config('hissa.sys', '1', true);
  update public.hissa_pages set next_code = next_code + 1 where id = p_page returning next_code - 1 into c;
  insert into public.hissa_students (page_id, code, full_name, phone)
  values (p_page, c, left(trim(p_name), 80), ph) returning * into st;
  insert into public.hissa_student_secrets (student_id, password_hash)
  values (st.id, crypt(p_password, gen_salt('bf', 8)));
  return st;
end $$;
revoke all on function public._hissa_new_student(uuid, text, text, text) from public, anon, authenticated;

drop function if exists public._hissa_open_session(uuid, text);
drop function if exists public._hissa_open_session(uuid, text, text);
drop function if exists public._hissa_finish_login(uuid, text, text);

-- ربط الجهاز: جهاز معروف ✓ — جهاز جديد بينربط إذا في محل — غير هيك بينرفض (device_limit)
create or replace function public._hissa_bind(p_student uuid, p_device text, p_label text)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare mx integer; n integer; h text;
begin
  if coalesce(length(p_device),0) < 16 then raise exception 'device_required'; end if;
  h := encode(digest('hissa-dev|' || p_device,'sha256'),'hex');
  update public.hissa_bound_devices set last_seen = now(), label = left(coalesce(nullif(p_label,''), label), 80)
   where student_id = p_student and device_hash = h;
  if found then return h; end if;
  select p.max_devices into mx from public.hissa_pages p
    join public.hissa_students s on s.page_id = p.id where s.id = p_student;
  select count(*) into n from public.hissa_bound_devices where student_id = p_student;
  if n >= coalesce(mx, 2) then raise exception 'device_limit'; end if;
  insert into public.hissa_bound_devices (student_id, device_hash, label)
  values (p_student, h, left(coalesce(p_label,''), 80));
  return h;
end $$;
revoke all on function public._hissa_bind(uuid, text, text) from public, anon, authenticated;

create or replace function public._hissa_open_session(p_student uuid, p_label text, p_via text, p_device text)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare tok text; h text;
begin
  h := public._hissa_bind(p_student, p_device, p_label);
  delete from public.hissa_sessions where student_id = p_student and (expires_at < now() or device_hash = h);
  tok := encode(gen_random_bytes(24),'hex');
  insert into public.hissa_sessions (token_hash, student_id, label, via, device_hash)
  values (encode(digest(tok,'sha256'),'hex'), p_student, left(coalesce(p_label,''), 80),
          case when p_via = 'wa' then 'wa' else 'pw' end, h);
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set last_login = now() where id = p_student;
  return tok;
end $$;
revoke all on function public._hissa_open_session(uuid, text, text, text) from public, anon, authenticated;

-- بعد كلمة المرور / كود واتساب: فحص الجهاز أولاً، وإذا التحقق بخطوتين مفعّل منرجّع تذكرة بدل الجلسة
create or replace function public._hissa_finish_login(p_student uuid, p_label text, p_via text, p_device text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare on2 boolean; tk text; mx integer; n integer;
begin
  if coalesce(length(p_device),0) < 16 then return jsonb_build_object('ok', false, 'reason', 'device_required'); end if;
  if not exists (select 1 from public.hissa_bound_devices where student_id = p_student
                  and device_hash = encode(digest('hissa-dev|' || p_device,'sha256'),'hex')) then
    select p.max_devices into mx from public.hissa_pages p join public.hissa_students s on s.page_id = p.id where s.id = p_student;
    select count(*) into n from public.hissa_bound_devices where student_id = p_student;
    if n >= coalesce(mx, 2) then return jsonb_build_object('ok', false, 'reason', 'device_limit', 'max', coalesce(mx,2)); end if;
  end if;
  select coalesce(totp_on, false) into on2 from public.hissa_student_secrets where student_id = p_student;
  if coalesce(on2, false) then
    delete from public.hissa_2fa_tickets where expires_at < now();
    tk := encode(gen_random_bytes(24),'hex');
    insert into public.hissa_2fa_tickets (ticket_hash, student_id, label, via, device)
    values (encode(digest(tk,'sha256'),'hex'), p_student, left(coalesce(p_label,''),80), p_via, p_device);
    return jsonb_build_object('ok', false, 'reason', 'need_2fa', 'ticket', tk);
  end if;
  return jsonb_build_object('ok', true, 'token', public._hissa_open_session(p_student, p_label, p_via, p_device));
end $$;
revoke all on function public._hissa_finish_login(uuid, text, text, text) from public, anon, authenticated;

-- ============================================================
--  7) لوحة الأستاذ
-- ============================================================
create or replace function public.hissa_dashboard(p_page uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare pg public.hissa_pages%rowtype; m timestamptz;
begin
  if not public.hissa_owned(p_page) then raise exception 'not allowed'; end if;
  select * into pg from public.hissa_pages where id = p_page;
  m := date_trunc('month', now() at time zone 'Asia/Beirut') at time zone 'Asia/Beirut';
  return jsonb_build_object(
    'students',      (select count(*) from public.hissa_students where page_id = p_page),
    'subscribers',   (select count(distinct student_id) from public.hissa_subs
                       where page_id = p_page and status = 'active' and expires_at > now()),
    'expiring',      (select count(distinct student_id) from public.hissa_subs
                       where page_id = p_page and status = 'active' and expires_at between now() and now() + interval '3 days'),
    'waiting',       (select count(*) from public.hissa_students where page_id = p_page and want_package is not null),
    'unmatched',     (select count(*) from public.hissa_payments where page_id = p_page and status = 'unmatched'),
    'month_income',  (select coalesce(sum(amount),0) from public.hissa_payments
                       where page_id = p_page and status = 'matched' and created_at >= m),
    'lessons',       (select jsonb_build_object('text', count(*) filter (where kind='text'),
                                                'video', count(*) filter (where kind='video'),
                                                'slides', count(*) filter (where kind='slides'),
                                                'audio', count(*) filter (where kind='audio'))
                        from public.hissa_lessons where page_id = p_page),
    'devices',       (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'label', label, 'is_active', is_active,
                                      'last_seen', last_seen, 'last_app', last_app, 'created_at', created_at)
                                      order by created_at), '[]'::jsonb)
                        from public.hissa_devices where page_id = p_page),
    'currency', pg.currency);
end $$;

create or replace function public.hissa_student_add(p_page uuid, p_name text, p_phone text, p_password text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students;
begin
  if not public.hissa_owned(p_page) then raise exception 'not allowed'; end if;
  st := public._hissa_new_student(p_page, p_name, p_phone, p_password);
  return jsonb_build_object('ok', true, 'id', st.id, 'code', st.code, 'phone', st.phone);
end $$;

create or replace function public.hissa_student_set_password(p_student uuid, p_password text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare pid uuid;
begin
  select page_id into pid from public.hissa_students where id = p_student;
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  if length(coalesce(p_password,'')) < 6 then raise exception 'short_password'; end if;
  insert into public.hissa_student_secrets (student_id, password_hash)
  values (p_student, crypt(p_password, gen_salt('bf', 8)))
  on conflict (student_id) do update set password_hash = excluded.password_hash,
    failed_count = 0, locked_until = null, updated_at = now();
  delete from public.hissa_sessions where student_id = p_student;
  return jsonb_build_object('ok', true);
end $$;

-- تسجيل خروج التلميذ من كل الأجهزة
create or replace function public.hissa_student_kick(p_student uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid; n integer;
begin
  select page_id into pid from public.hissa_students where id = p_student;
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  delete from public.hissa_sessions where student_id = p_student;
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'removed', n);
end $$;

create or replace function public.hissa_student_devices(p_student uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare pid uuid;
begin
  select page_id into pid from public.hissa_students where id = p_student;
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'label', d.label, 'created_at', d.created_at,
                     'last_seen', d.last_seen,
                     'online', exists (select 1 from public.hissa_sessions x where x.student_id = p_student
                                        and x.device_hash = d.device_hash and x.expires_at > now()))
                   order by d.created_at) from public.hissa_bound_devices d
                   where d.student_id = p_student), '[]'::jsonb);
end $$;

-- فك جهاز (التلميذ غيّر تلفونو): بينحذف الربط وبيطلع من هالجهاز
create or replace function public.hissa_device_unbind(p_device uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare d public.hissa_bound_devices%rowtype; pid uuid;
begin
  select * into d from public.hissa_bound_devices where id = p_device;
  if not found then raise exception 'not found'; end if;
  select page_id into pid from public.hissa_students where id = d.student_id;
  if not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  delete from public.hissa_sessions where student_id = d.student_id and device_hash = d.device_hash;
  delete from public.hissa_bound_devices where id = d.id;
  return jsonb_build_object('ok', true);
end $$;

-- فك كل أجهزة التلميذ
create or replace function public.hissa_student_unbind_all(p_student uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid; n integer;
begin
  select page_id into pid from public.hissa_students where id = p_student;
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  delete from public.hissa_sessions where student_id = p_student;
  delete from public.hissa_bound_devices where student_id = p_student;
  get diagnostics n = row_count;
  return jsonb_build_object('ok', true, 'removed', n);
end $$;

-- اشتراك يدوي من الأستاذ (p_charge = يخصم من رصيد التلميذ)
create or replace function public.hissa_grant(p_student uuid, p_package uuid, p_charge boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; pk public.hissa_packages%rowtype; s public.hissa_subs;
begin
  select * into st from public.hissa_students where id = p_student for update;
  if not found or not public.hissa_owned(st.page_id) then raise exception 'not allowed'; end if;
  select * into pk from public.hissa_packages where id = p_package and page_id = st.page_id;
  if not found then raise exception 'package not found'; end if;
  perform set_config('hissa.sys', '1', true);
  if p_charge then
    if st.balance < pk.price then raise exception 'insufficient_balance'; end if;
    update public.hissa_students set balance = balance - pk.price where id = st.id;
  end if;
  if st.want_package = pk.id then update public.hissa_students set want_package = null where id = st.id; end if;
  s := public._hissa_activate(st.id, pk.id, case when p_charge then 'balance' else 'manual' end,
                              case when p_charge then pk.price else 0 end);
  return jsonb_build_object('ok', true, 'expires_at', s.expires_at);
end $$;

create or replace function public.hissa_sub_cancel(p_sub uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid;
begin
  select page_id into pid from public.hissa_subs where id = p_sub;
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  update public.hissa_subs set status = 'cancelled' where id = p_sub;
  return jsonb_build_object('ok', true);
end $$;

-- دفعة يدوية (كاش…) أو تصحيح رصيد (بالسالب)
create or replace function public.hissa_credit(p_student uuid, p_amount numeric, p_note text default '')
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; act boolean; pg public.hissa_pages%rowtype;
begin
  select * into st from public.hissa_students where id = p_student;
  if not found or not public.hissa_owned(st.page_id) then raise exception 'not allowed'; end if;
  if coalesce(p_amount,0) = 0 then raise exception 'bad_amount'; end if;
  if st.balance + p_amount < 0 then raise exception 'insufficient_balance'; end if;
  select * into pg from public.hissa_pages where id = st.page_id;
  insert into public.hissa_payments (page_id, student_id, amount, orig_amount, orig_currency, source, note, status)
  values (st.page_id, st.id, p_amount, p_amount, pg.currency, 'manual', left(coalesce(p_note,''), 300), 'matched');
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set balance = balance + p_amount where id = st.id;
  act := public._hissa_try_want(st.id);
  return jsonb_build_object('ok', true, 'activated', act);
end $$;

-- ربط دفعة ما انعرف صاحبها بتلميذ
create or replace function public.hissa_assign_payment(p_payment uuid, p_student uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare py public.hissa_payments%rowtype; st public.hissa_students%rowtype; act boolean;
begin
  select * into py from public.hissa_payments where id = p_payment for update;
  if not found or not public.hissa_owned(py.page_id) then raise exception 'not allowed'; end if;
  if py.status <> 'unmatched' then raise exception 'already_assigned'; end if;
  select * into st from public.hissa_students where id = p_student and page_id = py.page_id;
  if not found then raise exception 'student not found'; end if;
  update public.hissa_payments set student_id = st.id, status = 'matched' where id = py.id;
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set balance = balance + py.amount where id = st.id;
  act := public._hissa_try_want(st.id);
  return jsonb_build_object('ok', true, 'activated', act);
end $$;

create or replace function public.hissa_ignore_payment(p_payment uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid;
begin
  select page_id into pid from public.hissa_payments where id = p_payment and status = 'unmatched';
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  update public.hissa_payments set status = 'ignored' where id = p_payment;
  return jsonb_build_object('ok', true);
end $$;

-- ربط تلفون Whish Auto: بيرجّع token + secret مرّة وحدة بس (للـQR)
create or replace function public.hissa_whish_pair(p_page uuid, p_label text default '')
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare tok text; sec text; d public.hissa_devices;
begin
  if not public.hissa_owned(p_page) then raise exception 'not allowed'; end if;
  if (select count(*) from public.hissa_devices where page_id = p_page) >= 5 then
    raise exception 'devices_limit';
  end if;
  tok := 'hd_' || encode(gen_random_bytes(18),'hex');
  sec := encode(gen_random_bytes(32),'hex');
  insert into public.hissa_devices (page_id, token, secret, label)
  values (p_page, tok, sec, left(coalesce(nullif(trim(p_label),''), 'تلفون Whish'), 60))
  returning * into d;
  return jsonb_build_object('ok', true, 'id', d.id, 'token', tok, 'secret', sec);
end $$;

create or replace function public.hissa_whish_unpair(p_device uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid;
begin
  select page_id into pid from public.hissa_devices where id = p_device;
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  delete from public.hissa_devices where id = p_device;
  return jsonb_build_object('ok', true);
end $$;

-- ============================================================
--  8) صفحة التلميذ (بدون حساب Supabase)
-- ============================================================
create or replace function public.hissa_public(p_slug text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare pg public.hissa_pages%rowtype; lic jsonb;
begin
  select * into pg from public.hissa_pages where slug = lower(trim(coalesce(p_slug,'')));
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  lic := public.hissa_license(pg.id);
  if not pg.is_active or not coalesce((lic->>'ok')::boolean, false) then
    return jsonb_build_object('ok', false,
      'reason', case when not pg.is_active then 'inactive' else lic->>'reason' end,
      'page', jsonb_build_object('title', pg.title, 'slug', pg.slug, 'default_lang', pg.default_lang));
  end if;
  return jsonb_build_object('ok', true,
    'page', jsonb_build_object(
      'id', pg.id, 'slug', pg.slug, 'title', pg.title, 'subtitle', pg.subtitle, 'bio', pg.bio,
      'avatar_url', pg.avatar_url, 'cover_url', pg.cover_url, 'color', pg.color,
      'default_lang', pg.default_lang, 'currency', pg.currency,
      'whish_number', pg.whish_number, 'whish_name', pg.whish_name, 'pay_note', pg.pay_note,
      'whatsapp', pg.whatsapp, 'allow_signup', pg.allow_signup, 'wm_opacity', pg.wm_opacity,
      'hide_brand', pg.hide_brand,
      'auto_pay', exists (select 1 from public.hissa_devices d where d.page_id = pg.id and d.is_active)),
    'packages', coalesce((select jsonb_agg(jsonb_build_object(
        'id', k.id, 'name', k.name, 'description', k.description, 'price', k.price, 'period', k.period,
        'inc_text', k.inc_text, 'inc_video', k.inc_video, 'inc_slides', k.inc_slides, 'inc_audio', k.inc_audio) order by k.sort, k.created_at)
      from public.hissa_packages k where k.page_id = pg.id and k.is_active), '[]'::jsonb),
    'lessons', coalesce((select jsonb_agg(jsonb_build_object(
        'id', l.id, 'section', l.section, 'kind', l.kind, 'title', l.title, 'summary', l.summary,
        'is_free', l.is_free, 'pages', jsonb_array_length(l.slides), 'clips', jsonb_array_length(l.audios),
        'ready', case l.kind when 'video' then l.video_path <> '' when 'slides' then jsonb_array_length(l.slides) > 0
                             when 'audio' then jsonb_array_length(l.audios) > 0
                             else l.body <> '' end) order by l.sort, l.created_at)
      from public.hissa_lessons l where l.page_id = pg.id and l.is_active), '[]'::jsonb));
end $$;

drop function if exists public.hissa_signup(text, text, text, text, text);
create or replace function public.hissa_signup(p_slug text, p_name text, p_phone text, p_password text, p_label text default '', p_device text default '')
returns jsonb language plpgsql security definer set search_path = public as $$
declare pg public.hissa_pages%rowtype; st public.hissa_students; tok text;
begin
  select * into pg from public.hissa_pages where slug = lower(trim(coalesce(p_slug,'')));
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if not pg.is_active or not (public.hissa_license(pg.id)->>'ok')::boolean then
    return jsonb_build_object('ok', false, 'reason', 'page_inactive');
  end if;
  if not pg.allow_signup then return jsonb_build_object('ok', false, 'reason', 'signup_closed'); end if;
  if coalesce(length(p_device),0) < 16 then return jsonb_build_object('ok', false, 'reason', 'device_required'); end if;
  begin
    st := public._hissa_new_student(pg.id, p_name, p_phone, p_password);
  exception when others then
    if sqlerrm in ('bad_phone','bad_name','short_password','phone_taken') then
      return jsonb_build_object('ok', false, 'reason', sqlerrm);
    end if;
    raise;
  end;
  tok := public._hissa_open_session(st.id, p_label, 'pw', p_device);
  return jsonb_build_object('ok', true, 'token', tok, 'code', st.code);
end $$;

drop function if exists public.hissa_login(text, text, text, text);
create or replace function public.hissa_login(p_slug text, p_phone text, p_password text, p_label text default '', p_device text default '')
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare pg public.hissa_pages%rowtype; st public.hissa_students%rowtype;
        sc public.hissa_student_secrets%rowtype; tok text;
begin
  select * into pg from public.hissa_pages where slug = lower(trim(coalesce(p_slug,'')));
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if not pg.is_active or not (public.hissa_license(pg.id)->>'ok')::boolean then
    return jsonb_build_object('ok', false, 'reason', 'page_inactive');
  end if;
  if position('@' in coalesce(p_phone,'')) > 0 then
    select * into st from public.hissa_students where page_id = pg.id and email <> '' and lower(email) = lower(trim(p_phone));
  else
    select * into st from public.hissa_students where page_id = pg.id and phone = public._hissa_phone(p_phone);
  end if;
  if not found then perform pg_sleep(0.4); return jsonb_build_object('ok', false, 'reason', 'bad_login'); end if;
  select * into sc from public.hissa_student_secrets where student_id = st.id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'bad_login'); end if;
  if sc.locked_until is not null and sc.locked_until > now() then
    return jsonb_build_object('ok', false, 'reason', 'locked',
      'minutes', ceil(extract(epoch from (sc.locked_until - now()))/60)::int);
  end if;
  if sc.password_hash <> crypt(coalesce(p_password,''), sc.password_hash) then
    update public.hissa_student_secrets
       set failed_count = failed_count + 1,
           locked_until = case when failed_count + 1 >= 6 then now() + interval '15 minutes' end
     where student_id = st.id;
    return jsonb_build_object('ok', false, 'reason', 'bad_login');
  end if;
  if not st.is_active then return jsonb_build_object('ok', false, 'reason', 'student_inactive'); end if;
  update public.hissa_student_secrets set failed_count = 0, locked_until = null where student_id = st.id;
  return public._hissa_finish_login(st.id, p_label, 'pw', p_device);
end $$;

create or replace function public.hissa_logout(p_token text)
returns void language sql security definer set search_path = public, extensions as $$
  delete from public.hissa_sessions where token_hash = encode(digest(coalesce(p_token,''),'sha256'),'hex');
$$;

-- جلسة صالحة + التلميذ مفعّل + الصفحة مفعّلة
create or replace function public._hissa_student(p_token text)
returns public.hissa_students language plpgsql security definer set search_path = public as $$
declare sid uuid; st public.hissa_students%rowtype;
begin
  sid := public._hissa_session(p_token);
  if sid is null then raise exception 'session'; end if;
  select * into st from public.hissa_students where id = sid;
  if not st.is_active then raise exception 'student_inactive'; end if;
  if not exists (select 1 from public.hissa_pages where id = st.page_id and is_active)
     or not (public.hissa_license(st.page_id)->>'ok')::boolean then
    raise exception 'page_inactive';
  end if;
  return st;
end $$;
revoke all on function public._hissa_student(text) from public, anon, authenticated;

create or replace function public.hissa_me(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype;
begin
  begin st := public._hissa_student(p_token);
  exception when others then
    if sqlerrm in ('session','student_inactive','page_inactive') then return jsonb_build_object('ok', false, 'reason', sqlerrm); end if;
    raise;
  end;
  return jsonb_build_object('ok', true,
    'student', jsonb_build_object('id', st.id, 'code', st.code, 'full_name', st.full_name, 'phone', st.phone,
                                  'balance', st.balance, 'want_package', st.want_package, 'page_id', st.page_id,
                                  'email', st.email,
                                  'totp_on', coalesce((select totp_on from public.hissa_student_secrets where student_id = st.id), false)),
    'access', public._hissa_access(st.id),
    'subs', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'package_id', s.package_id, 'package_name', s.package_name,
               'inc_text', s.inc_text, 'inc_video', s.inc_video, 'inc_slides', s.inc_slides, 'inc_audio', s.inc_audio,
               'expires_at', s.expires_at) order by s.expires_at desc)
             from public.hissa_subs s where s.student_id = st.id and s.status = 'active' and s.expires_at > now()), '[]'::jsonb),
    'payments', coalesce((select jsonb_agg(x order by (x->>'created_at') desc) from (
               select jsonb_build_object('amount', p.amount, 'source', p.source, 'created_at', p.created_at) x
               from public.hissa_payments p where p.student_id = st.id and p.status = 'matched'
               order by p.created_at desc limit 10) q), '[]'::jsonb));
end $$;

-- التلميذ بيختار باقة: إذا الرصيد بيكفّي بتتفعّل فوراً، غير هيك بتضل «بانتظار الدفع»
create or replace function public.hissa_subscribe(p_token text, p_package uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; pk public.hissa_packages%rowtype; act boolean;
begin
  begin st := public._hissa_student(p_token);
  exception when others then
    if sqlerrm in ('session','student_inactive','page_inactive') then return jsonb_build_object('ok', false, 'reason', sqlerrm); end if;
    raise;
  end;
  select * into pk from public.hissa_packages where id = p_package and page_id = st.page_id and is_active;
  if not found then return jsonb_build_object('ok', false, 'reason', 'package_not_found'); end if;
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set want_package = pk.id where id = st.id;
  act := public._hissa_try_want(st.id);
  select * into st from public.hissa_students where id = st.id;
  return jsonb_build_object('ok', true, 'activated', act, 'balance', st.balance,
                            'need', greatest(0, pk.price - st.balance), 'price', pk.price);
end $$;

create or replace function public.hissa_cancel_want(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype;
begin
  st := public._hissa_student(p_token);
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set want_package = null where id = st.id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.hissa_change_password(p_token text, p_old text, p_new text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare sid uuid; sc public.hissa_student_secrets%rowtype; fresh_wa boolean;
begin
  sid := public._hissa_session(p_token);
  if sid is null then return jsonb_build_object('ok', false, 'reason', 'session'); end if;
  select * into sc from public.hissa_student_secrets where student_id = sid;
  -- «نسيت كلمة المرور»: دخل بكود واتساب من أقل من 20 دقيقة → ما في داعي للقديمة
  select exists (select 1 from public.hissa_sessions where token_hash = encode(digest(p_token,'sha256'),'hex')
                  and via = 'wa' and created_at > now() - interval '20 minutes') into fresh_wa;
  if not fresh_wa and sc.password_hash <> crypt(coalesce(p_old,''), sc.password_hash) then
    return jsonb_build_object('ok', false, 'reason', 'bad_old');
  end if;
  if length(coalesce(p_new,'')) < 6 then return jsonb_build_object('ok', false, 'reason', 'short_password'); end if;
  update public.hissa_student_secrets set password_hash = crypt(p_new, gen_salt('bf', 8)), updated_at = now()
   where student_id = sid;
  delete from public.hissa_sessions where student_id = sid
    and token_hash <> encode(digest(p_token,'sha256'),'hex');
  return jsonb_build_object('ok', true);
end $$;

-- هل التلميذ مسموحلو يفتح الدرس؟
create or replace function public._hissa_can(p_student uuid, l public.hissa_lessons)
returns boolean language sql stable security definer set search_path = public as $$
  select l.is_active and (l.is_free or exists (
    select 1 from public.hissa_subs s
     where s.student_id = p_student and s.status = 'active' and s.expires_at > now()
       and case l.kind when 'text' then s.inc_text when 'video' then s.inc_video when 'audio' then s.inc_audio else s.inc_slides end));
$$;
revoke all on function public._hissa_can(uuid, public.hissa_lessons) from public, anon, authenticated;

-- محتوى الدرس النصي (الفيديو والعروض بيمرّوا عبر الـWorker)
create or replace function public.hissa_lesson(p_token text, p_lesson uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; l public.hissa_lessons%rowtype;
begin
  begin st := public._hissa_student(p_token);
  exception when others then
    if sqlerrm in ('session','student_inactive','page_inactive') then return jsonb_build_object('ok', false, 'reason', sqlerrm); end if;
    raise;
  end;
  select * into l from public.hissa_lessons where id = p_lesson and page_id = st.page_id;
  if not found or not l.is_active then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if not public._hissa_can(st.id, l) then return jsonb_build_object('ok', false, 'reason', 'locked', 'kind', l.kind); end if;
  return jsonb_build_object('ok', true, 'id', l.id, 'kind', l.kind, 'title', l.title, 'section', l.section,
    'body', case when l.kind = 'text' then l.body else '' end,
    'pages', jsonb_array_length(l.slides), 'clips', jsonb_array_length(l.audios), 'has_video', l.video_path <> '');
end $$;

-- ============================================================
--  9) للـWorker فقط (مفتاح الخدمة)
-- ============================================================
-- ملفات الدرس + بيانات العلامة المائية
create or replace function public.hissa_media(p_token text, p_lesson uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; l public.hissa_lessons%rowtype;
begin
  begin st := public._hissa_student(p_token);
  exception when others then return jsonb_build_object('ok', false, 'reason', sqlerrm); end;
  select * into l from public.hissa_lessons where id = p_lesson and page_id = st.page_id;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if not public._hissa_can(st.id, l) then return jsonb_build_object('ok', false, 'reason', 'locked'); end if;
  return jsonb_build_object('ok', true, 'student_id', st.id, 'page_id', st.page_id, 'kind', l.kind,
    'video_path', l.video_path, 'video_mime', l.video_mime, 'slides', l.slides, 'audios', l.audios);
end $$;
revoke all on function public.hissa_media(text, uuid) from public, anon, authenticated;
grant execute on function public.hissa_media(text, uuid) to service_role;

-- معاينة الأستاذ (مالك الصفحة) — الـWorker بيمرّر توكن المستخدم
create or replace function public.hissa_owner_media(p_lesson uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare l public.hissa_lessons%rowtype;
begin
  select * into l from public.hissa_lessons where id = p_lesson;
  if not found or not public.hissa_owned(l.page_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  return jsonb_build_object('ok', true, 'page_id', l.page_id, 'kind', l.kind,
    'video_path', l.video_path, 'video_mime', l.video_mime, 'slides', l.slides, 'audios', l.audios);
end $$;

create or replace function public.hissa_device_get(p_token text)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select jsonb_build_object('id', d.id, 'page_id', d.page_id, 'secret', d.secret, 'is_active', d.is_active)
                   from public.hissa_devices d where d.token = p_token), jsonb_build_object('id', null));
$$;
revoke all on function public.hissa_device_get(text) from public, anon, authenticated;
grant execute on function public.hissa_device_get(text) to service_role;

create or replace function public.hissa_device_ping(p_device uuid, p_app text default '')
returns void language sql security definer set search_path = public as $$
  update public.hissa_devices set last_seen = now(), last_app = left(coalesce(p_app,''), 20) where id = p_device;
$$;
revoke all on function public.hissa_device_ping(uuid, text) from public, anon, authenticated;
grant execute on function public.hissa_device_ping(uuid, text) to service_role;

-- إشعار تحويل Whish: الـWorker بيقرا المبلغ والعملة والملاحظة
--   النتيجة: credited (انضاف لتلميذ) | review (ما انعرف التلميذ — بيراجعها الأستاذ) | ignored
create or replace function public.hissa_whish_ingest(
  p_device uuid, p_key text, p_amount numeric, p_currency text, p_note text, p_sender text, p_raw text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare d public.hissa_devices%rowtype; pg public.hissa_pages%rowtype; st public.hissa_students%rowtype;
        prev public.hissa_payments%rowtype; amt numeric; cur text; v_code text; py public.hissa_payments;
        act boolean := false;
begin
  select * into d from public.hissa_devices where id = p_device and is_active;
  if not found then return jsonb_build_object('status', 'ignored', 'reason', 'device'); end if;
  update public.hissa_devices set last_seen = now() where id = d.id;
  select * into pg from public.hissa_pages where id = d.page_id;

  select * into prev from public.hissa_payments where page_id = pg.id and notif_key = p_key;
  if found then
    return jsonb_build_object('status', case prev.status when 'matched' then 'credited' when 'unmatched' then 'review' else 'ignored' end,
                              'duplicate', true);
  end if;

  cur := upper(coalesce(p_currency,''));
  if cur in ('$','US$','USD') then cur := 'USD'; elsif cur in ('LBP','LL','L.L','ل.ل') then cur := 'LBP'; end if;
  if coalesce(p_amount,0) <= 0 or cur not in ('USD','LBP') then
    insert into public.hissa_payments (page_id, amount, orig_amount, orig_currency, sender, note, raw, notif_key, status)
    values (pg.id, 0, coalesce(p_amount,0), left(coalesce(p_currency,''),10), left(coalesce(p_sender,''),120),
            left(coalesce(p_note,''),300), left(coalesce(p_raw,''),1000), p_key, 'ignored');
    return jsonb_build_object('status', 'ignored', 'reason', 'parse');
  end if;
  amt := case when cur = pg.currency then p_amount
              when cur = 'LBP' then round(p_amount / pg.lbp_rate, 2)
              else round(p_amount * pg.lbp_rate, 0) end;

  v_code := substring(coalesce(p_note,'') from '([0-9]{3,9})');
  if v_code is not null then
    select * into st from public.hissa_students s where s.page_id = pg.id and s.code = v_code::integer;
  end if;

  insert into public.hissa_payments (page_id, student_id, amount, orig_amount, orig_currency, source, sender, note, raw, notif_key, status)
  values (pg.id, st.id, amt, p_amount, cur, 'whish', left(coalesce(p_sender,''),120), left(coalesce(p_note,''),300),
          left(coalesce(p_raw,''),1000), p_key, case when st.id is null then 'unmatched' else 'matched' end)
  returning * into py;

  if st.id is null then return jsonb_build_object('status', 'review'); end if;
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set balance = balance + amt where id = st.id;
  act := public._hissa_try_want(st.id);
  return jsonb_build_object('status', 'credited', 'student', st.code, 'activated', act);
end $$;
revoke all on function public.hissa_whish_ingest(uuid, text, numeric, text, text, text, text) from public, anon, authenticated;
grant execute on function public.hissa_whish_ingest(uuid, text, numeric, text, text, text, text) to service_role;

-- ============================================================
--  9.5) واتساب، التحقق بخطوتين، الإيميل، وتعديل الاشتراكات
-- ============================================================
-- الإيميل (اختياري — بينفع للدخول بدل الرقم). لازم كلمة المرور الحالية.
create or replace function public.hissa_set_email(p_token text, p_password text, p_email text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare st public.hissa_students%rowtype; sc public.hissa_student_secrets%rowtype; em text;
begin
  begin st := public._hissa_student(p_token);
  exception when others then return jsonb_build_object('ok', false, 'reason', sqlerrm); end;
  select * into sc from public.hissa_student_secrets where student_id = st.id;
  if sc.password_hash <> crypt(coalesce(p_password,''), sc.password_hash) then
    return jsonb_build_object('ok', false, 'reason', 'bad_old');
  end if;
  em := lower(trim(coalesce(p_email,'')));
  if em <> '' and em !~ '^[^@\s]+@[^@\s]+\.[a-z]{2,}$' then return jsonb_build_object('ok', false, 'reason', 'bad_email'); end if;
  if em <> '' and exists (select 1 from public.hissa_students where page_id = st.page_id and lower(email) = em and id <> st.id) then
    return jsonb_build_object('ok', false, 'reason', 'email_taken');
  end if;
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set email = em where id = st.id;
  return jsonb_build_object('ok', true, 'email', em);
end $$;

-- ===== للـWorker فقط =====
drop function if exists public.hissa_wa_login(text, text, text);
create or replace function public.hissa_wa_login(p_slug text, p_phone text, p_label text default '', p_device text default '')
returns jsonb language plpgsql security definer set search_path = public as $$
declare pg public.hissa_pages%rowtype; st public.hissa_students%rowtype;
begin
  select * into pg from public.hissa_pages where slug = lower(trim(coalesce(p_slug,'')));
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if not pg.is_active or not (public.hissa_license(pg.id)->>'ok')::boolean then
    return jsonb_build_object('ok', false, 'reason', 'page_inactive');
  end if;
  select * into st from public.hissa_students where page_id = pg.id and phone = public._hissa_phone(p_phone);
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_registered'); end if;
  if not st.is_active then return jsonb_build_object('ok', false, 'reason', 'student_inactive'); end if;
  return public._hissa_finish_login(st.id, p_label, 'wa', p_device);
end $$;

create or replace function public.hissa_wa_set_phone(p_token text, p_phone text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; ph text;
begin
  begin st := public._hissa_student(p_token);
  exception when others then return jsonb_build_object('ok', false, 'reason', sqlerrm); end;
  ph := public._hissa_phone(p_phone);
  if ph !~ '^[0-9]{6,15}$' or ph like '972%' then return jsonb_build_object('ok', false, 'reason', 'bad_phone'); end if;
  if exists (select 1 from public.hissa_students where page_id = st.page_id and phone = ph and id <> st.id) then
    return jsonb_build_object('ok', false, 'reason', 'phone_taken');
  end if;
  perform set_config('hissa.sys', '1', true);
  update public.hissa_students set phone = ph where id = st.id;
  return jsonb_build_object('ok', true, 'phone', ph);
end $$;

-- رمز الدخول بخطوتين: الـWorker بيقرا السر، بيتحقق من الرمز (TOTP)، وبعدين بيكمّل
create or replace function public.hissa_2fa_ticket(p_ticket text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare t public.hissa_2fa_tickets%rowtype; sec text;
begin
  select * into t from public.hissa_2fa_tickets
   where ticket_hash = encode(digest(coalesce(p_ticket,''),'sha256'),'hex') and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'expired'); end if;
  if t.tries >= 5 then
    delete from public.hissa_2fa_tickets where ticket_hash = t.ticket_hash;
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  update public.hissa_2fa_tickets set tries = tries + 1 where ticket_hash = t.ticket_hash;
  select totp_secret into sec from public.hissa_student_secrets where student_id = t.student_id and totp_on;
  if sec is null then return jsonb_build_object('ok', false, 'reason', 'expired'); end if;
  return jsonb_build_object('ok', true, 'secret', sec);
end $$;

create or replace function public.hissa_2fa_ticket_finish(p_ticket text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare t public.hissa_2fa_tickets%rowtype;
begin
  delete from public.hissa_2fa_tickets
   where ticket_hash = encode(digest(coalesce(p_ticket,''),'sha256'),'hex') and expires_at > now()
  returning * into t;
  if not found then return jsonb_build_object('ok', false, 'reason', 'expired'); end if;
  begin
    return jsonb_build_object('ok', true, 'token', public._hissa_open_session(t.student_id, t.label, t.via, t.device));
  exception when others then
    if sqlerrm in ('device_limit','device_required') then return jsonb_build_object('ok', false, 'reason', sqlerrm); end if;
    raise;
  end;
end $$;

create or replace function public.hissa_2fa_get(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_students%rowtype; sc public.hissa_student_secrets%rowtype;
begin
  begin st := public._hissa_student(p_token);
  exception when others then return jsonb_build_object('ok', false, 'reason', sqlerrm); end;
  select * into sc from public.hissa_student_secrets where student_id = st.id;
  return jsonb_build_object('ok', true, 'on', coalesce(sc.totp_on,false), 'secret', sc.totp_secret,
                            'pending', sc.totp_pending, 'phone', st.phone, 'code', st.code, 'name', st.full_name);
end $$;

create or replace function public.hissa_2fa_set(p_token text, p_op text, p_secret text default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare st public.hissa_students%rowtype;
begin
  begin st := public._hissa_student(p_token);
  exception when others then return jsonb_build_object('ok', false, 'reason', sqlerrm); end;
  if p_op = 'pending' then
    update public.hissa_student_secrets set totp_pending = p_secret where student_id = st.id;
  elsif p_op = 'enable' then
    update public.hissa_student_secrets set totp_secret = totp_pending, totp_pending = null, totp_on = true
     where student_id = st.id and totp_pending is not null;
    -- باقي الأجهزة بتطلع
    delete from public.hissa_sessions where student_id = st.id and token_hash <> encode(digest(p_token,'sha256'),'hex');
  elsif p_op = 'disable' then
    update public.hissa_student_secrets set totp_secret = null, totp_pending = null, totp_on = false where student_id = st.id;
  else
    return jsonb_build_object('ok', false, 'reason', 'bad_op');
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- دخول اللوحة بكود واتساب على رقم الأستاذ المحفوظ
create or replace function public.hissa_panel_wa(p_slug text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pg public.hissa_pages%rowtype; lp public.hissa_panel%rowtype;
begin
  select * into pg from public.hissa_pages where slug = lower(trim(coalesce(p_slug,'')));
  if not found then return jsonb_build_object('ok', false, 'reason', 'bad'); end if;
  select * into lp from public.hissa_panel where page_id = pg.id;
  if not found or coalesce(lp.wa_phone,'') = '' then return jsonb_build_object('ok', false, 'reason', 'no_phone'); end if;
  return jsonb_build_object('ok', true, 'page_id', pg.id, 'uid', lp.uid, 'slug', pg.slug, 'wa_phone', lp.wa_phone);
end $$;

create or replace function public.hissa_panel_set_wa(p_page uuid, p_phone text)
returns void language sql security definer set search_path = public as $$
  update public.hissa_panel set wa_phone = coalesce(p_phone,'') where page_id = p_page;
$$;

-- ===== الأستاذ: تعديل اشتراك تلميذ (تاريخ الانتهاء) + إلغاء التحقق بخطوتين =====
create or replace function public.hissa_sub_update(p_sub uuid, p_expires timestamptz)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid;
begin
  select page_id into pid from public.hissa_subs where id = p_sub;
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  if p_expires is null then raise exception 'bad_date'; end if;
  update public.hissa_subs set expires_at = p_expires, status = 'active' where id = p_sub;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.hissa_student_reset_2fa(p_student uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare pid uuid;
begin
  select page_id into pid from public.hissa_students where id = p_student;
  if pid is null or not public.hissa_owned(pid) then raise exception 'not allowed'; end if;
  update public.hissa_student_secrets set totp_secret = null, totp_pending = null, totp_on = false where student_id = p_student;
  return jsonb_build_object('ok', true);
end $$;

-- مين مفعّل التحقق بخطوتين (لجدول التلاميذ باللوحة)
create or replace function public.hissa_students_2fa(p_page uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.hissa_owned(p_page) then raise exception 'not allowed'; end if;
  return coalesce((select jsonb_agg(s.id) from public.hissa_students s
                   join public.hissa_student_secrets x on x.student_id = s.id
                   where s.page_id = p_page and x.totp_on), '[]'::jsonb);
end $$;

do $$ declare f text; begin
  foreach f in array array[
    'public.hissa_wa_login(text, text, text, text)', 'public.hissa_wa_set_phone(text, text)',
    'public.hissa_2fa_ticket(text)', 'public.hissa_2fa_ticket_finish(text)', 'public.hissa_2fa_get(text)',
    'public.hissa_2fa_set(text, text, text)', 'public.hissa_panel_wa(text)', 'public.hissa_panel_set_wa(uuid, text)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- ============================================================
--  9.6) المساحة لكل أستاذ: 1GB مجاناً + مساحة إضافية (3$ لكل 1GB) — بتنحدد من /super
--       كل ملف مرفوع (فيديو / صفحة عرض) بينسجّل بـ hissa_files من الـWorker (الحجم الحقيقي)
-- ============================================================
create table if not exists public.hissa_settings (
  id        integer primary key default 1 check (id = 1),
  free_mb   integer not null default 1024,
  gb_price  numeric(10,2) not null default 3,
  updated_at timestamptz not null default now()
);
insert into public.hissa_settings (id) values (1) on conflict (id) do nothing;
alter table public.hissa_settings enable row level security;
revoke all on public.hissa_settings from anon, authenticated;

alter table public.hissa_pages add column if not exists extra_gb integer not null default 0;

-- الأستاذ ما بيقدر يغيّر مساحته — بس مدير المنصة
create or replace function public.hissa_pages_lock_extra()
returns trigger language plpgsql as $$
begin
  if not public.is_admin() then new.extra_gb := old.extra_gb; end if;
  return new;
end $$;
drop trigger if exists hissa_pages_lock_extra on public.hissa_pages;
create trigger hissa_pages_lock_extra before update on public.hissa_pages
  for each row execute function public.hissa_pages_lock_extra();

create table if not exists public.hissa_files (
  path        text primary key,
  page_id     uuid not null references public.hissa_pages(id) on delete cascade,
  size        bigint not null default 0,
  store       text not null default 'r2',          -- r2 | sb
  created_at  timestamptz not null default now()
);
create index if not exists hissa_files_page_idx on public.hissa_files (page_id);
alter table public.hissa_files enable row level security;
revoke all on public.hissa_files from anon, authenticated;

create or replace function public._hissa_quota(p_page uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'used',     coalesce((select sum(size) from public.hissa_files where page_id = p_page), 0),
    'limit',    (st.free_mb::bigint * 1048576) + (pg.extra_gb::bigint * 1073741824),
    'free_mb',  st.free_mb, 'extra_gb', pg.extra_gb, 'gb_price', st.gb_price)
  from public.hissa_pages pg cross join public.hissa_settings st
  where pg.id = p_page;
$$;
revoke all on function public._hissa_quota(uuid) from public, anon, authenticated;

-- للأستاذ (لوحة التحكم)
create or replace function public.hissa_quota(p_page uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.hissa_owned(p_page) then raise exception 'not allowed'; end if;
  return public._hissa_quota(p_page);
end $$;
revoke all on function public.hissa_quota(uuid) from anon;

-- ===== للـWorker فقط =====
create or replace function public.hissa_quota_svc(p_page uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select public._hissa_quota(p_page);
$$;
create or replace function public.hissa_file_add(p_page uuid, p_path text, p_size bigint, p_store text default 'r2')
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if left(coalesce(p_path,''), 39) <> 'h-' || p_page::text || '/' then raise exception 'bad path'; end if;
  insert into public.hissa_files (path, page_id, size, store)
  values (p_path, p_page, greatest(0, coalesce(p_size,0)), case when p_store = 'sb' then 'sb' else 'r2' end)
  on conflict (path) do update set size = excluded.size, store = excluded.store;
  return public._hissa_quota(p_page);
end $$;
create or replace function public.hissa_file_del(p_page uuid, p_paths text[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare out jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object('path', path, 'store', store)), '[]'::jsonb) into out
    from public.hissa_files where page_id = p_page and path = any(coalesce(p_paths, array[]::text[]));
  delete from public.hissa_files where page_id = p_page and path = any(coalesce(p_paths, array[]::text[]));
  return out;
end $$;
create or replace function public.hissa_file_store(p_path text)
returns text language sql stable security definer set search_path = public as $$
  select store from public.hissa_files where path = p_path;
$$;
do $$ declare f text; begin
  foreach f in array array['public.hissa_quota_svc(uuid)', 'public.hissa_file_add(uuid, text, bigint, text)',
                           'public.hissa_file_del(uuid, text[])', 'public.hissa_file_store(text)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- ===== /super =====
create or replace function public.admin_hissa_settings(p_free_mb integer default null, p_gb_price numeric default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.hissa_settings%rowtype;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  update public.hissa_settings
     set free_mb  = greatest(0, coalesce(p_free_mb, free_mb)),
         gb_price = greatest(0, coalesce(p_gb_price, gb_price)), updated_at = now()
   where id = 1 returning * into st;
  return to_jsonb(st);
end $$;

create or replace function public.admin_hissa_pages()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'id', p.id, 'slug', p.slug, 'title', p.title, 'client', c.name, 'phone', c.phone,
      'extra_gb', p.extra_gb, 'quota', public._hissa_quota(p.id),
      'students', (select count(*) from public.hissa_students s where s.page_id = p.id),
      'lessons',  (select count(*) from public.hissa_lessons l where l.page_id = p.id))
      order by p.created_at desc)
    from public.hissa_pages p left join public.clients c on c.id = p.client_id), '[]'::jsonb);
end $$;

create or replace function public.admin_hissa_extra(p_page uuid, p_extra_gb integer)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  update public.hissa_pages set extra_gb = greatest(0, least(10000, coalesce(p_extra_gb, 0))) where id = p_page;
  return public._hissa_quota(p_page);
end $$;

revoke all on function public.admin_hissa_settings(integer, numeric) from anon;
revoke all on function public.admin_hissa_pages()                    from anon;
revoke all on function public.admin_hissa_extra(uuid, integer)       from anon;

-- ============================================================
--  10) مخزن الملفات: hissa (خاص — ما في قراءة عامة أبداً)
--      المسار: h-<page_id>/<lesson_id>/...   الحد: 4GB للملف
--      ملاحظة: الحد العام بـ Supabase › Storage › Settings لازم يكون أكبر من حجم الفيديوهات
-- ============================================================
do $$ begin
  insert into storage.buckets (id, name, public, file_size_limit)
  values ('hissa', 'hissa', false, 4294967296)
  on conflict (id) do update set public = false;
exception when others then raise notice 'bucket skipped: %', sqlerrm;
end $$;

create or replace function public.hissa_path_owned(p_name text)
returns boolean language sql stable security definer set search_path = public as $$
  select case when split_part(coalesce(p_name,''),'/',1) ~ '^h-[0-9a-f-]{36}$'
              then public.hissa_owned(substring(split_part(p_name,'/',1) from 3)::uuid)
              else false end;
$$;

-- صور الصفحة العامة (الصورة الشخصية والغلاف) بمخزن منفصل عام: hissa-pub
do $$ begin
  insert into storage.buckets (id, name, public, file_size_limit)
  values ('hissa-pub', 'hissa-pub', true, 5242880)
  on conflict (id) do nothing;
exception when others then raise notice 'bucket skipped: %', sqlerrm;
end $$;

do $$ begin
  execute 'drop policy if exists "hissa media insert" on storage.objects';
  execute 'create policy "hissa media insert" on storage.objects for insert to authenticated
           with check (bucket_id in (''hissa'',''hissa-pub'') and public.hissa_path_owned(name))';
  execute 'drop policy if exists "hissa media select" on storage.objects';
  execute 'create policy "hissa media select" on storage.objects for select to authenticated
           using (bucket_id in (''hissa'',''hissa-pub'') and public.hissa_path_owned(name))';
  execute 'drop policy if exists "hissa media update" on storage.objects';
  execute 'create policy "hissa media update" on storage.objects for update to authenticated
           using (bucket_id in (''hissa'',''hissa-pub'') and public.hissa_path_owned(name))
           with check (bucket_id in (''hissa'',''hissa-pub'') and public.hissa_path_owned(name))';
  execute 'drop policy if exists "hissa media delete" on storage.objects';
  execute 'create policy "hissa media delete" on storage.objects for delete to authenticated
           using (bucket_id in (''hissa'',''hissa-pub'') and public.hissa_path_owned(name))';
exception when others then raise notice 'storage policies skipped: %', sqlerrm;
end $$;

-- ============================================================
--  11) صلاحيات تنفيذ الدوال
-- ============================================================
grant execute on function public.hissa_public(text)                                   to anon, authenticated;
grant execute on function public.hissa_signup(text, text, text, text, text, text)     to anon, authenticated;
grant execute on function public.hissa_login(text, text, text, text, text)            to anon, authenticated;
grant execute on function public.hissa_logout(text)                                   to anon, authenticated;
grant execute on function public.hissa_me(text)                                       to anon, authenticated;
grant execute on function public.hissa_subscribe(text, uuid)                          to anon, authenticated;
grant execute on function public.hissa_cancel_want(text)                              to anon, authenticated;
grant execute on function public.hissa_change_password(text, text, text)              to anon, authenticated;
grant execute on function public.hissa_lesson(text, uuid)                             to anon, authenticated;
grant execute on function public.hissa_slug_available(text)                           to anon, authenticated;

revoke all on function public.admin_new_hissa(uuid, text, text, integer, numeric)     from anon;
revoke all on function public.start_hissa_trial(text, text)                           from anon;
revoke all on function public.ensure_hissa(text)                                      from anon;
revoke all on function public.hissa_license(uuid)                                     from anon;
revoke all on function public.hissa_dashboard(uuid)                                   from anon;
revoke all on function public.hissa_student_add(uuid, text, text, text)               from anon;
revoke all on function public.hissa_student_set_password(uuid, text)                  from anon;
revoke all on function public.hissa_student_kick(uuid)                                from anon;
revoke all on function public.hissa_student_devices(uuid)                             from anon;
revoke all on function public.hissa_device_unbind(uuid)                               from anon;
revoke all on function public.hissa_student_unbind_all(uuid)                          from anon;
revoke all on function public.hissa_grant(uuid, uuid, boolean)                        from anon;
revoke all on function public.hissa_sub_cancel(uuid)                                  from anon;
revoke all on function public.hissa_credit(uuid, numeric, text)                       from anon;
revoke all on function public.hissa_assign_payment(uuid, uuid)                        from anon;
revoke all on function public.hissa_ignore_payment(uuid)                              from anon;
revoke all on function public.hissa_whish_pair(uuid, text)                            from anon;
revoke all on function public.hissa_whish_unpair(uuid)                                from anon;
revoke all on function public.hissa_owner_media(uuid)                                 from anon;
revoke all on function public.hissa_sub_update(uuid, timestamptz)                     from anon;
revoke all on function public.hissa_student_reset_2fa(uuid)                           from anon;
revoke all on function public.hissa_students_2fa(uuid)                                from anon;
grant execute on function public.hissa_set_email(text, text, text)                    to anon, authenticated;
revoke all on function public.hissa_license_key(uuid)                                 from anon;
revoke all on function public.hissa_panel_info(uuid)                                  from anon;
revoke all on function public.hissa_panel_password(uuid, text, text, text)            from anon;

-- تحقق سريع
select 'hissa product' as item, exists (select 1 from public.products where code = 'hissa') as ok
union all select 'hissa plan', exists (select 1 from public.plans where product_code = 'hissa')
union all select 'pages table', to_regclass('public.hissa_pages') is not null
union all select 'students table', to_regclass('public.hissa_students') is not null
union all select 'domains table', to_regclass('public.hissa_domains') is not null
union all select 'whish ingest', to_regprocedure('public.hissa_whish_ingest(uuid,text,numeric,text,text,text,text)') is not null
union all select 'storage quota', to_regclass('public.hissa_files') is not null
union all select 'storage bucket', exists (select 1 from storage.buckets where id = 'hissa' and not public);
