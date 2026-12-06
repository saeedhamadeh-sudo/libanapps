-- بوت واتساب عين وزين (feat_ext): تدفّق مبسّط
--   · إشعار تحويل ويش "...has sent you a W2W..." أو رابط whish.money → رسالة شكر وتأكيد الدفعة
--   · «1» أو كلمة استعلام → الرصيد حسب رقم الهاتف المسجّل (أو طلب الباركود إذا الرقم غير مسجّل)
--   · باركود / رقم اشتراك (فيه رقم وطوله كافٍ) → الرصيد بغضّ النظر عن مطابقة الهاتف
--   · أي رسالة أخرى أو صوت → "يرجى التواصل على الرقم 81966045 لأن هذا الرقم غير مخصّص للمحادثات"
-- نصوص الردود الجديدة بترجع بحقل reply من الـRPC، والـworker (motorBotText) بيرسلها كما هي.
-- باقي المولّدات: المنطق الأصلي بدون أي تغيير.

-- دالة مساعدة: بتبني ردّ الرصيد (status=ok) لمشترك واحد — بنفس شكل الردّ الحالي بالضبط
create or replace function public._motor_bot_ok(c public.motor_customers, st public.motor_sites)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare acc numeric := 0; r record; bills jsonb := '[]'::jsonb; part numeric; li public.motor_invoices%rowtype; lp record;
begin
  if c.balance > 0.005 then
    for r in select i.period, i.amount from public.motor_invoices i
              where i.customer_id = c.id and not i.voided and i.amount > 0 and i.kind in ('meter','fixed') and i.period <> ''
              order by i.period desc, i.created_at desc loop
      exit when acc >= c.balance - 0.005;
      part := least(r.amount, c.balance - acc);
      bills := jsonb_build_array(jsonb_build_object('period', r.period, 'amount', round(part, 2))) || bills;
      acc := acc + r.amount;
    end loop;
  end if;
  select * into li from public.motor_invoices where customer_id = c.id and not voided and kind in ('meter','fixed') order by created_at desc limit 1;
  select p.amount, p.created_at, p.no into lp from public.motor_payments p where p.customer_id = c.id and not p.voided order by p.created_at desc limit 1;
  return jsonb_build_object('status', 'ok', 'site', st.name, 'currency', st.currency, 'cur_label', st.cur_label,
    'customer', jsonb_build_object('name', c.name, 'code', c.code, 'box', c.box, 'area', c.area, 'balance', c.balance, 'is_active', c.is_active),
    'bills', bills, 'older', round(greatest(c.balance - acc, 0), 2),
    'last_invoice', case when li.id is null then null else jsonb_build_object('period', li.period, 'kind', li.kind, 'prev', li.prev_value, 'cur', li.cur_value, 'kwh', li.kwh, 'amount', li.amount) end,
    'last_pay', case when lp.amount is null then null else jsonb_build_object('amount', lp.amount, 'at', lp.created_at, 'no', lp.no) end);
end $$;
revoke all on function public._motor_bot_ok(public.motor_customers, public.motor_sites) from public, anon, authenticated;

create or replace function public.motor_bot_lookup(p_site uuid, p_event text, p_phone text, p_text text)
 returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
declare c public.motor_customers%rowtype; st public.motor_sites%rowtype; tok text; ph text; cm text; txt text; norm text;
        acc numeric := 0; r record; bills jsonb := '[]'::jsonb; part numeric; li public.motor_invoices%rowtype; lp record;
        cur_state text := ''; phone_ok boolean; note text; mid uuid; sf public.motor_staff%rowtype;
        cur text; matched int := 0; single public.motor_customers%rowtype; multi text := ''; d text; cmx text; balln text;
begin
  select * into st from public.motor_sites where id = p_site;
  if not found or not st.wc_bot_on then return jsonb_build_object('status', 'off'); end if;
  begin insert into public.motor_bot_events (id, site_id) values (p_event, p_site);
  exception when unique_violation then return jsonb_build_object('status', 'dup'); end;
  delete from public.motor_bot_events where created_at < now() - interval '7 days';
  ph := regexp_replace(coalesce(p_phone,''), '\D', '', 'g');
  txt := trim(coalesce(p_text,''));
  norm := upper(translate(txt, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'));
  select s.state into cur_state from public.motor_bot_state s where s.site_id = p_site and s.phone = ph and s.at > now() - interval '30 minutes';
  cur_state := coalesce(cur_state, '');

  -- ========= عين وزين: تدفّق مبسّط (دفعة ويش / استعلام رصيد / رقم التواصل) =========
  if st.feat_ext then
    cur := coalesce(st.cur_label, st.currency, '');
    -- 1) إشعار تحويل ويش W2W → شكر وتأكيد
    if norm ~ 'W2W' or txt ~* 'whish\.money' or txt ~* 'sent you a' then
      return jsonb_build_object('status','reply','reply',
        'شكراً لإرسال دفعتك، سيتم تأكيد الدفعة خلال فترة قصيرة إذا كنّا ضمن دوام العمل، وسيتم إرسال إشعار الإيصال بالدفع.' || chr(10) ||
        'للمزيد من المعلومات التواصل على الرقم 81966045 لأن هذا الرقم غير مخصّص للمحادثات.');
    end if;
    -- 2) «1» أو كلمة استعلام → الرصيد حسب رقم الهاتف المسجّل
    if norm = '1' or (txt ~ '(كشف|حساب|رصيد|فاتور)' and norm !~ '[0-9]') then
      for c in select * from public.motor_customers where site_id = p_site and deleted_at is null and coalesce(mobile,'') <> '' loop
        d := ltrim(regexp_replace(c.mobile, '\D', '', 'g'), '0');
        cmx := case when d ~ '^961' and length(d) >= 10 then ltrim(substr(d,4),'0') else d end;
        if length(cmx) >= 7 and length(ph) >= 7 and right(ph, length(cmx)) = cmx then
          matched := matched + 1; single := c;
          balln := case when c.balance > 0.005 then 'الرصيد المتوجّب: ' || trim(to_char(round(c.balance,2),'FM999,999,990.00')) || ' ' || cur
                        when c.balance < -0.005 then 'لديكم رصيد دائن: ' || trim(to_char(round(-c.balance,2),'FM999,999,990.00')) || ' ' || cur
                        else 'لا يوجد رصيد متوجّب' end;
          multi := multi || '• ' || coalesce(c.name,'') || case when coalesce(c.box,'') <> '' then ' — علبة ' || c.box else '' end || ' (رقم ' || c.code || '): ' || balln || chr(10);
        end if;
      end loop;
      if matched = 0 then
        return jsonb_build_object('status','reply','reply',
          'هذا الرقم غير مسجّل لأي مشترك لدينا.' || chr(10) || 'يرجى إرسال رقم الباركود المسجّل على عدّادكم.');
      elsif matched = 1 then
        return public._motor_bot_ok(single, st);
      else
        return jsonb_build_object('status','reply','reply',
          '*' || st.name || '*' || chr(10) || 'لديكم أكثر من اشتراك مسجّل على هذا الرقم:' || chr(10) || multi || chr(10) || 'شكراً لكم.');
      end if;
    end if;
    -- 3) باركود / رقم اشتراك (فيه رقم، وطوله كافٍ) → الرصيد بغضّ النظر عن مطابقة الهاتف
    select m[1] into tok from regexp_matches(norm, '([A-Z0-9][A-Z0-9_-]*)', 'g') m where m[1] ~ '[0-9]' limit 1;
    if tok is not null and (tok ~ '[A-Z]' or length(regexp_replace(tok,'\D','','g')) >= 3) then
      select * into c from public.motor_customers where site_id = p_site and deleted_at is null and lower(barcode) = lower(tok) limit 1;
      if not found and tok ~ '^[0-9]{1,7}$' then
        select * into c from public.motor_customers where site_id = p_site and deleted_at is null and code = tok::int limit 1;
      end if;
      if found then return public._motor_bot_ok(c, st); end if;
      return jsonb_build_object('status','not_found','site',st.name,'barcode',tok);
    end if;
    -- 4) أي شيء آخر (نص/صوت/وسائط) → رقم التواصل
    return jsonb_build_object('status','reply','reply',
      'يرجى التواصل على الرقم 81966045 لأن هذا الرقم غير مخصّص للمحادثات.');
  end if;
  -- ========= باقي المولّدات: المنطق الأصلي كما هو =========

  if norm in ('2', '٢') or txt ~ '(صيان|عطل|عطّل|اعطال|أعطال|مقطوع|قطعت|ما في كهربا|مافي كهربا)' and norm !~ '[0-9]{3,}' then
    insert into public.motor_bot_state (site_id, phone, state, at) values (p_site, ph, 'maint', now())
      on conflict (site_id, phone) do update set state = 'maint', at = now();
    return jsonb_build_object('status', 'ask_maint', 'site', st.name);
  end if;
  if norm = '1' or (txt ~ '(كشف|حساب|رصيد|فاتور)' and norm !~ '[0-9]') then
    insert into public.motor_bot_state (site_id, phone, state, at) values (p_site, ph, 'account', now())
      on conflict (site_id, phone) do update set state = 'account', at = now();
    return jsonb_build_object('status', 'ask_account', 'site', st.name);
  end if;

  select m[1] into tok from regexp_matches(norm, '([A-Z0-9][A-Z0-9_-]*)', 'g') m where m[1] ~ '[0-9]' limit 1;
  if tok is null then
    delete from public.motor_bot_state where site_id = p_site and phone = ph;
    return jsonb_build_object('status', 'menu', 'site', st.name);
  end if;
  select * into c from public.motor_customers where site_id = p_site and deleted_at is null and lower(barcode) = lower(tok) limit 1;
  if not found and tok ~ '^[0-9]{1,7}$' then
    select * into c from public.motor_customers where site_id = p_site and deleted_at is null and code = tok::int limit 1;
  end if;
  if not found then return jsonb_build_object('status', 'not_found', 'site', st.name, 'barcode', tok, 'flow', cur_state); end if;
  cm := ltrim(regexp_replace(coalesce(c.mobile,''), '\D', '', 'g'), '0');
  if cm ~ '^961' and length(cm) >= 10 then cm := ltrim(substr(cm, 4), '0'); end if;
  phone_ok := length(ph) >= 7 and length(cm) >= 7 and right(ph, length(cm)) = cm;

  if cur_state = 'maint' then
    delete from public.motor_bot_state where site_id = p_site and phone = ph;
    if exists (select 1 from public.motor_maint_requests where site_id = p_site and customer_id = c.id and status = 'new'
                and created_at > now() - interval '30 minutes') then
      return jsonb_build_object('status', 'maint_dup', 'site', st.name, 'name', c.name);
    end if;
    note := trim(regexp_replace(regexp_replace(txt, tok, '', 'i'), '\s+', ' ', 'g'));
    note := left(note, 300);
    select * into sf from public.motor_staff where id = any(st.wc_maint_staffs) and is_active and coalesce(phone,'') <> '' order by name limit 1;
    insert into public.motor_maint_requests (site_id, customer_id, phone, phone_ok, note, staff_id)
      values (p_site, c.id, '+' || ph, phone_ok, note, sf.id) returning id into mid;
    return jsonb_build_object('status', 'maint_ok', 'site', st.name, 'id', mid,
      'customer', jsonb_build_object('name', c.name, 'code', c.code, 'box', c.box, 'area', c.area, 'meter_no', c.meter_no,
                                     'lat', c.lat, 'lng', c.lng, 'is_active', c.is_active),
      'phone_ok', phone_ok, 'note', note, 'staff_phone', coalesce(sf.phone, ''), 'staff_name', coalesce(sf.name, ''),
      'staffs', coalesce((select jsonb_agg(jsonb_build_object('phone', x.phone, 'name', x.name)) from public.motor_staff x
                           where x.id = any(st.wc_maint_staffs) and x.is_active and coalesce(x.phone,'') <> ''), '[]'::jsonb));
  end if;

  delete from public.motor_bot_state where site_id = p_site and phone = ph;
  if not phone_ok then return jsonb_build_object('status', 'phone_mismatch', 'site', st.name); end if;
  return public._motor_bot_ok(c, st);
end $function$;

-- تحديث لاحق (motor_bot_ainwzien_maint): أُضيف تدفّق «طلب الصيانة» لعين وزين داخل فرع feat_ext:
--   · «2» أو كلمة عطل → إذا الرقم مربوط: «اكتب مشكلتك» ثم عند وصولها تُنشأ طلب صيانة والرد
--     «تم إرسال طلب للصيانة. للمزيد من التفاصيل يرجى التواصل على الرقم 81966045.»
--     وإذا الرقم غير مربوط → «أرسل الباركود المربوط بالاشتراك مع وصف العطل».
-- النسخة الكاملة النهائية للدالة مطبّقة على قاعدة البيانات (motor_bot_lookup مع الأقسام A..F).

-- تحديث لاحق: القسم F صار «قائمة ترحيب» بدل رسالة رقم التواصل — أي رسالة غير مفهومة (مرحبا/صوت/غيره)
-- تردّ بقائمة الخدمات (1 للرصيد، 2 للصيانة) + رقم التواصل 81966045، ليختار الزبون الخدمة.

-- تحديث v2 (motor_bot_ainwzien_menu_v2): بوت عين وزين صار موجّهاً بقائمة:
--   · أي رسالة غير معروفة (ترحيب/أي لغة/كلام غير مفهوم) → القائمة (1 رصيد / 2 صيانة). تُعرض مرّة؛
--     وإن تكرّر إرسال رسالة/صوت دون اختيار → "هذا الرقم غير مخصّص للتواصل... 81966045".
--   · 0 = العودة للقائمة من أي خطوة. W2W = شكر الدفعة (كما هو).
--   · 1: رصيد بالهاتف؛ وإن لم يُطابق → يطلب الباركود (حالة bbc) ثم يعرض الرصيد.
--   · 2: يطلب وصف العطل دائماً (حالة mn:<customer_id>) ثم يُنشئ الطلب؛ وإن لم يُطابق الهاتف
--     → يطلب الباركود أولاً (حالة mbc) ثم وصف العطل (إصلاح: الباركود وحده ما عاد يُنشئ طلباً).
--   · رسائل الباركود الخاطئ تتضمّن "أو أرسل 0 للعودة". نافذة الحالة 45 دقيقة.
