-- =====================================================================
--  ربط مستودع البرنامج التجاري بالمتجر الإلكتروني (لزبون مشترك بالاثنين)
--  · SUPER بيفعّل الميزة لكل زبون (clients.trade_store_link)
--  · من المستودع: زر «إضافة إلى المتجر الإلكتروني» بينسخ المنتجات للمتجر
--  · الكمية: المتجر بياخد كمية المستودع لحالو (بيع المحل بينزّلها، وإذا خلصت = نفدت الكمية)
--  · السعر: بينتقل من البرنامج للمتجر — إلا إذا صاحب المتجر غيّر السعر بالمتجر (بيصير حر)، والمحل ما بيتأثر؛
--    بس إذا صار سعر المحل أغلى من سعر المتجر، سعر المتجر بيرتفع لسعر المحل
--  · الصورة: أول صورة للمنتج بالمتجر بتروح لحالها على المنتج بالبرنامج؛ باقي الصور للمتجر بس
--  · طلب المتجر بيعمل سحب من المستودع، وإلغاؤه بيرجّع السحب
--  إضافي فقط — ما بيمحي ولا بيغيّر أي بيانات موجودة. آمن للتشغيل أكثر من مرة.
-- =====================================================================

alter table public.clients        add column if not exists trade_store_link boolean not null default false;
alter table public.store_products add column if not exists trade_item_id    text;
alter table public.store_products add column if not exists trade_price_sync boolean not null default true;
alter table public.store_products add column if not exists trade_last_price numeric;   -- آخر سعر محل شافو المتجر (لنعرف إذا سعر المحل زاد)

create unique index if not exists store_products_trade_item_uq
  on public.store_products (store_id, trade_item_id) where trade_item_id is not null;
create index if not exists store_products_trade_item_idx
  on public.store_products (trade_item_id) where trade_item_id is not null;
create index if not exists trade_stock_ins_item_idx  on public.trade_stock_ins  (client_id, item_id);
create index if not exists trade_stock_outs_item_idx on public.trade_stock_outs (client_id, item_id);
create index if not exists trade_stock_outs_ref_idx  on public.trade_stock_outs (client_id, ref_id) where ref_id like 'store:%';

-- ---------- كمية المنتج بالمستودع (نفس حساب البرنامج: إضافات − سحوبات، مع الوحدات الفرعية) ----------
create or replace function public._trade_item_stock(p_client uuid, p_item text)
returns numeric language plpgsql stable security definer set search_path = public as $$
declare it public.trade_warehouse_items%rowtype; b public.trade_warehouse_items%rowtype; f numeric; q numeric;
begin
  select * into it from public.trade_warehouse_items where id = p_item and client_id = p_client;
  if not found or coalesce(it.extra->>'deleted','') = 'true' then return 0; end if;
  -- وحدة فرعية (كاسة من قنينة): كمية الأساسي ÷ المعامل
  f := nullif(it.extra->>'baseQty','')::numeric;
  if coalesce(it.extra->>'baseItemId','') <> '' and coalesce(f,0) > 0 then
    select * into b from public.trade_warehouse_items where id = it.extra->>'baseItemId' and client_id = p_client;
    if found and coalesce(b.extra->>'baseItemId','') = '' then
      return floor(public._trade_item_stock(p_client, b.id) / f + 1e-9);
    end if;
  end if;
  with mine as (
    select it.id as id, 1::numeric as k
    union all
    select k.id, nullif(k.extra->>'baseQty','')::numeric
      from public.trade_warehouse_items k
     where k.client_id = p_client and k.extra->>'baseItemId' = it.id
       and coalesce(nullif(k.extra->>'baseQty','')::numeric, 0) > 0
  )
  select coalesce((select sum(s.qty * m.k) from public.trade_stock_ins  s join mine m on m.id = s.item_id
                    where s.client_id = p_client and not coalesce(s.deleted,false)), 0)
       - coalesce((select sum(s.qty * m.k) from public.trade_stock_outs s join mine m on m.id = s.item_id
                    where s.client_id = p_client and not coalesce(s.deleted,false)), 0)
    into q;
  return q;
end $$;

-- ---------- سعر المنتج بعملة المتجر (من سعر البيع بالبرنامج) ----------
create or replace function public._trade_store_price(p_store uuid, p_item text)
returns numeric language plpgsql stable security definer set search_path = public as $$
declare st public.stores%rowtype; it public.trade_warehouse_items%rowtype; s record;
        sec numeric; rate numeric; loc text;
begin
  select * into st from public.stores where id = p_store;
  select * into it from public.trade_warehouse_items where id = p_item and client_id = st.client_id;
  if st.id is null or it.id is null then return null; end if;
  if upper(st.currency_code) = 'USD' then
    return round(coalesce(it.price,0), st.currency_decimals);
  end if;
  select default_exchange_rate, second_currency_rate, second_currency_code into s
    from public.trade_app_settings where client_id = st.client_id limit 1;
  loc := upper(coalesce(nullif(s.second_currency_code,''), 'LBP'));
  if upper(st.currency_code) <> loc then
    return null;   -- عملة المتجر غير عملة البرنامج: ما منحدّد سعر (بيحطّو صاحب المتجر)
  end if;
  sec := nullif(it.extra->>'priceSec','')::numeric;
  if coalesce(sec,0) > 0 then return round(sec, st.currency_decimals); end if;
  rate := coalesce(nullif(s.default_exchange_rate,0), nullif(s.second_currency_rate,0), 90000);
  return round(coalesce(it.price,0) * rate, st.currency_decimals);
end $$;

-- ---------- تحديث منتجات المتجر المربوطة بمنتج (أو بأساسيّه ووحداته الفرعية) ----------
create or replace function public._trade_store_touch(p_client uuid, p_item text)
returns void language plpgsql security definer set search_path = public as $$
declare ids text[]; base text; r record; v_price numeric; v_new numeric;
begin
  if p_client is null or p_item is null then return; end if;
  if not exists (select 1 from public.clients where id = p_client and trade_store_link) then return; end if;
  if not exists (select 1 from public.store_products sp join public.stores st on st.id = sp.store_id
                  where st.client_id = p_client and sp.trade_item_id is not null) then return; end if;

  select nullif(extra->>'baseItemId','') into base from public.trade_warehouse_items where id = p_item and client_id = p_client;
  ids := array[p_item] || case when base is not null then array[base] else '{}'::text[] end;
  ids := ids || coalesce((select array_agg(k.id) from public.trade_warehouse_items k
                           where k.client_id = p_client and k.extra->>'baseItemId' = any(ids)), '{}'::text[]);

  perform set_config('la.trade_sync', '1', true);
  for r in select sp.id, sp.store_id, sp.trade_item_id, sp.trade_price_sync, sp.price, sp.trade_last_price, (jsonb_array_length(coalesce(sp.sizes,'[]'::jsonb)) > 0) as hassz
             from public.store_products sp join public.stores st on st.id = sp.store_id
            where st.client_id = p_client and sp.trade_item_id = any(ids) loop
    -- السعر: «مطابق للمحل» = نفس سعر المحل.
    --        «مستقل» = بيضل سعر المتجر؛ بس إذا زاد سعر المحل وصار أغلى من سعر المتجر → بيرتفع لسعر المحل
    v_price := public._trade_store_price(r.store_id, r.trade_item_id);
    if coalesce(v_price,0) <= 0 then v_new := r.price;
    elsif r.trade_price_sync then v_new := v_price;
    elsif r.trade_last_price is not null and v_price > r.trade_last_price and v_price > r.price then v_new := v_price;
    else v_new := r.price; end if;
    update public.store_products set
      stock = case when r.hassz then stock else greatest(0, floor(public._trade_item_stock(p_client, r.trade_item_id) + 1e-9))::int end,
      price = v_new,
      compare_price = case when compare_price is not null and compare_price <= v_new then null else compare_price end,
      trade_last_price = case when coalesce(v_price,0) > 0 then v_price else trade_last_price end
     where id = r.id;
  end loop;
  perform set_config('la.trade_sync', '', true);
end $$;

-- ---------- محفّزات المستودع (أي خطأ هون ما بيوقف حفظ البرنامج التجاري أبداً) ----------
create or replace function public.trade_store_mv_trg()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  if tg_op = 'DELETE' then rec := old; else rec := new; end if;
  -- سحوبات طلبات المتجر: المتجر نزّل كميتو بنفسو، فما منعيد الحساب (منعاً للخصم مرتين)
  if coalesce(rec.ref_id,'') like 'store:%' then return null; end if;
  begin
    perform public._trade_store_touch(rec.client_id, rec.item_id);
    if tg_op = 'UPDATE' and old.item_id is distinct from new.item_id then
      perform public._trade_store_touch(old.client_id, old.item_id);
    end if;
  exception when others then raise warning 'trade_store_mv_trg: %', sqlerrm;
  end;
  return null;
end $$;

create or replace function public.trade_store_item_trg()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.price is distinct from old.price or new.extra is distinct from old.extra then
    begin
      perform public._trade_store_touch(new.client_id, new.id);
    exception when others then raise warning 'trade_store_item_trg: %', sqlerrm;
    end;
  end if;
  return null;
end $$;

drop trigger if exists trade_store_ins_trg  on public.trade_stock_ins;
create trigger trade_store_ins_trg  after insert or update or delete on public.trade_stock_ins
  for each row execute function public.trade_store_mv_trg();
drop trigger if exists trade_store_outs_trg on public.trade_stock_outs;
create trigger trade_store_outs_trg after insert or update or delete on public.trade_stock_outs
  for each row execute function public.trade_store_mv_trg();
drop trigger if exists trade_store_item_trg on public.trade_warehouse_items;
create trigger trade_store_item_trg after update on public.trade_warehouse_items
  for each row execute function public.trade_store_item_trg();

-- ---------- محفّزات المتجر ----------
-- تعديل السعر من لوحة المتجر = صاحب المتجر حر بسعرو (ما عاد يتبع البرنامج)؛
-- وإرجاع «السعر متل المحل» بيجيب سعر البرنامج فوراً
create or replace function public.store_products_trade_trg()
returns trigger language plpgsql security definer set search_path = public as $$
declare v numeric;
begin
  if new.trade_item_id is null then return new; end if;
  if coalesce(current_setting('la.trade_sync', true),'') <> '1' then
    if tg_op = 'UPDATE' and new.price is distinct from old.price then new.trade_price_sync := false; end if;
    if tg_op = 'UPDATE' and new.trade_price_sync and not old.trade_price_sync then
      v := public._trade_store_price(new.store_id, new.trade_item_id);
      if v is not null and v > 0 then new.price := v; end if;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists store_products_trade_bu on public.store_products;
create trigger store_products_trade_bu before update on public.store_products
  for each row execute function public.store_products_trade_trg();

-- أول صورة بالمتجر ← صورة المنتج بالبرنامج
create or replace function public.store_products_trade_img_trg()
returns trigger language plpgsql security definer set search_path = public as $$
declare cid uuid;
begin
  if new.trade_item_id is null or coalesce(new.image_url,'') = '' then return null; end if;
  if tg_op = 'UPDATE' and new.image_url is not distinct from old.image_url then return null; end if;
  begin
    select client_id into cid from public.stores where id = new.store_id;
    update public.trade_warehouse_items set image = new.image_url
     where id = new.trade_item_id and client_id = cid and image is distinct from new.image_url;
  exception when others then raise warning 'store_products_trade_img_trg: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists store_products_trade_img on public.store_products;
create trigger store_products_trade_img after insert or update of image_url on public.store_products
  for each row execute function public.store_products_trade_img_trg();

-- طلب بالمتجر ← سحب من المستودع (رقم السحب = رقم الطلب)
create or replace function public.store_order_items_trade_trg()
returns trigger language plpgsql security definer set search_path = public as $$
declare sp public.store_products%rowtype; st public.stores%rowtype; o public.store_orders%rowtype;
begin
  select * into sp from public.store_products where id = new.product_id;
  if sp.trade_item_id is null then return null; end if;
  select * into st from public.stores where id = sp.store_id;
  if not exists (select 1 from public.clients where id = st.client_id and trade_store_link) then return null; end if;
  select * into o from public.store_orders where id = new.order_id;
  begin
    insert into public.trade_stock_outs (id, client_id, item_id, qty, date, number, note, created_at, deleted, ref_id)
    values ('sto' || new.id::text, st.client_id, sp.trade_item_id, new.qty, current_date, o.order_no,
            'طلب المتجر الإلكتروني ' || coalesce(o.order_no,''), (extract(epoch from now())*1000)::bigint,
            o.status in ('failed','cancelled'), 'store:' || new.order_id::text)
    on conflict (id) do nothing;
  exception when others then raise warning 'store_order_items_trade_trg: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists store_order_items_trade on public.store_order_items;
create trigger store_order_items_trade after insert on public.store_order_items
  for each row execute function public.store_order_items_trade_trg();

-- إلغاء/فشل الطلب ← السحب بينلغى؛ رجوعو ← السحب برجع
create or replace function public.store_orders_trade_trg()
returns trigger language plpgsql security definer set search_path = public as $$
declare was_dead boolean; is_dead boolean; cid uuid;
begin
  was_dead := old.status in ('failed','cancelled');
  is_dead  := new.status in ('failed','cancelled');
  if is_dead = was_dead then return null; end if;
  begin
    select client_id into cid from public.stores where id = new.store_id;
    update public.trade_stock_outs
       set deleted = is_dead, deleted_at = case when is_dead then (extract(epoch from now())*1000)::bigint end
     where client_id = cid and ref_id = 'store:' || new.id::text;
  exception when others then raise warning 'store_orders_trade_trg: %', sqlerrm;
  end;
  return null;
end $$;
drop trigger if exists store_orders_trade on public.store_orders;
create trigger store_orders_trade after update of status on public.store_orders
  for each row execute function public.store_orders_trade_trg();

-- ---------- للبرنامج التجاري: حالة الربط ----------
create or replace function public.trade_store_status(p_client uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare st public.stores%rowtype;
begin
  if not public.owns(p_client) then return jsonb_build_object('ok', false, 'reason', 'forbidden'); end if;
  if not exists (select 1 from public.clients where id = p_client and trade_store_link) then
    return jsonb_build_object('ok', false, 'reason', 'disabled'); end if;
  select s.* into st from public.stores s
   where s.client_id = p_client and (public.store_license(s.id)->>'ok')::boolean
   order by s.created_at limit 1;
  if not found then return jsonb_build_object('ok', false, 'reason', 'no_store'); end if;
  return jsonb_build_object('ok', true, 'store_id', st.id, 'slug', st.slug, 'name', st.name,
    'currency', st.currency_code, 'symbol', st.currency_symbol,
    'linked', coalesce((select jsonb_agg(trade_item_id) from public.store_products
                         where store_id = st.id and trade_item_id is not null), '[]'::jsonb));
end $$;

-- ---------- للبرنامج التجاري: إضافة منتجات المستودع للمتجر ----------
--  p_items: [{ "id": "<trade item id>", "image": "<رابط صورة أو فاضي>" }]
create or replace function public.trade_store_publish(p_client uuid, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare st public.stores%rowtype; x jsonb; it public.trade_warehouse_items%rowtype;
        v_price numeric; v_cat uuid; n_add int := 0; n_have int := 0; n_noprice int := 0; v_sort int;
begin
  if not public.owns(p_client) then raise exception 'forbidden'; end if;
  if not exists (select 1 from public.clients where id = p_client and trade_store_link) then
    raise exception 'trade_store_link disabled'; end if;
  if not exists (select 1 from public.subscriptions where client_id = p_client and product_code = 'trade'
                  and status = 'active' and expires_at > now()) then raise exception 'trade subscription inactive'; end if;
  select s.* into st from public.stores s
   where s.client_id = p_client and (public.store_license(s.id)->>'ok')::boolean
   order by s.created_at limit 1;
  if not found then raise exception 'store subscription inactive'; end if;
  if jsonb_typeof(p_items) <> 'array' then raise exception 'bad items'; end if;

  select coalesce(max(sort),0) into v_sort from public.store_products where store_id = st.id;
  perform set_config('la.trade_sync', '1', true);
  for x in select * from jsonb_array_elements(p_items) loop
    select * into it from public.trade_warehouse_items where id = x->>'id' and client_id = p_client;
    if not found or coalesce(it.extra->>'deleted','') = 'true' then continue; end if;
    if exists (select 1 from public.store_products where store_id = st.id and trade_item_id = it.id) then
      n_have := n_have + 1; continue; end if;
    v_price := public._trade_store_price(st.id, it.id);
    if coalesce(v_price,0) <= 0 then n_noprice := n_noprice + 1; continue; end if;
    select c.id into v_cat from public.store_categories c
     where c.store_id = st.id and coalesce(it.category,'') <> ''
       and (lower(trim(c.name_ar)) = lower(trim(it.category)) or lower(trim(coalesce(c.name_en,''))) = lower(trim(it.category)))
     limit 1;
    v_sort := v_sort + 1;
    insert into public.store_products (store_id, category_id, category_ids, name_ar, name_en, price, image_url,
        stock, is_active, is_new, brand, sku, sort, trade_item_id, trade_price_sync, trade_last_price)
    values (st.id, v_cat, case when v_cat is null then '{}'::uuid[] else array[v_cat] end, it.name, '', v_price,
        coalesce(nullif(x->>'image',''), case when coalesce(it.image,'') ~ '^https?://' then it.image else '' end),
        greatest(0, floor(public._trade_item_stock(p_client, it.id) + 1e-9))::int, true, true,
        coalesce(it.brand,''), coalesce(nullif(it.extra->>'sku',''), it.barcode, ''), v_sort, it.id, true, v_price);
    n_add := n_add + 1;
    v_cat := null;
  end loop;
  perform set_config('la.trade_sync', '', true);
  return jsonb_build_object('ok', true, 'added', n_add, 'already', n_have, 'no_price', n_noprice, 'slug', st.slug);
end $$;

revoke all on function public._trade_item_stock(uuid, text)  from public, anon, authenticated;
revoke all on function public._trade_store_price(uuid, text) from public, anon, authenticated;
revoke all on function public._trade_store_touch(uuid, text) from public, anon, authenticated;
revoke all on function public.trade_store_status(uuid)        from public, anon;
revoke all on function public.trade_store_publish(uuid, jsonb) from public, anon;
grant execute on function public.trade_store_status(uuid)         to authenticated;
grant execute on function public.trade_store_publish(uuid, jsonb) to authenticated;

-- تحقّق: لازم يرجّع 3 أسطر true
select exists(select 1 from information_schema.columns where table_name='clients' and column_name='trade_store_link') as clients_flag
union all select exists(select 1 from information_schema.columns where table_name='store_products' and column_name='trade_item_id')
union all select exists(select 1 from pg_proc where proname='trade_store_publish');
