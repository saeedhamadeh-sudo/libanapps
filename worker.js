import { WhishClient, parseCallbackUrl } from 'whish-pay';

// ============================================================
//  LibanApps — Cloudflare Worker
//  بيخدم ملفات الموقع + مسارات الـAPI بملف واحد
//  بدون أي مكتبة خارجية
// ============================================================

const MAX_BYTES = 3 * 1024 * 1024;

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// ============================================================
//  تحديثات النسخة المحلية — قائمة ملفات البرنامجين مع بصمتها (sha256)
//  بتنحسب من الملفات المنشورة نفسها، فكل ما ترفع تعديل على GitHub
//  بيوصل للبرامج المثبّتة عند الزباين بلا أي خطوة زيادة.
//  (معلومات الـinstaller و minLocal بتنقرا من public/offline-update.json إذا موجود)
// ============================================================
async function offlineManifest(env, url) {
  const hex = async (buf) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)))
    .map(b => b.toString(16).padStart(2, '0')).join('');
  const files = [], seen = new Set();
  // ملفات الدليل كتيرة (صور) — بصماتها جاهزة بملف واحد، حتى ما نتخطّى حد الطلبات الفرعية للـWorker
  let pre = {};
  try { const r = await env.ASSETS.fetch(new URL('/assets/guide/files.json', url.origin)); if (r.ok) pre = (await r.json()) || {}; } catch (e) {}
  const add = async (p) => {
    if (seen.has(p)) return null;
    seen.add(p);
    if (pre[p] && pre[p].sha256) { files.push({ path: p, sha256: pre[p].sha256, size: pre[p].size }); return null; }
    const r = await env.ASSETS.fetch(new URL('/' + p, url.origin));
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    files.push({ path: p, sha256: await hex(buf), size: buf.byteLength });
    return buf;
  };
  for (const page of ['app-alum.html', 'app-trade.html']) {
    const buf = await add(page);
    if (!buf) continue;
    const html = new TextDecoder().decode(buf);
    for (const m of html.matchAll(/["'(]\/?(assets\/[A-Za-z0-9_\-./]+\.(?:js|css|json|png|jpe?g|svg|webp|woff2?))/g)) {
      if (!m[1].includes('..')) await add(m[1]);
    }
  }
  let extra = {};
  try {
    const r = await env.ASSETS.fetch(new URL('/offline-update.json', url.origin));
    if (r.ok) { const j = await r.json(); extra = { minLocal: j.minLocal, installer: j.installer || null }; }
  } catch (e) {}
  files.sort((a, b) => a.path < b.path ? -1 : 1);
  const all = (await hex(new TextEncoder().encode(files.map(f => f.path + ':' + f.sha256).join('\n')))).slice(0, 10);
  const d = new Date();
  const stamp = d.getUTCFullYear() + '.' + String(d.getUTCMonth() + 1).padStart(2, '0') + '.' + String(d.getUTCDate()).padStart(2, '0');
  return json(200, { version: stamp + '-' + all, contentHash: all, builtAt: d.toISOString(),
    minLocal: extra.minLocal || '2.0.0', installer: extra.installer || null, files });
}

// ============================================================
//  رابط الوصول من برّا للنسخة المحلية — بكبسة وحدة من برنامج الزبون
//  · /api/tunnel/provision : نفق Cloudflare خاص بالمؤسسة + <الاسم>.libanapps.com
//  · /api/tunnel/domain    : دومين الزبون الخاص (app.mydomain.com) عبر Cloudflare for SaaS
//  · كل رابط بيتسجّل بجدول local_tunnels، والـWorker (route */*) بيمرّق طلباتو للنفق
//  Secrets: CF_TUNNEL_TOKEN (Account › Cloudflare Tunnel › Edit + Zone › DNS › Edit)
//           CF_API_TOKEN + CF_ZONE_ID (موجودين — تبع دومينات المتاجر، للدومين الخاص)
//  Vars:    CF_ACCOUNT_ID (wrangler.toml) · اختياري: TUNNEL_ZONE_ID و TUNNEL_DOMAIN
// ============================================================
const TUNNEL_RESERVED = new Set(['www', 'api', 'admin', 'super', 'mail', 'smtp', 'ftp', 'app', 'apps', 'store', 'stores',
  'libanapps', 'static', 'cdn', 'ns1', 'ns2', 'test', 'dev', 'staging', 'portal', 'login', 'account', 'support', 'help', 'status']);
const TUNNEL_SERVICE = 'http://127.0.0.1:47801';

// هل هالـhost رابط لنسخة محلية؟ (بيتخزّن بالذاكرة دقائق حتى ما نسأل قاعدة البيانات كل طلب)
const _ltCache = new Map();
async function isLocalTunnelHost(host, env) {
  host = String(host || '').toLowerCase();
  let site = '';
  try { site = new URL(env.WEBSITE_URL || '').hostname.toLowerCase(); } catch (e) {}
  if (!host || host === site || host === 'www.' + site || host === 'stores.' + site || host.endsWith('.workers.dev') || host === 'localhost') return false;
  const c = _ltCache.get(host);
  if (c && c.exp > Date.now()) return c.v;
  let v = false;
  try {
    const rows = await sbGetTO(env, `local_tunnels?hostname=eq.${encodeURIComponent(host)}&select=hostname,client_id&limit=1`, 2500);
    v = Array.isArray(rows) && rows.length > 0 ? rows[0] : false;
  } catch (e) { v = c ? c.v : false; }
  _ltCache.set(host, { v, exp: Date.now() + (v ? 300000 : 60000) });
  return v;
}

// مشترك: مين الزبون (من رمز دخولو على libanapps.com)
async function tunnelClient(request, env) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const u = await currentUser(request, env);
  if (!u || !u.id) return { err: json(401, { error: 'سجّل دخول بحساب libanapps.com من «التفعيل» أول' }) };
  const cr = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/my_client_id`, {
    method: 'POST', headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}'
  });
  const clientId = cr.ok ? await cr.json() : null;
  if (!clientId) return { err: json(403, { error: 'الحساب مش مربوط بمؤسسة' }) };
  return { clientId };
}
function tunnelCf(env) {
  return async (path, init) => {
    const r = await fetch('https://api.cloudflare.com/client/v4' + path, Object.assign({
      headers: { Authorization: `Bearer ${env.CF_TUNNEL_TOKEN}`, 'Content-Type': 'application/json' } }, init || {}));
    const j = await r.json().catch(() => ({}));
    if (!j.success) throw new Error((j.errors && j.errors[0] && j.errors[0].message) || ('Cloudflare HTTP ' + r.status));
    return j.result;
  };
}
async function ltRows(env, clientId) {
  return sbGet(env, `local_tunnels?client_id=eq.${clientId}&select=*`);
}
async function ltUpsert(env, row) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/local_tunnels?on_conflict=hostname`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(row)
  });
  if (!r.ok) throw new Error('تعذّر حفظ الرابط بقاعدة البيانات (شغّلت db/upgrade-local-tunnels.sql؟)');
  _ltCache.delete(row.hostname);
}
async function ltDelete(env, hostname) {
  await fetch(`${env.SUPABASE_URL}/rest/v1/local_tunnels?hostname=eq.${encodeURIComponent(hostname)}`, { method: 'DELETE', headers: sbHeaders(env) });
  _ltCache.delete(hostname);
}
// النفق بيوصّل كل روابط المؤسسة (الأساسي + الدومين الخاص) للبرنامج على الكمبيوتر
async function ltIngress(env, cf, tunnelId, hosts) {
  const ingress = hosts.filter(Boolean).map(h => ({ hostname: h, service: TUNNEL_SERVICE }));
  ingress.push({ service: 'http_status:404' });
  await cf(`/accounts/${env.CF_ACCOUNT_ID}/cfd_tunnel/${tunnelId}/configurations`, { method: 'PUT', body: JSON.stringify({ config: { ingress } }) });
}

async function tunnelProvision(request, env) {
  if (!env.CF_TUNNEL_TOKEN || !env.CF_ACCOUNT_ID) return json(503, { error: 'خدمة الرابط مش مفعّلة على الموقع بعد' });
  const who = await tunnelClient(request, env);
  if (who.err) return who.err;
  const clientId = who.clientId;
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const sub = String(body.subdomain || '').trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(sub)) return json(400, { error: 'الاسم لازم يكون أحرف إنكليزي صغيرة وأرقام و - بس (٢–٣٠ حرف)' });
  if (sub.length < 2 || TUNNEL_RESERVED.has(sub)) return json(400, { error: 'هالاسم محجوز — اختار اسم تاني' });
  const base = env.TUNNEL_DOMAIN || 'libanapps.com';
  const hostname = sub + '.' + base;
  const acc = env.CF_ACCOUNT_ID, cf = tunnelCf(env);
  try {
    const zoneId = env.TUNNEL_ZONE_ID || ((await cf(`/zones?name=${encodeURIComponent(base)}`))[0] || {}).id;
    if (!zoneId) return json(500, { error: 'الدومين ' + base + ' مش موجود بحساب Cloudflare' });
    const name = 'la-' + clientId;
    let t = (await cf(`/accounts/${acc}/cfd_tunnel?name=${encodeURIComponent(name)}&is_deleted=false`))[0];
    if (!t) t = await cf(`/accounts/${acc}/cfd_tunnel`, { method: 'POST', body: JSON.stringify({ name, config_src: 'cloudflare' }) });
    const target = `${t.id}.cfargotunnel.com`;
    const same = await cf(`/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}`);
    if (same.some(r => !(r.type === 'CNAME' && r.content === target))) return json(409, { error: 'الاسم «' + sub + '» مستعمل — اختار اسم تاني' });
    if (!same.length) await cf(`/zones/${zoneId}/dns_records`, { method: 'POST',
      body: JSON.stringify({ type: 'CNAME', name: hostname, content: target, proxied: true, comment: 'LibanApps Local ' + clientId }) });
    // الاسم القديم (إذا تغيّر) بينشال
    const mine = await cf(`/zones/${zoneId}/dns_records?type=CNAME&content=${encodeURIComponent(target)}`);
    for (const r of mine) if (r.name !== hostname) await cf(`/zones/${zoneId}/dns_records/${r.id}`, { method: 'DELETE' });
    const rows = await ltRows(env, clientId).catch(() => []);
    for (const r of rows) if (r.kind === 'sub' && r.hostname !== hostname) await ltDelete(env, r.hostname);
    await ltUpsert(env, { hostname, client_id: clientId, tunnel_id: t.id, kind: 'sub' });
    const customs = rows.filter(r => r.kind === 'custom').map(r => r.hostname);
    await ltIngress(env, cf, t.id, [hostname, ...customs]);
    const tunnelToken = await cf(`/accounts/${acc}/cfd_tunnel/${t.id}/token`);
    return json(200, { ok: true, hostname, token: tunnelToken, customs });
  } catch (e) {
    return json(502, { error: 'Cloudflare: ' + String(e && e.message || e) });
  }
}

// ============================================================
//  لما الكمبيوتر الأساسي مطفي: نسخة «للقراءة بس» للزباين والعمال (local_mirror)
//  نفس صفحة البرنامج، بس طلبات /local-api بتنخدم من السحابة — قراءة بس.
// ============================================================
const TUNNEL_DOWN = [502, 503, 504, 520, 521, 522, 523, 524, 530];
async function localPassthrough(request, env, url) {
  let bodyText = null;
  if (request.method === 'POST' && url.pathname.startsWith('/local-api/')) { try { bodyText = await request.clone().text(); } catch (e) {} }
  let r = null;
  try { r = await fetch(request); } catch (e) { r = null; }
  if (r && !TUNNEL_DOWN.includes(r.status)) return r;
  try { return await localMirror(request, env, url, bodyText); }
  catch (e) { return r || new Response('غير متاح حالياً', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }); }
}
const _lmCache = new Map();
async function localMirrorFetch(env, host, product, sid) {
  const k = host + '|' + product + '|' + sid, c = _lmCache.get(k);
  if (c && c.exp > Date.now()) return c.v;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/local_mirror_fetch`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_host: host, p_product: product, p_sid: sid || '' })
  });
  const v = r.ok ? await r.json() : null;
  if (_lmCache.size > 500) _lmCache.clear();
  _lmCache.set(k, { v, exp: Date.now() + 20000 });
  return v;
}
function mirrorRows(rows, q, clientId) {
  const norm = v => v === true ? '1' : v === false ? '0' : (v === null || v === undefined ? null : String(v));
  const val = (r, c) => { const x = r[c]; return x === undefined || x === null ? null : (typeof x === 'boolean' ? (x ? '1' : '0') : String(x)); };
  let out = rows.slice();
  for (const f of (q.f || [])) {
    const [c, op, v] = f;
    if (c === 'client_id') continue;
    if (op === 'eq') out = out.filter(r => val(r, c) === norm(v));
    else if (op === 'neq') out = out.filter(r => val(r, c) !== norm(v));
    else if (op === 'in') { const set = new Set((v || []).map(norm)); out = out.filter(r => set.has(val(r, c))); }
    else if (op === 'notin') { const set = new Set((v || []).map(norm)); out = out.filter(r => !set.has(val(r, c))); }
    else if (op === 'notnull') out = out.filter(r => val(r, c) !== null);
    else if (op === 'is') out = out.filter(r => v === null ? val(r, c) === null : val(r, c) === norm(v));
    else if (['gt', 'gte', 'lt', 'lte'].includes(op)) out = out.filter(r => {
      const a = typeof v === 'number' ? Number(r[c]) : val(r, c); if (a === null) return false;
      return op === 'gt' ? a > v : op === 'gte' ? a >= v : op === 'lt' ? a < v : a <= v; });
  }
  if (q.order && q.order[0]) {
    const c = q.order[0], asc = q.order[1] !== false;
    out.sort((a, b) => { const x = a[c], y = b[c]; if (x === y) return 0; if (x === undefined || x === null) return 1; if (y === undefined || y === null) return -1;
      return (x < y ? -1 : 1) * (asc ? 1 : -1); });
  }
  if (q.range) out = out.slice(q.range[0], q.range[1] + 1); else if (q.limit) out = out.slice(0, q.limit);
  out = out.map(r => Object.assign({}, r, { client_id: clientId }));
  const cols = String(q.cols || '*').split(',').map(x => x.trim()).filter(Boolean);
  if (!cols.includes('*')) out = out.map(r => { const o = {}; cols.forEach(c => { o[c] = r[c] === undefined ? null : r[c]; }); return o; });
  if (q.single) {
    if (out.length > 1 || (!out.length && q.single === 'one')) return { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } };
    return { data: out[0] || null, error: null };
  }
  return { data: out, error: null };
}
async function localMirror(request, env, url, bodyText) {
  const host = url.hostname.toLowerCase();
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const sid = request.headers.get('X-LA-Sid') || '';
  const html = (h, st) => new Response(h, { status: st || 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  const ok = (data, error) => json(200, { data: data === undefined ? null : data, error: error || null });

  // صفحات البرنامجين
  const pm = p.match(/^\/(?:portal-)?(trade|alum)(?:\/|$)/);
  if (pm) {
    if (p !== '/' + pm[1]) return Response.redirect(url.origin + '/' + pm[1], 302);
    const a = await env.ASSETS.fetch(new URL('/app-' + pm[1] + '.html', url.origin));
    let page = await a.text();
    page = page.replace(/<script[^>]+@supabase\/supabase-js[^>]*><\/script>/,
      '<script>window.LA_LOCAL={mirror:true};</script><script src="/local/supabase-local.js"></script>' +
      '<script src="/local/local-ui.js" defer></script><script src="/local/mirror-banner.js" defer></script>');
    return html(page);
  }
  if (p === '/') {
    return html('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LibanApps</title>' +
      '<style>body{margin:0;font-family:Cairo,Tajawal,system-ui,sans-serif;background:#F4F8FB;color:#12324F}.w{max-width:440px;margin:12vh auto;padding:28px 16px;text-align:center}' +
      'a.b{display:block;margin:10px 0;background:#E08A2B;color:#fff;padding:14px;border-radius:14px;text-decoration:none;font-weight:800}p{color:#6A7C8C;line-height:1.8}</style></head>' +
      '<body><div class="w"><h2>📴 الكمبيوتر الأساسي بالمحل مطفي</h2><p>فيك تفوت بحساب الزبون أو العامل وتشوف آخر نسخة محفوظة — للقراءة بس.</p>' +
      '<a class="b" href="/trade">محاسبة التجارة</a><a class="b" href="/alum">محاسبة الألمنيوم</a><p>للدعم اتصل: <b dir="ltr">03/027797</b></p></div>' +
      '<script src="/local/local-ui.js" defer></script></body></html>');
  }
  if (p === '/local-api/status') return json(200, { mirror: true, webVersion: 'mirror', local: false, version: 'mirror' });
  if (p === '/local-api/live') {
    if (request.method === 'GET') return new Response('retry: 60000\n\n', { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } });
    return json(200, { ok: true });
  }
  if (p.startsWith('/local-api/rpc/')) {
    const name = p.slice(15);
    let args = {}; try { args = bodyText ? JSON.parse(bodyText) : {}; } catch (e) {}
    const prod = ['trade', 'alum'].includes(args.p_product) ? args.p_product : 'trade';
    const sbRpc = async (fn, a) => { const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify(a) }); return r.ok ? r.json() : null; };
    if (name === 'app_mode') return ok({ secure: true, mirror: true });
    if (name === 'is_admin') return ok(false);
    if (name === 'autolink_my_client') return ok(null);
    if (name === 'app_access') {
      const f = await localMirrorFetch(env, host, prod, '');
      if (!f || !f.ok) return ok({ ok: false, reason: 'error', message: 'رابط غير معروف' });
      const sub = f.sub;
      if (!sub) return ok({ ok: false, reason: 'no_subscription', client_id: f.client_id });
      const exp = new Date(sub.expires_at).getTime(), active = sub.status === 'active' && exp > Date.now();
      return ok({ ok: active, reason: sub.status !== 'active' ? 'suspended' : (active ? 'active' : 'expired'), client_id: f.client_id,
        plan: sub.plan, trial: sub.plan === 'trial', expires_at: sub.expires_at, days_left: Math.max(0, Math.ceil((exp - Date.now()) / 86400000)), subscription_id: sub.id });
    }
    if (name === 'app_login') {
      const r = await sbRpc('local_mirror_login', { p_host: host, p_product: prod, p_username: args.p_username, p_password: args.p_password, p_sid: sid });
      for (const k of Array.from(_lmCache.keys())) if (k.endsWith('|' + sid)) _lmCache.delete(k);
      return ok(r || { ok: false, reason: 'error', message: 'تعذّر الاتصال' });
    }
    if (name === 'app_logout') { await sbRpc('local_mirror_logout', { p_sid: sid, p_product: prod }); return ok(null); }
    return ok({ ok: false, reason: 'error', message: 'الكمبيوتر الأساسي مطفي — هالشي مش متاح هلق' });
  }
  if (p === '/local-api/q') {
    let q = {}; try { q = bodyText ? JSON.parse(bodyText) : {}; } catch (e) {}
    if (q.op && q.op !== 'select') return ok(null, { code: '42501', message: 'الكمبيوتر الأساسي مطفي — النسخة هلق للقراءة بس' });
    const tbl = String(q.t || ''), m = tbl.match(/^(trade|alum)_([a-z_]+)$/);
    if (!m) return ok(q.single ? null : []);
    const f = await localMirrorFetch(env, host, m[1], sid);
    if (!f || !f.ok) return ok(q.single ? null : []);
    const rows = m[2] === 'app_settings' ? ((f.settings && f.settings.app_settings) || []) : ((f.data && f.data[m[2]]) || []);
    return json(200, mirrorRows(rows, q, f.client_id));
  }
  // ملفات (assets / local / صور...)
  const a = await env.ASSETS.fetch(new URL(url.pathname, url.origin));
  if (a.status !== 404) return a;
  return new Response('غير متاح حالياً — الكمبيوتر الأساسي مطفي', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

// دومين الزبون الخاص — action: add | refresh | remove
async function tunnelDomain(request, env) {
  if (!env.CF_TUNNEL_TOKEN || !env.CF_ACCOUNT_ID || !env.CF_API_TOKEN || !env.CF_ZONE_ID) return json(503, { error: 'خدمة الدومين الخاص مش مفعّلة على الموقع بعد' });
  const who = await tunnelClient(request, env);
  if (who.err) return who.err;
  const clientId = who.clientId;
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const cf = tunnelCf(env);
  try {
    const rows = await ltRows(env, clientId);
    const subRow = rows.find(r => r.kind === 'sub');
    if (!subRow) return json(400, { error: 'فعّل رابط libanapps.com أول (فوق)، وبعدين اربط الدومين' });
    const custom = rows.find(r => r.kind === 'custom');
    const target = subRow.hostname;

    if (body.action === 'add') {
      const domain = normalizeDomain(body.domain);
      if (!domain) return json(400, { error: 'الدومين مش صالح — مثال: app.mybrand.com' });
      if (isPlatformHost(domain, env)) return json(400, { error: 'هالدومين محجوز للمنصة' });
      if (custom && custom.hostname !== domain) return json(400, { error: 'عندك دومين مربوط (' + custom.hostname + ') — شيلو أول' });
      const taken = await sbGet(env, `local_tunnels?hostname=eq.${encodeURIComponent(domain)}&select=client_id&limit=1`);
      if (taken[0] && taken[0].client_id !== clientId) return json(400, { error: 'هالدومين مربوط بحساب تاني' });
      const used = await sbGet(env, `store_domains?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`).catch(() => []);
      if (used.length) return json(400, { error: 'هالدومين مربوط بمتجر' });
      let ch = (await cfApi(env, 'GET', `/custom_hostnames?hostname=${encodeURIComponent(domain)}`));
      let res = ch.success && ch.result && ch.result[0];
      if (!res) {
        const j = await cfApi(env, 'POST', '/custom_hostnames', { hostname: domain, custom_origin_server: target,
          ssl: { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } } });
        if (!j.success) return json(400, { error: cfError(j) });
        res = j.result;
      }
      await ltUpsert(env, { hostname: domain, client_id: clientId, tunnel_id: subRow.tunnel_id, kind: 'custom', cf_hostname_id: res.id });
      await ltIngress(env, cf, subRow.tunnel_id, [target, domain]);
      const ov = res.ownership_verification || {};
      return json(200, { ok: true, domain, cname_target: target, txt_name: ov.name || null, txt_value: ov.value || null, ...mapCf(res) });
    }
    if (!custom) return json(200, { ok: true, domain: null, cname_target: target });
    if (body.action === 'refresh' || !body.action) {
      const j = await cfApi(env, 'GET', `/custom_hostnames?hostname=${encodeURIComponent(custom.hostname)}`);
      const res = j.success && j.result && j.result[0];
      if (!res) return json(200, { ok: true, domain: custom.hostname, cname_target: target, status: 'failed', cf_status: 'missing', ssl_status: '' });
      const ov = res.ownership_verification || {};
      return json(200, { ok: true, domain: custom.hostname, cname_target: target, txt_name: ov.name || null, txt_value: ov.value || null, ...mapCf(res) });
    }
    if (body.action === 'remove') {
      const j = await cfApi(env, 'GET', `/custom_hostnames?hostname=${encodeURIComponent(custom.hostname)}`);
      const res = j.success && j.result && j.result[0];
      if (res) await cfApi(env, 'DELETE', `/custom_hostnames/${res.id}`);
      await ltDelete(env, custom.hostname);
      await ltIngress(env, cf, subRow.tunnel_id, [target]);
      return json(200, { ok: true, domain: null, cname_target: target });
    }
    return json(400, { error: 'bad action' });
  } catch (e) {
    return json(502, { error: String(e && e.message || e) });
  }
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- حفظ الفاتورة ----------
async function storeInvoice(request, env) {
  const URL_ = env.SUPABASE_URL;
  const KEY = env.SUPABASE_SERVICE_KEY;
  if (!URL_ || !KEY) return json(500, { error: 'server not configured' });

  let body;
  try { body = await request.json(); }
  catch { return json(400, { error: 'bad json' }); }

  const { token, pdf_base64 } = body || {};
  if (!token || !pdf_base64) return json(400, { error: 'missing fields' });

  let bytes;
  try { bytes = b64ToBytes(pdf_base64); }
  catch { return json(400, { error: 'bad base64' }); }
  if (!bytes.length || bytes.length > MAX_BYTES) return json(400, { error: 'bad file size' });
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== '%PDF') {
    return json(400, { error: 'not a pdf' });
  }

  const h = { apikey: KEY, Authorization: `Bearer ${KEY}` };

  const q = `${URL_}/rest/v1/orders?token=eq.${encodeURIComponent(token)}` +
            `&select=id,order_no,invoice_pdf_url&limit=1`;
  const r1 = await fetch(q, { headers: h });
  if (!r1.ok) return json(500, { error: 'lookup failed' });
  const rows = await r1.json();
  const order = rows && rows[0];
  if (!order) return json(404, { error: 'order not found' });
  if (order.invoice_pdf_url) return json(200, { url: order.invoice_pdf_url, cached: true });

  const path = `${order.id}-${order.order_no}.pdf`;
  const up = await fetch(`${URL_}/storage/v1/object/invoices/${encodeURIComponent(path)}`, {
    method: 'POST',
    headers: { ...h, 'Content-Type': 'application/pdf' },
    body: bytes
  });
  if (!up.ok) {
    const t = await up.text();
    if (!t.includes('already exists') && !t.includes('Duplicate')) {
      return json(500, { error: 'upload failed' });
    }
  }

  const url = `${URL_}/storage/v1/object/public/invoices/${encodeURIComponent(path)}`;
  await fetch(`${URL_}/rest/v1/orders?id=eq.${order.id}`, {
    method: 'PATCH',
    headers: { ...h, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ invoice_pdf_url: url })
  });

  return json(200, { url });
}


// ---------- مساعد Supabase ----------
function sbHeaders(env) {
  const k = env.SUPABASE_SERVICE_KEY;
  return { apikey: k, Authorization: `Bearer ${k}` };
}
// مشرف المنصة؟ — عبر is_admin() بجلسة المستخدم نفسها، فتنطبق شروطها (ومنها التحقق بخطوتين)
async function adminRows(env, request) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return [];
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/is_admin`, {
    method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY || 'sb_publishable_ypfm_aulpcqBpeFpyD_7iw_mA4DNlR5', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}'
  });
  if (!r.ok) return [];
  return (await r.json()) === true ? [1] : [];
}
async function sbGet(env, path) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, { headers: sbHeaders(env) });
  if (!r.ok) throw new Error('db read failed');
  return r.json();
}
// نسخة محدودة بمهلة زمنية من sbGet — تُستعمل بمسارات صفحة المتجر الحيّة (SSR) حيث ما بنقدر
// نخلّي الزائر ينتظر اتصال بطيء أو عالق بقاعدة البيانات بلا حد أقصى؛ منفشل بسرعة ومنكمّل بدونها.
async function sbGetTO(env, path, ms) {
  const ac = new AbortController(), id = setTimeout(() => ac.abort(), ms || 3000);
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, { headers: sbHeaders(env), signal: ac.signal });
    if (!r.ok) throw new Error('db read failed');
    return await r.json();
  } finally { clearTimeout(id); }
}
async function sbPatch(env, path, body) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify(body)
  });
}

// ---------- عميل Whish لمطعم معيّن ----------
async function whishFor(env, restaurantId) {
  const rows = await sbGet(env,
    `payment_credentials?restaurant_id=eq.${restaurantId}&select=*&limit=1`);
  const c = rows[0];
  if (!c || !c.whish_enabled || !c.whish_channel || !c.whish_secret) return null;
  return {
    cred: c,
    client: new WhishClient({
      channel: c.whish_channel,
      secret: c.whish_secret,
      websiteUrl: c.website_url || env.WEBSITE_URL,
      // نمرّرها صراحةً: على Cloudflare ما في NODE_ENV
      environment: (env.WHISH_ENV === 'sandbox') ? 'sandbox' : 'production'
    })
  };
}

// ---------- إنشاء دفعة ----------
async function whishCreate(request, env) {
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const { order_id, slug } = body || {};
  if (!order_id || !slug) return json(400, { error: 'missing fields' });

  const orders = await sbGet(env,
    `orders?id=eq.${Number(order_id)}&select=id,order_no,restaurant_id,total_usd,total_lbp,status,token&limit=1`);
  const order = orders[0];
  if (!order) return json(404, { error: 'order not found' });
  if (order.status === 'paid') return json(400, { error: 'already paid' });
  // فقط طلب جديد أو بانتظار الدفع — لا نسمح بإرجاع طلب قيد التحضير أو مُسلَّم إلى «بانتظار الدفع»
  if (!['pending', 'awaiting_payment'].includes(order.status)) return json(400, { error: 'order not payable' });

  const rests = await sbGet(env,
    `restaurants?id=eq.${order.restaurant_id}&select=id,slug,name_en&limit=1`);
  const rest = rests[0];
  if (!rest || rest.slug !== slug) return json(400, { error: 'restaurant mismatch' });

  const w = await whishFor(env, order.restaurant_id);
  if (!w) return json(400, { error: 'الدفع عبر Whish غير مفعّل لهذا المطعم' });

  const currency = w.cred.whish_currency === 'LBP' ? 'LBP' : 'USD';
  const amount = currency === 'LBP' ? Number(order.total_lbp) : Number(order.total_usd);
  if (!(amount > 0)) return json(400, { error: 'invalid amount' });

  const site = env.WEBSITE_URL;
  try {
    const result = await w.client.createPayment({
      amount,
      currency,
      invoice: `${rest.name_en} — ${order.order_no}`,
      externalId: Number(order.id),
      successCallbackUrl: `${site}/api/whish/callback-success`,
      failureCallbackUrl: `${site}/api/whish/callback-failure`,
      successRedirectUrl: `${site}/i/${encodeURIComponent(order.token)}`,
      failureRedirectUrl: `${site}/${rest.slug}?payment=failed`
    });

    if (!result.success) {
      return json(400, { error: (result.dialog && result.dialog.message) || 'payment rejected' });
    }

    await sbPatch(env, `orders?id=eq.${order.id}&status=in.(pending,awaiting_payment)`,
      { status: 'awaiting_payment', whish_currency: currency });

    return json(200, { collectUrl: result.collectUrl });
  } catch (e) {
    console.error('whish create failed', e);
    var d = (e && e.dialog && e.dialog.message) || '';
    var parts = [];
    if (e && e.code) parts.push(e.code);
    if (e && e.httpStatus) parts.push('HTTP ' + e.httpStatus);
    if (d) parts.push(d);
    else if (e && e.message) parts.push(e.message);
    return json(502, {
      error: 'بوابة الدفع رفضت العملية: ' + (parts.join(' · ') || 'سبب غير معروف'),
      env: (env.WHISH_ENV === 'sandbox') ? 'sandbox' : 'production',
      site: w.cred.website_url || env.WEBSITE_URL,
      currency: currency,
      amount: amount
    });
  }
}

// ---------- تأكيد الدفع ----------
async function whishSuccess(request, env) {
  const parsed = parseCallbackUrl(request.url) || {};
  const { externalId, currency } = parsed;
  if (!externalId || !currency) return json(400, { error: 'malformed callback' });

  const orders = await sbGet(env,
    `orders?id=eq.${Number(externalId)}&select=id,restaurant_id,total_usd,total_lbp,status&limit=1`);
  const order = orders[0];
  if (!order) return json(404, { error: 'unknown order' });
  if (order.status === 'paid') return json(200, { ok: true, already: true });

  const w = await whishFor(env, order.restaurant_id);
  if (!w) return json(400, { error: 'no credentials' });

  let status;
  try {
    status = await w.client.getPaymentStatus(currency, Number(externalId));
  } catch (e) {
    console.error('status check failed', e && (e.code || e.message));
    return json(502, { error: 'status check failed' });
  }

  if (status.collectStatus !== 'success') {
    return json(400, { error: 'not confirmed', status: status.collectStatus });
  }

  // getPaymentStatus من Whish ما بيرجّع حقل amount (شفناها فعلياً برد حقيقي: فيه
  // بس collectStatus و payerPhoneNumber) — فمنتحقق من المبلغ فقط إذا كان موجوداً
  if (status.amount !== undefined && status.amount !== null) {
    const expected = currency === 'LBP' ? Number(order.total_lbp) : Number(order.total_usd);
    if (!w.client.validateAmount(Number(status.amount), expected, currency)) {
      console.error('amount mismatch', order.id, status.amount, expected);
      return json(400, { error: 'amount mismatch' });
    }
  }

  // idempotent: لا نلمس طلباً مدفوعاً مسبقاً
  await sbPatch(env, `orders?id=eq.${order.id}&status=neq.paid`, {
    status: 'paid',
    paid_at: new Date().toISOString(),
    whish_txn_id: status.transactionId || null,
    whish_currency: currency
  });

  return json(200, { ok: true });
}

// ---------- فشل الدفع ----------
async function whishFailure(request, env) {
  const { externalId, errorCode } = parseCallbackUrl(request.url) || {};
  if (!externalId) return json(400, { error: 'malformed callback' });
  // رابط الفشل يمكن لأي أحد استدعاؤه — لا نغيّر الحالة هنا؛ التأكيد يتم فقط بسؤال Whish في مسار النجاح/التحقق
  console.log('payment failed', externalId, errorCode);
  return json(200, { ok: true });
}





// ---------- وسيط الصور: بتنخدم من كاش Cloudflare بدل Supabase ----------
//  /img/items/xxx.jpg  →  Supabase Storage
//  أول طلب بيجيبها من Supabase، وبعدها بتنخدم من الكاش مجاناً
async function imageProxy(request, env, ctx, url) {
  const path = url.pathname.replace(/^\/img\//, '');
  if (!path || path.indexOf('..') >= 0) return new Response('bad path', { status: 400 });

  // ?w=480 → نسخة مصغّرة (وبصيغة WebP للمتصفحات اللي بتدعمها). بنقرّب العرض لأقرب مقاس جاهز عشان ما يتكاثر عدد النسخ
  const SIZES = [160, 240, 320, 360, 480, 640, 800, 1024, 1280, 1600];
  const wq = parseInt(url.searchParams.get('w') || '', 10);
  const w = wq > 0 ? (SIZES.find(x => x >= wq) || SIZES[SIZES.length - 1]) : 0;
  const webp = w && /image\/webp/i.test(request.headers.get('Accept') || '') && /\.(png|jpe?g)$/i.test(path);
  const keyUrl = new URL(url.origin + url.pathname);
  if (w) keyUrl.searchParams.set('w', String(w) + (webp ? 'w' : 'o'));

  const cache = caches.default;
  const key = new Request(keyUrl.toString(), { method: 'GET' });
  const hit = await cache.match(key);
  if (hit) return hit;

  const target = `${env.SUPABASE_URL}/storage/v1/object/public/${path}`;
  const cf = { cacheEverything: true, cacheTtl: 604800 };
  if (w) cf.image = { width: w, fit: 'scale-down', quality: webp ? 74 : 80, ...(webp ? { format: 'webp' } : {}) };
  let res = await fetch(target, { cf });
  // لو ميزة تصغير الصور مش مفعّلة بحساب Cloudflare، بنرجع للصورة الأصلية بدل ما نفشل
  if (w && !res.ok) res = await fetch(target, { cf: { cacheEverything: true, cacheTtl: 604800 } });
  if (!res.ok) return new Response('not found', { status: 404 });

  // صور نقطية فقط (وPDF) — لا SVG ولا HTML من نطاق الموقع، حتى لا يُنفَّذ سكربت مرفوع باسم صورة
  const ctype = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const OK_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif', 'image/avif', 'image/x-icon', 'image/vnd.microsoft.icon', 'application/pdf'];
  if (!OK_TYPES.includes(ctype)) return new Response('unsupported file type', { status: 415 });

  const out = new Response(res.body, res);
  out.headers.set('Content-Type', ctype);
  out.headers.set('X-Content-Type-Options', 'nosniff');
  if (ctype !== 'application/pdf') out.headers.set('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  out.headers.set('Cache-Control', 'public, max-age=31536000, immutable');  // سنة — كل صورة مرفوعة إلها اسم جديد
  out.headers.set('X-LibanApps-Cache', 'MISS');
  if (w) out.headers.set('Vary', 'Accept');
  out.headers.delete('set-cookie');
  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(key, out.clone()));
  return out;
}


// ---------- توليد رمز تفعيل موقّع (لبرامج المحاسبة أوفلاين: ALUM / TRADE) ----------
//  نفس خوارزمية أداة client-setup — بس المفتاح الخاص هون بيجي من Secret،
//  مش مكتوب بالكود (هاد الملف على GitHub).
function b64urlBytes(bytes) {
  let bin = '';
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const PRODUCT_SIGNING_ENV = { alum: 'ALUM_PRIVATE_KEY_JWK', trade: 'TRADE_PRIVATE_KEY_JWK' };
async function generateActivationSerial(env, productCode, label, expMs) {
  const envVar = PRODUCT_SIGNING_ENV[productCode];
  if (!envVar || !env[envVar]) return null;   // المنتج ما إلو توقيع (متل menu) أو السر مش مضاف
  let privJwk;
  try { privJwk = JSON.parse(env[envVar]); }
  catch { console.error('bad signing key JSON for', productCode); return null; }
  const key = await crypto.subtle.importKey(
    'jwk', privJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const payload = { label: label || '', exp: expMs };
  const payloadB64 = b64urlBytes(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(payloadB64));
  return 'HMDH1.' + payloadB64 + '.' + b64urlBytes(sig);
}

// ---------- تحقّق مباشر من الدفع وتفعيل فوري ----------
//  ما بيعتمد على نداء Whish للسيرفر — منسأل Whish مباشرة
//  بيناديها الزبون لما يرجع من صفحة الدفع، وبتناديها لوحتك كمان
async function buyVerify(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const pid = Number(body.purchase_id);
  if (!pid) return json(400, { error: 'missing purchase_id' });

  const rows = await sbGet(env,
    `purchases?id=eq.${pid}&select=id,user_id,amount_usd,status,product_code,biz_name,pay_method,suyool_tran_id,suyool_ts&limit=1`);
  const p = rows[0];
  if (!p) return json(404, { error: 'purchase not found' });

  // صاحب العملية أو مشرف المنصة
  if (p.user_id !== me.id) {
    const adm = await adminRows(env, request);
    if (!adm.length) return json(403, { error: 'not allowed' });
  }

  if (p.status === 'paid') return json(200, { ok: true, already: true });

  // عملية Suyool: نسأل Suyool مباشرة
  if (p.pay_method === 'suyool') {
    const c = await suyoolCheck(env, p);
    if (c.state === 'paid') return json(200, { ok: true, activated: true, result: c.result });
    return json(200, { ok: false, status: 'pending', message: c.error === 'amount_mismatch' ? 'المبلغ غير مطابق' : 'لم يُؤكَّد الدفع بعد لدى Suyool' });
  }

  const w = await platformWhish(env);
  if (!w) return json(400, { error: 'الدفع الإلكتروني غير مفعّل' });

  let st;
  try { st = await w.client.getPaymentStatus('USD', Number(p.id)); }
  catch (e) {
    console.error('verify status failed', e);
    return json(502, { error: 'تعذّر التحقق من الدفعة لدى Whish' });
  }

  if (st.collectStatus !== 'success') {
    return json(200, { ok: false, status: st.collectStatus || 'pending',
                       message: 'لم يُؤكَّد الدفع بعد' });
  }
  // ملاحظة: رد getPaymentStatus من Whish ما بيرجّع حقل amount أصلاً
  // (رجّع فقط collectStatus و payerPhoneNumber) — فالمبلغ انحدد فعلياً
  // وقت إنشاء الدفعة (createPayment) وربطناه بـ externalId، فلا داعي
  // ولا طريقة نتحقق منه مرة ثانية هون.
  if (st.amount !== undefined && st.amount !== null) {
    const got = Number(st.amount);
    const want = Number(p.amount_usd);
    const okAmount = w.client.validateAmount(got, want, 'USD')
                     || (isFinite(got) && got >= want - 0.01);
    if (!okAmount) {
      return json(400, {
        error: 'المبلغ غير مطابق',
        whish_amount: got, expected: want, currency: st.currency || 'USD',
        status: st.collectStatus
      });
    }
  }

  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/provision_purchase`, {
    method: 'POST',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_id: Number(p.id), p_txn: st.transactionId || null })
  });
  if (!r.ok) {
    const t = await r.text();
    console.error('provision failed', t);
    return json(500, { error: 'تعذّر التفعيل: ' + t.slice(0, 120) });
  }
  const out = await r.json();

  // لبرامج المحاسبة الأوفلاين (ALUM/TRADE) — نولّد رمز التفعيل الموقّع ونحفظه
  // بالاشتراك حتى يظهر للزبون بصفحة "اشتراكاتي"
  if ((p.product_code === 'alum' || p.product_code === 'trade') && out.expires_at) {
    try {
      const subRows = await sbGet(env, `purchases?id=eq.${p.id}&select=subscription_id&limit=1`);
      const subId = subRows[0] && subRows[0].subscription_id;
      if (subId) {
        const label = p.biz_name || '';
        const expMs = new Date(out.expires_at).getTime();
        const serial = await generateActivationSerial(env, p.product_code, label, expMs);
        if (serial) {
          await sbPatch(env, `subscriptions?id=eq.${subId}`, { key: serial });
          out.key = serial;
        } else {
          console.error('activation serial not generated — missing signing secret for', p.product_code);
        }
      }
    } catch (e) {
      console.error('activation serial generation failed', e);
      // ما منفشّل كل عملية التفعيل بسبب هيدا — الاشتراك تفعّل، بس المفتاح ممكن يضل القديم
    }
  }

  return json(200, { ok: true, activated: true, result: out });
}

// ---------- شراء باقة من الموقع ----------
async function platformWhish(env) {
  const rows = await sbGet(env, 'platform_settings?id=eq.1&select=*&limit=1');
  const s = rows[0];
  if (!s || !s.whish_enabled || !s.whish_channel || !s.whish_secret) return null;
  return {
    row: s,
    client: new WhishClient({
      channel: s.whish_channel,
      secret: s.whish_secret,
      websiteUrl: s.website_url || env.WEBSITE_URL,
      environment: (env.WHISH_ENV === 'sandbox') ? 'sandbox' : 'production'
    })
  };
}

// من هو صاحب الطلب؟
async function currentUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` }
  });
  if (!r.ok) return null;
  return r.json();
}

// ============================================================
//  التحقق بخطوتين (2FA) — الرمز نفسه (TOTP) مُدار من Supabase Auth مباشرة من المتصفح
//  (sb.auth.mfa.*). هون بس الرموز الاحتياطية (backup codes) + تعطيل المشرف الطارئ.
// ============================================================
const BC_ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // بدون أحرف/أرقام ملتبسة (0/O، 1/I/L)
function genBackupCode() {
  var out = '';
  var r = crypto.getRandomValues(new Uint8Array(8));
  for (var i = 0; i < 8; i++) { if (i === 4) out += '-'; out += BC_ALPHA[r[i] % BC_ALPHA.length]; }
  return out;
}
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
// نص الخطأ الحقيقي من Supabase — حتى ما يضيع سبب الفشل (مثلاً: الجدول مش موجود)
async function sbErrText(r) {
  let t = ''; try { t = await r.text(); } catch (e) {}
  let m = t; try { const j = JSON.parse(t); m = j.message || j.hint || j.code || t; } catch (e) {}
  if (/mfa_backup_codes/.test(m) && /(not find|does not exist|PGRST205|42P01)/i.test(t)) m = 'mfa_backup_codes table missing — run db/upgrade-mfa-backup-codes.sql';
  return `HTTP ${r.status}${m ? ': ' + String(m).slice(0, 160) : ''}`;
}
async function mfaBackupGenerate(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  const codes = Array.from({ length: 8 }, genBackupCode);
  const hashes = await Promise.all(codes.map(sha256Hex));
  // نمسح القديمة (مستعملة أو لأ) ونحط دفعة جديدة — تفعيل جديد بيلغي الرموز السابقة
  const del = await fetch(`${env.SUPABASE_URL}/rest/v1/mfa_backup_codes?user_id=eq.${me.id}`, {
    method: 'DELETE', headers: sbHeaders(env)
  });
  if (!del.ok) return json(500, { error: 'تعذّر تجديد الرموز الاحتياطية — ' + await sbErrText(del) });
  const rows = hashes.map(h => ({ user_id: me.id, code_hash: h }));
  const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/mfa_backup_codes`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=minimal' }, body: JSON.stringify(rows)
  });
  if (!ins.ok) return json(500, { error: 'تعذّر حفظ الرموز الاحتياطية — ' + await sbErrText(ins) });
  return json(200, { ok: true, codes }); // بترجع نص واضح مرة وحدة بس — ما بتنخزن أبداً
}
async function mfaBackupStatus(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  const rows = await sbGet(env, `mfa_backup_codes?user_id=eq.${me.id}&used_at=is.null&select=id`);
  return json(200, { ok: true, unused: rows.length });
}
async function mfaBackupVerify(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const code = String(body.code || '').trim().toUpperCase();
  if (!code) return json(400, { error: 'أدخل الرمز' });
  const hash = await sha256Hex(code);
  const rows = await sbGet(env, `mfa_backup_codes?user_id=eq.${me.id}&code_hash=eq.${hash}&used_at=is.null&select=id&limit=1`);
  if (!rows.length) return json(200, { ok: false, error: 'الرمز غير صحيح أو سبق استخدامه' });
  await sbPatch(env, `mfa_backup_codes?id=eq.${rows[0].id}`, { used_at: new Date().toISOString() });
  const left = await sbGet(env, `mfa_backup_codes?user_id=eq.${me.id}&used_at=is.null&select=id`);
  return json(200, { ok: true, remaining: left.length });
}
// تغيير كلمة المرور بعد رابط الاسترجاع لحساب محمي بالتحقق بخطوتين، بس بالرمز الاحتياطي
// (لما يكون ضايع تطبيق المصادقة). الشرطين: جلسة الاسترجاع من البريد + رمز احتياطي صالح.
async function resetWithBackup(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'انتهت صلاحية الرابط أو سبق استخدامه — اطلب رابطًا جديدًا' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const code = String(body.code || '').trim().toUpperCase();
  const password = String(body.password || '');
  if (!code) return json(400, { error: 'أدخل الرمز' });
  if (password.length < 6) return json(400, { error: 'كلمة المرور قصيرة (6 أحرف على الأقل)' });
  const hash = await sha256Hex(code);
  const rows = await sbGet(env, `mfa_backup_codes?user_id=eq.${me.id}&code_hash=eq.${hash}&used_at=is.null&select=id&limit=1`);
  if (!rows.length) return json(200, { ok: false, error: 'الرمز غير صحيح أو سبق استخدامه' });
  const up = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${me.id}`, {
    method: 'PUT',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ password })
  });
  if (!up.ok) return json(500, { error: 'تعذّر تغيير كلمة المرور — ' + await sbErrText(up) });
  await sbPatch(env, `mfa_backup_codes?id=eq.${rows[0].id}`, { used_at: new Date().toISOString() });
  return json(200, { ok: true });
}
async function mfaBackupClear(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  await fetch(`${env.SUPABASE_URL}/rest/v1/mfa_backup_codes?user_id=eq.${me.id}`, { method: 'DELETE', headers: sbHeaders(env) });
  return json(200, { ok: true });
}
// ============================================================
//  الدخول / التسجيل بكود واتس اب
//  المزوّد بيتحدد من متغيرات Cloudflare (WA_PROVIDER ...) — شوف WHATSAPP-SETUP.md
// ============================================================
const WA_CODE_TTL_MIN = 10;      // صلاحية الكود بالدقايق
const WA_MAX_ATTEMPTS = 5;       // محاولات لكل كود
const WA_RESEND_SEC   = 60;      // أقل مدة بين كودين لنفس الرقم
const WA_PER_PHONE_H  = 5;       // أقصى عدد أكواد لنفس الرقم بالساعة
const WA_PER_IP_H     = 20;      // أقصى عدد أكواد من نفس الجهاز/الشبكة بالساعة
const WA_EMAIL_DOMAIN = 'wa.libanapps.com';

// نفس منطق public.norm_phone() بقاعدة البيانات
function normPhone(p) {
  const raw = String(p || '').trim();
  let d = raw.replace(/\D/g, '');
  if (!d) return '';
  // رقم دولي كامل (+… أو 00…) من قائمة الدول — منتركو متل ما هو
  if (raw.startsWith('+')) return d;
  if (d.startsWith('00')) return d.slice(2);
  if (d.startsWith('961')) return d;
  if (d.startsWith('0')) d = d.slice(1);
  if (d.length >= 7 && d.length <= 8) return '961' + d;
  return d;
}
function validPhone(d) {
  if (!/^\d{8,15}$/.test(d)) return false;
  if (d.startsWith('972')) return false;          // إسرائيل غير مسموحة
  if (d.startsWith('961')) return /^961(3\d{6}|7\d{7}|8[01]\d{6}|[1-9]\d{6})$/.test(d);
  return true;
}
function waCode() {
  const r = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
  return String(r).padStart(6, '0');
}
function waFill(tpl, v) {
  return String(tpl).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (v[k] != null ? String(v[k]) : ''));
}
function waMessage(env, code) {
  const tpl = env.WA_MESSAGE ||
    'رمز الدخول إلى LibanApps: *{{code}}*\nصالح لمدة ' + WA_CODE_TTL_MIN + ' دقائق. لا تشاركه مع أحد.\n\nYour LibanApps code: {{code}}';
  return waFill(tpl, { code });
}

// قالب Zavu — منخزّنو بالذاكرة ١٠ دقايق
let ZAVU_TPL = { id: null, at: 0, tpl: null };
async function zavuTemplate(env, auth) {
  const id = String(env.WA_TEMPLATE).trim();
  if (ZAVU_TPL.id === id && Date.now() - ZAVU_TPL.at < 600e3) return { tpl: ZAVU_TPL.tpl };
  let tpl = null;
  try {
    const r = await fetch('https://api.zavu.dev/v1/templates/' + encodeURIComponent(id), { headers: { Authorization: auth } });
    const t = await r.text();
    if (r.status === 404) return { error: 'Zavu: القالب ' + id + ' غير موجود — تأكّد من WA_TEMPLATE' };
    if (r.status === 401) return { error: 'Zavu 401: invalid_token — تأكّد من WA_API_TOKEN' };
    if (r.ok) { const j = JSON.parse(t); tpl = j.template || j; }
  } catch (e) {}
  if (tpl && tpl.status && String(tpl.status).toLowerCase() !== 'approved') {
    return { error: 'Zavu: القالب «' + (tpl.name || id) + '» حالته ' + tpl.status + ' — يجب أن يكون approved' };
  }
  ZAVU_TPL = { id, at: Date.now(), tpl };
  return { tpl };
}
// ملخص القالب + شو بعتنا — بيطلع مع رسالة الخطأ حتى نعرف شو ما بيطابق (بدون أي مفتاح سري)
function zavuDiag(tpl, content) {
  const t = tpl || {};
  const btns = (Array.isArray(t.buttons) ? t.buttons : []).map(b => (b && (b.type || b.otpType || b.otp_type)) || '?').join(',');
  const vars = Array.isArray(t.variables) ? t.variables.map(v => (v && typeof v === 'object') ? (v.name || v.key) : v).join(',') : '';
  const body = String(t.body || '').replace(/\s+/g, ' ').slice(0, 80);
  const sent = content ? Object.keys(content.templateVariables || {}).join(',') + (content.templateButtonVariables ? ' +btn:' + Object.keys(content.templateButtonVariables).join(',') : '') : '';
  return ` [tpl: ${t.category || '?'}/${t.language || '?'}/${t.status || '?'} · vars=${vars || '-'} · buttons=${btns || '-'} · header=${t.headerType || '-'} · body="${body}" · sent=${sent || '-'}]`;
}
function zavuTemplateContent(id, tpl, code) {
  const content = { templateId: String(id).trim(), templateVariables: { '1': code } };
  if (!tpl) return content;
  // المتغيّر: مرقّم ({{1}}) أو باسم ({{code}})
  let names = Array.isArray(tpl.variables) ? tpl.variables.map(v => (v && typeof v === 'object') ? (v.name || v.key) : v).filter(Boolean).map(String) : [];
  if (!names.length && tpl.body) names = [...String(tpl.body).matchAll(/\{\{\s*([^}\s]+)\s*\}\}/g)].map(m => m[1]);
  names = [...new Set(names)];
  if (names.length) {
    content.templateVariables = {};
    for (const n of names) content.templateVariables[n] = code;   // قالب الكود فيه متغيّر واحد عادة
  }
  // قالب AUTHENTICATION (زر OTP / نسخ الكود): الكود بـ{{1}} بس — Zavu بيمرّرو للزر لحالو.
  // إذا بعتنا متغيّر للزر كمان، Meta بترجّع (#100) Invalid parameter
  const btns = Array.isArray(tpl.buttons) ? tpl.buttons : [];
  const btype = b => String((b && (b.type || b.otpType || b.otp_type || b.subType)) || '').toLowerCase();
  const isAuth = String(tpl.category || '').toUpperCase() === 'AUTHENTICATION' || btns.some(b => /otp|copy/.test(btype(b)));
  if (isAuth) { content.templateVariables = { '1': code }; return content; }
  // قوالب تانية: زر رابط ديناميكي بياخد الكود
  const bv = {};
  btns.forEach((b, i) => { if (/url/.test(btype(b))) bv[String(i)] = code; });
  if (Object.keys(bv).length) content.templateButtonVariables = bv;
  return content;
}

// بعت الرسالة — بيرجّع { ok, error? }
async function sendWhatsApp(env, phoneDigits, code) {
  const provider = String(env.WA_PROVIDER || '').trim().toLowerCase();
  const message = waMessage(env, code);
  const vars = { phone: phoneDigits, phone_plus: '+' + phoneDigits, code, message };
  try {
    if (provider === 'meta') {
      // WhatsApp Cloud API — قالب Authentication (نص فيه الكود + زر نسخ الكود)
      const body = {
        messaging_product: 'whatsapp', to: phoneDigits, type: 'template',
        template: {
          name: env.WA_TEMPLATE || 'login_code',
          language: { code: env.WA_TEMPLATE_LANG || 'ar' },
          components: [
            { type: 'body', parameters: [{ type: 'text', text: code }] },
            { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }
          ]
        }
      };
      const r = await fetch(`https://graph.facebook.com/v21.0/${env.WA_PHONE_ID}/messages`, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + env.WA_API_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!r.ok) return { ok: false, error: 'Meta ' + r.status + ': ' + (await r.text()).slice(0, 200) };
      return { ok: true };
    }
    if (provider === 'verifyway') {
      // VerifyWay — POST https://api.verifyway.com/api/v1/  (هم بيرسلو قالب الكود عبر واتساب)
      // المفتاح Secret بلوحة Cloudflare باسم VERIFYWAY_API_KEY
      const key = String(env.VERIFYWAY_API_KEY || '').trim();
      if (!key) return { ok: false, error: 'VERIFYWAY_API_KEY missing — add it as a Secret in Cloudflare' };
      const r = await fetch('https://api.verifyway.com/api/v1/', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ recipient: phoneDigits, type: 'otp', code, channel: String(env.WA_CHANNEL || 'whatsapp') })
      });
      const t = await r.text();
      let j = null; try { j = JSON.parse(t); } catch {}
      const errMsg = j && (j.error || j.message || (j.errors && JSON.stringify(j.errors)));
      if (!r.ok) return { ok: false, error: 'VerifyWay ' + r.status + ': ' + String(errMsg || t).slice(0, 200) };
      // بعض الأخطاء بترجع 200 مع status/success = false
      if (j && (j.success === false || j.status === false || /^(error|failed|fail)$/i.test(String(j.status || '')) || (j.error && j.error !== false))) {
        return { ok: false, error: 'VerifyWay: ' + String(errMsg || t).slice(0, 200) };
      }
      return { ok: true, id: j && (j.id || j.message_id || (j.data && j.data.id)) || null };
    }
    if (provider === 'zavu') {
      // Zavu — https://docs.zavu.dev/api-reference/send-a-message
      // الأفضل قالب AUTHENTICATION (WA_TEMPLATE = tmpl_...) لأنو الرسالة العادية بتفشل
      // إذا الزبون ما راسلك خلال ٢٤ ساعة (whatsapp_window_closed)
      if (!env.WA_API_TOKEN) return { ok: false, error: 'WA_API_TOKEN missing — add it as a Secret in Cloudflare' };
      const headers = { Authorization: 'Bearer ' + env.WA_API_TOKEN, 'Content-Type': 'application/json' };
      if (env.WA_SENDER_ID) headers['Zavu-Sender'] = env.WA_SENDER_ID;
      const body = { to: '+' + phoneDigits, channel: 'whatsapp', fallbackEnabled: env.WA_SMS_FALLBACK === '1' };
      let diag = '';
      if (env.WA_TEMPLATE) {
        // منقرا القالب من Zavu حتى نعبّي متغيراتو وأزرارو بالشكل الصح (خطأ Meta #100 = شكل غلط)
        const tp = await zavuTemplate(env, headers.Authorization);
        if (tp.error) return { ok: false, error: tp.error };
        body.messageType = 'template';
        body.content = zavuTemplateContent(env.WA_TEMPLATE, tp.tpl, code);
        diag = zavuDiag(tp.tpl, body.content);
      } else {
        body.messageType = 'text';
        body.text = message;
      }
      const r = await fetch('https://api.zavu.dev/v1/messages', { method: 'POST', headers, body: JSON.stringify(body) });
      const t = await r.text();
      if (!r.ok) {
        let m = t; try { const j = JSON.parse(t); m = (j.code ? j.code + ': ' : '') + (j.message || t); } catch (e) {}
        return { ok: false, error: 'Zavu ' + r.status + ': ' + String(m).slice(0, 200) + diag };
      }
      // Zavu بيقبل الرسالة أول (queued) وبيبعتها بعدين — منتأكد من حالتها ثواني قليلة
      // حتى إذا فشلت (قالب مش موافق عليه، رقم مش على واتس اب…) يبيّن السبب الحقيقي
      let msgId = null; try { const j = JSON.parse(t); msgId = (j.message && j.message.id) || j.id || null; } catch (e) {}
      if (!msgId) return { ok: true };
      const waits = [1000, 1500, 2000];
      for (const w of waits) {
        await new Promise(res => setTimeout(res, w));
        let m = null;
        try {
          const g = await fetch('https://api.zavu.dev/v1/messages/' + encodeURIComponent(msgId), { headers: { Authorization: headers.Authorization } });
          if (g.ok) { const gj = await g.json(); m = gj.message || gj; }
        } catch (e) {}
        if (!m) continue;
        if (m.status === 'failed') {
          console.error('Zavu message failed', msgId, m.errorCode, m.errorMessage);
          return { ok: false, error: 'Zavu: ' + [m.errorCode, m.errorMessage].filter(Boolean).join(' — ').slice(0, 220) + ' (' + msgId + ')' + diag };
        }
        if (['sent', 'delivered', 'read'].includes(m.status)) {
          if (m.channel && m.channel !== 'whatsapp') console.log('Zavu fallback channel used:', m.channel);
          return { ok: true, id: msgId };
        }
      }
      console.log('Zavu message still pending', msgId);
      return { ok: true, id: msgId };
    }
    if (provider === 'generic') {
      // أي مزوّد عندو HTTP API: الرابط + التوكن + شكل الطلب من المتغيرات
      if (!env.WA_API_URL) return { ok: false, error: 'WA_API_URL missing' };
      const type = String(env.WA_BODY_TYPE || 'json').toLowerCase();
      const headers = {};
      if (env.WA_API_TOKEN) {
        headers[env.WA_AUTH_HEADER || 'Authorization'] =
          (env.WA_AUTH_PREFIX != null ? env.WA_AUTH_PREFIX : 'Bearer ') + env.WA_API_TOKEN;
      }
      const tpl = env.WA_BODY || '{"phone":"{{phone}}","message":"{{message}}"}';
      let body;
      if (type === 'form') {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        const obj = JSON.parse(tpl);
        body = new URLSearchParams(Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, waFill(v, vars)]))).toString();
      } else {
        headers['Content-Type'] = 'application/json';
        // منعبّي القيم كـJSON آمن (الرسالة فيها أسطر وعلامات)
        const safe = {}; for (const k in vars) safe[k] = JSON.stringify(String(vars[k])).slice(1, -1);
        body = waFill(tpl, safe);
      }
      const url = waFill(env.WA_API_URL, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, encodeURIComponent(v)])));
      const r = await fetch(url, { method: 'POST', headers, body });
      const t = await r.text();
      if (!r.ok) return { ok: false, error: 'HTTP ' + r.status + ': ' + t.slice(0, 200) };
      // بعض المزوّدين بيرجّعو 200 مع خطأ بالجسم
      if (/"(error|errors)"\s*:\s*(?!null|false|""|\[\])/.test(t) && !/"sent"\s*:\s*"?true/.test(t)) {
        return { ok: false, error: t.slice(0, 200) };
      }
      return { ok: true };
    }
    if (provider === 'debug' && env.WA_DEBUG_ALLOW === '1') {
      return { ok: true, debug: true };   // للتجربة بس: الكود بيرجع بالرد
    }
    return { ok: false, error: 'WhatsApp provider not configured — WA_PROVIDER=' + JSON.stringify(env.WA_PROVIDER == null ? null : String(env.WA_PROVIDER)) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e).slice(0, 200) };
  }
}

async function sbPost(env, path, body, prefer) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    method: 'POST',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: prefer || 'return=minimal' },
    body: JSON.stringify(body)
  });
}
async function waHash(env, phone, code) {
  return sha256Hex(phone + ':' + code + ':' + String(env.SUPABASE_SERVICE_KEY || '').slice(-16));
}

// POST /api/otp/send  { phone }
async function otpSend(request, env) {
  if (String(env.WA_ENABLED || '') !== '1') return json(503, { error: 'تسجيل الدخول عبر واتساب متوقف حاليًا — سجّل الدخول بالبريد الإلكتروني' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const phone = normPhone(body.phone);
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  return otpIssue(env, phone, request.headers.get('CF-Connecting-IP') || '');
}
// إرسال رمز لرقم (مع حدود الإرسال) — مشترك بين الدخول وربط الرقم بالحساب
async function otpIssue(env, phone, ip) {
  const hourAgo = new Date(Date.now() - 3600e3).toISOString();

  const recent = await sbGet(env, `phone_otps?phone=eq.${phone}&created_at=gte.${hourAgo}&select=created_at&order=created_at.desc`);
  if (recent.length) {
    const wait = WA_RESEND_SEC - Math.floor((Date.now() - new Date(recent[0].created_at).getTime()) / 1000);
    if (wait > 0) return json(429, { error: 'انتظر قليلًا قبل طلب رمز جديد', wait });
  }
  if (recent.length >= WA_PER_PHONE_H) return json(429, { error: 'طلبت رموزًا كثيرة — حاول بعد ساعة' });
  if (ip) {
    const byIp = await sbGet(env, `phone_otps?ip=eq.${encodeURIComponent(ip)}&created_at=gte.${hourAgo}&select=id`);
    if (byIp.length >= WA_PER_IP_H) return json(429, { error: 'طلبت رموزًا كثيرة — حاول بعد ساعة' });
  }

  const code = waCode();
  const sent = await sendWhatsApp(env, phone, code);
  if (!sent.ok) {
    console.error('WhatsApp send failed:', sent.error);
    return json(502, { error: 'تعذّر إرسال الرمز عبر واتساب — ' + sent.error });
  }
  const ins = await sbPost(env, 'phone_otps', {
    phone, code_hash: await waHash(env, phone, code), ip,
    expires_at: new Date(Date.now() + WA_CODE_TTL_MIN * 60e3).toISOString()
  });
  if (!ins.ok) return json(500, { error: 'تعذّر حفظ الرمز — ' + await sbErrText(ins) });
  const out = { ok: true, phone: '+' + phone, resend_in: WA_RESEND_SEC };
  if (sent.debug) out.debug_code = code;
  return json(200, out);
}

// توكن دخول لمستخدم موجود (نفس طريقة البرامج: generate_link ← verifyOtp magiclink)
async function waSessionFor(env, userId) {
  const u = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${userId}`, { headers: sbHeaders(env) });
  if (!u.ok) return { error: 'الحساب غير موجود' };
  const email = (await u.json()).email;
  if (!email) return { error: 'الحساب المرتبط ليس له بريد إلكتروني' };
  const l = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'magiclink', email })
  });
  if (!l.ok) return { error: 'تعذّر توليد رمز الدخول: ' + (await l.text()).slice(0, 150) };
  const d = await l.json();
  const tok = d.hashed_token || (d.properties && d.properties.hashed_token);
  return tok ? { token: tok } : { error: 'لم يصدر رمز دخول من Supabase' };
}

// التحقق من رمز — بيرجّع { otp } أو { resp } (رد خطأ جاهز)
async function otpCheck(env, phone, code) {
  const now = new Date().toISOString();
  const rows = await sbGet(env, `phone_otps?phone=eq.${phone}&used_at=is.null&expires_at=gt.${now}&select=id,code_hash,attempts&order=created_at.desc&limit=1`);
  if (!rows.length) return { resp: json(200, { ok: false, error: 'انتهت صلاحية الرمز — اطلب رمزًا جديدًا' }) };
  const otp = rows[0];
  if (otp.attempts >= WA_MAX_ATTEMPTS) return { resp: json(200, { ok: false, error: 'محاولات كثيرة — اطلب رمزًا جديدًا' }) };
  if (await waHash(env, phone, code) !== otp.code_hash) {
    await sbPatch(env, `phone_otps?id=eq.${otp.id}`, { attempts: otp.attempts + 1 });
    const left = WA_MAX_ATTEMPTS - otp.attempts - 1;
    return { resp: json(200, { ok: false, error: left > 0 ? 'الرمز غير صحيح' : 'محاولات كثيرة — اطلب رمزًا جديدًا', left }) };
  }
  return { otp };
}
function waEnabled(env) {
  const prov = String(env.WA_PROVIDER || '').trim().toLowerCase();
  const keyOk = prov !== 'verifyway' || !!String(env.VERIFYWAY_API_KEY || '').trim();
  return String(env.WA_ENABLED || '') === '1' && !!prov && keyOk;
}
// POST /api/checkout-otp/verify  { phone, code } — تأكيد رقم الزبون عند تثبيت الطلب،
// بنفس أكواد تسجيل الدخول بواتساب (phone_otps) بس بدون إنشاء أي حساب — store_place_order
// بيتحقّق لاحقًا إنه الرقم فعلاً انأكّد (used_at) قبل ما يقبل الطلب.
async function checkoutOtpVerify(request, env) {
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const phone = normPhone(body.phone);
  const code = String(body.code || '').replace(/\D/g, '');
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  if (code.length !== 6) return json(400, { error: 'أدخل الرمز المكوّن من ٦ أرقام' });
  const chk = await otpCheck(env, phone, code);
  if (chk.resp) return chk.resp;
  await sbPatch(env, `phone_otps?id=eq.${chk.otp.id}`, { used_at: new Date().toISOString() });
  return json(200, { ok: true });
}
const isWaAccount = u => new RegExp('@' + WA_EMAIL_DOMAIN.replace(/\./g, '\\.') + '$', 'i').test(String(u && u.email || ''));

// ---------- صفحة الحساب: رقم واتس اب للدخول ----------
// POST /api/phone/status
async function phoneStatus(request, env) {
  const u = await currentUser(request, env);
  if (!u || !u.id) return json(401, { error: 'سجّل الدخول أولاً' });
  const m = await sbGet(env, `phone_logins?user_id=eq.${u.id}&select=phone&limit=1`).catch(() => []);
  return json(200, { phone: m.length ? '+' + m[0].phone : null, wa_enabled: waEnabled(env), wa_account: isWaAccount(u) });
}
// POST /api/phone/send  { phone }
async function phoneSend(request, env) {
  if (!waEnabled(env)) return json(503, { error: 'الإرسال عبر واتساب متوقف حاليًا' });
  const u = await currentUser(request, env);
  if (!u || !u.id) return json(401, { error: 'سجّل الدخول أولاً' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const phone = normPhone(body.phone);
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  const taken = await sbGet(env, `phone_logins?phone=eq.${phone}&select=user_id&limit=1`);
  if (taken.length && taken[0].user_id !== u.id) return json(409, { error: 'هذا الرقم مربوط بحساب آخر' });
  return otpIssue(env, phone, request.headers.get('CF-Connecting-IP') || '');
}
// POST /api/phone/link  { phone, code }
async function phoneLink(request, env) {
  const u = await currentUser(request, env);
  if (!u || !u.id) return json(401, { error: 'سجّل الدخول أولاً' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const phone = normPhone(body.phone);
  const code = String(body.code || '').replace(/\D/g, '');
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  if (code.length !== 6) return json(400, { error: 'أدخل الرمز المكوّن من ٦ أرقام' });
  const taken = await sbGet(env, `phone_logins?phone=eq.${phone}&select=user_id&limit=1`);
  if (taken.length && taken[0].user_id !== u.id) return json(409, { error: 'هذا الرقم مربوط بحساب آخر' });
  const c = await otpCheck(env, phone, code);
  if (c.resp) return c.resp;
  // رقم واحد لكل حساب: نشيل الرقم القديم ونربط الجديد
  await fetch(`${env.SUPABASE_URL}/rest/v1/phone_logins?user_id=eq.${u.id}`, { method: 'DELETE', headers: sbHeaders(env) });
  const ins = await sbPost(env, 'phone_logins', { phone, user_id: u.id }, 'resolution=merge-duplicates,return=minimal');
  if (!ins.ok) return json(500, { error: 'تعذّر ربط الرقم — ' + await sbErrText(ins) });
  await sbPatch(env, `phone_otps?id=eq.${c.otp.id}`, { used_at: new Date().toISOString() });
  return json(200, { ok: true, phone: '+' + phone });
}
// POST /api/account/password  { current?, password }
//  حساب بالإيميل: لازم كلمة المرور الحالية. حساب انعمل بالواتس اب: ما عندو كلمة مرور يعرفها، فبيكفي إنو مسجّل دخول.
async function accountPassword(request, env) {
  const u = await currentUser(request, env);
  if (!u || !u.id) return json(401, { error: 'سجّل الدخول أولاً' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const pw = String(body.password || '');
  if (pw.length < 8) return json(400, { error: 'كلمة المرور يجب أن تكون ٨ أحرف على الأقل' });
  if (!isWaAccount(u)) {
    const cur = String(body.current || '');
    if (!cur) return json(400, { error: 'أدخل كلمة المرور الحالية' });
    const t = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST', headers: { apikey: env.SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: u.email, password: cur })
    });
    if (!t.ok) return json(200, { ok: false, error: t.status === 429 ? 'محاولات كثيرة — حاول بعد قليل' : 'كلمة المرور الحالية غير صحيحة' });
    if (cur === pw) return json(200, { ok: false, error: 'كلمة المرور الجديدة مثل الحالية' });
  }
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${u.id}`, {
    method: 'PUT', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw })
  });
  if (!r.ok) return json(500, { error: 'تعذّر تغيير كلمة المرور — ' + (await r.text()).slice(0, 150) });
  return json(200, { ok: true });
}

// ---------- البريد الإلكتروني للدخول ----------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const RESERVED_MAIL = new RegExp('@(' + [WA_EMAIL_DOMAIN, 'panel.libanapps.com', 'libanapp.local'].map(d => d.replace(/\./g, '\\.')).join('|') + ')$', 'i');
async function authUserByEmail(env, email) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/auth_user_by_email`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ p_email: email })
  });
  if (!r.ok) throw new Error('lookup: ' + (await r.text()).slice(0, 120));
  const id = await r.json();
  return typeof id === 'string' && id ? id : null;
}
async function sendPasswordLink(env, email, origin) {
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/recover?redirect_to=${encodeURIComponent(origin + '/reset')}`, {
    method: 'POST', headers: { apikey: env.SUPABASE_SERVICE_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email })
  });
  return r.ok ? { ok: true } : { ok: false, error: (await r.text()).slice(0, 150) };
}
// POST /api/admin/client-email { client_id, email, password?, send_link? }
//  مدير المنصة بيحط بريد دخول لزبون:
//   • البريد إلو حساب موجود ← منربط الزبون فيه
//   • الزبون إلو حساب (مثلاً سجّل بواتساب) ← منغيّر بريد حسابو للبريد الجديد (الواتساب بيضل شغّال)
//   • ما إلو حساب ← منعمل حساب جديد بهالبريد
//  وبعدها (اختياري) منبعتلو رابط يختار فيه كلمة المرور، أو منحط كلمة مرور مباشرة.
async function adminClientEmail(request, env) {
  const g = await requirePlatformAdmin(request, env); if (g.err) return g.err;
  let b; try { b = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const cid = String(b.client_id || '');
  const email = String(b.email || '').trim().toLowerCase();
  const pw = String(b.password || '');
  if (!/^[0-9a-f-]{36}$/i.test(cid)) return json(400, { error: 'bad client' });
  if (!EMAIL_RE.test(email) || RESERVED_MAIL.test(email)) return json(400, { error: 'البريد الإلكتروني غير صالح' });
  if (pw && pw.length < 8) return json(400, { error: 'كلمة المرور يجب أن تكون ٨ أحرف على الأقل' });
  const cl = (await sbGet(env, `clients?id=eq.${cid}&select=id,name,user_id&limit=1`))[0];
  if (!cl) return json(404, { error: 'الزبون غير موجود' });
  let uid, mode;
  const owner = await authUserByEmail(env, email);
  if (owner) {
    if (cl.user_id && cl.user_id !== owner) {
      const other = await sbGet(env, `clients?user_id=eq.${owner}&id=neq.${cid}&select=name&limit=1`);
      if (other.length) return json(409, { error: 'هذا البريد مستعمل لحساب زبون آخر: ' + other[0].name });
    }
    uid = owner; mode = 'linked';
    if (pw) {
      const up = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${uid}`, { method: 'PUT', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
      if (!up.ok) return json(500, { error: 'تعذّر حفظ كلمة المرور: ' + (await up.text()).slice(0, 150) });
    }
  } else if (cl.user_id) {
    const up = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${cl.user_id}`, {
      method: 'PUT', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ email, email_confirm: true }, pw ? { password: pw } : {}))
    });
    if (!up.ok) return json(500, { error: 'تعذّر تغيير البريد: ' + (await up.text()).slice(0, 150) });
    uid = cl.user_id; mode = 'changed';
  } else {
    const rnd = Array.from(crypto.getRandomValues(new Uint8Array(24)), x => x.toString(16).padStart(2, '0')).join('');
    const cr = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users`, {
      method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: pw || rnd, email_confirm: true, user_metadata: { name: cl.name, created_by: 'super' } })
    });
    if (!cr.ok) return json(500, { error: 'تعذّر إنشاء الحساب: ' + (await cr.text()).slice(0, 150) });
    uid = (await cr.json()).id; mode = 'created';
  }
  const pt = await sbPatch(env, `clients?id=eq.${cid}`, { user_id: uid, email });
  if (!pt.ok) return json(500, { error: 'تعذّر ربط الزبون: ' + await sbErrText(pt) });
  let sent = null;
  if (b.send_link && !pw) sent = await sendPasswordLink(env, email, new URL(request.url).origin);
  return json(200, { ok: true, mode, email, link_sent: sent ? sent.ok : false, link_error: sent && !sent.ok ? sent.error : undefined });
}
// POST /api/account/email { email, password }
//  زبون سجّل بواتساب بيضيف بريد + كلمة مرور ← بيصير يقدر يدخل بالبريد كمان (والواتساب بيضل شغّال)
async function accountEmail(request, env) {
  const u = await currentUser(request, env);
  if (!u || !u.id) return json(401, { error: 'سجّل الدخول أولاً' });
  let b; try { b = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const email = String(b.email || '').trim().toLowerCase();
  const pw = String(b.password || '');
  if (!EMAIL_RE.test(email) || RESERVED_MAIL.test(email)) return json(400, { error: 'البريد الإلكتروني غير صالح' });
  if (!isWaAccount(u)) return json(400, { error: 'حسابك مرتبط ببريد إلكتروني مسبقًا' });
  if (pw.length < 8) return json(400, { error: 'كلمة المرور يجب أن تكون ٨ أحرف على الأقل' });
  const owner = await authUserByEmail(env, email);
  if (owner && owner !== u.id) return json(409, { error: 'هذا البريد مستعمل لحساب آخر' });
  const up = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${u.id}`, {
    method: 'PUT', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, email_confirm: true, password: pw })
  });
  if (!up.ok) return json(500, { error: 'تعذّر حفظ البريد: ' + (await up.text()).slice(0, 150) });
  return json(200, { ok: true, email });
}

// ---------- الدخول عبر واتساب داخل برامج التجاري والصناعي ----------
const APP_WA_PRODUCTS = ['trade', 'alum'];
// زبون مين؟ (من جلسة رابط البرنامج نفسها)
async function appClientOf(request, env) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/my_client_id`, {
    method: 'POST', headers: { apikey: env.SUPABASE_ANON_KEY || 'sb_publishable_ypfm_aulpcqBpeFpyD_7iw_mA4DNlR5', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}'
  });
  if (!r.ok) return null;
  const cid = await r.json();
  return typeof cid === 'string' && cid ? cid : null;
}
async function appWaCtx(request, env) {
  let body; try { body = await request.json(); } catch { return { err: json(400, { error: 'bad json' }) }; }
  const product = String(body.product || '');
  if (!APP_WA_PRODUCTS.includes(product)) return { err: json(400, { error: 'bad product' }) };
  const cid = await appClientOf(request, env);
  if (!cid) return { err: json(401, { error: 'افتح البرنامج من رابطه أولاً' }) };
  const cl = await sbGet(env, `clients?id=eq.${cid}&select=wa_login&limit=1`).catch(() => []);
  const enabled = waEnabled(env) && !!(cl[0] && cl[0].wa_login);
  return { body, product, cid, enabled, table: product + '_app_users' };
}
// POST /api/app-wa/config { product }
async function appWaConfig(request, env) {
  const c = await appWaCtx(request, env);
  if (c.err) return json(200, { enabled: false });
  return json(200, { enabled: c.enabled });
}
// POST /api/app-wa/send { product, phone, purpose: 'login' | 'own', account_id? }
async function appWaSend(request, env) {
  const c = await appWaCtx(request, env);
  if (c.err) return c.err;
  if (!c.enabled) return json(403, { error: 'الدخول عبر واتساب غير مفعّل لهذا البرنامج' });
  const phone = normPhone(c.body.phone);
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  const users = await sbGet(env, `${c.table}?client_id=eq.${c.cid}&phone=eq.${phone}&select=id&limit=2`);
  if (c.body.purpose === 'own') {
    if (users.some(u => String(u.id) !== String(c.body.account_id))) return json(409, { error: 'هذا الرقم مسجّل لمستخدم آخر' });
  } else if (!users.length) {
    return json(404, { error: 'هذا الرقم غير مسجّل لأي مستخدم — ادخل باسم المستخدم وكلمة السر ثم أضف رقمك' });
  }
  return otpIssue(env, phone, request.headers.get('CF-Connecting-IP') || '');
}
// POST /api/app-wa/verify { product, phone, code } → تذكرة دخول
async function appWaVerify(request, env) {
  const c = await appWaCtx(request, env);
  if (c.err) return c.err;
  if (!c.enabled) return json(403, { error: 'الدخول عبر واتساب غير مفعّل لهذا البرنامج' });
  const phone = normPhone(c.body.phone);
  const code = String(c.body.code || '').replace(/\D/g, '');
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  if (code.length !== 6) return json(400, { error: 'أدخل الرمز المكوّن من ٦ أرقام' });
  const users = await sbGet(env, `${c.table}?client_id=eq.${c.cid}&phone=eq.${phone}&select=id,username&limit=2`);
  if (!users.length) return json(200, { ok: false, error: 'هذا الرقم غير مسجّل لأي مستخدم' });
  if (users.length > 1) return json(200, { ok: false, error: 'هذا الرقم مسجّل لأكثر من مستخدم — ادخل باسم المستخدم وكلمة السر' });
  const chk = await otpCheck(env, phone, code);
  if (chk.resp) return chk.resp;
  const ticket = Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('');
  const ins = await sbPost(env, 'app_wa_tickets', {
    ticket_hash: await sha256Hex(ticket), client_id: c.cid, product: c.product, account_id: String(users[0].id),
    expires_at: new Date(Date.now() + 2 * 60e3).toISOString()
  });
  if (!ins.ok) return json(500, { error: 'تعذّر إنشاء جلسة الدخول — ' + await sbErrText(ins) });
  await sbPatch(env, `phone_otps?id=eq.${chk.otp.id}`, { used_at: new Date().toISOString() });
  return json(200, { ok: true, ticket, account_id: String(users[0].id), username: users[0].username });
}
// POST /api/app-wa/own-verify { product, phone, code, account_id } → يحفظ الرقم على المستخدم
async function appWaOwnVerify(request, env) {
  const c = await appWaCtx(request, env);
  if (c.err) return c.err;
  if (!c.enabled) return json(403, { error: 'الدخول عبر واتساب غير مفعّل لهذا البرنامج' });
  const phone = normPhone(c.body.phone);
  const code = String(c.body.code || '').replace(/\D/g, '');
  const acc = String(c.body.account_id || '');
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  if (code.length !== 6) return json(400, { error: 'أدخل الرمز المكوّن من ٦ أرقام' });
  if (!acc) return json(400, { error: 'account missing' });
  // لازم يكون هو نفسه المسجّل دخول بهالحساب — منتحقق من جلسة هالجهاز بالذات (session_id تبع التوكن)،
  // مش من كل جلسات حساب الرابط المشترك (كان أي حدا فاتح الرابط يقدر يربط رقمو بحساب المدير)
  const anonKey = env.SUPABASE_ANON_KEY || 'sb_publishable_ypfm_aulpcqBpeFpyD_7iw_mA4DNlR5';
  const userAuth = request.headers.get('Authorization') || '';
  const curR = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/app_cur`, {
    method: 'POST', headers: { apikey: anonKey, Authorization: userAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_product: c.product })
  }).catch(() => null);
  let curS = curR && curR.ok ? await curR.json().catch(() => null) : null;
  if (Array.isArray(curS)) curS = curS[0] || null;
  if (curS && curS.sid) {
    if (curS.kind !== 'staff' || String(curS.client_id) !== String(c.cid) || String(curS.account_id) !== acc)
      return json(403, { error: 'سجّل الدخول بهذا الحساب أولاً' });
  } else {
    // ما في جلسة: مسموح بس للمؤسسات اللي مش بالوضع الآمن (هناك أصلاً ما في تسجيل دخول من السيرفر)
    const sec = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/app_secure`, {
      method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ cid: c.cid })
    }).then(r => r.ok ? r.json() : true).catch(() => true);
    if (sec !== false) return json(403, { error: 'سجّل الدخول بهذا الحساب أولاً' });
  }
  const exists = await sbGet(env, `${c.table}?client_id=eq.${c.cid}&id=eq.${encodeURIComponent(acc)}&select=id&limit=1`);
  if (!exists.length) return json(404, { error: 'المستخدم غير موجود — احفظ المستخدم أولاً' });
  const others = await sbGet(env, `${c.table}?client_id=eq.${c.cid}&phone=eq.${phone}&select=id`);
  if (others.some(x => String(x.id) !== acc)) return json(409, { error: 'هذا الرقم مسجّل لمستخدم آخر' });
  const chk = await otpCheck(env, phone, code);
  if (chk.resp) return chk.resp;
  const up = await sbPatch(env, `${c.table}?client_id=eq.${c.cid}&id=eq.${encodeURIComponent(acc)}`, { phone });
  if (!up.ok) return json(500, { error: 'تعذّر حفظ الرقم — ' + await sbErrText(up) });
  await sbPatch(env, `phone_otps?id=eq.${chk.otp.id}`, { used_at: new Date().toISOString() });
  return json(200, { ok: true, phone });
}

// POST /api/otp/verify  { phone, code, name?, business? }
async function otpVerify(request, env) {
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const phone = normPhone(body.phone);
  const code = String(body.code || '').replace(/\D/g, '');
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  if (code.length !== 6) return json(400, { error: 'أدخل الرمز المكوّن من ٦ أرقام' });

  const chk = await otpCheck(env, phone, code);
  if (chk.resp) return chk.resp;
  const otp = chk.otp;

  // مين صاحب الرقم؟
  let userId = null;
  const map = await sbGet(env, `phone_logins?phone=eq.${phone}&select=user_id&limit=1`);
  if (map.length) userId = map[0].user_id;
  if (!userId) {
    // زبون قديم سجّل بالإيميل وحاطط هالرقم — الكود أثبت إنو الرقم إلو، منربطهم
    const f = await sbPost(env, 'rpc/find_client_users_by_phone', { p_phone: phone }, 'return=representation');
    const found = f.ok ? await f.json() : [];
    if (found.length > 1) return json(200, { ok: false, error: 'هذا الرقم مرتبط بأكثر من حساب — سجّل الدخول بالبريد الإلكتروني وكلمة المرور' });
    if (found.length === 1) {
      userId = found[0].user_id;
      await sbPost(env, 'phone_logins', { phone, user_id: userId }, 'resolution=ignore-duplicates,return=minimal');
    }
  }

  let isNew = false;
  if (!userId) {
    // حساب جديد — منطلب الاسم قبل ما نستهلك الكود
    const name = String(body.name || '').trim();
    if (name.length < 2) return json(200, { ok: true, need_profile: true });
    const email = `p${phone}@${WA_EMAIL_DOMAIN}`;
    const pw = Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('');
    const cr = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users`, {
      method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email, password: pw, email_confirm: true,
        user_metadata: { signup_source: 'site', signup_method: 'whatsapp', name, phone: '+' + phone, business: String(body.business || '').trim() }
      })
    });
    if (cr.ok) {
      userId = (await cr.json()).id;
    } else {
      // الحساب الداخلي موجود من قبل (مثلاً انحذف الربط) — منرجع نلاقيه
      const t = await cr.text();
      if (!/already|exists|registered/i.test(t)) return json(500, { error: 'تعذّر إنشاء الحساب: ' + t.slice(0, 150) });
      const lk = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(email)}`, { headers: sbHeaders(env) });
      const lj = lk.ok ? await lk.json() : {};
      const hit = (lj.users || []).find(u => String(u.email).toLowerCase() === email);
      if (!hit) return json(500, { error: 'تعذّر إنشاء الحساب' });
      userId = hit.id;
    }
    await sbPost(env, 'phone_logins', { phone, user_id: userId }, 'resolution=ignore-duplicates,return=minimal');
    isNew = true;
  }

  const s = await waSessionFor(env, userId);
  if (s.error) return json(500, { error: s.error });
  await sbPatch(env, `phone_otps?id=eq.${otp.id}`, { used_at: new Date().toISOString() });
  return json(200, { ok: true, hashed_token: s.token, is_new: isNew });
}

async function requirePlatformAdmin(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return { err: json(401, { error: 'not signed in' }) };
  const me = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` } });
  if (!me.ok) return { err: json(401, { error: 'invalid session' }) };
  const meData = await me.json();
  const admins = await adminRows(env, request);
  if (!admins.length) return { err: json(403, { error: 'not allowed' }) };
  return { me: meData };
}
async function adminMfaStatus(request, env) {
  const g = await requirePlatformAdmin(request, env); if (g.err) return g.err;
  const url = new URL(request.url), userId = url.searchParams.get('user_id');
  if (!userId) return json(400, { error: 'missing user_id' });
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${userId}/factors`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
  });
  const factors = r.ok ? await r.json() : [];
  const codes = await sbGet(env, `mfa_backup_codes?user_id=eq.${userId}&used_at=is.null&select=id`);
  return json(200, { ok: true, factors: (factors || []).map(f => ({ id: f.id, status: f.status, created_at: f.created_at })), backup_unused: codes.length });
}
async function adminMfaDisable(request, env) {
  const g = await requirePlatformAdmin(request, env); if (g.err) return g.err;
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const userId = body.user_id;
  if (!userId) return json(400, { error: 'missing user_id' });
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${userId}/factors`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
  });
  const factors = r.ok ? await r.json() : [];
  let removed = 0;
  for (const f of (factors || [])) {
    const d = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${userId}/factors/${f.id}`, {
      method: 'DELETE', headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
    });
    if (d.ok) removed++;
  }
  await fetch(`${env.SUPABASE_URL}/rest/v1/mfa_backup_codes?user_id=eq.${userId}`, { method: 'DELETE', headers: sbHeaders(env) });
  return json(200, { ok: true, removed });
}

async function buyCreate(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const pid = Number(body.purchase_id);
  if (!pid) return json(400, { error: 'missing purchase_id' });

  let rows = await sbGet(env,
    `purchases?id=eq.${pid}&select=*&limit=1`);
  let p = rows[0];
  if (!p) return json(404, { error: 'purchase not found' });
  if (p.user_id !== me.id) return json(403, { error: 'not allowed' });
  if (p.status === 'paid') return json(400, { error: 'مدفوعة مسبقاً' });

  // رابط Whish صالح لمرة وحدة — إعادة المحاولة بدها عملية جديدة
  if (p.status === 'awaiting_payment') {
    const clone = await fetch(`${env.SUPABASE_URL}/rest/v1/purchases`, {
      method: 'POST',
      headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({
        user_id: p.user_id, client_id: p.client_id, plan_id: p.plan_id,
        product_code: p.product_code, amount_usd: p.amount_usd, days: p.days,
        slug: p.slug, biz_name: p.biz_name, renew_of: p.renew_of
      })
    });
    if (clone.ok) {
      const made = await clone.json();
      if (made && made[0]) {
        await sbPatch(env, `purchases?id=eq.${p.id}`, { status: 'cancelled' });
        p = made[0];
      }
    }
  }

  if (body.method === 'suyool') return await suyoolStart(env, p);
  if (p.pay_method === 'suyool') await sbPatch(env, `purchases?id=eq.${p.id}`, { pay_method: 'whish' });

  const w = await platformWhish(env);
  if (!w) return json(400, { error: 'الدفع الإلكتروني غير مفعّل حاليًا — تواصل معنا' });

  const site = env.WEBSITE_URL;
  try {
    const res = await w.client.createPayment({
      amount: Number(p.amount_usd),
      currency: 'USD',
      invoice: `LibanApps — ${p.product_code} #${p.id}`,
      externalId: Number(p.id),
      successCallbackUrl: `${site}/api/buy/callback-success`,
      failureCallbackUrl: `${site}/api/buy/callback-failure`,
      successRedirectUrl:  `${site}/account?paid=${p.id}`,
      failureRedirectUrl:  `${site}/account?failed=${p.id}`
    });
    if (!res.success) {
      // منسجّل الرد كامل حتى نشوفه بلوغز Cloudflare (wrangler tail)
      console.error('whish create rejected', JSON.stringify(res));
      return json(400, {
        error: (res.dialog && res.dialog.message) || 'رفضت بوابة الدفع العملية',
        code: res.code || null,
        sent_amount: Number(p.amount_usd),
        sent_currency: 'USD'
      });
    }
    await sbPatch(env, `purchases?id=eq.${p.id}`, { status: 'awaiting_payment' });
    return json(200, { collectUrl: await payPageUrl(env, 'buy', p.id, res.collectUrl, `/account?paid=${p.id}`, `/account?failed=${p.id}`) });
  } catch (e) {
    console.error('buy create failed', JSON.stringify(e, Object.getOwnPropertyNames(e)));
    const d = (e && e.dialog && e.dialog.message) || (e && (e.code || e.message)) || '';
    return json(502, {
      error: 'بوابة الدفع: ' + d,
      code: e && e.code,
      httpStatus: e && e.httpStatus,
      sent_amount: Number(p.amount_usd),
      sent_currency: 'USD'
    });
  }
}

// ============================================================
//  صفحة الدفع الخاصة بـLibanApps: بدل ما نودّي الزبون على صفحة Whish،
//  منعرض الـQR ورمز الدفع (Pay by code) على /pay، ومنتحقق من الدفع من Whish مباشرة
// ============================================================
function payCollectId(collectUrl) { const m = String(collectUrl || '').match(/\/pay\/([A-Za-z0-9_-]{4,40})(?:[/?#]|$)/) || String(collectUrl || '').match(/[?&]q=([A-Za-z0-9_-]{4,40})/); return m ? m[1] : ''; }
async function payPageUrl(env, kind, id, collectUrl, okPath, failPath) {
  const c = payCollectId(collectUrl);
  if (!c) return collectUrl;   // شكل رابط غير معروف — منرجع لصفحة Whish
  const q = new URLSearchParams({ k: kind, id: String(id), c, ok: okPath, fail: failPath });
  q.set('s', await gdSign(env, ['pay', kind, id, c, okPath, failPath].join('|')));
  // دفعات Official WhatsApp: الصفحة تحت /chat حتى تفتح جوّا التطبيق مباشرة (بلا فتح متصفح/شاشة LibanApps)
  return `${env.WEBSITE_URL || 'https://libanapps.com'}${okPath.startsWith('/chat') ? '/chat/pay' : '/pay'}?${q.toString()}`;
}
async function payParams(env, url) {
  const g = (k) => String(url.searchParams.get(k) || '');
  const p = { kind: g('k'), id: Number(g('id')) || 0, c: g('c'), ok: g('ok'), fail: g('fail') };
  if (!['buy', 'addon', 'test'].includes(p.kind) || !p.id || !/^[A-Za-z0-9_-]{4,40}$/.test(p.c) || !p.ok.startsWith('/') || !p.fail.startsWith('/') || p.ok.startsWith('//') || p.fail.startsWith('//')) return null;
  const sig = await gdSign(env, ['pay', p.kind, p.id, p.c, p.ok, p.fail].join('|'));
  return sig === g('s') ? p : null;
}
const WHISH_PAY = 'https://pay.whish.money';
// دفعة تجربة (مثلاً 1$) — رابط لمرّة وحدة: الـhash بـplatform_settings.pay_test_hash (صالح لوقت محدد)
async function laPayTest(env, url) {
  const tok = String(url.searchParams.get('t') || '');
  const s = (await sbGet(env, 'platform_settings?id=eq.1&select=pay_test_hash,pay_test_until,pay_test_amount&limit=1'))[0] || {};
  const h = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tok)))).map((b) => b.toString(16).padStart(2, '0')).join('');
  if (!tok || !s.pay_test_hash || h !== s.pay_test_hash || !(new Date(s.pay_test_until) > new Date())) return json(403, { ok: false, error: 'bad_token' });
  const w = await platformWhish(env);
  if (!w) return json(400, { ok: false, error: 'no_whish' });
  const site = env.WEBSITE_URL || 'https://libanapps.com';
  const ext = 990000000 + Math.floor(Math.random() * 9000000);
  const res = await w.client.createPayment({ amount: Number(s.pay_test_amount) || 1, currency: 'USD', invoice: `LibanApps — test #${ext}`, externalId: ext,
    successCallbackUrl: `${site}/api/buy/callback-success`, failureCallbackUrl: `${site}/api/buy/callback-failure`,
    successRedirectUrl: `${site}/account`, failureRedirectUrl: `${site}/account` });
  if (!res.success) return json(502, { ok: false, error: 'rejected', detail: res.dialog || null });
  return Response.redirect(await payPageUrl(env, 'test', ext, res.collectUrl, '/account?paytest=ok', '/account?paytest=failed'), 302);
}
async function payInfo(env, url) {
  const p = await payParams(env, url);
  if (!p) return json(400, { ok: false, error: 'bad_link' });
  const r = await fetch(`${WHISH_PAY}/invoice/pay/render?q=${encodeURIComponent(p.c)}&client=desktop`, { headers: { 'User-Agent': 'Mozilla/5.0 LibanApps' } });
  const h = r.ok ? await r.text() : '';
  const pick = (re) => { const m = h.match(re); return m ? m[1].replace(/&amp;/g, '&').replace(/&#x2F;/g, '/').trim() : ''; };
  const code = pick(/id="pay-code"[^>]*>\s*([0-9]{3}-?[0-9]{3})\s*</).replace('-', '');
  const exp = Number(pick(/let expiryTime = new Date\((\d{12,14})\)/)) || 0;
  const total = pick(/id="total"[^>]*>([^<]+)</) || pick(/id="price"[^>]*>([^<]+)</);
  const note = pick(/id="note-amount"[^>]*>([^<]+)</);
  const expired = !h || (!/id="active-state"/.test(h) && /This link has expired/.test(h));
  // دفعات Official WhatsApp (اشتراك/استحقاق): بلا شعار وبلا مبلغ ظاهر
  let plain = false;
  if (p.kind === 'buy') { const pr = (await sbGet(env, `purchases?id=eq.${p.id}&select=product_code&limit=1`))[0]; plain = !!pr && /^chat/.test(pr.product_code || ''); }
  if (plain) return json(200, { ok: true, plain: true, qr: `https://whish.money/app/pay/${p.c}`, code, expiry: exp, total: '', note: '', expired });
  return json(200, { ok: true, qr: `https://whish.money/app/pay/${p.c}`, code, expiry: exp, total, note, expired });
}
// صفحة الدفع لـOfficial WhatsApp: المعلومات جاهزة جوّا الصفحة (بلا شاشة تحميل)
async function chatPayPage(env, url) {
  let info = null;
  try { info = await (await payInfo(env, url)).json(); } catch {}
  const a = await env.ASSETS.fetch(new URL('/pay.html', url.origin));
  let page = await a.text();
  const js = JSON.stringify(info && info.ok ? info : null).replace(/</g, '\\u003c');
  page = page.replace('<script src="/assets/config.js"></script>', '<script>window.PAYINFO=' + js + ';</script><script src="/assets/config.js"></script>');
  return new Response(page, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
async function payNewCode(env, url) {
  const p = await payParams(env, url);
  if (!p) return json(400, { ok: false, error: 'bad_link' });
  const r = await fetch(`${WHISH_PAY}/whish/code/${encodeURIComponent(p.c)}`, { method: 'POST', headers: { 'User-Agent': 'Mozilla/5.0 LibanApps' } });
  let j = {}; try { j = await r.json(); } catch {}
  if (j && j.status === false) return json(200, { ok: false, error: 'limit', detail: (j.dialog && j.dialog.message) || '' });
  const d = (j && j.data) || j || {};
  if (!d.code || !d.expiry) return json(200, { ok: false, error: 'limit' });
  return json(200, { ok: true, code: String(d.code), expiry: Number(new Date(d.expiry).getTime()) || Number(d.expiry) });
}
// التحقق من الدفع: من Whish مباشرة، وإذا تمّ منفعّل (نفس مسار الـcallback الرسمي)
async function payStatus(env, url) {
  const p = await payParams(env, url);
  if (!p) return json(400, { ok: false, error: 'bad_link' });
  const site = env.WEBSITE_URL || 'https://libanapps.com';
  if (p.kind !== 'test') {
    const table = p.kind === 'addon' ? 'addon_purchases' : 'purchases';
    const row = (await sbGet(env, `${table}?id=eq.${p.id}&select=id,status&limit=1`))[0];
    if (!row) return json(404, { ok: false, error: 'not_found' });
    if (row.status === 'paid') return json(200, { ok: true, state: 'paid', go: site + p.ok });
  }
  const w = await platformWhish(env);
  if (!w) return json(200, { ok: true, state: 'pending' });
  let st; try { st = await w.client.getPaymentStatus('USD', p.id); } catch { return json(200, { ok: true, state: 'pending' }); }
  const cs = String((st && st.collectStatus) || 'pending');
  if (cs === 'failed') return json(200, { ok: true, state: 'failed', go: site + p.fail });
  if (cs !== 'success') return json(200, { ok: true, state: 'pending' });
  if (p.kind === 'test') { await waDebug(env, null, 'pay_test', JSON.stringify(st)); return json(200, { ok: true, state: 'paid', go: site + p.ok }); }
  const cb = new Request(`${site}/api/${p.kind === 'addon' ? 'addon' : 'buy'}/callback-success?externalId=${p.id}&currency=USD`);
  const res = p.kind === 'addon' ? await addonCallbackSuccess(cb, env) : await buySuccess(cb, env);
  if (!res.ok) return json(200, { ok: true, state: 'pending', note: 'activation_failed' });
  return json(200, { ok: true, state: 'paid', go: site + p.ok });
}

async function buySuccess(request, env) {
  const { externalId, currency } = parseCallbackUrl(request.url) || {};
  if (!externalId) return json(400, { error: 'malformed callback' });

  const rows = await sbGet(env,
    `purchases?id=eq.${Number(externalId)}&select=id,amount_usd,status&limit=1`);
  const p = rows[0];
  if (!p) return json(404, { error: 'unknown purchase' });
  if (p.status === 'paid') return json(200, { ok: true, already: true });

  const w = await platformWhish(env);
  if (!w) return json(400, { error: 'no platform credentials' });

  let st;
  try { st = await w.client.getPaymentStatus(currency || 'USD', Number(externalId)); }
  catch (e) { console.error('buy status failed', e); return json(502, { error: 'status check failed' }); }

  if (st.collectStatus !== 'success') return json(400, { error: 'not confirmed' });
  // Whish ما بيرجّع amount عادةً — المبلغ انربط بالـexternalId وقت createPayment. إذا رجع، لازم يطابق (بلا سماحية 15%)
  const gotCb = Number(st.amount), wantCb = Number(p.amount_usd);
  const okCb = (st.amount === undefined || st.amount === null)
               || w.client.validateAmount(gotCb, wantCb, currency || 'USD')
               || (isFinite(gotCb) && gotCb >= wantCb - 0.01);
  if (!okCb) {
    console.error('buy amount mismatch', p.id, st.amount, p.amount_usd);
    return json(400, { error: 'amount mismatch', got: gotCb, expected: wantCb });
  }

  // التفعيل: ترخيص + مطعم إذا كانت باقة منيو
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/provision_purchase`, {
    method: 'POST',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_id: Number(externalId), p_txn: st.transactionId || null })
  });
  if (!r.ok) {
    console.error('provision failed', await r.text());
    return json(500, { error: 'provision failed' });
  }
  return json(200, { ok: true });
}

async function buyFailure(request, env) {
  const { externalId } = parseCallbackUrl(request.url) || {};
  if (!externalId) return json(400, { error: 'malformed callback' });
  // رابط الفشل يمكن لأي أحد استدعاؤه — لا نغيّر الحالة هنا؛ التأكيد يتم فقط بسؤال Whish في مسار النجاح/التحقق
  return json(200, { ok: true });
}

// ============================================================
//  Suyool — شراء الاشتراكات وتجديدها (إلى جانب Whish)
//  التوثيق: wiki.suyool.com/en/Support_Integration/OnlineIntegration
//  · الكمبيوتر: iframe فيه QR يمسحه الزبون من تطبيق Suyool
//  · الهاتف: iframe الهاتف (يفتح تطبيق Suyool)
//  · التفعيل فقط بعد: تحقّق SecureHash الراجع بالـcallback (موقّع بالـCertificate)
//    أو سؤال Suyool مباشرة (check_payment_status)
// ============================================================
const SUYOOL_SANDBOX = {
  desktop: 'https://sandbox.suyool.com/paysuyoolqrtest/',
  mobile:  'https://sandbox.suyool.com/paysuyoolmobile/',
  status:  'https://sandbox.suyool.com/check_payment_status'
};
const SUYOOL_INFO = 'libanapps';   // AdditionalInfo: بسيط، بلا أحرف كبيرة ولا رموز (شرط Suyool)

const SUYOOL_CARD = { sandbox: 'https://sandbox.suyool.com/paymentgateway', live: 'https://payments.suyool.com/paymentgateway' };
async function platformSuyool(env) {
  const s = (await sbGet(env, 'platform_settings?id=eq.1&select=*&limit=1'))[0];
  if (!s || !s.suyool_enabled || !s.suyool_merchant_id || !s.suyool_certificate) return null;
  const live = !!s.suyool_live;
  // بوابة البطاقات (Visa / Mastercard): تحويل إلى صفحة Suyool ثم رجوع موقَّع
  if ((s.suyool_mode || 'card') !== 'qr') {
    const gw = String(s.suyool_url_desktop || '').trim() || (live ? SUYOOL_CARD.live : SUYOOL_CARD.sandbox);
    return { mode: 'card', merchant: String(s.suyool_merchant_id).trim(), cert: String(s.suyool_certificate), live, gw };
  }
  const fix = (u) => { u = String(u || '').trim(); return u && !/[?/]$/.test(u) ? u + '/' : u; };
  const urls = live
    ? { desktop: fix(s.suyool_url_desktop), mobile: fix(s.suyool_url_mobile), status: String(s.suyool_url_status || '').trim() }
    : SUYOOL_SANDBOX;
  if (!urls.desktop || !urls.mobile || !urls.status) return { missing: true };
  return { mode: 'qr', merchant: String(s.suyool_merchant_id).trim(), cert: String(s.suyool_certificate), live, urls };
}
async function suyoolHash(str) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-512', new TextEncoder().encode(str)));
  let bin = ''; for (let i = 0; i < d.length; i++) bin += String.fromCharCode(d[i]);
  return btoa(bin);
}
function suyoolSite(env) { return String(env.WEBSITE_URL || 'https://libanapps.com').replace(/\/+$/, '').toLowerCase(); }
// ينتهي بـ«?» حتى يلصق Suyool المعطيات بعده بشكل صحيح
function suyoolCallbackUrl(env) { return `${suyoolSite(env)}/api/suyool/cb?`; }
function suyoolAmount(p) { return Number(p.amount_usd).toFixed(2); }

// بدء الدفع: رقم عملية جديد لكل محاولة، ورابط لصفحة الدفع الخاصة بـLibanApps
async function suyoolStart(env, p) {
  const sy = await platformSuyool(env);
  if (!sy) return json(400, { error: 'الدفع عبر Suyool غير مفعّل حاليًا — تواصل معنا' });
  if (sy.missing) return json(400, { error: 'إعدادات Suyool غير مكتملة (روابط الحساب الفعلي) — تواصل معنا' });
  const tran = `la${p.id}x${Date.now().toString(36)}`.toLowerCase();
  const ts = Math.floor(Date.now() / 1000);
  await sbPatch(env, `purchases?id=eq.${p.id}`, { status: 'awaiting_payment', pay_method: 'suyool', suyool_tran_id: tran, suyool_ts: ts, suyool_ref: null });
  if (sy.mode === 'card') {
    // TranID + TS + Amount + Currency + CallBackURL(خام) + AdditionalInfo + Certificate → SHA-512 → Base64
    const amount = suyoolAmount(p), cur = 'USD', cb = `${suyoolSite(env)}/api/suyool/card-cb`, enc = encodeURIComponent;
    const hash = await suyoolHash(tran + ts + amount + cur + cb + SUYOOL_INFO + sy.cert);
    const go = `${sy.gw}?Amount=${amount}&Currency=${cur}&TranID=${enc(tran)}&MerchantID=${enc(sy.merchant)}` +
               `&CallBackURL=${enc(cb)}&AdditionalInfo=${enc(SUYOOL_INFO)}&TS=${ts}&SecureHash=${enc(hash)}`;
    return json(200, { collectUrl: go, method: 'suyool' });
  }
  const sig = await gdSign(env, ['suyool', p.id, tran].join('|'));
  const q = new URLSearchParams({ id: String(p.id), t: tran, s: sig });
  return json(200, { collectUrl: `${env.WEBSITE_URL || 'https://libanapps.com'}/pay-suyool?${q.toString()}`, method: 'suyool' });
}

// معطيات صفحة /pay-suyool (موقّعة) → العملية
async function suyoolLinkPurchase(env, url) {
  const id = Number(url.searchParams.get('id')) || 0, t = String(url.searchParams.get('t') || ''), s = String(url.searchParams.get('s') || '');
  if (!id || !/^[a-z0-9]{4,40}$/.test(t)) return null;
  if (s !== await gdSign(env, ['suyool', id, t].join('|'))) return null;
  const p = (await sbGet(env, `purchases?id=eq.${id}&select=id,product_code,amount_usd,status,biz_name,pay_method,suyool_tran_id,suyool_ts&limit=1`))[0];
  if (!p || p.suyool_tran_id !== t) return null;
  return p;
}

// رابط الـiframe (يُحسب على السيرفر لأن الـSecureHash بحاجة للـCertificate)
async function suyoolFrame(env, url) {
  const p = await suyoolLinkPurchase(env, url);
  if (!p) return json(400, { ok: false, error: 'bad_link' });
  const okGo = `/account?paid=${p.id}`;
  if (p.status === 'paid') return json(200, { ok: true, state: 'paid', go: okGo });
  if (p.status !== 'awaiting_payment') return json(200, { ok: false, error: 'expired' });
  const sy = await platformSuyool(env);
  if (!sy || sy.missing) return json(200, { ok: false, error: 'disabled' });
  const amount = suyoolAmount(p), cur = 'USD', cb = suyoolCallbackUrl(env), ts = String(p.suyool_ts), tran = p.suyool_tran_id;
  const mobile = url.searchParams.get('m') === 'mobile';
  const enc = encodeURIComponent;
  let frame;
  if (mobile) {
    const hash = await suyoolHash(tran + sy.merchant + amount + cur + cb + ts + SUYOOL_INFO + sy.cert);
    const ua = String(url.searchParams.get('ua') || '').slice(0, 400);
    // CurrentUrl بلا ترميز (شرط Suyool) — لذلك بآخر الرابط
    frame = `${sy.urls.mobile}?AdditionalInfo=${enc(SUYOOL_INFO)}&TranID=${enc(tran)}&Amount=${amount}&Currency=${cur}&TranTS=${ts}` +
            `&CallBackURL=${enc(cb)}&browserType=${enc(ua)}&SecureHash=${enc(hash)}&TS=${ts}&MerchantID=${enc(sy.merchant)}` +
            `&CurrentUrl=${suyoolSite(env)}/pay-suyool`;
  } else {
    const hash = await suyoolHash(tran + ts + amount + cur + cb + ts + SUYOOL_INFO + sy.cert);
    frame = `${sy.urls.desktop}?TranID=${enc(tran)}&Amount=${amount}&Currency=${cur}&TranTS=${ts}&CallBackURL=${enc(cb)}` +
            `&SecureHash=${enc(hash)}&TS=${ts}&MerchantAccountID=${enc(sy.merchant)}&AdditionalInfo=${enc(SUYOOL_INFO)}`;
  }
  return json(200, { ok: true, state: 'pending', url: frame, total: amount + ' USD', product: p.product_code, sandbox: !sy.live });
}

// شهادة التفعيل الأوفلاين (ALUM/TRADE) — نفس منطق buyVerify
async function issueOfflineSerial(env, p, out) {
  if (!((p.product_code === 'alum' || p.product_code === 'trade') && out && out.expires_at)) return;
  try {
    const subId = ((await sbGet(env, `purchases?id=eq.${p.id}&select=subscription_id&limit=1`))[0] || {}).subscription_id;
    if (!subId) return;
    const serial = await generateActivationSerial(env, p.product_code, p.biz_name || '', new Date(out.expires_at).getTime());
    if (serial) { await sbPatch(env, `subscriptions?id=eq.${subId}`, { key: serial }); out.key = serial; }
    else console.error('activation serial not generated — missing signing secret for', p.product_code);
  } catch (e) { console.error('activation serial generation failed', e); }
}
async function suyoolProvision(env, p, ref) {
  await sbPatch(env, `purchases?id=eq.${p.id}`, { suyool_ref: ref ? String(ref) : null });
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/provision_purchase`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_id: Number(p.id), p_txn: 'suyool:' + (ref || p.suyool_tran_id) })
  });
  if (!r.ok) { const t = await r.text(); console.error('suyool provision failed', t); return { ok: false, error: 'تعذّر التفعيل: ' + t.slice(0, 120) }; }
  const out = await r.json();
  await issueOfflineSerial(env, p, out);
  return { ok: true, result: out };
}

// سؤال Suyool مباشرة عن حالة العملية
async function suyoolCheck(env, p) {
  const sy = await platformSuyool(env);
  if (!sy || sy.missing) return { state: 'pending', error: 'disabled' };
  if (sy.mode === 'card') return { state: 'pending' };   // بوابة البطاقات لا تملك API للتحقق: التأكيد يأتي فقط عبر الرجوع الموقَّع
  if (!p.suyool_tran_id || !p.suyool_ts) return { state: 'pending' };
  const ts = String(p.suyool_ts), tran = p.suyool_tran_id;
  const body = { TransactionID: tran, TS: ts, SecureHash: await suyoolHash(ts + tran + sy.cert), MerchantAccountID: Number(sy.merchant) || sy.merchant };
  let raw = '', j = null;
  try {
    const r = await fetch(sy.urls.status, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    raw = await r.text();
    try { j = JSON.parse(raw); } catch {}
  } catch (e) { console.error('suyool status failed', e); return { state: 'pending', error: 'unreachable' }; }
  console.log('suyool status', p.id, raw.slice(0, 500));
  const d = (j && (j.data || j.Data || j.response || j)) || {};
  const flag = Number(d.Flag ?? d.flag ?? (j && (j.Flag ?? j.flag)));
  if (flag !== 1) return { state: 'pending', raw: raw.slice(0, 300) };
  const amt = d.Amount ?? d.amount;
  if (amt !== undefined && amt !== null && isFinite(Number(amt)) && Number(amt) < Number(p.amount_usd) - 0.01) {
    console.error('suyool amount mismatch', p.id, amt, p.amount_usd);
    return { state: 'pending', error: 'amount_mismatch' };
  }
  const ref = d.ReferenceNo || d.referenceNo || d.RefNo || null;
  const pr = await suyoolProvision(env, p, ref);
  return pr.ok ? { state: 'paid', result: pr.result } : { state: 'pending', error: pr.error };
}

// صفحة الدفع تسأل كل بضع ثوانٍ
async function suyoolStatus(env, url) {
  const p = await suyoolLinkPurchase(env, url);
  if (!p) return json(400, { ok: false, error: 'bad_link' });
  const site = env.WEBSITE_URL || 'https://libanapps.com';
  if (p.status === 'paid') return json(200, { ok: true, state: 'paid', go: `${site}/account?paid=${p.id}` });
  if (p.status !== 'awaiting_payment') return json(200, { ok: true, state: 'failed', go: `${site}/account?failed=${p.id}` });
  const c = await suyoolCheck(env, p);
  return json(200, { ok: true, state: c.state, go: c.state === 'paid' ? `${site}/account?paid=${p.id}` : undefined });
}

// Suyool يحوّل المتصفح (داخل الـiframe) على هذا الرابط بعد الدفع
function suyoolCbParams(url) {
  const sp = url.searchParams;
  let o = { Flag: sp.get('Flag'), ReferenceNo: sp.get('ReferenceNo'), TranID: sp.get('TranID') || sp.get('TransactionID'), ReturnText: sp.get('ReturnText'), SecureHash: sp.get('SecureHash') };
  if (o.Flag === null) {   // شكل الهاتف: ?&={"Flag":1,...}
    for (const [, v] of sp) {
      if (v && v.trim().startsWith('{')) {
        try { const j = JSON.parse(v); o = { Flag: j.Flag, ReferenceNo: j.ReferenceNo, TranID: j.TranID || j.TransactionID, ReturnText: j.ReturnText, SecureHash: j.SecureHash }; break; } catch {}
      }
    }
  }
  for (const k in o) o[k] = o[k] === null || o[k] === undefined ? '' : String(o[k]);
  return o;
}
function suyoolTopRedirect(go) {
  const g = JSON.stringify(go).replace(/</g, '\\u003c');
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><script>try{window.top.location.href=${g}}catch(e){location.href=${g}}</script><a href=${g.replace(/"/g, '&quot;')} target="_top">LibanApps</a>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
async function suyoolCallback(request, env) {
  const url = new URL(request.url);
  const o = suyoolCbParams(url);
  const tran = o.TranID.toLowerCase();
  if (!/^[a-z0-9]{4,40}$/.test(tran)) return suyoolTopRedirect('/account');
  const p = (await sbGet(env, `purchases?suyool_tran_id=eq.${tran}&select=id,product_code,amount_usd,status,biz_name,pay_method,suyool_tran_id,suyool_ts&limit=1`))[0];
  if (!p) return suyoolTopRedirect('/account');
  if (p.status === 'paid') return suyoolTopRedirect(`/account?paid=${p.id}`);
  const sy = await platformSuyool(env);
  let ok = false;
  if (sy && !sy.missing && o.Flag === '1' && o.SecureHash) {
    const want = await suyoolHash(o.Flag + o.ReferenceNo + o.TranID + o.ReturnText + sy.cert);
    const got = o.SecureHash.replace(/ /g, '+');   // «+» قد تتحوّل إلى مسافة إذا لم تُرمَّز
    ok = got === want;
    if (!ok) console.error('suyool callback hash mismatch', p.id);
  }
  if (ok) {
    const pr = await suyoolProvision(env, p, o.ReferenceNo);
    if (pr.ok) return suyoolTopRedirect(`/account?paid=${p.id}`);
  }
  // التوقيع لم يتطابق أو لم يُرسَل: نسأل Suyool مباشرة قبل أي قرار
  const c = await suyoolCheck(env, p);
  if (c.state === 'paid') return suyoolTopRedirect(`/account?paid=${p.id}`);
  if (o.Flag && o.Flag !== '1') return suyoolTopRedirect(`/account?failed=${p.id}`);
  // لم يتأكّد بعد — نرجع للزبون على صفحة «اشتراكاتي» حيث زر «تحقّق من الدفع»
  return suyoolTopRedirect(`/account?paid=${p.id}`);
}

// رجوع بوابة البطاقات: success + TranID + Amount + Certificate
function suyoolSafeEq(a, b) {
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
async function suyoolCardCallback(request, env) {
  const sp = new URL(request.url).searchParams;
  const g = (k) => { const v = sp.get(k); return v === null ? '' : v; };
  const success = g('success'), tranRaw = g('TranID'), code = g('Code'), amount = g('Amount'), cur = g('Currency');
  const tran = tranRaw.toLowerCase();
  if (!/^[a-z0-9]{4,40}$/.test(tran)) return suyoolTopRedirect('/account');
  const p = (await sbGet(env, `purchases?suyool_tran_id=eq.${tran}&select=id,product_code,amount_usd,status,biz_name,pay_method,suyool_tran_id,suyool_ts&limit=1`))[0];
  if (!p) return suyoolTopRedirect('/account');
  if (p.status === 'paid') return suyoolTopRedirect(`/account?paid=${p.id}`);
  const sy = await platformSuyool(env);
  if (!sy || sy.mode !== 'card') return suyoolTopRedirect(`/account?failed=${p.id}`);
  const want = await suyoolHash(success + tranRaw + amount + sy.cert);
  if (!suyoolSafeEq(g('SecureHash').replace(/ /g, '+'), want)) {
    console.error('suyool card callback: bad hash', p.id, code);
    await waDebug(env, null, 'suyool_card_bad_hash', JSON.stringify({ id: p.id, success, code, amount, cur }));
    return suyoolTopRedirect(`/account?failed=${p.id}`);
  }
  if (success === 'true' && code === '0') {
    if (Math.abs(Number(amount) - Number(p.amount_usd)) > 0.009 || (cur && cur.toUpperCase() !== 'USD')) {
      console.error('suyool card amount/currency mismatch', p.id, amount, cur, p.amount_usd);
      await waDebug(env, null, 'suyool_card_mismatch', JSON.stringify({ id: p.id, amount, cur, expected: p.amount_usd }));
      return suyoolTopRedirect(`/account?failed=${p.id}`);
    }
    const pr = await suyoolProvision(env, p, 'card-' + tran);
    return suyoolTopRedirect(pr.ok ? `/account?paid=${p.id}` : `/account?failed=${p.id}`);
  }
  // 888 = ألغى الزبون، غير ذلك = رفض/فشل — لا تفعيل
  console.log('suyool card not paid', p.id, code, g('Title'));
  return suyoolTopRedirect(`/account?failed=${p.id}`);
}

// هل Suyool / Whish مفعّلان؟ (بلا أي سر) — لاختيار طريقة الدفع في صفحة الحساب
async function payMethods(env) {
  const s = (await sbGet(env, 'platform_settings?id=eq.1&select=whish_enabled,whish_channel,suyool_enabled,suyool_merchant_id,suyool_certificate&limit=1'))[0] || {};
  return json(200, { ok: true,
    whish: !!(s.whish_enabled && s.whish_channel),
    suyool: !!(s.suyool_enabled && s.suyool_merchant_id && s.suyool_certificate) });
}

// ---------- إنشاء حساب لصاحب مطعم ----------
//  يتحقق أولاً أن الطالب مشرف منصة، ثم ينشئ المستخدم ويربطه بمطعمه.
// ---------- تحقق خفيف: مين صاحب رابط /portal/<slug> (بدون توليد رمز دخول) ----------
async function portalClient(request, env) {
  const url = new URL(request.url);
  const slug = (url.searchParams.get('slug') || '').trim().toLowerCase();
  const product = (url.searchParams.get('product') || 'alum').trim().toLowerCase();
  if (!slug) return json(400, { error: 'missing slug' });

  const rows = await sbGet(env,
    `app_settings?product_code=eq.${product}&slug=eq.${encodeURIComponent(slug)}&select=client_id&limit=1`);
  if (!rows.length) return json(200, { ok: false, reason: 'no_client' });

  return json(200, { ok: true, client_id: rows[0].client_id });
}

// ---------- دخول تلقائي مأمون لرابط /portal/<slug> — بدون شاشة دخول المنصة ----------
async function portalToken(request, env) {
  const url = new URL(request.url);
  const slug = (url.searchParams.get('slug') || '').trim().toLowerCase();
  const product = (url.searchParams.get('product') || 'alum').trim().toLowerCase();
  if (!slug) return json(400, { error: 'missing slug' });

  const settingsRows = await sbGet(env,
    `app_settings?product_code=eq.${product}&slug=eq.${encodeURIComponent(slug)}&select=client_id&limit=1`);
  if (!settingsRows.length) return json(200, { ok: false, reason: 'no_client' });
  const clientId = settingsRows[0].client_id;

  const subs = await sbGet(env,
    `subscriptions?client_id=eq.${clientId}&product_code=eq.${product}&select=status,expires_at&order=expires_at.desc&limit=1`);
  if (!subs.length) return json(200, { ok: false, reason: 'no_subscription' });
  const sub = subs[0];
  if (sub.status === 'suspended') return json(200, { ok: false, reason: 'suspended' });
  if (new Date(sub.expires_at).getTime() < Date.now()) return json(200, { ok: false, reason: 'expired' });

  const clientRows = await sbGet(env, `clients?id=eq.${clientId}&select=id&limit=1`);
  if (!clientRows.length) return json(200, { ok: false, reason: 'no_client' });

  // الرابط يُدخل بحساب خاص بالمؤسسة (portal_users) — وليس بحساب صاحبها —
  // فيصل إلى بيانات البرنامج فقط، لا إلى صفحة الحساب والاشتراكات والدفع.
  let portalRows;
  try { portalRows = await sbGet(env, `portal_users?client_id=eq.${clientId}&select=*&limit=1`); }
  catch (e) { return json(200, { ok: false, reason: 'error', message: 'جدول portal_users غير موجود — شغّل db/upgrade-portal-users.sql على Supabase' }); }

  const adminHdr = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' };
  // حساب موجود: نستعمل بريده المحفوظ. حساب جديد: بريد عشوائي لا يمكن تخمينه وتسجيله مسبقاً
  const row = portalRows[0] || null;
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
  const email = row ? (row.email || `portal-${clientId}@portal.libanapps.local`) : `portal-${clientId}-${rnd}@portal.libanapps.local`;
  if (!row) {
    const pw = Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('');
    const cr = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users`, {
      method: 'POST', headers: adminHdr,
      body: JSON.stringify({ email, password: pw, email_confirm: true,
        user_metadata: { portal: true, client_id: clientId },
        app_metadata: { portal: true, portal_client_id: clientId } })
    });
    if (!cr.ok) return json(500, { error: 'تعذّر إنشاء حساب الرابط: ' + (await cr.text()).slice(0, 150) });
  }

  const linkRes = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: 'POST', headers: adminHdr,
    body: JSON.stringify({ type: 'magiclink', email })
  });
  if (!linkRes.ok) {
    const t = await linkRes.text();
    return json(500, { error: 'تعذّر توليد رمز الدخول: ' + t.slice(0, 150) });
  }
  const linkData = await linkRes.json();
  const hashedToken = linkData.hashed_token || (linkData.properties && linkData.properties.hashed_token);
  if (!hashedToken) return json(500, { error: 'لم يصدر رمز دخول من Supabase' });
  const portalUserId = linkData.id || (linkData.user && linkData.user.id);
  const appMeta = linkData.app_metadata || (linkData.user && linkData.user.app_metadata) || {};
  // لا نصدر رمز دخول إلا لحساب الرابط الخاص بهذه المؤسسة نفسها
  if (row ? portalUserId !== row.user_id : appMeta.portal_client_id !== clientId)
    return json(500, { error: 'حساب الرابط لا يطابق المؤسسة — تواصل مع الدعم' });

  if (!row) {
    let ins = await sbPost(env, 'portal_users?on_conflict=client_id',
      { user_id: portalUserId, client_id: clientId, email }, 'resolution=ignore-duplicates,return=minimal');
    if (!ins.ok) ins = await sbPost(env, 'portal_users?on_conflict=client_id',
      { user_id: portalUserId, client_id: clientId }, 'resolution=ignore-duplicates,return=minimal');
    if (!ins.ok) return json(500, { error: 'تعذّر ربط حساب الرابط بالمؤسسة: ' + (await ins.text()).slice(0, 150) });
  }

  return json(200, { ok: true, hashed_token: hashedToken });
}

// ---------- motorapp: صورة العداد من الجابي ----------
//  الجابي ما عندو حساب Supabase — منتحقق من رمز جلسته (أو جلسة صاحب الاشتراك) عبر motor_upload_ok،
//  وبعدين منرفع الصورة بمفتاح الخدمة على مخزن motor تحت مجلد المؤسسة نفسها.
async function motorPhoto(request, env) {
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const slug = String(body.slug || '').trim().toLowerCase();
  const token = String(body.token || '');
  const period = body.kind === 'logo' ? 'logo'
    : /^\d{4}-\d{2}$/.test(String(body.period || '')) ? String(body.period) : new Date().toISOString().slice(0, 7);
  const b64 = String(body.data || '').replace(/^data:image\/[a-z]+;base64,/i, '');
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(slug) || !b64) return json(400, { error: 'missing fields' });
  let bytes;
  try { const bin = atob(b64); bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); }
  catch { return json(400, { error: 'الصورة غير صالحة' }); }
  if (bytes.length > MAX_BYTES) return json(413, { error: 'الصورة كبيرة جداً' });
  const isPdf = body.kind === 'pdf';
  if (isPdf ? !(bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)
            : (bytes.length < 500 || bytes[0] !== 0xFF || bytes[1] !== 0xD8)) return json(415, { error: isPdf ? 'PDF غير صالح' : 'الصورة يجب أن تكون JPEG' });

  const anon = env.SUPABASE_ANON_KEY || 'sb_publishable_ypfm_aulpcqBpeFpyD_7iw_mA4DNlR5';
  const hdr = { apikey: anon, 'Content-Type': 'application/json' };
  const auth = request.headers.get('Authorization') || '';
  if (!token && /^Bearer\s+\S+/.test(auth)) hdr.Authorization = auth;   // صاحب الاشتراك بجلسة المنصة
  const chk = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_upload_ok`, {
    method: 'POST', headers: hdr, body: JSON.stringify({ p_slug: slug, p_token: token || null })
  });
  const chkText = await chk.text();
  if (!chk.ok) {
    const m = chkText.match(/MOTOR:[a-z_]+/);
    return json(403, { error: m ? m[0] : 'not allowed' });
  }
  let siteId = '';
  try { siteId = JSON.parse(chkText); } catch {}
  if (!/^[0-9a-f-]{36}$/.test(String(siteId))) return json(403, { error: 'not allowed' });

  const name = isPdf ? `${siteId}/pdf/${crypto.randomUUID()}.pdf` : `${siteId}/${period}/${crypto.randomUUID()}.jpg`;
  const up = await fetch(`${env.SUPABASE_URL}/storage/v1/object/motor/${name}`, {
    method: 'POST', body: bytes,
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
               'Content-Type': isPdf ? 'application/pdf' : 'image/jpeg', 'x-upsert': 'false' }
  });
  if (!up.ok) return json(502, { error: 'تعذّر حفظ الصورة (' + up.status + '): ' + (await up.text()).slice(0, 120) });
  return json(200, { ok: true, path: '/img/motor/' + name });
}


// ---------- motorapp: واتساب الرسمي عبر WhatChimp ----------
//  المتصفح ما بيشوف مفتاح WhatChimp أبداً: منتحقق إنو المرسل مدير بالمولّد (motor_wc_check)،
//  منجيب المفتاح بمفتاح الخدمة، ومنبعت الـtemplate من هون.
async function motorWa(request, env) {
  let body;
  try { body = await request.json(); } catch { return json(400, { ok: false, error: 'bad_json' }); }
  const slug = String(body.slug || '').trim().toLowerCase();
  const token = String(body.token || '');
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(slug)) return json(400, { ok: false, error: 'missing_fields' });
  const anon = env.SUPABASE_ANON_KEY || 'sb_publishable_ypfm_aulpcqBpeFpyD_7iw_mA4DNlR5';
  const hdr = { apikey: anon, 'Content-Type': 'application/json' };
  const auth = request.headers.get('Authorization') || '';
  if (!token && /^Bearer\s+\S+/.test(auth)) hdr.Authorization = auth;
  if (body.op === 'pay_auto') return await motorPayAuto(env, hdr, slug, token, String(body.pay || ''));
  const chk = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_wc_check`, { method: 'POST', headers: hdr, body: JSON.stringify({ p_slug: slug, p_token: token || null }) });
  const chkText = await chk.text();
  if (!chk.ok) { const m = chkText.match(/MOTOR:[a-z_]+/); return json(403, { ok: false, error: m ? m[0] : 'forbidden' }); }
  let sid = ''; try { sid = JSON.parse(chkText); } catch {}
  if (!/^[0-9a-f-]{36}$/.test(String(sid))) return json(403, { ok: false, error: 'forbidden' });
  const sr = await fetch(`${env.SUPABASE_URL}/rest/v1/motor_sites?id=eq.${sid}&select=wc_api_key,wc_on`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` } });
  const site = ((await sr.json().catch(() => [])) || [])[0] || {};
  const key = String(site.wc_api_key || '');
  if (!key) return json(409, { ok: false, error: 'wc_no_key' });
  const H = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const out = async (r) => { const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {}
    if (r.ok) return json(200, Object.assign({ ok: true }, j));
    const code = typeof j.error === 'string' ? j.error : (j.error && (j.error.code || j.error.type));
    return json(r.status, { ok: false, error: code || ('http_' + r.status), message: j.message || (j.error && j.error.message) || t.slice(0, 200), fix: j.fix || '' }); };
  if (body.op === 'templates') return out(await fetch('https://api.whatchimp.com/v1/templates?limit=100', { headers: H }));
  const SH = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' };
  if (body.op === 'quota') { const q = await motorWaQuota(env, SH, sid, ''); return json(200, Object.assign({ ok: true }, q || {})); }
  // ---- مزامنة الزبائن مع جهات اتصال WhatChimp ----
  const WC_LABEL = 'مشتركي المولد';
  const normPh = (cc, m) => { let n = String(m || '').replace(/\D/g, ''); if (!n) return ''; cc = String(cc || '961').replace(/\D/g, '');
    if (n.startsWith('00')) n = n.slice(2); else if (!(n.startsWith(cc) && n.length > 9)) n = cc + n.replace(/^0+/, ''); return n.length >= 8 ? '+' + n : ''; };
  if (body.op === 'contact_upsert') {
    const ph = normPh(body.cc, body.mobile); if (!ph) return json(200, { ok: true, skipped: true });
    const nm = String(body.name || '').trim().slice(0, 100);
    const c = { phone: ph, first_name: nm || null, labels_add: [WC_LABEL] };
    if (body.code != null && body.code !== '') c.external_id = 'motor-' + String(sid).slice(0, 8) + '-' + String(body.code).replace(/[^\w-]/g, '').slice(0, 40);
    let r = await fetch('https://api.whatchimp.com/v1/contacts', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': crypto.randomUUID() }, H), body: JSON.stringify(c) });
    if (r.status === 409 && c.external_id) { delete c.external_id; r = await fetch('https://api.whatchimp.com/v1/contacts', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': crypto.randomUUID() }, H), body: JSON.stringify(c) }); }
    return out(r);
  }
  if (body.op === 'contacts_sync' || body.op === 'contacts_csv') {
    const rows = []; const seen = new Set();
    for (let off = 0; off < 20000; off += 1000) {
      const r = await fetch(`${env.SUPABASE_URL}/rest/v1/motor_customers?site_id=eq.${sid}&deleted_at=is.null&archived=is.false&mobile=neq.&select=code,name,mobile,mobile_cc&order=code.asc&offset=${off}&limit=1000`,
        { headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` } });
      const list = await r.json().catch(() => []); if (!Array.isArray(list)) break;
      for (const c of list) { const ph = normPh(c.mobile_cc, c.mobile); if (!ph || seen.has(ph)) continue; seen.add(ph); rows.push([ph, String(c.name || '').replace(/[\r\n"]/g, ' ').trim(), c.code]); }
      if (list.length < 1000) break;
    }
    const csv = 'phone,first_name,code\n' + rows.map((x) => `${x[0]},"${x[1]}",${x[2]}`).join('\n');
    if (body.op === 'contacts_csv') return json(200, { ok: true, count: rows.length, csv });
    const imp = { csv, label: WC_LABEL, columns: { phone: 'phone', first_name: 'first_name', code: 'ignore' }, on_conflict: 'update', default_country: 'LB' };
    if (body.consent === true) { imp.opt_in = 'subscribed'; imp.consent = true; }
    const r = await fetch('https://api.whatchimp.com/v1/contacts/import', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': crypto.randomUUID() }, H), body: JSON.stringify(imp) });
    const res = await out(r); if (!r.ok) return res;
    const j = await res.json(); return json(200, Object.assign(j, { count: rows.length }));
  }
  if (body.op === 'contacts_status') {
    const id = String(body.id || '').replace(/[^\w-]/g, '');
    if (!id) return json(400, { ok: false, error: 'bad_fields' });
    return out(await fetch(`https://api.whatchimp.com/v1/contacts/import/${id}`, { headers: H }));
  }
  if (body.op !== 'send') return json(400, { ok: false, error: 'bad_op' });
  if (!site.wc_on && !body.test) return json(409, { ok: false, error: 'wc_off' });
  const to = String(body.to || '').replace(/\D/g, '');
  const name = String(body.template || '');
  if (to.length < 8 || !/^[a-z0-9_]{1,512}$/.test(name)) return json(400, { ok: false, error: 'bad_fields' });
  const values = {}; for (const [k, v] of Object.entries(body.values || {})) values[String(k).slice(0, 60)] = String(v == null ? '' : v).slice(0, 1000);
  // حد Meta: 250 رقم مختلف كل 24 ساعة
  const q = await motorWaQuota(env, SH, sid, to);
  if (q && q.ok === false) return json(429, { ok: false, error: 'daily_limit', used: q.used, limit: q.limit, left: 0 });
  const r = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST',
    headers: Object.assign({ 'Idempotency-Key': crypto.randomUUID() }, H),
    body: JSON.stringify({ to: '+' + to, template: { name, language: 'ar', values } }) });
  if (!r.ok && q && q.id) await motorWaQuotaUndo(env, SH, q.id);
  const res = await out(r);
  if (!r.ok || !q) return res;
  const j = await res.json(); return json(200, Object.assign(j, { left: q.left, used: q.used, limit: q.limit }));
}
// إشعار دفع تلقائي بعد القبض (أي موظف) — القالب payment_receipt فقط، والرقم من ملف الزبون
async function motorPayAuto(env, hdr, slug, token, pay) {
  if (!/^[0-9a-f-]{36}$/i.test(pay)) return json(400, { ok: false, error: 'bad_fields' });
  const r0 = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_pay_wa`, { method: 'POST', headers: hdr, body: JSON.stringify({ p_slug: slug, p_token: token || null, p_pay: pay }) });
  const t0 = await r0.text();
  if (!r0.ok) { const m = t0.match(/MOTOR:[a-z_]+/); return json(403, { ok: false, error: m ? m[0] : 'forbidden' }); }
  let d = {}; try { d = JSON.parse(t0) || {}; } catch {}
  if (d.skip) return json(200, { ok: true, skipped: d.skip });
  const SH = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' };
  const sr = await fetch(`${env.SUPABASE_URL}/rest/v1/motor_sites?id=eq.${d.site_id}&select=wc_api_key`, { headers: SH });
  const key = String((((await sr.json().catch(() => [])) || [])[0] || {}).wc_api_key || '');
  if (!key) return json(200, { ok: true, skipped: 'off' });
  let n = String(d.mobile || '').replace(/\D/g, ''); const cc = String(d.cc || '961').replace(/\D/g, '');
  if (n.startsWith('00')) n = n.slice(2); else if (!(n.startsWith(cc) && n.length > 9)) n = cc + n.replace(/^0+/, '');
  if (n.length < 8) return json(200, { ok: true, skipped: 'no_mobile' });
  const values = payReceiptValues(d);
  const q = await motorWaQuota(env, SH, d.site_id, n);
  if (q && q.ok === false) return json(200, { ok: false, error: 'daily_limit' });
  const r = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'pay-' + pay },
    body: JSON.stringify({ to: '+' + n, template: { name: 'payment_receipt', language: 'ar', values } }) });
  if (!r.ok) {
    if (q && q.id) await motorWaQuotaUndo(env, SH, q.id);
    let j = {}; try { j = await r.json(); } catch {}
    const code = typeof j.error === 'string' ? j.error : (j.error && (j.error.code || j.error.type));
    return json(200, { ok: false, error: code || ('http_' + r.status) });
  }
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_pay_wa_done`, { method: 'POST', headers: SH, body: JSON.stringify({ p_site: d.site_id, p_pay: pay, p_by: d.by || '' }) }).catch(() => {});
  return json(200, { ok: true, sent: true, to: n.slice(-4) });
}
function payReceiptValues(d) {
  const cur = d.currency || 'USD', dg = cur === 'LBP' ? 0 : 2;
  const money = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: dg, maximumFractionDigits: dg }) + ' ' + cur;
  const date = new Date(d.at || Date.now()).toLocaleDateString('en-CA', { timeZone: 'Asia/Beirut' });
  return { name: String(d.name || ''), amount: money(d.amount), date, receipt: String(d.no || ''), balance: money(d.balance), generator: String(d.generator || '') };
}
const AR_MONTHS = ['كانون الثاني','شباط','آذار','نيسان','أيار','حزيران','تموز','آب','أيلول','تشرين الأول','تشرين الثاني','كانون الأول'];
async function motorInvQueue(env, SH, limit) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_inv_wa_claim`, { method: 'POST', headers: SH, body: JSON.stringify({ p_limit: limit }) });
  const list = r.ok ? await r.json().catch(() => []) : [];
  if (!Array.isArray(list) || !list.length) return;
  const done = [];
  for (const d of list) {
    const cur = d.currency || 'USD', dg = cur === 'LBP' ? 0 : 2;
    const money = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: dg, maximumFractionDigits: dg }) + ' ' + cur;
    const num = (v) => v == null ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
    const m = String(d.period || '').match(/^(\d{4})-(\d{2})$/);
    const isM = d.kind === 'meter';
    const values = { generator: String(d.generator || ''), name: String(d.name || ''), month: m ? AR_MONTHS[Number(m[2]) - 1] + ' ' + m[1] : '—',
      prev: isM ? num(d.prev) : '—', cur: isM ? num(d.cur) : '—', amount: money(d.amount), balance: money(d.balance) };
    const tpl = d.tpl || 'bill_notice';
    if (tpl !== 'bill_notice') values.prev_balance = money(Math.round((Number(d.balance || 0) - Number(d.amount || 0)) * 100) / 100);   // القالب الجديد: الرصيد السابق
    if (/^bill_notice_v[3-9]/.test(tpl)) values.kwh_price = isM ? money(d.kwh_price) : '—';   // v3: سعر الكيلو واط
    let ok = false;
    try {
      const s = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST',
        headers: { Authorization: `Bearer ${d.key}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'inv-' + d.inv_id },
        body: JSON.stringify({ to: '+' + d.to, template: { name: tpl, language: 'ar', values } }) });
      ok = s.ok;
    } catch (e) {}
    done.push({ site_id: d.site_id, inv_id: d.inv_id, qid: d.qid, ok });
  }
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_inv_wa_finish`, { method: 'POST', headers: SH, body: JSON.stringify({ p_items: done }) }).catch(() => {});
}
// تذكير الدفع التلقائي (من يوم 10 بالشهر، 225 باليوم): بلا أسماء أشهر بالقالب الجديد، وبس للي رصيدن ≥ الحد الأدنى
async function motorRemQueue(env, SH, limit) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_rem_wa_claim`, { method: 'POST', headers: SH, body: JSON.stringify({ p_limit: limit }) });
  const list = r.ok ? await r.json().catch(() => []) : [];
  if (!Array.isArray(list) || !list.length) return;
  const done = [];
  for (const d of list) {
    const cur = d.currency || 'USD', dg = cur === 'LBP' ? 0 : 2;
    const money = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: dg, maximumFractionDigits: dg }) + ' ' + cur;
    const tpl = d.tpl || 'payment_reminder';
    let values;
    if (tpl === 'payment_reminder') {
      const names = (Array.isArray(d.periods) ? d.periods : []).map((p) => { const m = String(p).match(/^(\d{4})-(\d{2})$/); return m ? AR_MONTHS[Number(m[2]) - 1] + ' ' + m[1] : p; });
      if (d.older) names.unshift('رصيد سابق');
      values = { name: String(d.name || ''), count: String(d.count || names.length || 1), months: names.join(' و ') || '—', total: money(d.balance), generator: String(d.generator || '') };
    } else values = { name: String(d.name || ''), total: money(d.balance), generator: String(d.generator || '') };
    let ok = false;
    try {
      const s = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST',
        headers: { Authorization: `Bearer ${d.key}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'rem-' + d.cust_id + '-' + new Date().toISOString().slice(0, 7) },
        body: JSON.stringify({ to: '+' + d.to, template: { name: tpl, language: 'ar', values } }) });
      ok = s.ok;
    } catch (e) {}
    done.push({ site_id: d.site_id, cust_id: d.cust_id, qid: d.qid, ok });
  }
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_rem_wa_finish`, { method: 'POST', headers: SH, body: JSON.stringify({ p_items: done }) }).catch(() => {});
}
// كل 15 دقيقة: الإيصالات يلي ما انبعتت (خلص الرصيد أو انقطع النت) بتنبعت لحالها أول ما يرجع رصيد الـ250
async function motorPayQueueCron(env) {
  if (!env.SUPABASE_SERVICE_KEY) return;
  const SH = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' };
  // العدادات المعلّقة: بتتفوتر لحالها أول ما يصير 1 من الشهر ويكون سعر الشهر محدّد
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_issue_due_cron`, { method: 'POST', headers: SH, body: '{}' }).catch(() => {});
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_pay_wa_claim`, { method: 'POST', headers: SH, body: JSON.stringify({ p_limit: 40 }) });
  const list0 = r.ok ? await r.json().catch(() => []) : [];
  const list = Array.isArray(list0) ? list0 : [];
  if (list.length < 40) await motorInvQueue(env, SH, 40 - list.length);   // بعد الإيصالات: رسائل قيمة الفاتورة للأشهر المحدّد سعرها
  if (list.length < 40) await motorRemQueue(env, SH, 20).catch(() => {});   // تذكير الدفع التلقائي (من 10 الشهر)
  if (!list.length) return;
  const done = [];
  for (const d of list) {
    let ok = false;
    try {
      const s = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST',
        headers: { Authorization: `Bearer ${d.key}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'pay-' + d.pay_id },
        body: JSON.stringify({ to: '+' + d.to, template: { name: 'payment_receipt', language: 'ar', values: payReceiptValues(d) } }) });
      ok = s.ok;
    } catch (e) {}
    done.push({ site_id: d.site_id, pay_id: d.pay_id, qid: d.qid, ok });
  }
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_pay_wa_finish`, { method: 'POST', headers: SH, body: JSON.stringify({ p_items: done }) }).catch(() => {});
}
async function motorWaQuota(env, SH, sid, to) {
  try { const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_wa_quota`, { method: 'POST', headers: SH,
      body: JSON.stringify({ p_site: sid, p_to: to, p_limit: 250 }) });
    return r.ok ? await r.json() : null; } catch { return null; }
}
async function motorWaQuotaUndo(env, SH, id) {
  try { await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_wa_quota_undo`, { method: 'POST', headers: SH, body: JSON.stringify({ p_id: id }) }); } catch {}
}

// ---------- motorapp: بوت واتساب (WhatChimp webhook) ----------
//  الزبون بيبعت الباركود → إذا رقم تلفونو هو رقم المشترك منردّ بكشف حسابو.
//  التوقيع حسب Standard Webhooks: HMAC-SHA256(base64(secret), id.timestamp.body)
const B64 = { dec: (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0)),
              enc: (u) => btoa(String.fromCharCode(...new Uint8Array(u))) };
async function wcVerify(secret, id, ts, body, sigHeader) {
  if (!secret || !id || !ts || !sigHeader) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) return false;
  let raw; try { raw = B64.dec(String(secret).replace(/^whsec_/, '')); } catch { return false; }
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = B64.enc(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  return sigHeader.split(' ').some((p) => { const [v, sg] = p.split(','); if (v !== 'v1' || !sg || sg.length !== mac.length) return false;
    let d = 0; for (let i = 0; i < sg.length; i++) d |= sg.charCodeAt(i) ^ mac.charCodeAt(i); return d === 0; });
}
function motorBotText(r) {
  // الردّ الجاهز من قاعدة البيانات (نصوص البوت صارت قابلة للتعديل من RPC بدون نشر) — '' = لا نرسل شي
  if (r && typeof r.reply === 'string') return r.reply;
  const n = (x) => { const v = Number(x || 0); return (Math.round(v * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }); };
  const cur = r.cur_label || r.currency || '';
  const site = r.site || '';
  if (r.status === 'help' || r.status === 'menu') return `⚠️ هذا الرقم غير مخصص للتواصل المباشر، وقد يتم الرد على رسالتكم خلال أوقات الدوام.\n\nخدمات *${site}* المتاحة هنا — أرسلوا رقم الخدمة:\n1️⃣ الاستعلام عن الرصيد\n2️⃣ طلب صيانة`;
  if (r.status === 'ask_account') return '💰 *الاستعلام عن الرصيد*\nأرسلوا رقم الباركود المكتوب على العدّاد أو على الفاتورة.\nمثال: AWZ-00123';
  if (r.status === 'ask_maint') return '🔧 *طلب صيانة*\nأرسلوا رقم الباركود المكتوب على العدّاد أو على الفاتورة، ويمكنكم كتابة وصف المشكلة في نفس الرسالة.\nمثال: AWZ-00123 لا يوجد كهرباء';
  if (r.status === 'maint_ok') return `✅ تم استلام طلب الصيانة للمشترك ${(r.customer || {}).name || ''}.\nسيتواصل معكم فريق الصيانة في أقرب وقت ممكن.\nشكراً لكم.`;
  if (r.status === 'maint_dup') return `طلب الصيانة للمشترك ${r.name || ''} مسجّل لدينا وقيد المتابعة.\nشكراً لصبركم.`;
  if (r.status === 'not_found') return `لم نجد اشتراكاً بالرقم ${r.barcode || ''}.\nيرجى التأكد من الباركود المكتوب على العدّاد أو على الفاتورة وإرساله مجدداً.`;
  // الرقم مش مسجّل لهالاشتراك: ما منبعت شي
  if (r.status !== 'ok') return '';
  const c = r.customer || {}; const bal = Number(c.balance || 0);
  const line = bal > 0.005 ? `*الرصيد المتوجّب: ${n(bal)} ${cur}*` : bal < -0.005 ? `*لديكم رصيد دائن: ${n(-bal)} ${cur}*` : '*لا يوجد رصيد متوجّب.*';
  const out = [`*${site}*`, `حضرة المشترك ${c.name || ''}`, '', line, '', 'شكراً لكم.'].join('\n');
  return r.foot ? out + '\n\n' + r.foot : out;   // سطر «أرسل 0 للعودة» (عين وزين)
}
// إشعار موظف الصيانة: بالـtemplate المعتمد (work_order)، وإذا ما انقبل منبعت نص (بيمشي إذا الموظف راسل الرقم خلال 24 ساعة)
async function motorMaintNotify(r, H, idem) {
  let sp = String(r.staff_phone).replace(/\D/g, '');
  if (sp.startsWith('00')) sp = sp.slice(2);
  if (!sp.startsWith('961') || sp.length < 10) sp = '961' + sp.replace(/^0+/, '');
  const c = r.customer || {}; const to = '+' + sp;
  const when = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Beirut', hour12: false }).replace(',', '');
  const map = (c.lat != null && c.lng != null) ? `https://maps.google.com/?q=${c.lat},${c.lng}` : '';
  const who = r.phone_from + (r.phone_ok ? '' : ' (رقم غير مسجّل للمشترك)');
  const noteOne = [r.note ? 'المشكلة: ' + r.note : 'بدون وصف', 'هاتف المرسل: ' + who, map ? 'الموقع: ' + map : '', 'الوقت: ' + when].filter(Boolean).join(' — ');
  if (r._quota) { const q = await r._quota(sp); if (q && q.ok === false) return; }
  const t1 = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': 'mt-' + idem }, H),
    body: JSON.stringify({ to, template: { name: 'work_order', language: 'ar', values: {
      action: '🔧 طلب صيانة عبر واتساب', name: String(c.name || ''), customer_no: String(c.code ?? ''), box: String(c.box || '—'), area: String(c.area || '—'), note: noteOne } } }) });
  if (t1.ok) return;
  const L = [`🔧 *طلب صيانة جديد* — ${r.site || ''}`, '', `المشترك: ${c.name || ''} (رقم ${c.code ?? ''})`,
    `العلبة: ${c.box || '—'} — المنطقة: ${c.area || '—'}`];
  if (c.meter_no) L.push(`رقم العدّاد: ${c.meter_no}`);
  L.push(`حالة الخط: ${c.is_active ? 'مفعّل' : 'مقطوع'}`, `وصف المشكلة: ${r.note || '—'}`, `هاتف المرسل: ${who}`, `https://wa.me/${String(r.phone_from).replace(/\D/g, '')}`);
  if (map) L.push(`📍 الموقع: ${map}`);
  L.push(`🕒 ${when}`);
  await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': 'mx-' + idem }, H),
    body: JSON.stringify({ to, text: L.join('\n') }) });
}
async function motorWaHook(request, env, ctx, slugRaw) {
  const slug = String(slugRaw || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(slug)) return json(404, { ok: false });
  const body = await request.text();
  if (body.length > 200000) return json(413, { ok: false });
  const SH = { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' };
  const sr = await fetch(`${env.SUPABASE_URL}/rest/v1/motor_sites?slug=eq.${slug}&select=id,wc_api_key,wc_hook_secret,wc_bot_on`, { headers: SH });
  const site = ((await sr.json().catch(() => [])) || [])[0];
  if (!site) return json(404, { ok: false });
  const id = request.headers.get('webhook-id'), ts = request.headers.get('webhook-timestamp');
  if (!(await wcVerify(site.wc_hook_secret, id, ts, body, request.headers.get('webhook-signature') || '')))
    return json(401, { ok: false, error: 'bad_signature' });
  let ev; try { ev = JSON.parse(body); } catch { return json(200, { ok: true }); }
  // صندوق «LibanApps Chat» مربوط بهالمولّد؟ منحفظ فيه كل الرسائل (واردة وصادرة)
  const fan = (async () => {
    const ib = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_inbox_for_motor`, { method: 'POST', headers: SH, body: JSON.stringify({ p_site: site.id }) }).then((r) => r.ok ? r.json() : null).catch(() => null);
    if (ib) await Promise.all([waDebug(env, ib, 'hook', body), waIngest(env, ib, waParseEvent(ev))]);
  })().catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(fan); else await fan;
  // نقرأ الحقول من أكثر من مكان احتياطاً لشكل الـpayload
  const d = (ev && ev.data) || {};
  const msg = d.message || ev.message || null;
  const contact = ev.contact || d.contact || {};
  const actor = ev.actor || d.actor || {};
  const phone = contact.phone || contact.wa_id || (msg && msg.from) || '';
  const etype = ev.type || ev.event || '';
  const mtext = msg ? (typeof msg.text === 'string' ? msg.text : (msg.text && msg.text.body) || msg.body || '') : '';
  if (!site.wc_bot_on || ev.test || d.test || etype !== 'message.incoming' || !msg || ['reaction', 'system', 'unsupported', 'ephemeral', 'revoked'].includes(msg.type) || !phone
      || (actor.type && actor.type !== 'customer') || !site.wc_api_key) return json(200, { ok: true, skipped: true });
  const work = (async () => {
    const lr = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/motor_bot_lookup`, { method: 'POST', headers: SH,
      body: JSON.stringify({ p_site: site.id, p_event: String(id).slice(0, 200), p_phone: String(phone), p_text: String(mtext).slice(0, 500) }) });
    if (!lr.ok) return;
    const r = await lr.json().catch(() => null);
    if (r) r.phone_from = '+' + String(phone).replace(/\D/g, '');
    if (r) r._quota = (to) => motorWaQuota(env, SH, site.id, to);
    const text = r && motorBotText(r);
    if (!text) return;
    const H = { Authorization: `Bearer ${site.wc_api_key}`, 'Content-Type': 'application/json' };
    const br = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST',
      headers: Object.assign({ 'Idempotency-Key': 'bot-' + String(id).slice(0, 100) }, H),
      body: JSON.stringify({ to: '+' + String(phone).replace(/\D/g, ''), text }) });
    // ردّ الـbot بينحفظ بالمحادثات كمان (إذا في صندوق مربوط)
    if (br.ok) {
      const bj = await br.json().catch(() => ({})); const bm = bj.data || bj.message || bj;
      const ib = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_inbox_for_motor`, { method: 'POST', headers: SH, body: JSON.stringify({ p_site: site.id }) }).then((x) => x.ok ? x.json() : null).catch(() => null);
      if (ib) await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_ingest`, { method: 'POST', headers: SH, body: JSON.stringify({
        p_inbox: ib, p_dir: 'out', p_phone: String(phone), p_name: '', p_type: 'text', p_text: text, p_ext: String((bm && (bm.id || bm.message_id)) || ''), p_by: '🤖 Bot', p_status: 'sent' }) });
    }
    if (r.status === 'maint_ok') {   // إشعار لكل موظفي الصيانة المختارين
      const list = (Array.isArray(r.staffs) && r.staffs.length) ? r.staffs : (r.staff_phone ? [{ phone: r.staff_phone, name: r.staff_name }] : []);
      for (let k = 0; k < Math.min(list.length, 10); k++) await motorMaintNotify(Object.assign({}, r, { staff_phone: list[k].phone, staff_name: list[k].name }), H, String(id).slice(0, 90) + '-' + k);
    }
  })().catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(work); else await work;
  return json(200, { ok: true });
}

// ============================================================
//  LibanApps Chat — محادثات واتساب عبر WhatChimp
//  الـwebhook: /api/wachat-hook/<inbox-id>  (واردة + صادرة + حالات الرسائل)
//  الإرسال:    POST /api/wachat  {op:'send', token, phone, text}
// ============================================================
// بنقرأ حقول الحدث من أكتر من مكان لأن شكل الـpayload بيختلف
function waParseEvent(ev) {
  const d = (ev && ev.data) || {};
  const msg = d.message || ev.message || null;
  const contact = ev.contact || d.contact || (msg && msg.contact) || {};
  const actor = ev.actor || d.actor || {};
  const etype = String(ev.type || ev.event || d.type || '').toLowerCase();
  const st0 = (etype.match(/(delivered|read|failed)$/) || [])[1];
  const status = String(st0 || d.status || (msg && msg.status) || '').toLowerCase();
  let dir = '';
  const isStatus = /(delivered|read|failed)$/.test(etype);
  if (isStatus) dir = '';
  else if (/incoming|inbound|received/.test(etype) || (msg && /^(incoming|inbound)$/.test(msg.direction))) dir = 'in';
  else if (/outgoing|outbound|sent/.test(etype) || (msg && /^(outgoing|outbound)$/.test(msg.direction))) dir = 'out';
  const phone = String(contact.phone || contact.wa_id || (msg && (dir === 'out' ? (msg.to || msg.recipient) : msg.from)) || d.phone || d.to || '').replace(/\D/g, '');
  const name = String(contact.name || [contact.first_name, contact.last_name].filter(Boolean).join(' ') || '').slice(0, 80);
  let text = '', type = 'text', media = '';
  if (msg) {
    type = String(msg.type || 'text');
    text = typeof msg.text === 'string' ? msg.text : (msg.text && msg.text.body) || msg.body || msg.caption || '';
    const m = msg.media || msg.image || msg.video || msg.audio || msg.document || msg.sticker || null;
    if (m) { media = String(m.url || m.link || m.media_url || ''); if (!text) text = m.caption || ''; }
    if (!media) media = String(msg.media_url || msg.url || '');
    if (msg.template && !text) text = '📄 ' + (msg.template.name || 'template');
    if (msg.interactive && !text) text = (msg.interactive.button_reply && msg.interactive.button_reply.title) || (msg.interactive.list_reply && msg.interactive.list_reply.title) || '';
    if (msg.button && !text) text = msg.button.text || msg.button.payload || '';
    if (msg.location && !text) text = '📍 ' + [msg.location.latitude, msg.location.longitude].join(',');
  }
  const ext = String((msg && (msg.id || msg.wamid || msg.message_id)) || d.message_id || d.id || '');
  const by = actor.type === 'customer' ? '' : String(actor.name || actor.type || '');
  return { etype, dir, phone, name, text: String(text || ''), type, media, ext, status, by, msg, test: !!(ev.test || d.test) };
}
async function waIngest(env, inbox, e) {
  if (!inbox) return;
  if (e.status && !e.dir && e.ext) {   // تحديث حالة رسالة (delivered / read / failed)
    await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_status`, { method: 'POST', headers: svcH(env), body: JSON.stringify({ p_inbox: inbox, p_ext: e.ext, p_status: e.status }) });
    return;
  }
  if (!e.dir || !e.phone || e.test || !e.msg || ['reaction', 'system', 'ephemeral', 'revoked'].includes(e.type)) return;
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_ingest`, { method: 'POST', headers: svcH(env), body: JSON.stringify({
    p_inbox: inbox, p_dir: e.dir, p_phone: e.phone, p_name: e.name, p_type: e.type, p_text: e.text.slice(0, 4000),
    p_media: e.media, p_ext: e.ext, p_by: e.by, p_status: e.status }) });
}
async function waHook(request, env, ctx, idRaw) {
  const iid = String(idRaw || '').trim().toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(iid)) return json(404, { ok: false });
  const body = await request.text();
  if (body.length > 200000) return json(413, { ok: false });
  const hc = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_hook_ctx`, { method: 'POST', headers: svcH(env), body: JSON.stringify({ p_inbox: iid }) }).then((r) => r.json()).catch(() => null);
  if (!hc || !hc.id || !hc.active) return json(404, { ok: false });
  const id = request.headers.get('webhook-id'), ts = request.headers.get('webhook-timestamp');
  if (!hc.secret || !(await wcVerify(hc.secret, id, ts, body, request.headers.get('webhook-signature') || '')))
    return json(401, { ok: false, error: 'bad_signature' });
  let ev; try { ev = JSON.parse(body); } catch { return json(200, { ok: true }); }
  const work = Promise.all([waDebug(env, iid, 'hook', body), waIngest(env, iid, waParseEvent(ev))]).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(work); else await work;
  return json(200, { ok: true });
}
async function waDebug(env, inbox, kind, body) {
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_debug_log`, { method: 'POST', headers: svcH(env),
    body: JSON.stringify({ p_inbox: inbox || null, p_kind: kind, p_body: String(body || '').slice(0, 20000) }) }).catch(() => {});
}
async function waCtx(env, token) {
  const cr = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_send_ctx`, { method: 'POST', headers: svcH(env), body: JSON.stringify({ p_token: String(token || '') }) });
  if (cr.ok) return await cr.json();
  return /WACHAT:no_license/.test(await cr.text()) ? { no_license: true } : null;
}
const WA_MEDIA = { image: ['image/jpeg', 'image/png', 'image/webp'], video: ['video/mp4', 'video/3gpp'],
  audio: ['audio/mpeg', 'audio/ogg', 'audio/mp4', 'audio/aac', 'audio/amr'], document: ['application/pdf'] };
const WA_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg',
  'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr', 'application/pdf': 'pdf' };
// رفع ملف (صورة/فيديو/صوت/ملف) — الجسم هو الملف نفسو
async function waUpload(request, env, url) {
  const c = await waCtx(env, url.searchParams.get('token'));
  if (!c) return json(401, { ok: false, error: 'auth' });
  if (c.no_license) return json(402, { ok: false, error: 'no_license' });
  const ct = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const kind = Object.keys(WA_MEDIA).find((k) => WA_MEDIA[k].includes(ct)) || (ct.startsWith('application/') || ct.startsWith('text/') ? 'document' : '');
  if (!kind) return json(415, { ok: false, error: 'bad_type' });
  const buf = await request.arrayBuffer();
  const max = kind === 'image' ? 5 : 16;
  if (!buf.byteLength) return json(400, { ok: false, error: 'empty' });
  if (buf.byteLength > max * 1048576) return json(413, { ok: false, error: 'too_big', max });
  const ext = WA_EXT[ct] || (String(url.searchParams.get('name') || '').match(/\.([a-z0-9]{1,6})$/i) || [, 'bin'])[1].toLowerCase();
  const path = `${c.inbox_id}/${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
  const up = await fetch(`${env.SUPABASE_URL}/storage/v1/object/wachat/${path}`, { method: 'POST', body: buf,
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': ct || 'application/octet-stream', 'x-upsert': 'false' } });
  if (!up.ok) return json(502, { ok: false, error: 'upload_failed', detail: (await up.text()).slice(0, 200) });
  return json(200, { ok: true, kind, url: `${env.SUPABASE_URL}/storage/v1/object/public/wachat/${path}`, mime: ct, size: buf.byteLength });
}
async function waApi(request, env) {
  let b; try { b = await request.json(); } catch { return json(400, { ok: false, error: 'bad_json' }); }
  const op = String(b.op || '');
  if (op === 'buy_info' || op === 'buy' || op === 'buy_check') return await waBuy(env, b, op);
  const c = await waCtx(env, b.token);
  if (!c) return json(401, { ok: false, error: 'auth' });
  if (c.no_license) return json(402, { ok: false, error: 'no_license' });
  // تشخيص (المدير الأساسي): منحاول نجيب توثيق الـAPI من WhatChimp ومنحفظو بالسجل
  if (op === 'probe') {
    if (c.role !== 'main' || !c.key) return json(200, { ok: true });
    const H = { Authorization: `Bearer ${c.key}`, Accept: 'application/json' };
    const B = 'https://api.whatchimp.com';
    for (const u of [B + '/v1/openapi.json', B + '/openapi.json', B + '/v1/openapi.yaml', B + '/v1/docs', B + '/docs', B + '/docs/openapi.json', B + '/v1',
                     B + '/v1/conversations?limit=3', B + '/v1/chats?limit=3', B + '/v1/messages?limit=3', B + '/v1/inbox?limit=3', B + '/v1/contacts?limit=2']) {
      try { const r = await fetch(u, { headers: H }); await waDebug(env, c.inbox_id, 'probe', u + ' ' + r.status + '\n' + (await r.text()).slice(0, 19000)); } catch (e) { await waDebug(env, c.inbox_id, 'probe', u + ' ERR ' + e); }
    }
    return json(200, { ok: true });
  }
  if (op === 'history') return await waHistory(env, c, b);
  if (op !== 'send') return json(400, { ok: false, error: 'bad_op' });
  const phone = String(b.phone || '').replace(/\D/g, ''), text = String(b.text || '').trim();
  const media = b.media && typeof b.media === 'object' ? { type: String(b.media.type || ''), url: String(b.media.url || ''), filename: String(b.media.filename || '').slice(0, 120), caption: text } : null;
  if (phone.length < 8 || text.length > 4000 || (!text && !media)) return json(400, { ok: false, error: 'bad_fields' });
  if (media && (!WA_MEDIA[media.type] || !media.url.startsWith(`${env.SUPABASE_URL}/storage/v1/object/public/wachat/${c.inbox_id}/`))) return json(400, { ok: false, error: 'bad_media' });
  if (!c.key) return json(409, { ok: false, error: 'no_key' });
  const H = { Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json' };
  const to = '+' + phone;
  let r, t, j = {};
  if (!media) {
    r = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': crypto.randomUUID() }, H), body: JSON.stringify({ to, text }) });
    t = await r.text(); try { j = JSON.parse(t) || {}; } catch {}
  } else {
    const mb = { to, media: Object.assign({ url: media.url }, media.type === 'document' && media.filename ? { filename: media.filename } : {}) };
    if (text && media.type !== 'audio') mb.text = text;
    r = await fetch('https://api.whatchimp.com/v1/messages', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': crypto.randomUUID() }, H), body: JSON.stringify(mb) });
    t = await r.text(); try { j = JSON.parse(t) || {}; } catch {}
    if (!r.ok) await waDebug(env, c.inbox_id, 'send_media', r.status + '\n' + JSON.stringify(mb) + '\n' + t.slice(0, 3000));
  }
  if (!r.ok) {
    const em = String((j.error && (j.error.message || j.error.code)) || j.message || j.error || t || r.status).slice(0, 300);
    const win = /24.?h|window|re-?engage|131047|outside/i.test(em);
    return json(r.status === 401 ? 409 : 502, { ok: false, error: win ? 'window' : 'wc_error', detail: em });
  }
  const m = j.data || j.message || j;
  const ext = String((m && (m.id || m.message_id || m.wamid)) || '');
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_ingest`, { method: 'POST', headers: svcH(env), body: JSON.stringify({
    p_inbox: c.inbox_id, p_dir: 'out', p_phone: phone, p_name: '', p_type: media ? media.type : 'text', p_text: text,
    p_media: media ? media.url : '', p_ext: ext, p_by: c.name || '', p_status: 'sent' }) });
  return json(200, { ok: true, id: ext });
}
// الشراء من داخل التطبيق (Whish) — بيشتغل حتى لو الصندوق مقفول
async function waBuy(env, b, op) {
  const cr = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/wa_buy_ctx`, { method: 'POST', headers: svcH(env), body: JSON.stringify({ p_token: String(b.token || '') }) });
  if (!cr.ok) return json(401, { ok: false, error: 'auth' });
  const c = await cr.json();
  const plan = c.plan || null;
  const debt = Number(c.debt) || 0;
  if (op === 'buy_info') return json(200, { ok: true, licensed: !!c.licensed, role: c.role, available: !!plan,   // السعر ما بيطلع للزبون
    sub_active: !!c.sub_active, expires_at: c.expires_at || null, suspended: c.sub_status === 'suspended',
    has_debt: debt > 0, debt_number: String(c.debt_number || '') });   // مبلغ الاستحقاق ما بيطلع للزبون
  if (c.licensed) return json(200, { ok: true, licensed: true, paid: true });
  if (op === 'buy_check') {
    const pid = Number(b.id) || 0;
    if (!pid) return json(200, { ok: true, paid: false });
    const p = (await sbGet(env, `purchases?id=eq.${pid}&select=id,client_id,status,product_code&limit=1`))[0];
    if (!p || p.client_id !== c.client_id || (p.product_code !== 'chat' && p.product_code !== 'chat_debt')) return json(404, { ok: false, error: 'not_found' });
    if (p.status === 'paid') return json(200, { ok: true, paid: true });
    const w = await platformWhish(env);
    if (!w) return json(200, { ok: true, paid: false });
    let st; try { st = await w.client.getPaymentStatus('USD', pid); } catch { return json(200, { ok: true, paid: false }); }
    if (!st || st.collectStatus !== 'success') return json(200, { ok: true, paid: false, status: (st && st.collectStatus) || 'pending' });
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/provision_purchase`, { method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_id: pid, p_txn: st.transactionId || null }) });
    return json(200, { ok: true, paid: r.ok });
  }
  // op === 'buy'
  if (c.role !== 'main') return json(403, { ok: false, error: 'forbidden' });
  if (!c.client_id || !c.user_id) return json(409, { ok: false, error: 'no_account' });
  if (c.sub_status === 'suspended' && !c.sub_active && debt <= 0) return json(409, { ok: false, error: 'suspended' });
  // الاستحقاق السابق أولاً، بعدين الاشتراك (أو تجديده)
  const payDebt = debt > 0;
  if (!payDebt && !plan) return json(409, { ok: false, error: 'no_plan' });
  let pid = plan && plan.id;
  if (payDebt && !pid) {
    const pl = (await sbGet(env, `plans?product_code=eq.chat&select=id&limit=1`))[0];
    pid = pl && pl.id;
    if (!pid) return json(409, { ok: false, error: 'no_plan' });
  }
  const renewOf = !payDebt && c.sub_id && c.sub_status !== 'suspended' ? c.sub_id : null;
  const mk = await fetch(`${env.SUPABASE_URL}/rest/v1/purchases`, { method: 'POST',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(payDebt
      ? { user_id: c.user_id, client_id: c.client_id, plan_id: pid, product_code: 'chat_debt',
          amount_usd: debt, days: 0, slug: '', biz_name: 'LibanApps Chat — استحقاق سابق' + (c.debt_number ? ' +' + c.debt_number : '') }
      : Object.assign({ user_id: c.user_id, client_id: c.client_id, plan_id: plan.id, product_code: 'chat',
          amount_usd: Number(plan.price), days: Number(plan.days) || 365, slug: '', biz_name: 'LibanApps Chat' }, renewOf ? { renew_of: renewOf } : {})) });
  const made = mk.ok ? (await mk.json())[0] : null;
  if (!made) return json(502, { ok: false, error: 'buy_failed' });
  const w = await platformWhish(env);
  if (!w) return json(409, { ok: false, error: 'no_pay' });
  const site = env.WEBSITE_URL || 'https://libanapps.com';
  const req = { amount: Math.round(Number(made.amount_usd) * 100) / 100, currency: 'USD', invoice: `LibanApps — ${payDebt ? 'chat debt' : 'chat'} #${made.id}`, externalId: Number(made.id),
    successCallbackUrl: `${site}/api/buy/callback-success`, failureCallbackUrl: `${site}/api/buy/callback-failure`,
    successRedirectUrl: `${site}/chat?paid=${made.id}`, failureRedirectUrl: `${site}/chat?failed=${made.id}` };
  // طلب مباشر لـWhish حتى نشوف ردّو كامل (المكتبة بتفشل إذا رجع data فاضي)
  let raw = '', jr = null;
  try {
    const base = env.WHISH_ENV === 'sandbox' ? 'https://lb.sandbox.whish.money/itel-service/api' : 'https://whish.money/itel-service/api';
    const r = await fetch(base + '/payment/whish', { method: 'POST', body: JSON.stringify(req),
      headers: { 'Content-Type': 'application/json', channel: w.row.whish_channel, secret: w.row.whish_secret, websiteurl: w.row.website_url || env.WEBSITE_URL } });
    raw = await r.text(); try { jr = JSON.parse(raw); } catch {}
  } catch (e) { raw = 'ERR ' + String(e && e.message || e); }
  const collectUrl = jr && jr.status && jr.data ? (jr.data.collectUrl || jr.data.whishUrl) : '';
  if (!collectUrl) {
    await waDebug(env, c.inbox_id, 'whish_create', JSON.stringify(req) + '\n' + raw.slice(0, 4000));
    await sbPatch(env, `purchases?id=eq.${made.id}`, { status: 'failed' }).catch(() => {});
    const dm = jr && jr.dialog && (jr.dialog.message || jr.dialog.title);
    return json(502, { ok: false, error: 'pay_rejected', detail: String(dm || (jr && jr.code) || raw || '').slice(0, 200) });
  }
  await sbPatch(env, `purchases?id=eq.${made.id}`, { status: 'awaiting_payment' });
  return json(200, { ok: true, id: made.id, url: await payPageUrl(env, 'buy', made.id, collectUrl, `/chat?paid=${made.id}`, `/chat?failed=${made.id}`) });
}
// رسالة من API تبع WhatChimp → صف عنا
function waApiMsg(m) {
  const md = m.media || null;
  let text = typeof m.text === 'string' ? m.text : (m.text && m.text.body) || '';
  if (!text && m.template) text = '📄 ' + (m.template.name || 'template');
  if (!text && m.location) text = '📍 ' + [m.location.latitude, m.location.longitude].join(',');
  return { dir: m.direction === 'incoming' || m.direction === 'inbound' ? 'in' : 'out', type: String(m.type || 'text'), text: String(text || '').slice(0, 4000),
    media: md ? String(md.url || '') : '', ext: String(m.id || ''), status: String(m.status || ''),
    by: m.direction === 'incoming' ? '' : String((m.sent_by && m.sent_by.name) || ''), at: m.created_at || m.sent_at || null };
}
// استيراد المحادثات القديمة (المدير الأساسي) — صفحة صفحة: كل طلب = 8 محادثات، والتطبيق بيكمّل بالـcursor
async function waHistory(env, c, b) {
  if (c.role !== 'main') return json(403, { ok: false, error: 'forbidden' });
  if (!c.key) return json(409, { ok: false, error: 'no_key' });
  const H = { Authorization: `Bearer ${c.key}`, Accept: 'application/json' };
  const rpc = (fn, args) => fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: svcH(env), body: JSON.stringify(args) });
  const cursor = String(b.cursor || '').slice(0, 500);
  if (!cursor) await rpc('wa_history_mark', { p_inbox: c.inbox_id, p_done: false });
  const lr = await fetch('https://api.whatchimp.com/v1/conversations?limit=8' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), { headers: H });
  const lt = await lr.text(); let lj = {}; try { lj = JSON.parse(lt) || {}; } catch {}
  if (!lr.ok) { await waDebug(env, c.inbox_id, 'history', lr.status + ' ' + lt.slice(0, 2000)); return json(502, { ok: false, error: 'wc_error', detail: lt.slice(0, 200) }); }
  let added = 0;
  await Promise.all((lj.data || []).map(async (cv) => {
    const ct = cv.contact || {}, phone = String(ct.phone || '').replace(/\D/g, '');
    if (!cv.id || phone.length < 6) return;
    const items = [];
    let cur = '';
    for (let page = 0; page < 3; page++) {   // لحد 300 رسالة لكل محادثة
      const mr = await fetch(`https://api.whatchimp.com/v1/conversations/${encodeURIComponent(cv.id)}/messages?limit=100` + (cur ? '&cursor=' + encodeURIComponent(cur) : ''), { headers: H });
      if (!mr.ok) break;
      const mj = await mr.json().catch(() => ({}));
      for (const m of mj.data || []) if (!m.deleted_at && !['reaction', 'system', 'ephemeral', 'revoked'].includes(m.type)) items.push(waApiMsg(m));
      if (!mj.has_more || !mj.next_cursor) break;
      cur = mj.next_cursor;
    }
    if (!items.length) return;
    const r = await rpc('wa_ingest_many', { p_inbox: c.inbox_id, p_phone: phone, p_name: String(ct.name || '').slice(0, 80), p_items: items,
      p_unread: Number.isFinite(cv.unread_count) ? cv.unread_count : null });
    if (r.ok) added += Number(await r.json()) || 0;
  }));
  const more = !!(lj.has_more && lj.next_cursor);
  let total = null;
  if (!more) { const fr = await rpc('wa_history_mark', { p_inbox: c.inbox_id, p_done: true }); const fj = await fr.json().catch(() => ({})); total = fj.count; }
  return json(200, { ok: true, added, chats: (lj.data || []).length, cursor: more ? lj.next_cursor : '', done: !more, total });
}
// عرض وسائط واردة: إذا رابط WhatChimp بدو توثيق منمرّقو عبر الـworker بالمفتاح
async function waMedia(request, env, url) {
  const c = await waCtx(env, url.searchParams.get('token'));
  if (!c) return json(401, { ok: false, error: 'auth' });
  if (c.no_license) return json(402, { ok: false, error: 'no_license' });
  let u; try { u = new URL(String(url.searchParams.get('u') || '')); } catch { return json(400, { ok: false }); }
  if (u.protocol !== 'https:' || !/(^|\.)whatchimp\.com$/i.test(u.hostname)) return json(400, { ok: false, error: 'host' });
  const r = await fetch(u.toString(), { headers: { Authorization: `Bearer ${c.key}` } });
  const h = new Headers(); h.set('Content-Type', r.headers.get('content-type') || 'application/octet-stream'); h.set('Cache-Control', 'private, max-age=86400');
  return new Response(r.body, { status: r.status, headers: h });
}

// ---------- motorapp: نسخ احتياطي على Google Drive ----------
//  OAuth (drive.file) → refresh token محفوظ بالسيرفر بس. النسخة JSON بتنبنى نصّياً (بلا parse) لتوفير الـCPU.
const GD_SCOPE = 'https://www.googleapis.com/auth/drive.file openid email';
function gdRedirect(env) { return (env.WEBSITE_URL || 'https://libanapps.com') + '/api/motor-gdrive/callback'; }
function svcH(env) { return { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' }; }
async function gdSign(env, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SUPABASE_SERVICE_KEY || 'x'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
  return btoa(String.fromCharCode(...sig)).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' }[c]));
}
async function motorRpcAnon(env, request, fn, args) {
  const anon = env.SUPABASE_ANON_KEY || 'sb_publishable_ypfm_aulpcqBpeFpyD_7iw_mA4DNlR5';
  const h = { apikey: anon, 'Content-Type': 'application/json' };
  const auth = request.headers.get('Authorization') || '';
  if (!args.p_token && /^Bearer\s+\S+/.test(auth)) h.Authorization = auth;
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: h, body: JSON.stringify(args) });
  const t = await r.text();
  if (!r.ok) { const m = t.match(/MOTOR:[a-z_]+/); const e = new Error(m ? m[0] : 'forbidden'); e.status = 403; throw e; }
  return JSON.parse(t);
}
async function motorGd(request, env) {
  let body; try { body = await request.json(); } catch { return json(400, { ok: false, error: 'bad_json' }); }
  const slug = String(body.slug || '').trim().toLowerCase(), token = String(body.token || '');
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(slug)) return json(400, { ok: false, error: 'missing_fields' });
  try {
    if (body.op === 'auth_url') {
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return json(409, { ok: false, error: 'gd_not_configured' });
      const sid = await motorRpcAnon(env, request, 'motor_gd_check', { p_slug: slug, p_token: token || null });
      const st = btoa(JSON.stringify({ s: sid, g: slug, e: Date.now() + 15 * 60000 })).replace(/=+$/, '');
      const state = st + '.' + await gdSign(env, st);
      const u = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: gdRedirect(env),
        response_type: 'code', scope: GD_SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state });
      return json(200, { ok: true, url: u });
    }
    if (body.op === 'backup') {
      const sid = await motorRpcAnon(env, request, 'motor_gd_check_admin', { p_slug: slug, p_token: token || null });
      const r = await gdBackup(env, sid);
      return json(r.ok ? 200 : 502, r);
    }
    return json(400, { ok: false, error: 'bad_op' });
  } catch (e) { return json(e.status || 500, { ok: false, error: e.message || 'error' }); }
}
async function motorGdCallback(url, env) {
  const back = (slug, q) => Response.redirect((env.WEBSITE_URL || 'https://libanapps.com') + '/portal-motor/' + encodeURIComponent(slug || '') + '?gd=' + q, 302);
  const state = url.searchParams.get('state') || '', code = url.searchParams.get('code') || '';
  const [st, sig] = state.split('.');
  let d = {}; try { d = JSON.parse(atob(st || '')); } catch {}
  if (d && d.k === 'acc') return await accGdCallback(env, d, st, sig, code);   // برامج المحاسبة (تجارة / صناعيين)
  if (!st || !sig || sig !== await gdSign(env, st) || !(d.e > Date.now()) || !/^[0-9a-f-]{36}$/.test(String(d.s))) return back(d.g, 'bad_state');
  if (!code) return back(d.g, 'denied');
  const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: gdRedirect(env), grant_type: 'authorization_code' }) });
  const tj = await tr.json().catch(() => ({}));
  if (!tj.refresh_token) return back(d.g, 'no_refresh');
  // Google بيسمح يشيل علامة «الوصول لملفات Drive» بشاشة الموافقة — بلاها ما فينا نرفع شي
  if (tj.scope && String(tj.scope).indexOf('auth/drive.file') < 0) return back(d.g, 'no_scope');
  let email = ''; try { email = JSON.parse(atob(String(tj.id_token || '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).email || ''; } catch {}
  await fetch(`${env.SUPABASE_URL}/rest/v1/motor_sites?id=eq.${d.s}`, { method: 'PATCH', headers: svcH(env),
    body: JSON.stringify({ gd_refresh: tj.refresh_token, gd_email: email, gd_folder: '', gd_last_err: '' }) });
  return back(d.g, 'ok');
}
// ---------- برامج المحاسبة (تجارة / صناعيين): Google Drive + WhatChimp ----------
//  المصادقة بمفتاح سرّي للزبون (محفوظ بإعدادات البرنامج) — بيشتغل للسحابة وللنسخة المحلية.
//  مفاتيح Google و WhatChimp بتضل عالسيرفر (acc_integrations) وما بتوصل للمتصفح.
async function accSha(s) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s))))).map((b) => b.toString(16).padStart(2, '0')).join(''); }
function accRet(u) { try { const x = new URL(String(u || '')); if (x.protocol === 'https:' && (x.hostname === 'libanapps.com' || x.hostname.endsWith('.libanapps.com'))) return x.toString(); if (x.protocol === 'http:' && (x.hostname === '127.0.0.1' || x.hostname === 'localhost')) return x.toString(); } catch {} return 'https://libanapps.com/'; }
async function accRow(env, cid, product) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/acc_integrations?client_id=eq.${cid}&product=eq.${product}&select=*`, { headers: svcH(env) });
  return ((await r.json().catch(() => [])) || [])[0] || null;
}
async function accPatch(env, cid, product, o) {
  return fetch(`${env.SUPABASE_URL}/rest/v1/acc_integrations?client_id=eq.${cid}&product=eq.${product}`, { method: 'PATCH', headers: svcH(env), body: JSON.stringify(Object.assign({ updated_at: new Date().toISOString() }, o)) });
}
// بيتحقق من الزبون والمفتاح — وأول مرة بيسجّل المفتاح
async function accAuth(env, cid, product, key, request) {
  if (!/^[0-9a-f-]{36}$/.test(String(cid)) || !['trade', 'alum'].includes(product) || String(key || '').length < 24) { const e = new Error('bad_fields'); e.status = 400; throw e; }
  const kh = await accSha(key);
  let row = await accRow(env, cid, product);
  if (!row) {
    const ok = await fetch(`${env.SUPABASE_URL}/rest/v1/app_settings?client_id=eq.${cid}&product_code=eq.${product}&select=client_id&limit=1`, { headers: svcH(env) }).then((r) => r.json()).catch(() => []);
    if (!ok || !ok[0]) { const e = new Error('no_client'); e.status = 404; throw e; }
    // أول تسجيل للمفتاح: لازم يكون من جوّا برنامج المؤسسة نفسها (جلسة Supabase تبعها)،
    // وإلا أي حدا بيعرف client_id كان يسبق الزبون ويحجز الربط.
    // النسخة المحلية 2.0.2+ بتمرّق الطلب عبر السيرفر المحلي اللي بيضيف جلسة صاحب المحل.
    const tokCid = request ? await appClientOf(request, env) : null;
    if (tokCid !== cid) { const e = new Error('need_login'); e.status = 403; throw e; }
    await fetch(`${env.SUPABASE_URL}/rest/v1/acc_integrations`, { method: 'POST', headers: Object.assign({ Prefer: 'resolution=ignore-duplicates' }, svcH(env)), body: JSON.stringify({ client_id: cid, product, key_hash: kh }) });
    row = await accRow(env, cid, product);
  }
  if (!row || row.key_hash !== kh) { const e = new Error('key_mismatch'); e.status = 403; throw e; }
  return row;
}
async function accGdFolder(env, row, GH, name) {
  let folder = row.gd_folder;
  if (folder) { const fr = await fetch(`https://www.googleapis.com/drive/v3/files/${folder}?fields=id,trashed`, { headers: GH }); const fj = await fr.json().catch(() => ({})); if (!fr.ok || fj.trashed) folder = ''; }
  if (!folder) {
    const cr = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, GH),
      body: JSON.stringify({ name: 'LibanApps - ' + (name || 'محاسبة') + ' (نسخ احتياطي)', mimeType: 'application/vnd.google-apps.folder' }) });
    const cj = await cr.json().catch(() => ({}));
    if (!cj.id) { const ge = (cj.error || {}); const why = ((ge.errors || [])[0] || {}).reason || ge.status || '';
      throw new Error('gd_folder:' + cr.status + ':' + why + (ge.message ? ':' + String(ge.message).slice(0, 140) : '')); }
    folder = cj.id; await accPatch(env, row.client_id, row.product, { gd_folder: folder });
  }
  return folder;
}
async function accInt(request, env, url) {
  try {
    // تأكيد الربط من صفحة libanapps.com/acc-pair: صاحب المؤسسة (أو مشرف المنصة) مسجّل دخول هونيك
    // بيثبّت مفتاح الربط تبع أي نسخة (أونلاين أو محلية قديمة) — بيصلح كمان «المفتاح مش مطابق»
    if (url.pathname === '/api/acc-int/pair') {
      let b; try { b = await request.json(); } catch { return json(400, { ok: false, error: 'bad_json' }); }
      const cid = String(b.cid || ''), product = String(b.product || ''), kh = String(b.kh || '').toLowerCase();
      if (!/^[0-9a-f-]{36}$/.test(cid) || !['trade', 'alum'].includes(product) || !/^[0-9a-f]{64}$/.test(kh)) return json(400, { ok: false, error: 'bad_fields' });
      const tokCid = await appClientOf(request, env);
      const isAdm = tokCid === cid ? true : (await adminRows(env, request)).length > 0;
      if (!isAdm) return json(403, { ok: false, error: tokCid ? 'other_client' : 'need_login' });
      const ok = await fetch(`${env.SUPABASE_URL}/rest/v1/app_settings?client_id=eq.${cid}&product_code=eq.${product}&select=client_id&limit=1`, { headers: svcH(env) }).then((r) => r.json()).catch(() => []);
      if (!ok || !ok[0]) return json(404, { ok: false, error: 'no_client' });
      const nm = await fetch(`${env.SUPABASE_URL}/rest/v1/clients?id=eq.${cid}&select=name`, { headers: svcH(env) }).then((r) => r.json()).catch(() => []);
      const row = await accRow(env, cid, product);
      if (b.check) return json(200, { ok: true, name: (nm && nm[0] && nm[0].name) || '', paired: !!(row && row.key_hash === kh), other: !!(row && row.key_hash !== kh) });
      if (!row) await fetch(`${env.SUPABASE_URL}/rest/v1/acc_integrations`, { method: 'POST', headers: Object.assign({ Prefer: 'resolution=ignore-duplicates' }, svcH(env)), body: JSON.stringify({ client_id: cid, product, key_hash: kh }) });
      else if (row.key_hash !== kh) await accPatch(env, cid, product, { key_hash: kh });
      return json(200, { ok: true, name: (nm && nm[0] && nm[0].name) || '' });
    }
    // رفع نسخة احتياطية: الجسم هو ملف الـJSON نفسو
    if (url.pathname === '/api/acc-int/upload') {
      const cid = url.searchParams.get('cid'), product = url.searchParams.get('product'), key = url.searchParams.get('key') || '';
      const row = await accAuth(env, cid, product, key, request);
      if (!row.gd_refresh) return json(409, { ok: false, error: 'gd_off' });
      const body = await request.text();
      if (body.length < 20) return json(400, { ok: false, error: 'empty' });
      try {
        const at = await gdAccess(env, row.gd_refresh); const GH = { Authorization: `Bearer ${at}` };
        const folder = await accGdFolder(env, row, GH, url.searchParams.get('name') || '');
        const p2 = (x) => String(x).padStart(2, '0'); const bz = new Date(Date.now() + 2 * 3600000);
        let why = (url.searchParams.get('why') || '').replace(/[^a-z]/g, '').slice(0, 10);
        if (why === 'hourly') {   // أول نسخة ساعية بكل يوم بتنحفظ «daily» (بتضل 30 يوم) — الباقي بينمحى بعد 48 ساعة
          const since = new Date(Date.now() - 22 * 3600000).toISOString();
          const dq = await fetch('https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q: `'${folder}' in parents and trashed=false and createdTime > '${since}' and not name contains '-hourly'`, fields: 'files(id)', pageSize: '1' }), { headers: GH }).then((r) => r.json()).catch(() => null);
          if (dq && Array.isArray(dq.files) && !dq.files.length) why = 'daily';
        }
        const fname = `${product}-backup-${bz.getUTCFullYear()}${p2(bz.getUTCMonth() + 1)}${p2(bz.getUTCDate())}-${p2(bz.getUTCHours())}${p2(bz.getUTCMinutes())}${why ? '-' + why : ''}.json`;
        const bnd = 'lbk' + crypto.randomUUID().replace(/-/g, '');
        const mp = `--${bnd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` + JSON.stringify({ name: fname, parents: [folder], mimeType: 'application/json' }) +
          `\r\n--${bnd}\r\nContent-Type: application/json\r\n\r\n` + body + `\r\n--${bnd}--`;
        const ur = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size', { method: 'POST', headers: Object.assign({ 'Content-Type': `multipart/related; boundary=${bnd}` }, GH), body: mp });
        const uj = await ur.json().catch(() => ({})); if (!uj.id) throw new Error('gd_upload:' + ur.status);
        // التنظيف: النسخ الساعية بتضل 48 ساعة، وباقي النسخ (اليومية/الخروج/اليدوية) 30 يوم
        const cutoff = new Date(Date.now() - 30 * 86400000).toISOString(), hcut = new Date(Date.now() - 48 * 3600000).toISOString();
        const lr = await fetch('https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q: `'${folder}' in parents and trashed=false and (createdTime < '${cutoff}' or (name contains '-hourly' and createdTime < '${hcut}'))`, fields: 'files(id)', pageSize: '20' }), { headers: GH });
        const lj = await lr.json().catch(() => ({ files: [] })); let removed = 0;
        for (const f of (lj.files || []).slice(0, 10)) { const dr = await fetch(`https://www.googleapis.com/drive/v3/files/${f.id}`, { method: 'DELETE', headers: GH }); if (dr.ok) removed++; }
        await accPatch(env, cid, product, { gd_last_at: new Date().toISOString(), gd_last_err: '' });
        return json(200, { ok: true, name: fname, size: Number(uj.size || body.length), removed });
      } catch (e) { const msg = String(e && e.message || e).slice(0, 200); await accPatch(env, cid, product, { gd_last_err: msg }); return json(502, { ok: false, error: msg }); }
    }
    let b; try { b = await request.json(); } catch { return json(400, { ok: false, error: 'bad_json' }); }
    const cid = String(b.cid || ''), product = String(b.product || ''), op = String(b.op || '');
    const row = await accAuth(env, cid, product, b.key, request);
    if (op === 'status') return json(200, { ok: true, gd: { on: !!row.gd_refresh, email: row.gd_email || '', last_at: row.gd_last_at, last_err: row.gd_last_err || '' }, wc: { on: !!row.wc_api_key, label: row.wc_label || '' }, gd_conf: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) });
    if (op === 'gd_auth_url') {
      if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return json(409, { ok: false, error: 'gd_not_configured' });
      const st = btoa(unescape(encodeURIComponent(JSON.stringify({ k: 'acc', c: cid, p: product, h: row.key_hash.slice(0, 16), r: accRet(b.ret), e: Date.now() + 15 * 60000 })))).replace(/=+$/, '');
      const state = st + '.' + await gdSign(env, st);
      return json(200, { ok: true, url: 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: gdRedirect(env),
        response_type: 'code', scope: GD_SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state }) });
    }
    if (op === 'gd_unlink') { await accPatch(env, cid, product, { gd_refresh: null, gd_email: null, gd_folder: null, gd_last_err: '' }); return json(200, { ok: true }); }
    if (op === 'gd_list' || op === 'gd_get') {
      if (!row.gd_refresh) return json(409, { ok: false, error: 'gd_off' });
      const at = await gdAccess(env, row.gd_refresh); const GH = { Authorization: `Bearer ${at}` };
      if (op === 'gd_get') {
        const id = String(b.id || '').replace(/[^\w-]/g, ''); if (!id) return json(400, { ok: false, error: 'bad_fields' });
        const meta = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=parents`, { headers: GH }).then((r) => r.json()).catch(() => ({}));
        if (!row.gd_folder || !(meta.parents || []).includes(row.gd_folder)) return json(403, { ok: false, error: 'not_ours' });
        const fr = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers: GH });
        return new Response(fr.body, { status: fr.status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      if (!row.gd_folder) return json(200, { ok: true, files: [] });
      const lr = await fetch('https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q: `'${row.gd_folder}' in parents and trashed=false`, fields: 'files(id,name,size,createdTime)', orderBy: 'createdTime desc', pageSize: '60' }), { headers: GH });
      const lj = await lr.json().catch(() => ({})); return json(200, { ok: true, files: lj.files || [] });
    }
    // ---- WhatChimp ----
    if (op === 'wc_set') {
      const k = String(b.wc_key || '').trim(); const label = String(b.wc_label || '').trim().slice(0, 60) || 'زبائن';
      if (k.length < 10) return json(400, { ok: false, error: 'bad_key' });
      const t = await fetch('https://api.whatchimp.com/v1/contacts?limit=1', { headers: { Authorization: `Bearer ${k}` } });
      if (t.status === 401) return json(400, { ok: false, error: 'wc_bad_key' });
      await accPatch(env, cid, product, { wc_api_key: k, wc_label: label });
      return json(200, { ok: true, check: t.status });
    }
    if (op === 'wc_label') { await accPatch(env, cid, product, { wc_label: String(b.wc_label || '').trim().slice(0, 60) || 'زبائن' }); return json(200, { ok: true }); }
    if (op === 'wc_clear') { await accPatch(env, cid, product, { wc_api_key: null }); return json(200, { ok: true }); }
    if (!row.wc_api_key) return json(409, { ok: false, error: 'wc_no_key' });
    const H = { Authorization: `Bearer ${row.wc_api_key}`, 'Content-Type': 'application/json' };
    const LABEL = row.wc_label || 'زبائن';
    const out = async (r) => { const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {}
      if (r.ok) return json(200, Object.assign({ ok: true }, j));
      const code = typeof j.error === 'string' ? j.error : (j.error && (j.error.code || j.error.type));
      return json(r.status, { ok: false, error: code || ('http_' + r.status), message: j.message || (j.error && j.error.message) || t.slice(0, 200) }); };
    const normPh = (m) => { let n = String(m || '').replace(/\D/g, ''); if (!n) return ''; if (n.startsWith('00')) n = n.slice(2); else if (!(n.startsWith('961') && n.length > 9)) n = '961' + n.replace(/^0+/, ''); return n.length >= 8 ? '+' + n : ''; };
    if (op === 'wc_upsert') {
      const ph = normPh(b.phone); if (!ph) return json(200, { ok: true, skipped: true });
      return out(await fetch('https://api.whatchimp.com/v1/contacts', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': crypto.randomUUID() }, H),
        body: JSON.stringify({ phone: ph, first_name: String(b.name || '').trim().slice(0, 100) || null, labels_add: [LABEL] }) }));
    }
    if (op === 'wc_sync') {
      const seen = new Set(), rows = [];
      for (const c of (Array.isArray(b.contacts) ? b.contacts : []).slice(0, 20000)) { const ph = normPh(c.phone); if (!ph || seen.has(ph)) continue; seen.add(ph); rows.push([ph, String(c.name || '').replace(/[\r\n",]/g, ' ').trim()]); }
      if (!rows.length) return json(200, { ok: true, count: 0 });
      const csv = 'phone,first_name\n' + rows.map((x) => `${x[0]},"${x[1]}"`).join('\n');
      const r = await fetch('https://api.whatchimp.com/v1/contacts/import', { method: 'POST', headers: Object.assign({ 'Idempotency-Key': crypto.randomUUID() }, H),
        body: JSON.stringify({ csv, label: LABEL, columns: { phone: 'phone', first_name: 'first_name' }, on_conflict: 'update', default_country: 'LB' }) });
      const res = await out(r); if (!r.ok) return res; const j = await res.json(); return json(200, Object.assign(j, { count: rows.length }));
    }
    if (op === 'wc_import_status') { const id = String(b.id || '').replace(/[^\w-]/g, ''); return out(await fetch(`https://api.whatchimp.com/v1/contacts/import/${id}`, { headers: H })); }
    return json(400, { ok: false, error: 'bad_op' });
  } catch (e) { return json(e.status || 500, { ok: false, error: e.message || 'error' }); }
}
async function accGdCallback(env, d, st, sig, code) {
  const ret = accRet(d.r);
  const back = (q) => { const u = new URL(ret); u.hash = '#/settings?gd=' + q; return Response.redirect(u.toString(), 302); };
  if (!st || !sig || sig !== await gdSign(env, st) || !(d.e > Date.now())) return back('bad_state');
  if (!code) return back('denied');
  const row = await accRow(env, d.c, d.p);
  if (!row || row.key_hash.slice(0, 16) !== d.h) return back('bad_state');
  const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: gdRedirect(env), grant_type: 'authorization_code' }) });
  const tj = await tr.json().catch(() => ({}));
  if (!tj.refresh_token) return back('no_refresh');
  // Google بيسمح يشيل علامة «الوصول لملفات Drive» بشاشة الموافقة — بلاها ما فينا نعمل مجلد ولا نرفع
  if (tj.scope && String(tj.scope).indexOf('auth/drive.file') < 0) return back('no_scope');
  let email = ''; try { email = JSON.parse(atob(String(tj.id_token || '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).email || ''; } catch {}
  await accPatch(env, d.c, d.p, { gd_refresh: tj.refresh_token, gd_email: email, gd_folder: null, gd_last_err: '' });
  return back('ok');
}
async function gdAccess(env, refresh) {
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: refresh, grant_type: 'refresh_token' }) });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error('gd_token:' + (j.error || r.status));
  return j.access_token;
}
async function gdBackup(env, sid) {
  const SH = svcH(env);
  const setSite = (o) => fetch(`${env.SUPABASE_URL}/rest/v1/motor_sites?id=eq.${sid}`, { method: 'PATCH', headers: SH, body: JSON.stringify(o) });
  try {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new Error('gd_not_configured');
    const sr = await fetch(`${env.SUPABASE_URL}/rest/v1/motor_sites?id=eq.${sid}&select=slug,name,gd_refresh,gd_folder`, { headers: SH });
    const site = ((await sr.json().catch(() => [])) || [])[0];
    if (!site || !site.gd_refresh) throw new Error('gd_off');
    const at = await gdAccess(env, site.gd_refresh);
    const GH = { Authorization: `Bearer ${at}` };
    // 1) بناء الملف نصّياً
    const rpc = (fn, a) => fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: SH, body: JSON.stringify(a) }).then(async (r) => { const t = await r.text(); if (!r.ok) throw new Error('db:' + t.slice(0, 120)); return t; });
    const info = JSON.parse(await rpc('motor_bk_site_svc', { p_site: sid }));
    const parts = [];
    for (const tb of info.tables) {
      const chunks = []; let off = 0;
      for (;;) {
        const t = (await rpc('motor_bk_rows_svc', { p_site: sid, p_table: tb, p_offset: off, p_limit: 5000 })).trim();
        const inner = t.length > 2 ? t.slice(1, -1) : '';
        if (inner) chunks.push(inner);
        // عدد الأسطر: منعدّ بداية الكائنات بالمستوى الأول بشكل تقريبي عبر الطول — منوقف لما الصفحة أصغر من 5000 سطر
        let cnt = 0; try { cnt = (JSON.parse(t) || []).length; } catch { cnt = inner ? 5000 : 0; }
        if (cnt < 5000) break; off += 5000;
      }
      parts.push(JSON.stringify(tb) + ':[' + chunks.join(',') + ']');
    }
    const now = new Date();
    const fileBody = '{"app":"motorapp","v":1,"slug":' + JSON.stringify(site.slug) + ',"created_at":' + JSON.stringify(now.toISOString()) +
      ',"site":' + JSON.stringify(info.site) + ',"tables":{' + parts.join(',') + '}}';
    // 2) المجلد
    let folder = site.gd_folder;
    if (folder) { const fr = await fetch(`https://www.googleapis.com/drive/v3/files/${folder}?fields=id,trashed`, { headers: GH }); const fj = await fr.json().catch(() => ({}));
      if (!fr.ok || fj.trashed) folder = ''; }
    if (!folder) {
      const cr = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, GH),
        body: JSON.stringify({ name: 'LibanApps - ' + (site.name || site.slug) + ' (نسخ احتياطي)', mimeType: 'application/vnd.google-apps.folder' }) });
      const cj = await cr.json().catch(() => ({}));
      if (!cj.id) { const ge = (cj.error || {}); const why = ((ge.errors || [])[0] || {}).reason || ge.status || '';
        throw new Error('gd_folder:' + cr.status + ':' + why + (ge.message ? ':' + String(ge.message).slice(0, 160) : '')); }
      folder = cj.id; await setSite({ gd_folder: folder });
    }
    // 3) الرفع
    const p2 = (x) => String(x).padStart(2, '0');
    const bz = new Date(now.getTime() + 2 * 3600000);   // توقيت بيروت تقريباً لاسم الملف
    const name = `backup-${site.slug}-${bz.getUTCFullYear()}${p2(bz.getUTCMonth() + 1)}${p2(bz.getUTCDate())}-${p2(bz.getUTCHours())}${p2(bz.getUTCMinutes())}.json`;
    const bnd = 'lbk' + crypto.randomUUID().replace(/-/g, '');
    const mp = `--${bnd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` + JSON.stringify({ name, parents: [folder], mimeType: 'application/json' }) +
      `\r\n--${bnd}\r\nContent-Type: application/json\r\n\r\n` + fileBody + `\r\n--${bnd}--`;
    const ur = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size', { method: 'POST',
      headers: Object.assign({ 'Content-Type': `multipart/related; boundary=${bnd}` }, GH), body: mp });
    const uj = await ur.json().catch(() => ({}));
    if (!uj.id) throw new Error('gd_upload:' + ur.status);
    // 4) التنظيف: آخر 48 ساعة كل النسخ (كل ساعة)، وبعدها نسخة وحدة بكل يوم (الأخيرة) لحد 30 يوم، والأقدم بينمحى
    let removed = 0;
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
    const lr = await fetch('https://www.googleapis.com/drive/v3/files?' + new URLSearchParams({ q: `'${folder}' in parents and trashed=false and createdTime < '${new Date(Date.now() - 48 * 3600000).toISOString()}'`, fields: 'files(id,createdTime)', orderBy: 'createdTime desc', pageSize: '1000' }), { headers: GH });
    const lj = await lr.json().catch(() => ({ files: [] }));
    const seenDay = {}, del = [];
    for (const f of lj.files || []) {
      if (f.createdTime < cutoff) { del.push(f.id); continue; }
      const day = new Date(new Date(f.createdTime).getTime() + 2 * 3600000).toISOString().slice(0, 10);
      if (seenDay[day]) del.push(f.id); else seenDay[day] = 1;
    }
    for (const id of del.slice(0, 25)) { const dr = await fetch(`https://www.googleapis.com/drive/v3/files/${id}`, { method: 'DELETE', headers: GH }); if (dr.ok) removed++; }
    await setSite({ gd_last_at: new Date().toISOString(), gd_last_err: '' });
    return { ok: true, name, size: Number(uj.size || fileBody.length), removed };
  } catch (e) {
    const msg = String(e && e.message || e).slice(0, 200);
    try { await setSite({ gd_last_err: msg }); } catch {}
    return { ok: false, error: msg };
  }
}
// كل ساعة (بالخفاء): نسخة لكل موقع مربوط بـGoogle Drive — لحد 3 مواقع بكل تشغيل، الأقدم نسخةً أولاً
async function motorGdCron(env) {
  if (!env.GOOGLE_CLIENT_ID || !env.SUPABASE_SERVICE_KEY) return;
  const since = new Date(Date.now() - 50 * 60000).toISOString();
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/motor_sites?gd_refresh=neq.&or=(gd_last_at.is.null,gd_last_at.lt.${since})&select=id&order=gd_last_at.asc.nullsfirst&limit=3`, { headers: svcH(env) });
  const rows = await r.json().catch(() => []);
  for (const x of rows || []) await gdBackup(env, x.id);
}

async function createOwner(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return json(401, { error: 'not signed in' });

  // 1) من هو صاحب الطلب؟
  const me = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` }
  });
  if (!me.ok) return json(401, { error: 'invalid session' });
  const meData = await me.json();

  // 2) هل هو مشرف منصة؟
  const admins = await adminRows(env, request);
  if (!admins.length) return json(403, { error: 'not allowed' });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const restaurantId = body.restaurant_id;

  if (!email || !password || !restaurantId) return json(400, { error: 'missing fields' });
  if (password.length < 6) return json(400, { error: 'كلمة المرور قصيرة (6 أحرف على الأقل)' });

  const rest = await sbGet(env, `restaurants?id=eq.${restaurantId}&select=id,name_ar,slug&limit=1`);
  if (!rest.length) return json(404, { error: 'restaurant not found' });

  // 3) إنشاء المستخدم — مؤكّد مباشرة حتى يدخل بدون رسالة تفعيل
  let userId = null;
  const created = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email, password, email_confirm: true })
  });

  if (created.ok) {
    userId = (await created.json()).id;
  } else {
    const txt = await created.text();
    // موجود مسبقاً؟ نجيبه ونربطه بدل ما نفشل
    if (/already|exists|registered/i.test(txt)) {
      const found = await fetch(
        `${env.SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(email)}`,
        { headers: {
            apikey: env.SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` } });
      if (found.ok) {
        const list = await found.json();
        const u = (list.users || []).find(x => (x.email || '').toLowerCase() === email);
        if (u) userId = u.id;
      }
      if (!userId) return json(400, { error: 'البريد الإلكتروني مستخدم ولم نتمكن من جلبه' });
    } else {
      console.error('create user failed', txt);
      return json(400, { error: 'تعذّر إنشاء الحساب: ' + txt.slice(0, 140) });
    }
  }

  // 4) ربط الزبون بحساب الدخول (ليشوف اشتراكه بصفحة حسابه)
  try {
    const rr = await sbGet(env, `restaurants?id=eq.${restaurantId}&select=client_id&limit=1`);
    const cid = rr[0] && rr[0].client_id;
    if (cid) await sbPatch(env, `clients?id=eq.${cid}&user_id=is.null`, { user_id: userId });
  } catch (e) { console.error('client link skipped', e && e.message); }

  // 5) الربط بالمطعم
  const link = await fetch(`${env.SUPABASE_URL}/rest/v1/restaurant_users`, {
    method: 'POST',
    headers: {
      ...sbHeaders(env),
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify({ user_id: userId, restaurant_id: restaurantId, role: 'owner' })
  });
  if (!link.ok) {
    const t = await link.text();
    return json(400, { error: 'تعذّر الربط بالمطعم: ' + t.slice(0, 140) });
  }

  return json(200, {
    ok: true, email, user_id: userId,
    restaurant: rest[0].name_ar, slug: rest[0].slug,
    existed: !created.ok
  });
}

// ---------- حذف زبون بالكامل — بياناته + حساب دخوله (auth) ----------
async function adminDeleteClient(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return json(401, { error: 'not signed in' });

  const me = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` }
  });
  if (!me.ok) return json(401, { error: 'invalid session' });
  const meData = await me.json();

  const admins = await adminRows(env, request);
  if (!admins.length) return json(403, { error: 'not allowed' });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const clientId = body.client_id;
  if (!clientId) return json(400, { error: 'missing client_id' });

  const rows = await sbGet(env, `clients?id=eq.${clientId}&select=id,name,user_id&limit=1`);
  if (!rows.length) return json(404, { error: 'client not found' });
  const client = rows[0];

  // 1) امسح سجل الزبون — وهاد بيسحب معه (CASCADE) كل الاشتراكات والمطاعم وبيانات البرامج
  const del = await fetch(`${env.SUPABASE_URL}/rest/v1/clients?id=eq.${clientId}`, {
    method: 'DELETE',
    headers: { ...sbHeaders(env), Prefer: 'return=representation' }
  });
  if (!del.ok) {
    const t = await del.text();
    return json(500, { error: 'تعذّر حذف سجل الزبون: ' + t.slice(0, 150) });
  }
  const deleted = await del.json();
  if (!deleted.length) return json(500, { error: 'لم يُحذف أي صف' });

  // 2) امسح حساب الدخول (auth) — بدون هذا، الزبون المحذوف بيضل يقدر يسجّل دخول
  let authDeleted = false, authError = null;
  if (client.user_id) {
    const delAuth = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${client.user_id}`, {
      method: 'DELETE',
      headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}` }
    });
    if (delAuth.ok) authDeleted = true;
    else authError = (await delAuth.text()).slice(0, 150);
  }

  return json(200, { ok: true, name: client.name, auth_deleted: authDeleted, auth_error: authError });
}

// ---------- إصدار ترخيص يدوي من لوحة المشرف — مع توليد رمز موقّع للألمنيوم/التجارة ----------
async function adminNewLicense(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return json(401, { error: 'not signed in' });

  const me = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` }
  });
  if (!me.ok) return json(401, { error: 'invalid session' });
  const meData = await me.json();

  const admins = await adminRows(env, request);
  if (!admins.length) return json(403, { error: 'not allowed' });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const clientId = body.client_id, productCode = body.product_code;
  const days = Number(body.days), price = Number(body.price) || 0;
  const notes = String(body.notes || '');
  if (!clientId || !productCode || !days) return json(400, { error: 'missing fields' });

  const plan = days <= 7 ? 'trial' : (days <= 31 ? 'monthly' : 'yearly');

  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/new_subscription`, {
    method: 'POST',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      p_client: clientId, p_product: productCode, p_plan: plan,
      p_days: days, p_price: price, p_slug: '', p_notes: notes
    })
  });
  if (!r.ok) {
    const t = await r.text();
    return json(500, { error: 'تعذّر إنشاء الاشتراك: ' + t.slice(0, 150) });
  }
  const sub = await r.json();

  let finalKey = sub.key;
  let finalSlug = '';

  if (productCode === 'alum' || productCode === 'trade') {
    const bizName = String(body.biz_name || '').trim();
    const vSlug = String(body.slug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
    const expMs = new Date(sub.expires_at).getTime();

    const serial = await generateActivationSerial(env, productCode, bizName || vSlug, expMs);
    if (serial) {
      await sbPatch(env, `subscriptions?id=eq.${sub.id}`, { key: serial });
      finalKey = serial;
    }

    if (vSlug) {
      const av = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/slug_available`, {
        method: 'POST',
        headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_slug: vSlug })
      });
      const isFree = av.ok ? await av.json() : false;
      if (isFree) {
        await fetch(`${env.SUPABASE_URL}/rest/v1/app_settings`, {
          method: 'POST',
          headers: { ...sbHeaders(env), 'Content-Type': 'application/json',
                     Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({ client_id: clientId, product_code: productCode,
                                  slug: vSlug, biz_name: bizName || vSlug })
        });
        finalSlug = vSlug;
      }
      // إذا الرابط محجوز، منتابع بدون ما نوقف — الترخيص انعمل، بس بلا رابط مخصص
    }
  }

  return json(200, { ok: true, key: finalKey, expires_at: sub.expires_at, slug: finalSlug });
}

// ---------- تمديد ترخيص — بتولّد رمز موقّع جديد بالتاريخ الجديد للألمنيوم/التجارة ----------
async function adminExtendLicense(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return json(401, { error: 'not signed in' });

  const me = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${token}` }
  });
  if (!me.ok) return json(401, { error: 'invalid session' });
  const meData = await me.json();

  const admins = await adminRows(env, request);
  if (!admins.length) return json(403, { error: 'not allowed' });

  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const subId = body.id, days = Number(body.days);
  if (!subId || !days) return json(400, { error: 'missing fields' });

  // extend_subscription تتحقق من is_admin() عبر auth.uid() — بمفتاح الخدمة يكون auth.uid() فارغاً
  // فترفض بـ"not allowed". لذلك نناديها بجلسة المشرف نفسه (نفس ما تفعله لوحة /super لباقي المنتجات).
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/extend_subscription`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_ANON_KEY || 'sb_publishable_ypfm_aulpcqBpeFpyD_7iw_mA4DNlR5',
               Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_id: subId, p_days: days })
  });
  if (!r.ok) {
    const t = await r.text();
    return json(500, { error: 'تعذّر التمديد: ' + t.slice(0, 150) });
  }
  const sub = await r.json();
  let finalKey = sub.key;

  if (sub.product_code === 'alum' || sub.product_code === 'trade') {
    const st = await sbGet(env,
      `app_settings?client_id=eq.${sub.client_id}&product_code=eq.${sub.product_code}&select=biz_name,slug&limit=1`);
    const label = (st[0] && (st[0].biz_name || st[0].slug)) || '';
    const expMs = new Date(sub.expires_at).getTime();
    const serial = await generateActivationSerial(env, sub.product_code, label, expMs);
    if (serial) {
      await sbPatch(env, `subscriptions?id=eq.${sub.id}`, { key: serial });
      finalKey = serial;
    }
  }

  return json(200, { ok: true, key: finalKey, expires_at: sub.expires_at });
}


// ============================================================
//  المتجر الإلكتروني (product = store)
// ============================================================

// هل هذا الـHost تبع المنصة نفسها (وليس دومين زبون)؟
function isPlatformHost(host, env) {
  host = String(host || '').toLowerCase();
  let site = '';
  try { site = new URL(env.WEBSITE_URL || '').hostname.toLowerCase(); } catch (e) {}
  return host === 'localhost' || host === site || host === 'www.' + site ||
         host.endsWith('.' + site) || host.endsWith('.workers.dev');
}

// ============================================================
//  بوابات الدفع للمتاجر
//  كل بوابة = adapter فيه create (بيرجّع رابط الدفع) و verify (تحقق مباشر من البوابة).
//  الإعدادات (المفاتيح) بجدول store_gateways ولا بتوصل للمتصفح أبداً.
//  لإضافة بوابة جديدة: أضف adapter بـGATEWAYS + سطر بـ_gw_ready/_gw_supports بالـSQL.
// ============================================================
const ZERO_DEC = new Set(['BIF','CLP','DJF','GNF','JPY','KMF','KRW','MGA','PYG','RWF','UGX','VND','VUV','XAF','XOF','XPF','LBP','IQD','SYP','YER','IRR','IDR']);
const THREE_DEC = new Set(['BHD','JOD','KWD','OMR','TND','LYD']);
function decimalsOf(cur) { cur = String(cur).toUpperCase(); return ZERO_DEC.has(cur) ? 0 : (THREE_DEC.has(cur) ? 3 : 2); }
function fixedAmt(amount, cur) { return Number(amount).toFixed(decimalsOf(cur)); }
// Stripe: عملات صفرية الكسور (بدون LBP/IDR اللي بتتعامل ككسرين عندهم) وثلاثية بآخر رقم 0
const STRIPE_ZERO = new Set(['BIF','CLP','DJF','GNF','JPY','KMF','KRW','MGA','PYG','RWF','UGX','VND','VUV','XAF','XOF','XPF']);
function stripeMinor(amount, cur) {
  cur = String(cur).toUpperCase();
  if (STRIPE_ZERO.has(cur)) return Math.round(amount);
  if (THREE_DEC.has(cur)) return Math.round(amount * 100) * 10;
  return Math.round(amount * 100);
}
function dig(obj, path) {
  return String(path || '').split('.').filter(Boolean).reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), obj);
}
function fillTpl(tpl, vars, mode) {
  return String(tpl || '').replace(/\{\{(\w+)\}\}/g, (m, k) => {
    const v = vars[k] === undefined || vars[k] === null ? '' : String(vars[k]);
    if (mode === 'json') return JSON.stringify(v).slice(1, -1);
    if (mode === 'url' || mode === 'form') return encodeURIComponent(v);
    return v;
  });
}
function parseHeaderLines(txt, vars) {
  const h = {};
  String(txt || '').split(/\r?\n/).forEach(line => {
    const k = line.indexOf(':'); if (k < 1) return;
    h[line.slice(0, k).trim()] = fillTpl(line.slice(k + 1).trim(), vars, 'raw');
  });
  return h;
}
async function hmacHex(algo, secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: algo }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function randId(n) {
  const a = 'abcdefghijklmnopqrstuvwxyz0123456789'; let o = '';
  const r = crypto.getRandomValues(new Uint8Array(n));
  for (let i = 0; i < n; i++) o += a[r[i] % a.length];
  return o;
}
async function jfetch(url, opt) {
  const r = await fetch(url, opt);
  let j = null; const t = await r.text();
  try { j = JSON.parse(t); } catch (e) { j = { _raw: t.slice(0, 300) }; }
  return { ok: r.ok, status: r.status, j };
}

const GATEWAYS = {
  // ---------- Whish ----------
  whish: {
    client(c) {
      return new WhishClient({ channel: c.cfg.channel, secret: c.cfg.secret, websiteUrl: c.env.WEBSITE_URL,
        environment: (c.env.WHISH_ENV === 'sandbox') ? 'sandbox' : 'production' });
    },
    async create(c) {
      const cur = c.order.currency_code === 'LBP' ? 'LBP' : 'USD';
      const r = await this.client(c).createPayment({
        amount: Number(c.order.total), currency: cur,
        invoice: `${c.store.name} — ${c.order.order_no}`, externalId: Number(c.order.id),
        successCallbackUrl: `${c.site}/api/store/whish/callback-success`,
        failureCallbackUrl: `${c.site}/api/store/whish/callback-failure`,
        successRedirectUrl: c.ret, failureRedirectUrl: c.ret });
      if (!r.success) throw new Error((r.dialog && r.dialog.message) || 'Whish rejected');
      return { url: r.collectUrl, ref: String(c.order.id) };
    },
    async verify(c) {
      const cur = c.order.currency_code === 'LBP' ? 'LBP' : 'USD';
      const st = await this.client(c).getPaymentStatus(cur, Number(c.order.id));
      return { paid: st.collectStatus === 'success', txn: st.transactionId || '' };
    }
  },
  // ---------- Stripe (Checkout Session) ----------
  stripe: {
    async create(c) {
      const cur = c.order.currency_code.toLowerCase();
      const f = new URLSearchParams();
      f.set('mode', 'payment'); f.set('success_url', c.ret); f.set('cancel_url', c.ret);
      f.set('client_reference_id', String(c.order.id)); f.set('metadata[order_id]', String(c.order.id));
      f.set('line_items[0][quantity]', '1');
      f.set('line_items[0][price_data][currency]', cur);
      f.set('line_items[0][price_data][unit_amount]', String(stripeMinor(c.order.total, cur)));
      f.set('line_items[0][price_data][product_data][name]', `${c.store.name} — ${c.order.order_no}`);
      if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.order.customer_email || '')) f.set('customer_email', c.order.customer_email);
      const r = await jfetch('https://api.stripe.com/v1/checkout/sessions', { method: 'POST',
        headers: { Authorization: 'Bearer ' + c.cfg.secret_key, 'Content-Type': 'application/x-www-form-urlencoded' }, body: f });
      if (!r.ok || !r.j.url) throw new Error((r.j.error && r.j.error.message) || 'Stripe error ' + r.status);
      return { url: r.j.url, ref: r.j.id };
    },
    async verify(c) {
      const r = await jfetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(c.order.payment_ref)}`,
        { headers: { Authorization: 'Bearer ' + c.cfg.secret_key } });
      if (!r.ok) throw new Error((r.j.error && r.j.error.message) || 'Stripe error ' + r.status);
      const okAmt = r.j.amount_total === stripeMinor(c.order.total, c.order.currency_code);
      return { paid: r.j.payment_status === 'paid' && okAmt, failed: r.j.status === 'expired',
        txn: typeof r.j.payment_intent === 'string' ? r.j.payment_intent : '' };
    },
    async test(c) {
      const r = await jfetch('https://api.stripe.com/v1/balance', { headers: { Authorization: 'Bearer ' + c.cfg.secret_key } });
      if (!r.ok) throw new Error((r.j.error && r.j.error.message) || 'Stripe error ' + r.status);
      return { note: 'Stripe OK' + (c.cfg.secret_key.startsWith('sk_test') ? ' (test mode)' : '') };
    }
  },
  // ---------- PayPal (Orders v2) ----------
  paypal: {
    base(c) { return c.cfg.mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com'; },
    async token(c) {
      const r = await jfetch(this.base(c) + '/v1/oauth2/token', { method: 'POST',
        headers: { Authorization: 'Basic ' + btoa(`${c.cfg.client_id}:${c.cfg.secret}`), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials' });
      if (!r.ok || !r.j.access_token) throw new Error(r.j.error_description || 'PayPal auth failed (' + r.status + ')');
      return r.j.access_token;
    },
    async create(c) {
      const t = await this.token(c), cur = c.order.currency_code;
      const r = await jfetch(this.base(c) + '/v2/checkout/orders', { method: 'POST',
        headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: 'CAPTURE',
          purchase_units: [{ reference_id: c.order.order_no, custom_id: String(c.order.id),
            description: `${c.store.name} — ${c.order.order_no}`.slice(0, 120),
            amount: { currency_code: cur, value: fixedAmt(c.order.total, cur) } }],
          application_context: { return_url: c.ret, cancel_url: c.ret, user_action: 'PAY_NOW',
            brand_name: String(c.store.name).slice(0, 120), shipping_preference: 'NO_SHIPPING' } }) });
      const link = ((r.j.links || []).find(l => l.rel === 'approve' || l.rel === 'payer-action') || {}).href;
      if (!r.ok || !link) throw new Error(r.j.message || (r.j.details && r.j.details[0] && r.j.details[0].description) || 'PayPal error ' + r.status);
      return { url: link, ref: r.j.id };
    },
    async verify(c) {
      const t = await this.token(c), h = { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' };
      let r = await jfetch(`${this.base(c)}/v2/checkout/orders/${encodeURIComponent(c.order.payment_ref)}`, { headers: h });
      if (!r.ok) throw new Error(r.j.message || 'PayPal error ' + r.status);
      if (r.j.status === 'APPROVED') {
        r = await jfetch(`${this.base(c)}/v2/checkout/orders/${encodeURIComponent(c.order.payment_ref)}/capture`,
          { method: 'POST', headers: h, body: '{}' });
        if (!r.ok && !(r.j.details || []).some(d => d.issue === 'ORDER_ALREADY_CAPTURED')) throw new Error(r.j.message || 'PayPal capture failed');
      }
      const cap = dig(r.j, 'purchase_units.0.payments.captures.0');
      const done = r.j.status === 'COMPLETED' && cap && cap.status === 'COMPLETED' &&
        Math.abs(Number(cap.amount.value) - Number(c.order.total)) < 0.011;
      return { paid: !!done, txn: cap ? cap.id : '', failed: r.j.status === 'VOIDED' };
    },
    async test(c) { await this.token(c); return { note: 'PayPal OK (' + (c.cfg.mode === 'live' ? 'live' : 'sandbox') + ')' }; }
  },
  // ---------- Binance Pay ----------
  binance: {
    async call(c, path, body) {
      const ts = String(Date.now()), nonce = randId(32), b = JSON.stringify(body);
      const sig = (await hmacHex('SHA-512', c.cfg.secret_key, `${ts}\n${nonce}\n${b}\n`)).toUpperCase();
      return jfetch('https://bpay.binanceapi.com' + path, { method: 'POST', body: b, headers: {
        'Content-Type': 'application/json', 'BinancePay-Timestamp': ts, 'BinancePay-Nonce': nonce,
        'BinancePay-Certificate-SN': c.cfg.api_key, 'BinancePay-Signature': sig } });
    },
    async create(c) {
      const sc = c.order.currency_code, want = String(c.cfg.currency || 'USDT').toUpperCase();
      const pegged = sc === 'USD' && ['USDT', 'USDC', 'BUSD', 'USD'].includes(want);
      if (!(pegged || want === sc)) throw new Error(`Binance currency ${want} does not match store currency ${sc}`);
      const no = ('L' + c.order.id + randId(10)).slice(0, 32);
      const r = await this.call(c, '/binancepay/openapi/v3/order', {
        env: { terminalType: 'WEB' }, merchantTradeNo: no, orderAmount: Number(fixedAmt(c.order.total, sc)), currency: want,
        goods: { goodsType: '02', goodsCategory: 'Z000', referenceGoodsId: String(c.order.id), goodsName: `${c.store.name} ${c.order.order_no}`.slice(0, 60) },
        returnUrl: c.ret, cancelUrl: c.ret, webhookUrl: c.webhook });
      if (r.j.status !== 'SUCCESS' || !r.j.data) throw new Error(r.j.errorMessage || 'Binance Pay error ' + (r.j.code || r.status));
      return { url: r.j.data.checkoutUrl || r.j.data.universalUrl, ref: no };
    },
    async verify(c) {
      const r = await this.call(c, '/binancepay/openapi/v2/order/query', { merchantTradeNo: c.order.payment_ref });
      if (r.j.status !== 'SUCCESS' || !r.j.data) throw new Error(r.j.errorMessage || 'Binance Pay error');
      const st = r.j.data.status;
      return { paid: st === 'PAID', failed: ['EXPIRED', 'CANCELED', 'ERROR'].includes(st), txn: r.j.data.transactionId || '' };
    }
  },
  // ---------- Areeba / Mastercard Gateway (MPGS) — Hosted Checkout ----------
  areeba: {
    base(c) { return `https://${c.cfg.host || 'areeba.gateway.mastercard.com'}/api/rest/version/${c.cfg.api_version || '100'}/merchant/${encodeURIComponent(c.cfg.merchant_id)}`; },
    auth(c) { return 'Basic ' + btoa(`merchant.${c.cfg.merchant_id}:${c.cfg.api_password}`); },
    async create(c) {
      const ref = ('A' + c.order.id + randId(8)).toUpperCase(), cur = c.order.currency_code;
      const r = await jfetch(this.base(c) + '/session', { method: 'POST',
        headers: { Authorization: this.auth(c), 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiOperation: 'INITIATE_CHECKOUT',
          interaction: { operation: 'PURCHASE', returnUrl: c.ret, cancelUrl: c.ret, merchant: { name: String(c.store.name).slice(0, 40) },
            displayControl: { billingAddress: 'HIDE' } },
          order: { id: ref, amount: fixedAmt(c.order.total, cur), currency: cur, description: `${c.store.name} ${c.order.order_no}`.slice(0, 120) } }) });
      const sid = r.j.session && r.j.session.id;
      if (!r.ok || !sid) throw new Error((r.j.error && r.j.error.explanation) || 'Areeba error ' + r.status);
      return { url: `https://${c.cfg.host || 'areeba.gateway.mastercard.com'}/checkout/pay/${sid}`, ref };
    },
    async verify(c) {
      const r = await jfetch(`${this.base(c)}/order/${encodeURIComponent(c.order.payment_ref)}`, { headers: { Authorization: this.auth(c) } });
      if (!r.ok) return { paid: false };
      const okAmt = Math.abs(Number(r.j.amount) - Number(c.order.total)) < 0.011;
      return { paid: r.j.result === 'SUCCESS' && r.j.status === 'CAPTURED' && okAmt,
        failed: r.j.result === 'FAILURE', txn: (dig(r.j, 'transaction.0.transaction.id')) || '' };
    }
  }
};

// ---------- بوابة عامة قابلة للضبط (MontyPay أو أي REST gateway) ----------
const GENERIC = {
  vars(c, ref) {
    return { amount: fixedAmt(c.order.total, c.order.currency_code), amount_minor: stripeMinor(c.order.total, c.order.currency_code),
      currency: c.order.currency_code, order_id: c.order.id, order_no: c.order.order_no, reference: ref, ref,
      return_url: c.ret, cancel_url: c.ret, webhook_url: c.webhook, customer_name: c.order.customer_name,
      customer_email: c.order.customer_email || '', customer_phone: c.order.customer_phone, store_name: c.store.name };
  },
  async create(c) {
    const ref = ('L' + c.order.id + randId(8)).toUpperCase(), v = this.vars(c, ref), form = c.cfg.content_type === 'form';
    const headers = Object.assign({ 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      parseHeaderLines(c.cfg.headers, v));
    const r = await jfetch(c.cfg.create_url, { method: c.cfg.method || 'POST', headers,
      body: fillTpl(c.cfg.body, v, form ? 'form' : 'json') });
    const url = dig(r.j, c.cfg.redirect_path);
    if (!r.ok || !url) throw new Error('Gateway error ' + r.status + ' ' + JSON.stringify(r.j).slice(0, 160));
    const refOut = c.cfg.ref_path ? String(dig(r.j, c.cfg.ref_path) || ref) : ref;
    return { url: String(url), ref: refOut };
  },
  async verify(c) {
    if (!c.cfg.status_url) return { paid: false, manual: true };
    const v = this.vars(c, c.order.payment_ref);
    const r = await jfetch(fillTpl(c.cfg.status_url, v, 'url'),
      { method: c.cfg.status_method || 'GET', headers: parseHeaderLines(c.cfg.headers, v) });
    const val = String(dig(r.j, c.cfg.status_path) === undefined ? '' : dig(r.j, c.cfg.status_path)).toLowerCase();
    const okv = String(c.cfg.paid_values || 'paid,success,successful,captured,completed,approved,settled').toLowerCase().split(',').map(x => x.trim());
    return { paid: okv.includes(val) };
  }
};
GATEWAYS.montypay = GENERIC;
GATEWAYS.custom = GENERIC;

async function gwContext(request, env, order) {
  const stores = await sbGet(env, `stores?id=eq.${order.store_id}&select=id,slug,name,is_active&limit=1`);
  const store = stores[0];
  if (!store) throw new Error('store not found');
  const gws = await sbGet(env, `store_gateways?store_id=eq.${store.id}&provider=eq.${encodeURIComponent(order.payment_method)}&select=enabled,config&limit=1`);
  const gw = gws[0];
  if (!gw || !gw.enabled) throw new Error('payment method disabled');
  const u = new URL(request.url), site = env.WEBSITE_URL;
  const back = isPlatformHost(u.hostname, env) ? `${u.origin}/portal-store/${store.slug}` : u.origin;
  return { env, order, store, cfg: gw.config || {}, site, origin: u.origin,
    ret: `${back}?paid=${encodeURIComponent(order.token)}`,
    webhook: `${site}/api/store/pay/webhook?t=${encodeURIComponent(order.token)}` };
}
const ORDER_COLS = 'id,order_no,store_id,total,currency_code,status,payment_method,payment_ref,token,customer_name,customer_email,customer_phone';

// إنشاء دفعة: الرمز السري للطلب هو الإثبات
async function payCreate(request, env) {
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const token = String(body.token || '');
  if (!token) return json(400, { error: 'missing token' });
  const order = (await sbGet(env, `store_orders?token=eq.${encodeURIComponent(token)}&select=${ORDER_COLS}&limit=1`))[0];
  if (!order) return json(404, { error: 'order not found' });
  if (order.status === 'paid') return json(400, { error: 'already paid' });
  if (!['awaiting_payment', 'pending'].includes(order.status)) return json(400, { error: 'order not payable' });
  const adapter = GATEWAYS[order.payment_method];
  if (!adapter) return json(400, { error: 'هذا الطلب غير مخصص للدفع الإلكتروني' });
  try {
    const c = await gwContext(request, env, order);
    const r = await adapter.create(c);
    await sbPatch(env, `store_orders?id=eq.${order.id}`, { payment_ref: r.ref, status: 'awaiting_payment' });
    return json(200, { url: r.url });
  } catch (e) {
    console.error('pay create failed', order.payment_method, e && e.message);
    return json(502, { error: 'بوابة الدفع رفضت العملية: ' + ((e && e.message) || '') });
  }
}

// تحقق مباشر من البوابة — بيناديه المتجر بعد رجوع الزبون، وwebhook، ولوحة التحكم
async function verifyOrder(request, env, order) {
  if (order.status === 'paid') return { status: 'paid', paid: true };
  const adapter = GATEWAYS[order.payment_method];
  if (!adapter || !order.payment_ref) return { status: order.status, paid: false };
  const c = await gwContext(request, env, order);
  const r = await adapter.verify(c);
  if (r.paid) {
    await sbPatch(env, `store_orders?id=eq.${order.id}&status=neq.paid`, {
      status: 'paid', paid_at: new Date().toISOString(), whish_txn_id: r.txn || null });
    return { status: 'paid', paid: true };
  }
  if (r.failed && order.status === 'awaiting_payment') {
    await sbPatch(env, `store_orders?id=eq.${order.id}&status=eq.awaiting_payment`, { status: 'failed' });
    return { status: 'failed', paid: false };
  }
  return { status: order.status, paid: false, manual: !!r.manual };
}
async function payVerify(request, env) {
  const u = new URL(request.url);
  let token = u.searchParams.get('t') || '';
  if (!token && request.method === 'POST') { try { token = String((await request.json()).token || ''); } catch (e) {} }
  if (!token) return json(400, { error: 'missing token' });
  const order = (await sbGet(env, `store_orders?token=eq.${encodeURIComponent(token)}&select=${ORDER_COLS}&limit=1`))[0];
  if (!order) return json(404, { error: 'order not found' });
  try { return json(200, Object.assign({ ok: true, order_no: order.order_no }, await verifyOrder(request, env, order))); }
  catch (e) { console.error('pay verify failed', e && e.message); return json(200, { ok: true, status: order.status, paid: false, error: String((e && e.message) || '') }); }
}
async function payWebhook(request, env) {
  const u = new URL(request.url), token = u.searchParams.get('t') || '';
  if (token) {
    const order = (await sbGet(env, `store_orders?token=eq.${encodeURIComponent(token)}&select=${ORDER_COLS}&limit=1`))[0];
    if (order) { try { await verifyOrder(request, env, order); } catch (e) { console.error('webhook verify', e && e.message); } }
  }
  return json(200, { returnCode: 'SUCCESS', returnMessage: null });   // الشكل اللي بتتوقعه Binance
}

// ---------- callbacks تبع Whish (بتشغّل نفس التحقق) ----------
async function storeWhishSuccess(request, env) {
  const { externalId } = parseCallbackUrl(request.url) || {};
  if (!externalId) return json(400, { error: 'malformed callback' });
  const order = (await sbGet(env, `store_orders?id=eq.${Number(externalId)}&select=${ORDER_COLS}&limit=1`))[0];
  if (!order) return json(404, { error: 'unknown order' });
  try { return json(200, Object.assign({ ok: true }, await verifyOrder(request, env, order))); }
  catch (e) { return json(502, { error: 'status check failed' }); }
}
async function storeWhishFailure(request, env) {
  const { externalId } = parseCallbackUrl(request.url) || {};
  if (!externalId) return json(400, { error: 'malformed callback' });
  // رابط الفشل يمكن لأي أحد استدعاؤه — لا نغيّر الحالة هنا؛ التأكيد يتم فقط بسؤال Whish في مسار النجاح/التحقق
  return json(200, { ok: true });
}

// ---------- فحص المفاتيح من لوحة التحكم ----------
async function ownerCheck(request, env, storeId) {
  const me = await currentUser(request, env);
  if (!me) return { err: json(401, { error: 'سجّل الدخول أولًا' }) };
  if (!/^[0-9a-f-]{36}$/i.test(String(storeId || ''))) return { err: json(400, { error: 'bad store' }) };
  const store = (await sbGet(env, `stores?id=eq.${storeId}&select=id,client_id,slug,name&limit=1`))[0];
  if (!store) return { err: json(404, { error: 'store not found' }) };
  const cl = await sbGet(env, `clients?id=eq.${store.client_id}&select=user_id&limit=1`);
  let allowed = cl[0] && cl[0].user_id === me.id;
  if (!allowed) allowed = (await adminRows(env, request)).length > 0;
  if (!allowed) return { err: json(403, { error: 'not allowed' }) };
  return { store, me };
}
async function payTest(request, env) {
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const o = await ownerCheck(request, env, body.store_id); if (o.err) return o.err;
  const provider = String(body.provider || '');
  const gw = (await sbGet(env, `store_gateways?store_id=eq.${o.store.id}&provider=eq.${encodeURIComponent(provider)}&select=config&limit=1`))[0];
  if (!gw) return json(400, { error: 'احفظ الإعدادات أولًا' });
  const adapter = GATEWAYS[provider];
  if (!adapter || !adapter.test) return json(200, { ok: true, note: 'لا يوجد فحص تلقائي لهذه البوابة — جرّب بطلب صغير.' });
  try { return json(200, Object.assign({ ok: true }, await adapter.test({ env, cfg: gw.config || {}, store: o.store }))); }
  catch (e) { return json(200, { ok: false, error: String((e && e.message) || e) }); }
}


// ---------- استيراد صورة من رابط خارجي (WooCommerce…) لتخزينها عند صاحب المتجر ----------
function isBlockedHost(h) {
  h = String(h || '').toLowerCase();
  return !h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') ||
    /^(\d{1,3}\.){3}\d{1,3}$/.test(h) || h.includes(':') || h.startsWith('[');
}
async function importImage(request, env) {
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const o = await ownerCheck(request, env, body.store_id); if (o.err) return o.err;
  let u; try { u = new URL(String(body.url || '')); } catch { return json(400, { error: 'bad url', reason: 'bad_url' }); }
  if (!/^https?:$/.test(u.protocol) || isBlockedHost(u.hostname)) return json(400, { error: 'url not allowed', reason: 'bad_url' });
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 20000);
  let r;
  try {
    // UA و Accept-Language متل متصفح حقيقي — مواقع كتير (خصوصاً خلف Cloudflare) بتحظر أي طلب شكلو "بوت"
    // نتبع التحويلات بأنفسنا (حتى 4) ونتحقق من كل عنوان — لا تحويل إلى عناوين داخلية
    let cur = u;
    for (let hop = 0; ; hop++) {
      r = await fetch(cur.toString(), { signal: ctl.signal, redirect: 'manual', headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/*,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8', 'Referer': cur.origin + '/' } });
      if (r.status < 300 || r.status >= 400) break;
      const loc = r.headers.get('location');
      if (!loc || hop >= 4) break;
      let nx; try { nx = new URL(loc, cur); } catch { clearTimeout(to); return json(400, { error: 'url not allowed', reason: 'bad_url' }); }
      if (!/^https?:$/.test(nx.protocol) || isBlockedHost(nx.hostname)) { clearTimeout(to); return json(400, { error: 'url not allowed', reason: 'bad_url' }); }
      cur = nx;
    }
  } catch (e) {
    clearTimeout(to);
    const reason = (e && e.name === 'AbortError') ? 'timeout' : 'network';
    return json(502, { error: reason === 'timeout' ? 'انتهت المهلة (تعليق من المصدر)' : 'تعذّر الاتصال بالمصدر', reason });
  }
  clearTimeout(to);
  if (!r.ok) {
    const reason = r.status === 403 ? 'blocked' : r.status === 404 ? 'not_found' : r.status === 429 ? 'rate_limited' : 'http_' + r.status;
    return json(502, { error: 'أعاد المصدر ' + r.status, reason, status: r.status });
  }
  let ct = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const extFromUrl = (u.pathname.match(/\.([a-z0-9]{3,4})$/i) || [])[1];
  const byExt = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', svg: 'image/svg+xml' };
  if (!ct.startsWith('image/')) ct = byExt[(extFromUrl || '').toLowerCase()] || '';
  if (!ct.startsWith('image/')) return json(415, { error: 'الرابط ليس صورة', reason: 'not_image' });
  // SVG قد يحتوي سكربتات — نقبل الصور النقطية فقط
  if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'].includes(ct)) return json(415, { error: 'نوع الصورة غير مدعوم (المسموح: JPG وPNG وWebP وGIF وAVIF)', reason: 'not_image' });
  const buf = await r.arrayBuffer();
  if (buf.byteLength > 8 * 1024 * 1024) return json(413, { error: 'الصورة أكبر من 8MB', reason: 'too_large' });
  // نتأكد من محتوى الملف نفسه (وليس اسمه) أنه صورة فعلاً
  { const b = new Uint8Array(buf.slice(0, 16)); const str = String.fromCharCode.apply(null, b);
    const isImg = (b[0] === 0xFF && b[1] === 0xD8) || str.startsWith('\x89PNG') || str.startsWith('GIF8')
      || (str.startsWith('RIFF') && str.slice(8, 12) === 'WEBP') || str.slice(4, 12) === 'ftypavif' || str.slice(4, 8) === 'ftyp';
    if (!isImg) return json(415, { error: 'الرابط ليس صورة', reason: 'not_image' }); }
  if (buf.byteLength < 200) return json(415, { error: 'ملف فارغ', reason: 'empty' });
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg' }[ct] || 'jpg';
  const path = `st-${o.store.id}/imp-${Date.now().toString(36)}-${randId(6)}.${ext}`;
  const up = await fetch(`${env.SUPABASE_URL}/storage/v1/object/items/${path}`, { method: 'POST', body: buf,
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': ct, 'x-upsert': 'false' } });
  if (!up.ok) return json(502, { error: 'تعذّر الحفظ بمخزن المتجر (' + up.status + ')', reason: 'storage' });
  return json(200, { ok: true, url: `${env.SUPABASE_URL}/storage/v1/object/public/items/${path}`, bytes: buf.byteLength });
}

// ---------- صور المنتجات لبرنامج التجارة: بحث بـ Open Food Facts (مفتوح المصدر) + جلب الصورة من أي رابط ----------
// البحث: بالباركود أولاً (Food / Beauty / Products Facts) وبعدين بالاسم — بيرجّع روابط صور صغيرة
async function appImgSearch(url) {
  const barcode = String(url.searchParams.get('barcode') || '').replace(/\D/g, '');
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 80);
  const out = []; const seen = new Set();
  const add = (u, src, name) => { if (u && !seen.has(u) && out.length < 8) { seen.add(u); out.push({ url: u, src, name: name || '' }); } };
  const UA = { 'User-Agent': 'LibanApps/1.0 (libanapps.com; product images)' };
  const pick = p => p && (p.image_front_small_url || p.image_front_url || p.image_small_url || p.image_url);
  const getJ = async (u) => { try { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    const r = await fetch(u, { headers: UA, signal: ctl.signal, cf: { cacheTtl: 86400, cacheEverything: true } }); clearTimeout(t);
    return r.ok ? await r.json() : null; } catch (e) { return null; } };
  if (barcode.length >= 8) {
    for (const host of ['world.openfoodfacts.org', 'world.openbeautyfacts.org', 'world.openproductsfacts.org']) {
      const j = await getJ(`https://${host}/api/v2/product/${barcode}.json?fields=product_name,image_front_small_url,image_front_url`);
      if (j && j.status === 1 && pick(j.product)) { add(pick(j.product), 'barcode', j.product.product_name); break; }
    }
  }
  if (q && out.length < 4) {
    const j = await getJ(`https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=8&fields=product_name,brands,image_front_small_url,image_front_url`);
    ((j && j.products) || []).forEach(p => add(pick(p), 'name', [p.brands, p.product_name].filter(Boolean).join(' — ')));
  }
  return new Response(JSON.stringify({ ok: true, results: out }), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
}
// جلب صورة من رابط خارجي (عشان المتصفح يقدر يصغّرها بلا مشاكل CORS) — صور نقطية بس، حد 6MB، بلا عناوين داخلية
async function appImgFetch(url) {
  let u; try { u = new URL(String(url.searchParams.get('u') || '')); } catch { return json(400, { error: 'bad url' }); }
  if (!/^https?:$/.test(u.protocol) || isBlockedHost(u.hostname)) return json(400, { error: 'url not allowed' });
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 15000);
  let r, cur = u;
  try {
    for (let hop = 0; ; hop++) {
      r = await fetch(cur.toString(), { signal: ctl.signal, redirect: 'manual', headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/*,*/*;q=0.8', 'Referer': cur.origin + '/' } });
      if (r.status < 300 || r.status >= 400) break;
      const loc = r.headers.get('location'); if (!loc || hop >= 4) break;
      let nx; try { nx = new URL(loc, cur); } catch { clearTimeout(to); return json(400, { error: 'url not allowed' }); }
      if (!/^https?:$/.test(nx.protocol) || isBlockedHost(nx.hostname)) { clearTimeout(to); return json(400, { error: 'url not allowed' }); }
      cur = nx;
    }
  } catch (e) { clearTimeout(to); return json(502, { error: 'تعذّر جلب الصورة' }); }
  clearTimeout(to);
  if (!r.ok) return json(502, { error: 'أعاد المصدر ' + r.status });
  const buf = await r.arrayBuffer();
  if (buf.byteLength > 6 * 1024 * 1024) return json(413, { error: 'الصورة كبيرة كتير' });
  const b = new Uint8Array(buf.slice(0, 16)); const str = String.fromCharCode.apply(null, b);
  const ct = (b[0] === 0xFF && b[1] === 0xD8) ? 'image/jpeg' : str.startsWith('\x89PNG') ? 'image/png' : str.startsWith('GIF8') ? 'image/gif'
    : (str.startsWith('RIFF') && str.slice(8, 12) === 'WEBP') ? 'image/webp' : str.slice(4, 8) === 'ftyp' ? 'image/avif' : '';
  if (!ct || buf.byteLength < 200) return json(415, { error: 'الرابط ليس صورة' });
  return new Response(buf, { status: 200, headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*' } });
}

// ---------- الدومين الخاص (Cloudflare for SaaS — Custom Hostnames) ----------
//  المتغيرات المطلوبة (Secrets): CF_API_TOKEN (صلاحية SSL and Certificates: Edit) + CF_ZONE_ID
//  متغير عادي اختياري: STORE_CNAME_TARGET (الافتراضي stores.libanapps.com)
async function cfApi(env, method, path, body) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let j = {}; try { j = await r.json(); } catch (e) {}
  return j;
}
function cfError(j) {
  return (j && j.errors && j.errors[0] && j.errors[0].message) || 'Cloudflare error';
}
function normalizeDomain(v) {
  let d = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(d)) return '';
  return d;
}
// النسخة التانية من الدومين: www.x.com ⇄ x.com (بس للدومين الأساسي أو www منو — مش لـ shop.x.com)
function wwwPair(domain) {
  if (domain.startsWith('www.')) return domain.slice(4);
  const p = domain.split('.');
  const isApex = p.length === 2 ||
    (p.length === 3 && p[2].length === 2 && ['com', 'net', 'org', 'edu', 'gov', 'co', 'ac', 'biz', 'info'].includes(p[1]));
  return isApex ? 'www.' + domain : null;
}
// منجيب الـCustom Hostname إذا موجود (حتى لو انضاف يدوي من لوحة Cloudflare)، وإلا منعملو
async function cfEnsureHostname(env, hostname) {
  const g = await cfApi(env, 'GET', `/custom_hostnames?hostname=${encodeURIComponent(hostname)}`);
  let res = g.success && g.result && g.result[0];
  if (!res) {
    const j = await cfApi(env, 'POST', '/custom_hostnames',
      { hostname, ssl: { method: 'http', type: 'dv', settings: { min_tls_version: '1.2' } } });
    if (!j.success) return { error: cfError(j) };
    res = j.result;
  }
  return { res };
}
// هل الدومين مستعمل بمكان تاني (متجر تاني / وصلة / مولّد / نفق)؟
async function domainTakenElsewhere(env, d) {
  const q = `?domain=eq.${encodeURIComponent(d)}&select=*&limit=1`;
  const [s, l, m, t] = await Promise.all([
    sbGet(env, 'store_domains' + q).catch(() => []),
    sbGet(env, 'link_domains' + q).catch(() => []),
    sbGet(env, 'motor_domains' + q).catch(() => []),
    sbGet(env, `local_tunnels?hostname=eq.${encodeURIComponent(d)}&select=hostname&limit=1`).catch(() => [])
  ]);
  return s.length > 0 || l.length > 0 || m.length > 0 || t.length > 0;
}
// بيربط النسخة التانية (www / بدون www) تلقائياً على Cloudflare ويحفظ حالتها بـ info
async function ensureAltHostname(env, domain, info) {
  const alt = wwwPair(domain);
  if (!alt) return info;
  const out = { ...(info || {}), alt_domain: alt };
  try {
    if (await domainTakenElsewhere(env, alt)) { out.alt_error = 'taken'; return out; }
    const r = await cfEnsureHostname(env, alt);
    if (r.error) { out.alt_error = r.error; return out; }
    out.alt_hostname_id = r.res.id;
    out.alt_status = mapCf(r.res).status;
    const ov = r.res.ownership_verification;
    if (ov && ov.name) { out.alt_txt_name = ov.name; out.alt_txt_value = ov.value; }
    delete out.alt_error;
  } catch (e) { out.alt_error = String(e && e.message || e); }
  return out;
}

// ---------- DNS تلقائي: منعمل الدومين على حساب Cloudflare تبعنا، والزبون بس بيغيّر الـ Nameservers ----------
//  Secret: CF_ZONES_TOKEN (أو CF_API_TOKEN نفسو إذا عندو هالصلاحيات) — صلاحيات: Zone:Edit + DNS:Edit على «All zones» بالحساب (CF_ACCOUNT_ID)
//  بدونو: منرجع للطريقة القديمة (الزبون بيزيد السجلات بإيدو)
async function cfAcct(env, method, path, body) {
  const r = await fetch('https://api.cloudflare.com/client/v4' + path, {
    method, headers: { Authorization: `Bearer ${env.CF_ZONES_TOKEN || env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let j = {}; try { j = await r.json(); } catch (e) {}
  return j;
}
function apexOf(domain) {
  const p = domain.split('.'), n = p.length;
  const two = n >= 3 && p[n - 1].length === 2 && ['com', 'net', 'org', 'edu', 'gov', 'co', 'ac', 'biz', 'info'].includes(p[n - 2]);
  return p.slice(two ? -3 : -2).join('.');
}
// بيعمل الـ zone (إذا مش موجود) مع استيراد سجلات الزبون القديمة (إيميل…)، وبيوجّه @ و www على المتاجر
async function ensureCustomerZone(env, domain, info) {
  const out = { ...(info || {}) };
  if (!(env.CF_ZONES_TOKEN || env.CF_API_TOKEN) || !env.CF_ACCOUNT_ID || !wwwPair(domain)) return out;   // بس للدومين الأساسي أو www منو
  const apex = apexOf(domain), target = out.cname_target || env.STORE_CNAME_TARGET || 'stores.libanapps.com';
  try {
    let zone = (await cfAcct(env, 'GET', `/zones?name=${encodeURIComponent(apex)}&account.id=${env.CF_ACCOUNT_ID}`)).result;
    zone = zone && zone[0];
    if (!zone) {
      const j = await cfAcct(env, 'POST', '/zones', { name: apex, account: { id: env.CF_ACCOUNT_ID }, type: 'full', jump_start: true });
      if (!j.success) { out.zone_error = cfError(j); return out; }
      zone = j.result;
    }
    const zid = zone.id;
    // @ و www: منشيل A/AAAA/CNAME القديمة ومنحط CNAME (Proxied) على المتاجر — الباقي (MX، TXT…) بيضل متل ما هو
    for (const name of [apex, 'www.' + apex]) {
      const ex = (await cfAcct(env, 'GET', `/zones/${zid}/dns_records?name=${encodeURIComponent(name)}&per_page=100`)).result || [];
      let ok = false;
      for (const r of ex) {
        if (r.type === 'CNAME' && r.content === target && r.proxied) { ok = true; continue; }
        if (['A', 'AAAA', 'CNAME'].includes(r.type)) await cfAcct(env, 'DELETE', `/zones/${zid}/dns_records/${r.id}`);
      }
      if (!ok) await cfAcct(env, 'POST', `/zones/${zid}/dns_records`, { type: 'CNAME', name, content: target, proxied: true, ttl: 1 });
    }
    // سجلات التحقق تبع الـ Custom Hostnames
    for (const [n, v] of [[out.txt_name, out.txt_value], [out.alt_txt_name, out.alt_txt_value]]) {
      if (!n || !v) continue;
      const ex = (await cfAcct(env, 'GET', `/zones/${zid}/dns_records?type=TXT&name=${encodeURIComponent(n)}`)).result || [];
      if (!ex.some(r => String(r.content).replace(/"/g, '') === v))
        await cfAcct(env, 'POST', `/zones/${zid}/dns_records`, { type: 'TXT', name: n, content: v, ttl: 1 });
    }
    out.zone_id = zid;
    out.zone_status = zone.status;
    out.name_servers = zone.name_servers || [];
    delete out.zone_error;
  } catch (e) { out.zone_error = String(e && e.message || e); }
  return out;
}
// تحديث حالة الـ zone (pending → active لما الزبون يغيّر الـ Nameservers)
async function refreshCustomerZone(env, domain, info, live) {
  // دومين شغّال من قبل (DNS عند الزبون) — ما منعملّو zone عنّا
  if (live && !(info && info.zone_id)) return info;
  if (!(env.CF_ZONES_TOKEN || env.CF_API_TOKEN) || !info || !info.zone_id) return ensureCustomerZone(env, domain, info);
  const out = { ...info };
  const j = await cfAcct(env, 'GET', `/zones/${info.zone_id}`);
  if (!j.success) return ensureCustomerZone(env, domain, { ...info, zone_id: undefined });
  out.zone_status = j.result.status; out.name_servers = j.result.name_servers || out.name_servers;
  if (out.zone_status !== 'active') await cfAcct(env, 'PUT', `/zones/${info.zone_id}/activation_check`).catch(() => {});
  return out;
}
// عند حذف الدومين: إذا الزبون بعد ما غيّر الـ Nameservers منمحي الـ zone؛ إذا شغّال منتركو (فيه إيميلو وسجلاتو)
async function dropCustomerZone(env, info) {
  if (!(env.CF_ZONES_TOKEN || env.CF_API_TOKEN) || !info || !info.zone_id) return;
  try {
    const j = await cfAcct(env, 'GET', `/zones/${info.zone_id}`);
    if (j.success && j.result.status !== 'active') await cfAcct(env, 'DELETE', `/zones/${info.zone_id}`);
  } catch (e) {}
}

function mapCf(res) {
  const st = res.status || '', ssl = (res.ssl && res.ssl.status) || '';
  const active = st === 'active' && (!ssl || ssl === 'active');
  const failed = ['blocked', 'moved', 'deleted'].includes(st) || ['deleted', 'validation_timed_out', 'issuance_timed_out'].includes(ssl);
  return { status: active ? 'active' : (failed ? 'failed' : 'pending'), cf_status: st, ssl_status: ssl };
}

async function storeDomain(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  let body;
  try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const storeId = String(body.store_id || '');
  if (!/^[0-9a-f-]{36}$/i.test(storeId)) return json(400, { error: 'bad store' });

  const stores = await sbGet(env, `stores?id=eq.${storeId}&select=id,client_id,slug&limit=1`);
  const store = stores[0];
  if (!store) return json(404, { error: 'store not found' });
  const clients = await sbGet(env, `clients?id=eq.${store.client_id}&select=user_id&limit=1`);
  let allowed = clients[0] && clients[0].user_id === me.id;
  if (!allowed) {
    const adm = await adminRows(env, request);
    allowed = adm.length > 0;
  }
  if (!allowed) return json(403, { error: 'not allowed' });

  const cfOn = !!(env.CF_API_TOKEN && env.CF_ZONE_ID);
  const target = env.STORE_CNAME_TARGET || 'stores.libanapps.com';
  const existing = (await sbGet(env, `store_domains?store_id=eq.${store.id}&select=*&limit=1`))[0];
  const action = body.action;

  if (action === 'add') {
    if (existing) return json(400, { error: 'لديك نطاق مرتبط — احذفه أولًا' });
    const domain = normalizeDomain(body.domain);
    if (!domain) return json(400, { error: 'النطاق غير صالح — مثال: shop.mybrand.com' });
    if (isPlatformHost(domain, env)) return json(400, { error: 'هذا النطاق محجوز للمنصة' });
    const dup = await sbGet(env, `store_domains?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`);
    if (dup.length) return json(400, { error: 'هذا النطاق مرتبط بمتجر آخر' });
    const dupL = await sbGet(env, `link_domains?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`).catch(() => []);
    if (dupL.length) return json(400, { error: 'هذا النطاق مرتبط بصفحة «وصلة»' });
    const dupH = await sbGet(env, `hissa_domains?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`).catch(() => []);
    if (dupH.length) return json(400, { error: 'هذا النطاق مرتبط بصفحة «حصّة»' });

    let info = { cname_target: target };
    let cfId = null, mapped = { status: 'pending', cf_status: '', ssl_status: '' };
    if (cfOn) {
      const r = await cfEnsureHostname(env, domain);
      if (r.error) return json(400, { error: r.error });
      cfId = r.res.id; mapped = mapCf(r.res);
      const ov = r.res.ownership_verification;
      if (ov && ov.name) { info.txt_name = ov.name; info.txt_value = ov.value; }
      // www وبدون www مع بعض: منربط النسخة التانية تلقائياً
      info = await ensureAltHostname(env, domain, info);
      info = await ensureCustomerZone(env, domain, info);
    }
    const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/store_domains`, {
      method: 'POST',
      headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ store_id: store.id, domain, cf_hostname_id: cfId, info, ...mapped })
    });
    if (!ins.ok) return json(500, { error: 'تعذّر حفظ النطاق: ' + (await ins.text()).slice(0, 120) });
    const row = (await ins.json())[0];
    return json(200, { ok: true, domain: row, cname_target: target, manual: !cfOn,
      message: cfOn ? undefined : 'تم تسجيل طلبك — سيُفعِّل فريق الدعم النطاق بعد أن تضيف سجل CNAME.' });
  }

  if (!existing) return json(404, { error: 'لا يوجد نطاق مرتبط' });

  if (action === 'refresh') {
    if (!(cfOn && existing.cf_hostname_id)) return json(200, { ok: true, domain: existing, cname_target: target });
    const j = await cfApi(env, 'GET', `/custom_hostnames/${existing.cf_hostname_id}`);
    if (!j.success) return json(400, { error: cfError(j) });
    const m = mapCf(j.result);
    // بيكمّل النسخة التانية (www / بدون www) — كمان للمتاجر القديمة يلّي انربطت قبل هالميزة
    const info0 = await ensureAltHostname(env, existing.domain, existing.info || {});
    const info = await refreshCustomerZone(env, existing.domain, info0, m.status === 'active' && (!info0.alt_domain || info0.alt_error || info0.alt_status === 'active'));
    const upd = { ...m, info, verified_at: m.status === 'active' ? (existing.verified_at || new Date().toISOString()) : null };
    await sbPatch(env, `store_domains?id=eq.${existing.id}`, upd);
    return json(200, { ok: true, domain: { ...existing, ...upd }, cname_target: target });
  }

  if (action === 'remove') {
    if (cfOn && existing.cf_hostname_id) await cfApi(env, 'DELETE', `/custom_hostnames/${existing.cf_hostname_id}`);
    const altId = existing.info && existing.info.alt_hostname_id;
    if (cfOn && altId) await cfApi(env, 'DELETE', `/custom_hostnames/${altId}`);
    await dropCustomerZone(env, existing.info);
    await fetch(`${env.SUPABASE_URL}/rest/v1/store_domains?id=eq.${existing.id}`, { method: 'DELETE', headers: sbHeaders(env) });
    domCache.delete(existing.domain);
    if (existing.info && existing.info.alt_domain) peekCache.delete(existing.info.alt_domain);
    return json(200, { ok: true });
  }
  return json(400, { error: 'unknown action' });
}

// ---------- motorapp: دومين خاص لكل مولّد (Cloudflare for SaaS) ----------
async function motorDomain(request, env) {
  let body; try { body = await request.json(); } catch { return json(400, { ok: false, error: 'bad_json' }); }
  const slug = String(body.slug || '').trim().toLowerCase(), token = String(body.token || '');
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(slug)) return json(400, { ok: false, error: 'missing_fields' });
  let sid;
  try { sid = await motorRpcAnon(env, request, 'motor_gd_check', { p_slug: slug, p_token: token || null }); }
  catch (e) { return json(e.status || 403, { ok: false, error: e.message || 'forbidden' }); }
  if (!/^[0-9a-f-]{36}$/i.test(String(sid))) return json(403, { ok: false, error: 'forbidden' });
  const cfOn = !!(env.CF_API_TOKEN && env.CF_ZONE_ID);
  const target = env.STORE_CNAME_TARGET || 'stores.libanapps.com';
  const existing = (await sbGet(env, `motor_domains?site_id=eq.${sid}&select=*&limit=1`))[0];
  const out = (row) => json(200, { ok: true, domain: row || null, cname_target: target, cf: cfOn });
  const action = body.action || 'get';
  if (action === 'get') return out(existing);
  if (action === 'add') {
    if (existing) return json(400, { ok: false, error: 'dom_exists' });
    const domain = normalizeDomain(body.domain);
    if (!domain) return json(400, { ok: false, error: 'dom_bad' });
    if (isPlatformHost(domain, env)) return json(400, { ok: false, error: 'dom_reserved' });
    const d1 = await sbGet(env, `motor_domains?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`);
    const d2 = await sbGet(env, `store_domains?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`);
    const d3 = await sbGet(env, `link_domains?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`).catch(() => []);
    const d4 = await sbGet(env, `hissa_domains?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`).catch(() => []);
    if (d1.length || d2.length || d3.length || d4.length) return json(400, { ok: false, error: 'dom_taken' });
    let info = { cname_target: target };
    let cfId = null, mapped = { status: 'pending', cf_status: '', ssl_status: '' };
    if (cfOn) {
      const r = await cfEnsureHostname(env, domain);
      if (r.error) return json(400, { ok: false, error: 'dom_cf', detail: r.error });
      cfId = r.res.id; mapped = mapCf(r.res);
      const ov = r.res.ownership_verification;
      if (ov && ov.name) { info.txt_name = ov.name; info.txt_value = ov.value; }
      // www وبدون www مع بعض: منربط النسخة التانية تلقائياً
      info = await ensureAltHostname(env, domain, info);
      info = await ensureCustomerZone(env, domain, info);
    }
    const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/motor_domains`, {
      method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ site_id: sid, domain, cf_hostname_id: cfId, info, ...mapped })
    });
    if (!ins.ok) {
      if (cfOn && cfId) await cfApi(env, 'DELETE', `/custom_hostnames/${cfId}`);
      if (cfOn && info.alt_hostname_id) await cfApi(env, 'DELETE', `/custom_hostnames/${info.alt_hostname_id}`);
      await dropCustomerZone(env, info);
      return json(500, { ok: false, error: 'dom_save', detail: (await ins.text()).slice(0, 120) });
    }
    return out((await ins.json())[0]);
  }
  if (!existing) return json(404, { ok: false, error: 'dom_none' });
  if (action === 'refresh') {
    let upd = {};
    if (cfOn && existing.cf_hostname_id) {
      const j = await cfApi(env, 'GET', `/custom_hostnames/${existing.cf_hostname_id}`);
      if (!j.success) return json(400, { ok: false, error: 'dom_cf', detail: cfError(j) });
      upd = mapCf(j.result);
      const ov = j.result.ownership_verification, info = { ...(existing.info || {}) };
      if (ov && ov.name) { info.txt_name = ov.name; info.txt_value = ov.value; }
      const vr = (j.result.ssl && j.result.ssl.validation_errors) || j.result.verification_errors || [];
      info.errors = vr.map(x => (x && x.message) || String(x)).slice(0, 3);
      // بيكمّل النسخة التانية (www / بدون www) — كمان للدومينات يلّي انربطت قبل هالميزة
      const info0 = await ensureAltHostname(env, existing.domain, info);
      upd.info = await refreshCustomerZone(env, existing.domain, info0, upd.status === 'active' && (!info0.alt_domain || info0.alt_error || info0.alt_status === 'active'));
    }
    // فحص فعلي: هل الدومين عم يوصل لعنّا؟
    let live = false;
    try {
      const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 6000);
      const r = await fetch('https://' + existing.domain + '/__motor_ping', { signal: ac.signal, redirect: 'manual' });
      clearTimeout(tm);
      live = r.headers.get('x-motor-site') === String(sid);
    } catch (e) {}
    if (live) upd.status = 'active';
    upd.verified_at = (upd.status || existing.status) === 'active' ? (existing.verified_at || new Date().toISOString()) : null;
    await sbPatch(env, `motor_domains?id=eq.${existing.id}`, upd);
    motorDomCache.delete(existing.domain);
    return json(200, { ok: true, domain: { ...existing, ...upd }, cname_target: target, cf: cfOn, live });
  }
  if (action === 'remove') {
    if (cfOn && existing.cf_hostname_id) await cfApi(env, 'DELETE', `/custom_hostnames/${existing.cf_hostname_id}`);
    const altId = existing.info && existing.info.alt_hostname_id;
    if (cfOn && altId) await cfApi(env, 'DELETE', `/custom_hostnames/${altId}`);
    await dropCustomerZone(env, existing.info);
    await fetch(`${env.SUPABASE_URL}/rest/v1/motor_domains?id=eq.${existing.id}`, { method: 'DELETE', headers: sbHeaders(env) });
    motorDomCache.delete(existing.domain);
    if (existing.info && existing.info.alt_domain) motorDomCache.delete(existing.info.alt_domain);
    return out(null);
  }
  return json(400, { ok: false, error: 'bad_op' });
}
const motorDomCache = new Map();
async function resolveMotorDomain(env, ctx, host) {
  const c = motorDomCache.get(host);
  if (c && c.exp > Date.now()) return c.v;
  let row;
  try { row = (await sbGet(env, `motor_domains?domain=eq.${encodeURIComponent(host)}&select=id,site_id,status,motor_sites(slug)&limit=1`))[0]; }
  catch (e) { return c ? c.v : null; }
  const v = row && row.motor_sites && row.motor_sites.slug ? { slug: row.motor_sites.slug, sid: row.site_id } : null;
  if (row && row.status !== 'active' && ctx && ctx.waitUntil) {
    ctx.waitUntil(sbPatch(env, `motor_domains?id=eq.${row.id}`, { status: 'active', verified_at: new Date().toISOString() }));
  }
  motorDomCache.set(host, { v, exp: Date.now() + (v ? 300000 : 60000) });
  return v;
}
async function serveMotorOnDomain(env, request, url, md) {
  if (url.pathname === '/__motor_ping') return new Response('ok', { headers: { 'x-motor-site': md.sid, 'Cache-Control': 'no-store' } });
  if (/\.[a-z0-9]{2,5}$/i.test(url.pathname)) {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return withCache(asset, url.pathname);
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  const res = await env.ASSETS.fetch(new URL('/app-motor.html', url.origin));
  let html = await res.text();
  html = html.replace('<head>', '<head><script>window.MOTOR_SLUG=' + JSON.stringify(md.slug) + ';</script>');
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// ---------- خدمة متجر على دومين الزبون ----------
const domCache = new Map();
async function resolveDomain(env, ctx, host) {
  const c = domCache.get(host);
  if (c && c.exp > Date.now()) return c.slug;
  let row;
  try {
    const rows = await sbGet(env, `store_domains?domain=eq.${encodeURIComponent(host)}&select=id,status,stores(slug)&limit=1`);
    row = rows[0];
  } catch (e) { return c ? c.slug : undefined; }   // خطأ مؤقت: منستعمل آخر قيمة معروفة بدل ما نرجّع 503 لغوغل
  const slug = (row && row.stores && row.stores.slug) || null;
  // وصلنا طلب على هالدومين = Cloudflare فعّله؛ منحدّث الحالة تلقائياً
  if (row && row.status === 'pending' && ctx && ctx.waitUntil) {
    ctx.waitUntil(sbPatch(env, `store_domains?id=eq.${row.id}`, { status: 'active', verified_at: new Date().toISOString() }));
  }
  domCache.set(host, { slug, exp: Date.now() + (slug ? 300000 : 60000) });
  return slug;
}
// بحث بدون أي أثر جانبي (ما بيفعّل دومين pending) — لمعرفة إذا النسخة التانية (www / بدون www) مسجّلة لنفس المتجر
const peekCache = new Map();
async function peekDomain(env, host) {
  const c = peekCache.get(host);
  if (c && c.exp > Date.now()) return c.slug;
  try {
    const rows = await sbGet(env, `store_domains?domain=eq.${encodeURIComponent(host)}&select=stores(slug)&limit=1`);
    const slug = (rows[0] && rows[0].stores && rows[0].stores.slug) || null;
    peekCache.set(host, { slug, exp: Date.now() + 60000 });
    return slug;
  } catch (e) { return null; }
}

// ---------- مسارات المتجر القديم (WooCommerce) ----------
const LEGACY_HOME = /^\/(shop|cart|checkout|my-account|account|wishlist|compare|product-category|product-tag|category|tag|brand|brands|page|blog|store|home)(\/|$)/i;
// سبام مزروع بالموقع القديم (كازينو/قمار/أدوية…): منرجّع 410 Gone مباشرة بدون ما نسأل قاعدة البيانات — بيخلّي غوغل يشيله أسرع
const SPAM_PATH = /(^|-)(casino|casinos|poker|pokies|pokie|slot|slots|roulette|blackjack|gambling|gamble|betting|jackpot|baccarat|sportsbook|lottery|spins|deposit|australia|payday|viagra|cialis)(-|$)/i;
const storeIdCache = new Map();
async function storeIdOf(env, slug) {
  const c = storeIdCache.get(slug);
  if (c && c.exp > Date.now()) return c.id;
  const r = await sbGet(env, `stores?slug=eq.${encodeURIComponent(slug)}&select=id&limit=1`);
  const id = (r[0] && r[0].id) || null;
  if (id) storeIdCache.set(slug, { id, exp: Date.now() + 300000 });
  return id;
}
function slugWords(s) {
  let t = String(s || ''); try { t = decodeURIComponent(t); } catch (e) {}
  return t.toLowerCase().replace(/['\u2019]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
// بيحاول يلاقي المنتج الجديد من اسم المنتج بالرابط القديم (/product/اسم-المنتج/)
async function findProductBySlug(env, storeSlug, words, strict) {
  const sid = await storeIdOf(env, storeSlug); if (!sid || !words.length) return null;
  const pat = encodeURIComponent('*' + words.slice(0, 8).join('*') + '*');
  const rows = await sbGet(env, `store_products?store_id=eq.${sid}&is_active=eq.true&or=(name_en.ilike.${pat},name_ar.ilike.${pat})&select=id,name_en,name_ar&limit=10`);
  const want = words.join('-');
  for (const r of rows) for (const n of [r.name_en, r.name_ar]) if (n && slugWords(n).join('-') === want) return r.id;
  if (!strict || !rows.length) return null;
  rows.sort((a, b) => Math.min((a.name_en || 'x'.repeat(999)).length, (a.name_ar || 'x'.repeat(999)).length) - Math.min((b.name_en || 'x'.repeat(999)).length, (b.name_ar || 'x'.repeat(999)).length));
  return rows[0].id;
}
// بيرجّع: id المنتج | 'home' (صفحة وظيفية قديمة: سلة/حسابي/تصنيف…) | null (ما في مقابل → 404 حقيقي)
async function legacyRoute(env, storeSlug, path) {
  const segs = path.split('/').filter(Boolean); if (!segs.length) return null;
  const isProd = ['product', 'products', 'item', 'shop'].includes(segs[0].toLowerCase()) && segs.length >= 2;
  if (!isProd && LEGACY_HOME.test(path)) return 'home';
  const words = slugWords(segs[segs.length - 1]);
  if (!isProd && SPAM_PATH.test(words.join('-'))) return 'gone';
  if (words.length < (isProd ? 1 : 2)) return null;
  try { return await findProductBySlug(env, storeSlug, words, isProd); } catch (e) { return null; }
}

// ---------- Sitemap / robots / SEO لكل متجر ----------
function xmlEsc(v) { return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function attrEsc(v) { return xmlEsc(v == null ? '' : v); }
function plainText(h, n) { return String(h || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n || 160); }
function imgPath(u) { const m = String(u || '').match(/\/storage\/v1\/object\/public\/(.+)$/); return m ? '/img/' + m[1] : String(u || ''); }

// base: عنوان صفحة المتجر الرئيسية (دومين خاص: https://host/ — المنصة: https://host/portal-store/slug)
async function storeSitemap(env, slug, base) {
  const txt = (st, m) => new Response(m, { status: st, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  try {
    const rows = await sbGet(env, `stores?slug=eq.${encodeURIComponent(slug)}&select=id&limit=1`);
    if (!rows[0]) return txt(404, 'Store not found');
    // Supabase بيقطع الرد عند 1000 صف — منجيب على دفعات لحد ما نخلّص (حد غوغل 50,000 رابط)
    const ids = [];
    for (let off = 0; off < 50000; off += 1000) {
      const part = await sbGet(env, `store_products?store_id=eq.${rows[0].id}&is_active=eq.true&select=id&order=sort.asc,id.asc&limit=1000&offset=${off}`);
      part.forEach(p => ids.push(p.id));
      if (part.length < 1000) break;
    }
    const day = new Date().toISOString().slice(0, 10);
    const urls = [`<url><loc>${xmlEsc(base)}</loc><lastmod>${day}</lastmod><changefreq>daily</changefreq><priority>1.0</priority></url>`]
      .concat(ids.map(id => `<url><loc>${xmlEsc(base + '?p=' + id)}</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>`));
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' + urls.join('\n') + '\n</urlset>\n';
    return new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  } catch (e) {
    console.error('sitemap error', e);
    return txt(503, 'Sitemap temporarily unavailable');
  }
}

// عنوان ووصف وصورة المشاركة + canonical (+ JSON-LD للمنتج) ليشوفها غوغل وواتساب بدون تشغيل الجافاسكربت
async function storeHead(env, url, slug, primaryHost, data) {
  // بيانات المتجر والمنتجات غالباً وصلتنا أصلاً من storePublicData (مخبّأة) — منستعملها مباشرة
  // بدل ما نعمل طلبين إضافيين لقاعدة البيانات بكل زيارة. منرجع لطلب حيّ بس لو هالبيانات مش متوفرة.
  let st = data && data.ok && data.store;
  if (!st) st = (await sbGetTO(env, `stores?slug=eq.${encodeURIComponent(slug)}&select=id,name,tagline,seo_title,seo_desc,logo_url,og_image,currency_code&limit=1`, 2500))[0];
  if (!st) return null;
  const origin = url.origin, cOrigin = primaryHost ? 'https://' + primaryHost : origin, canonBase = cOrigin + (url.pathname.replace(/\/+$/, '') || '/');
  let title = st.seo_title || st.name || 'Store', desc = st.seo_desc || st.tagline || '', image = st.og_image || st.logo_url || '', canon = canonBase, ld = '';
  const pid = url.searchParams.get('p');
  if (pid && /^[0-9a-f-]{36}$/i.test(pid)) {
    const fromList = data && Array.isArray(data.products) && data.products.filter(x => x.id === pid)[0];
    const pr = fromList || (await sbGetTO(env, `store_products?id=eq.${pid}&store_id=eq.${st.id}&is_active=eq.true&select=name_ar,name_en,desc_ar,desc_en,price,image_url,brand,sku&limit=1`, 2500))[0];
    if (pr) {
      const nm = pr.name_en || pr.name_ar;
      title = nm + ' | ' + (st.name || '');
      desc = plainText(pr.desc_en || pr.desc_ar, 160) || desc;
      if (pr.image_url) image = pr.image_url;
      canon = canonBase + '?p=' + pid;
      ld = '<script type="application/ld+json">' + JSON.stringify({
        '@context': 'https://schema.org', '@type': 'Product', name: nm, description: desc,
        image: image ? [origin + imgPath(image)] : undefined, sku: pr.sku || undefined,
        brand: pr.brand ? { '@type': 'Brand', name: pr.brand } : undefined,
        offers: { '@type': 'Offer', price: String(pr.price), priceCurrency: st.currency_code || 'USD', availability: 'https://schema.org/InStock', url: canon }
      }).replace(/</g, '\\u003c') + '</script>';
    }
  }
  if (!desc) desc = [st.name, st.tagline].filter(Boolean).join(' — ') || title;
  const tags = [
    desc ? `<meta name="description" content="${attrEsc(desc)}">` : '',
    `<link rel="canonical" href="${attrEsc(canon)}">`,
    `<meta property="og:title" content="${attrEsc(title)}">`,
    desc ? `<meta property="og:description" content="${attrEsc(desc)}">` : '',
    image ? `<meta property="og:image" content="${attrEsc(origin + imgPath(image))}">` : '',
    `<meta property="og:url" content="${attrEsc(canon)}">`, ld
  ].join('\n');
  return { title: `<title>${xmlEsc(title)}</title>`, tags };
}

// نسخة مخبّأة من store_public (15 ثانية بالـ isolate + stale-on-error) — بتتخدم من نفس دومين المتجر بدل رحلة CORS لـ Supabase
const spCache = new Map();
// بيانات المتجر: ذاكرة الـisolate (15ث) + كاش Cloudflare المشترك بكل مركز بيانات.
// Cloudflare بيشغّل نسخ كتير من الـworker، وكل وحدة ذاكرتها فاضية بالبداية — بدون الكاش المشترك
// أغلب الزوار (وغوغل) كانوا يستنّوا Supabase كل مرة (1–3 ثواني). هلق: منرجّع النسخة المحفوظة فوراً
// ومنجدّدها بالخلفية إذا صار عمرها أكتر من 15 ثانية — تعديل بلوحة التحكم (سعر، تخفيض، مخزون...) بيبين عالموقع خلال 15 ثانية تقريباً.
const SP_FRESH = 15000, SP_STALE = 3600000;
function spKey(slug) { return new Request('https://sp-cache.libanapps.internal/v1/' + encodeURIComponent(slug)); }
async function spFetch(env, slug) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/store_public`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ p_slug: slug })
  });
  if (!r.ok) throw new Error('sp ' + r.status);
  const text = await r.text(), data = JSON.parse(text);
  const e = { t: Date.now(), text, data };
  if (spCache.size > 200) spCache.clear();
  spCache.set(slug, e);
  try {
    await caches.default.put(spKey(slug), new Response(text, { headers: {
      'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + (SP_STALE / 1000), 'X-SP-Time': String(e.t) } }));
  } catch (er) { /* بدون كاش مشترك — منكمّل */ }
  return e;
}
const spInflight = new Map();
function spRefresh(env, slug) {
  if (spInflight.has(slug)) return spInflight.get(slug);
  const pr = spFetch(env, slug).finally(() => spInflight.delete(slug));
  spInflight.set(slug, pr);
  return pr;
}
async function storePublicData(env, slug, ctx) {
  const now = Date.now(), hit = spCache.get(slug);
  if (hit && now - hit.t < SP_FRESH) return hit;
  // كاش Cloudflare المشترك
  if (!hit) {
    try {
      const c = await caches.default.match(spKey(slug));
      if (c) {
        const t = Number(c.headers.get('X-SP-Time')) || 0, text = await c.text();
        if (now - t < SP_STALE) {
          const e = { t, text, data: JSON.parse(text) };
          spCache.set(slug, e);
          if (now - t >= SP_FRESH) { const pr = spRefresh(env, slug).catch(() => null); if (ctx && ctx.waitUntil) ctx.waitUntil(pr); }
          return e;
        }
      }
    } catch (er) { /* منكمّل لـSupabase */ }
  } else if (now - hit.t < SP_STALE) {
    // نسخة قديمة بالذاكرة: منرجّعها فوراً ومنجدّد بالخلفية
    const pr = spRefresh(env, slug).catch(() => null); if (ctx && ctx.waitUntil) ctx.waitUntil(pr);
    return hit;
  }
  try { return await spRefresh(env, slug); }
  catch (e) {
    if (hit && now - hit.t < 600000) return hit;
    return null;
  }
}
// ---------- llms.txt: ملخّص المتجر لأدوات الذكاء الاصطناعي (llmstxt.org) ----------
async function storeLlms(env, slug, base, ctx) {
  const txt = (st, m) => new Response(m, { status: st, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  const e = await storePublicData(env, slug, ctx);
  if (!e || !e.data || !e.data.ok) return txt(503, 'Temporarily unavailable');
  const d = e.data, st = d.store || {}, P = d.products || [], C = d.categories || [];
  const one = v => String(v || '').replace(/\s+/g, ' ').trim();
  const nm = x => one(x.name_en || x.name_ar || x.name);
  const lines = ['# ' + one(st.name || slug), ''];
  const about = one(st.seo_desc || st.tagline);
  lines.push('> ' + (about || ('Online store ' + one(st.name) + ' — ' + P.length + ' products, order online with delivery.')), '');
  const info = [];
  if (st.phone) info.push('Phone: ' + one(st.phone));
  if (st.whatsapp) info.push('WhatsApp: https://wa.me/' + String(st.whatsapp).replace(/\D/g, ''));
  if (st.currency_code) info.push('Currency: ' + one(st.currency_code));
  if (info.length) lines.push(...info, '');
  lines.push('## Store', '', `- [Home](${base}): all categories and products`, `- [Sitemap](${base}sitemap.xml): every product page`, '');
  const top = C.filter(c => !c.parent_id).slice(0, 40);
  if (top.length) lines.push('## Categories', '', ...top.map(c => `- ${nm(c)}${c.name_ar && c.name_en ? ' (' + one(c.name_ar) + ')' : ''}`), '');
  const feat = P.filter(p => p.is_hot || p.is_new).concat(P).filter((p, i, a) => a.indexOf(p) === i).slice(0, 60);
  if (feat.length) lines.push('## Products', '', ...feat.map(p => `- [${nm(p)}](${base}?p=${p.id}): ${p.price} ${one(st.currency_code || '')}`.trim()), '');
  return txt(200, lines.join('\n'));
}

// ---------- نسخة خفيفة من بيانات المتجر لأول رسم للصفحة ----------
//  الصفحة الرئيسية بتحتاج بس: الأقسام (Hot / جديد / أحدث المنتجات)، أول صفحة من الشبكة،
//  صورة لكل تصنيف، وعدد منتجات كل تصنيف. الباقي (~900 منتج) بينزل بالخلفية بعد ما تبين الصفحة.
function storeLite(d, pid) {
  const P = d.products || [], C = d.categories || [], st = d.store || {};
  const cfg = k => (st.section_settings && st.section_settings[k]) || {};
  const num = (v, lo, hi, def) => { const n = Number(v); return n > 0 ? Math.max(lo, Math.min(hi, n)) : def; };
  const electro = st.theme === 'electro';
  const keep = new Set(), add = p => keep.add(p.id);
  // نفس الأعداد اللي بترسمها الصفحة بكل قسم — حتى ما يتغيّر طول الصفحة لما توصل كل المنتجات
  P.filter(p => p.is_hot).slice(0, num(cfg('hot').count, 2, 48, 48)).forEach(add);
  P.filter(p => p.is_new).slice(0, electro ? num(cfg('new').count, 4, 48, 16) : num(cfg('new').count, 2, 24, 12)).forEach(add);
  if (electro) P.filter(p => !p.is_new).slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || ((b.sort || 0) - (a.sort || 0)))
    .slice(0, num(cfg('latest').count, 4, 48, 16)).forEach(add);
  if (!electro) P.slice(0, 24).forEach(add);           // أول صفحة من الشبكة (بثيم Electro الشبكة مخفية بالرئيسية)
  // عدد منتجات كل تصنيف (مع فروعه) — نفس حساب catCount بالصفحة
  const byId = {}, kids = {};
  C.forEach(c => { byId[c.id] = c; });
  C.forEach(c => { if (c.parent_id && byId[c.parent_id]) (kids[c.parent_id] = kids[c.parent_id] || []).push(c.id); });
  const pc = p => (p.category_ids && p.category_ids.length) ? p.category_ids : (p.category_id ? [p.category_id] : []);
  const counts = {};
  C.forEach(c => {
    const ids = new Set([c.id]), q = [c.id]; let g = 0;
    while (q.length && g++ < 80) (kids[q.shift()] || []).forEach(k => { if (!ids.has(k)) { ids.add(k); q.push(k); } });
    let n = 0, first = null;
    for (const p of P) if (pc(p).some(x => ids.has(x))) { n++; if (!first) first = p; }
    counts[c.id] = n;
    if (first && !c.image_url && (!c.parent_id || !byId[c.parent_id])) add(first);   // صورة بطاقة التصنيف
  });
  // الكرت بيحتاج صورة تانية وحدة ومواصفتين بس؛ المنتج المطلوب بالرابط (?p=) بيضل كامل
  const slim = p => {
    if (p.id === pid) return p;
    const o = Object.assign({}, p, { _lt: 1 });
    if (Array.isArray(o.images)) o.images = o.images.slice(0, 1);
    if (Array.isArray(o.specs)) o.specs = o.specs.slice(0, 2);
    delete o.attrs; delete o.video_url; delete o.ext_id; delete o.opt_label;
    return o;
  };
  if (pid) P.filter(p => p.id === pid).forEach(add);
  return Object.assign({}, d, { products: P.filter(p => keep.has(p.id)).map(slim), lite: true, cat_counts: counts, total_products: P.length });
}

async function storePublicResponse(env, slug, url, ctx) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return new Response('Not found', { status: 404 });
  const e = await storePublicData(env, slug, ctx);
  if (!e) return new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '5', 'Cache-Control': 'no-store' } });
  if (url && url.searchParams.get('lite') && e.data && e.data.ok && Array.isArray(e.data.products)) {
    const pid = url.searchParams.get('p');
    let txt;
    try {
      if (pid && /^[0-9a-f-]{36}$/i.test(pid)) txt = JSON.stringify(storeLite(e.data, pid));
      else txt = e.liteText || (e.liteText = JSON.stringify(storeLite(e.data)));
    } catch (er) { txt = e.text; }    // أي خطأ: منرجّع النسخة الكاملة — الصفحة بتشتغل فيها عادي
    return new Response(txt, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=30, stale-while-revalidate=300', 'X-Robots-Tag': 'noindex' } });
  }
  return new Response(e.text, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=30, stale-while-revalidate=300', 'X-Robots-Tag': 'noindex' } });
}

async function serveStore(env, url, slug, primaryHost, ctx) {
  const res = await env.ASSETS.fetch(new URL('/store.html', url.origin));
  let html = await res.text();
  const spUrl = url.pathname.startsWith('/portal-store/') ? '/portal-store/' + encodeURIComponent(slug) + '/_sp.json' : '/_sp.json';
  html = html.replace('<!--STORE_BOOT-->', '<!--SPD--><script>window.__STORE_SLUG__=' + JSON.stringify(slug) + ';window.__SP_URL__=' + JSON.stringify(spUrl) + ';</script>');
  let e = null;
  try { // preload لصورة أول سلايد (عنصر الـ LCP) عشان تنطلب من أول الصفحة مش بعد ما توصل البيانات
    e = await Promise.race([storePublicData(env, slug, ctx), new Promise(r => setTimeout(() => r(null), 700))]); // ما بنأخّر الصفحة أكتر من 0.7ث لو الكاش بارد
    // بيانات أول شاشة جوّا الصفحة نفسها — بتوفّر طلب كامل قبل ما يبين أي شي (الكاملة بتنزل بالخلفية متل قبل)
    if (e && e.data && e.data.ok && Array.isArray(e.data.products)) {
      const pid = url.searchParams.get('p');
      let lt = null;
      try { lt = (pid && /^[0-9a-f-]{36}$/i.test(pid)) ? JSON.stringify(storeLite(e.data, pid)) : (e.liteText || (e.liteText = JSON.stringify(storeLite(e.data)))); } catch (er) { lt = null; }
      if (lt) {
        const safe = lt.replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
        html = html.replace('<!--SPD-->', () => '<script>window.__SPD__=' + safe + ';</script>');
      }
    }
    const s0 = e && e.data && e.data.ok && (e.data.slides || [])[0];
    const r0 = s0 && s0.image_url ? imgPath(s0.image_url) : '';
    if (r0.startsWith('/img/')) {
      const ws = [640, 1024, 1600];
      html = html.replace('</head>', () => `<link rel="preload" as="image" fetchpriority="high" href="${attrEsc(r0 + '?w=1024')}" imagesrcset="${attrEsc(ws.map(w => r0 + '?w=' + w + ' ' + w + 'w').join(', '))}" imagesizes="100vw">\n</head>`);
    }
  } catch (er) { /* بدون preload */ }
  try {
    // منمرر بيانات المتجر يلي وصلتنا فوق (عادةً مخبّأة) لـstoreHead بدل ما يعمل طلبين إضافيين
    // لقاعدة البيانات بكل زيارة فقط لبناء وسوم الـSEO — هاد كان السبب الرئيسي وراء البطء المتقطّع.
    const h = await storeHead(env, url, slug, primaryHost, e && e.data);
    if (h) html = html.replace('<title>Store</title>', () => h.title).replace('</head>', () => h.tags + '\n</head>');
  } catch (er) { /* بلا SEO إضافي لو فشلت القراءة — المتجر بيشتغل عادي */ }
  // 20ث كاش بالمتصفح/الحافة: بيتفادى تحميل الصفحة كاملة (200+ كيلوبايت) من جديد بزيارات متكرّرة
  // قريبة (رجوع للخلف، فتح نفس الصفحة بتاب تاني)، وبنفس هامش التحديث يلي بيانات المتجر أصلاً
  // بتتحمّل عليه (SP_FRESH = 60ث) فما في خطر تعرض بيانات قديمة بشكل ملحوظ.
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=20, stale-while-revalidate=120' }
  });
}

// ---------- سياسة التخزين المؤقت ----------
//  HTML: المتصفح يسأل السيرفر كل مرة (no-cache) — التعديلات تصل فوراً
//  الصور والخطوط: تُخزَّن طويلاً — لا تتغيّر عادةً
//  CSS/JS: تُخزَّن ساعة مع إعادة تحقق
function withCache(res, pathname) {
  const h = new Headers(res.headers);
  let rule;
  if (/\.(png|jpe?g|gif|webp|svg|ico|woff2?|ttf)$/i.test(pathname)) {
    rule = 'public, max-age=604800';                       // أسبوع
  } else if (/\.(css|js)$/i.test(pathname)) {
    rule = 'public, max-age=3600, must-revalidate';         // ساعة
  } else {
    rule = 'no-cache';                                      // HTML وكل ما عداه
  }
  h.set('Cache-Control', rule);
  return new Response(res.body, { status: res.status, headers: h });
}

// ============================================================
//  اشتراك نظام التوصيل ومقاعد الموظفين — دفع Whish من لوحة المطعم
//  أرقام العمليات (addon_purchases) بتبلّش من 900000001 = externalId
// ============================================================
async function addonRow(env, id) {
  const rows = await sbGet(env, `addon_purchases?id=eq.${Number(id)}&select=*,restaurants(slug)&limit=1`);
  return rows[0];
}
async function addonProvision(env, id, txn) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/provision_addon`, {
    method: 'POST',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_id: Number(id), p_txn: txn || null })
  });
  if (!r.ok) { const t = await r.text(); console.error('provision_addon failed', t); throw new Error(t.slice(0, 120)); }
  return r.json();
}
function amountOk(w, got, want, cur) {
  if (got === undefined || got === null || got === '') return true;   // Whish أحياناً ما بيرجّع المبلغ
  const g = Number(got);
  return w.client.validateAmount(g, want, cur || 'USD') || (isFinite(g) && g >= want - 0.01);
}
async function addonPay(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  let p = await addonRow(env, body.id);
  if (!p) return json(404, { error: 'purchase not found' });
  if (p.user_id !== me.id) return json(403, { error: 'not allowed' });
  if (p.status === 'paid') return json(400, { error: 'مدفوعة مسبقاً' });

  // رابط Whish صالح لمرة وحدة — إعادة المحاولة بدها رقم عملية جديد
  if (p.status === 'awaiting_payment') {
    const clone = await fetch(`${env.SUPABASE_URL}/rest/v1/addon_purchases`, {
      method: 'POST',
      headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ user_id: p.user_id, restaurant_id: p.restaurant_id, kind: p.kind, seat_id: p.seat_id,
                             seat_ids: p.seat_ids, qty: p.qty, days: p.days, amount_usd: p.amount_usd })
    });
    if (clone.ok) {
      const made = await clone.json();
      if (made && made[0]) {
        await sbPatch(env, `addon_purchases?id=eq.${p.id}`, { status: 'cancelled' });
        made[0].restaurants = p.restaurants; p = made[0];
      }
    }
  }

  const w = await platformWhish(env);
  if (!w) return json(400, { error: 'الدفع الإلكتروني غير مفعّل حاليًا — تواصل معنا' });
  const site = env.WEBSITE_URL;
  const slug = (p.restaurants && p.restaurants.slug) || '';
  const back = `${site}/${encodeURIComponent(slug)}/admin`;
  const label = { delivery: 'Delivery system', seat_new: 'Driver seat', seat_renew: 'Driver seat renewal', renew_all: 'Delivery renewal' }[p.kind] || p.kind;
  try {
    const res = await w.client.createPayment({
      amount: Number(p.amount_usd), currency: 'USD',
      invoice: `LibanApps — ${label} #${p.id}`,
      externalId: Number(p.id),
      successCallbackUrl: `${site}/api/addon/callback-success`,
      failureCallbackUrl: `${site}/api/addon/callback-failure`,
      successRedirectUrl: `${back}?addon=${p.id}`,
      failureRedirectUrl: `${back}?addon_failed=${p.id}`
    });
    if (!res.success) {
      console.error('addon whish rejected', JSON.stringify(res));
      return json(400, { error: (res.dialog && res.dialog.message) || 'رفضت بوابة الدفع العملية' });
    }
    await sbPatch(env, `addon_purchases?id=eq.${p.id}`, { status: 'awaiting_payment' });
    return json(200, { collectUrl: await payPageUrl(env, 'addon', p.id, res.collectUrl, `/${encodeURIComponent(slug)}/admin?addon=${p.id}`, `/${encodeURIComponent(slug)}/admin?addon_failed=${p.id}`) });
  } catch (e) {
    console.error('addon pay failed', JSON.stringify(e, Object.getOwnPropertyNames(e)));
    return json(502, { error: 'بوابة الدفع: ' + ((e && e.dialog && e.dialog.message) || (e && (e.code || e.message)) || '') });
  }
}
async function addonVerify(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  let body; try { body = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  const p = await addonRow(env, body.id);
  if (!p) return json(404, { error: 'purchase not found' });
  if (p.user_id !== me.id) {
    const adm = await adminRows(env, request);
    if (!adm.length) return json(403, { error: 'not allowed' });
  }
  if (p.status === 'paid') return json(200, { ok: true, already: true, kind: p.kind });
  const w = await platformWhish(env);
  if (!w) return json(400, { error: 'الدفع الإلكتروني غير مفعّل' });
  let st;
  try { st = await w.client.getPaymentStatus('USD', Number(p.id)); }
  catch (e) { console.error('addon verify failed', e); return json(502, { error: 'تعذّر التحقق من الدفعة لدى Whish' }); }
  if (st.collectStatus !== 'success') return json(200, { ok: false, status: st.collectStatus || 'pending' });
  if (!amountOk(w, st.amount, Number(p.amount_usd), 'USD')) return json(400, { error: 'المبلغ غير مطابق' });
  try { await addonProvision(env, p.id, st.transactionId); }
  catch (e) { return json(500, { error: 'تعذّر التفعيل: ' + e.message }); }
  return json(200, { ok: true, activated: true, kind: p.kind });
}
async function addonCallbackSuccess(request, env) {
  const { externalId, currency } = parseCallbackUrl(request.url) || {};
  if (!externalId) return json(400, { error: 'malformed callback' });
  const p = await addonRow(env, externalId);
  if (!p) return json(404, { error: 'unknown purchase' });
  if (p.status === 'paid') return json(200, { ok: true, already: true });
  const w = await platformWhish(env);
  if (!w) return json(400, { error: 'no platform credentials' });
  let st;
  try { st = await w.client.getPaymentStatus(currency || 'USD', Number(externalId)); }
  catch (e) { return json(502, { error: 'status check failed' }); }
  if (st.collectStatus !== 'success') return json(400, { error: 'not confirmed' });
  if (!amountOk(w, st.amount, Number(p.amount_usd), currency)) return json(400, { error: 'amount mismatch' });
  try { await addonProvision(env, p.id, st.transactionId); } catch (e) { return json(500, { error: 'provision failed' }); }
  return json(200, { ok: true });
}
async function addonCallbackFailure(request, env) {
  const { externalId } = parseCallbackUrl(request.url) || {};
  if (!externalId) return json(400, { error: 'malformed callback' });
  // رابط الفشل يمكن لأي أحد استدعاؤه — لا نغيّر الحالة هنا؛ التأكيد يتم فقط بسؤال Whish في مسار النجاح/التحقق
  return json(200, { ok: true });
}

// ============================================================
//  استقبال مواقع أجهزة التتبع
//  بيقبل: تطبيق Traccar Client (القديم والجديد) · Traccar Server forward
//         · أي جهاز GPS بيبعت HTTP بصيغة OsmAnd أو JSON
// ============================================================
function numOr(v) { const n = Number(v); return (v === null || v === undefined || v === '' || !isFinite(n)) ? null : n; }
function parseFix(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  let d;
  if (isFinite(n)) d = new Date(n > 1e12 ? n : n * 1000);   // ثواني أو ميلي ثانية
  else d = new Date(String(v));
  return isNaN(d.getTime()) ? null : d.toISOString();
}
async function trackPush(request, env, url) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return json(500, { error: 'server not configured' });
  const q = Object.fromEntries(url.searchParams);
  let p = { ...q }, j = null;

  if (request.method === 'POST') {
    const ct = (request.headers.get('content-type') || '').toLowerCase();
    const raw = await request.text();
    if (raw.length > 20000) return json(413, { error: 'too large' });
    if (ct.includes('json') || /^\s*[\[{]/.test(raw)) {
      try { j = JSON.parse(raw); } catch { return json(400, { error: 'bad json' }); }
      if (Array.isArray(j)) j = j[j.length - 1] || {};
    } else if (raw) {
      Object.assign(p, Object.fromEntries(new URLSearchParams(raw)));
    }
  }

  let id, lat, lng, kmh = null, heading = null, battery = null, fix = null;

  if (j && j.location && j.location.coords) {
    // Traccar Client الجديد (v9+): السرعة بالمتر/ثانية
    const c = j.location.coords;
    id = j.device_id || j.id || p.id;
    lat = numOr(c.latitude); lng = numOr(c.longitude);
    const ms = numOr(c.speed); kmh = ms !== null && ms >= 0 ? ms * 3.6 : null;
    heading = numOr(c.heading);
    const lvl = j.location.battery && numOr(j.location.battery.level);
    battery = lvl !== null && lvl !== undefined && lvl >= 0 ? (lvl <= 1 ? lvl * 100 : lvl) : null;
    fix = parseFix(j.location.timestamp);
  } else if (j && j.position) {
    // Traccar Server forward (json): السرعة بالعقدة
    const ps = j.position, dv = j.device || {};
    id = dv.uniqueId || p.id;
    lat = numOr(ps.latitude); lng = numOr(ps.longitude);
    const kn = numOr(ps.speed); kmh = kn !== null ? kn * 1.852 : null;
    heading = numOr(ps.course);
    battery = ps.attributes ? numOr(ps.attributes.batteryLevel) : null;
    fix = parseFix(ps.fixTime || ps.deviceTime);
  } else {
    // OsmAnd (Traccar Client القديم وأغلب الأجهزة): السرعة بالعقدة
    const s = j ? { ...p, ...j } : p;
    id = s.id || s.deviceid || s.device_id || s.imei;
    lat = numOr(s.lat ?? s.latitude); lng = numOr(s.lon ?? s.lng ?? s.longitude);
    if (s.speed_kmh !== undefined) kmh = numOr(s.speed_kmh);
    else { const kn = numOr(s.speed); kmh = kn !== null ? kn * 1.852 : null; }
    heading = numOr(s.bearing ?? s.heading ?? s.course);
    battery = numOr(s.batt ?? s.battery);
    fix = parseFix(s.timestamp ?? s.time ?? s.fixtime);
  }

  if (!id || lat === null || lng === null) return json(400, { error: 'missing id/lat/lon' });

  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/device_ping`, {
    method: 'POST',
    headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      p_identifier: String(id).slice(0, 64), p_key: String(p.key || (j && j.key) || ''),
      p_lat: lat, p_lng: lng,
      p_speed_kmh: kmh === null ? null : Math.round(kmh * 10) / 10,
      p_heading: heading, p_battery: battery, p_fix_at: fix
    })
  });
  if (!r.ok) { console.error('device_ping', r.status, await r.text()); return json(500, { error: 'db error' }); }
  const result = await r.json();
  // منرجّع 200 دايماً لحتى التطبيق ما يضل يعيد نفس النقطة بلا نهاية
  return json(200, { result });
}

// META-ADS-BEGIN
// ============================================================
//  إعلانات Meta — ربط حساب الإعلانات وعرض التقارير (ads_read)
//  التوكن مشفّر بقاعدة البيانات وما بيوصل للمتصفح أبداً
// ============================================================
function metaGraph(env) { return 'https://graph.facebook.com/' + (env.META_GRAPH_VERSION || 'v26.0'); }
function metaReady(env) { return !!(env.META_APP_ID && env.META_APP_SECRET); }
function metaRedirect(env) { return (env.WEBSITE_URL || 'https://libanapps.com') + '/api/meta-ads/callback'; }
function metaB64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function metaUnb64(s) {
  const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(b, c => c.charCodeAt(0));
}
async function metaHmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}
function metaSame(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
async function metaAesKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.META_APP_SECRET + ':meta-ads-token'));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function metaEncrypt(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await metaAesKey(env), new TextEncoder().encode(text));
  return metaB64(iv) + '.' + metaB64(ct);
}
async function metaDecrypt(env, enc) {
  const [iv, ct] = String(enc).split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: metaUnb64(iv) }, await metaAesKey(env), metaUnb64(ct));
  return new TextDecoder().decode(pt);
}
// نداء Graph — الخطأ الحقيقي من Meta بيوصل للواجهة، ما بينبلع
async function metaCall(env, path, params, token) {
  const u = new URL(metaGraph(env) + path);
  for (const k in (params || {})) u.searchParams.set(k, params[k]);
  if (token) {
    u.searchParams.set('access_token', token);
    u.searchParams.set('appsecret_proof', Array.from(await metaHmac(env.META_APP_SECRET, token)).map(b => b.toString(16).padStart(2, '0')).join(''));
  }
  const r = await fetch(u.toString());
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = new Error((j.error && j.error.message) || ('Meta ' + r.status));
    e.metaCode = j.error && j.error.code;
    throw e;
  }
  return j;
}
function metaFail(e) {
  // 190 = التوكن انتهى أو انلغى — لازم يعيد الربط
  if (e.metaCode === 190) return json(401, { error: 'انتهى ربط حساب فيسبوك — أعد الربط', reconnect: true });
  return json(502, { error: 'Meta: ' + e.message, meta_code: e.metaCode || null });
}
async function metaConnection(env, userId) {
  const rows = await sbGet(env, `meta_ads_connections?user_id=eq.${encodeURIComponent(userId)}&select=fb_name,token_enc,token_expires_at&limit=1`);
  return rows[0] || null;
}
async function metaToken(env, conn) {
  try { return await metaDecrypt(env, conn.token_enc); }
  catch { const e = new Error('token'); e.metaCode = 190; throw e; }
}
async function metaAdsConnect(request, env) {
  if (!metaReady(env)) return json(503, { error: 'ربط Meta غير مفعّل بعد على الخادم' });
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  const nonce = metaB64(crypto.getRandomValues(new Uint8Array(18)));
  const payload = metaB64(new TextEncoder().encode(JSON.stringify({ u: me.id, n: nonce, e: Date.now() + 600000 })));
  const state = payload + '.' + metaB64(await metaHmac(env.META_APP_SECRET, payload));
  const u = new URL('https://www.facebook.com/' + (env.META_GRAPH_VERSION || 'v26.0') + '/dialog/oauth');
  u.searchParams.set('client_id', env.META_APP_ID);
  u.searchParams.set('redirect_uri', metaRedirect(env));
  u.searchParams.set('state', state);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'ads_read');
  // الكوكي بيربط الموافقة بنفس المتصفح اللي بدأ الربط — حتى ما حدا يبعت رابط ربط لغيرو
  return new Response(JSON.stringify({ url: u.toString() }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'Set-Cookie': `la_meta_nonce=${nonce}; Path=/api/meta-ads; Max-Age=600; HttpOnly; Secure; SameSite=Lax`
    }
  });
}
async function metaAdsCallback(request, env, url) {
  const back = (q) => new Response(null, { status: 302, headers: {
    Location: '/account?ads=1&' + q + '#adsCard', 'Cache-Control': 'no-store',
    'Set-Cookie': 'la_meta_nonce=; Path=/api/meta-ads; Max-Age=0; HttpOnly; Secure; SameSite=Lax'
  } });
  const fail = (reason) => back('meta_error=' + encodeURIComponent(reason));
  if (!metaReady(env)) return fail('not_configured');
  if (url.searchParams.get('error')) return fail('denied');
  const [payload, sig] = String(url.searchParams.get('state') || '').split('.');
  if (!payload || !sig) return fail('bad_state');
  let st;
  try {
    if (!metaSame(metaUnb64(sig), await metaHmac(env.META_APP_SECRET, payload))) return fail('bad_state');
    st = JSON.parse(new TextDecoder().decode(metaUnb64(payload)));
  } catch { return fail('bad_state'); }
  const cookie = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)la_meta_nonce=([^;]+)/);
  if (!st.e || st.e < Date.now() || !cookie || cookie[1] !== st.n) return fail('bad_state');
  const code = url.searchParams.get('code');
  if (!code) return fail('denied');
  try {
    const short = await metaCall(env, '/oauth/access_token', {
      client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, redirect_uri: metaRedirect(env), code
    });
    const long = await metaCall(env, '/oauth/access_token', {
      grant_type: 'fb_exchange_token', client_id: env.META_APP_ID, client_secret: env.META_APP_SECRET, fb_exchange_token: short.access_token
    });
    const who = await metaCall(env, '/me', { fields: 'id,name' }, long.access_token);
    const r = await sbPost(env, 'meta_ads_connections?on_conflict=user_id', {
      user_id: st.u, fb_user_id: who.id, fb_name: who.name || '',
      token_enc: await metaEncrypt(env, long.access_token),
      token_expires_at: long.expires_in ? new Date(Date.now() + long.expires_in * 1000).toISOString() : null,
      updated_at: new Date().toISOString()
    }, 'resolution=merge-duplicates,return=minimal');
    if (!r.ok) {
      console.error('meta_ads save', r.status, await r.text());
      return fail('db');
    }
  } catch (e) {
    console.error('meta_ads callback', e.message);
    return fail('meta');
  }
  return back('meta=connected');
}
async function metaAdsStatus(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  const base = { configured: metaReady(env), public: env.META_ADS_PUBLIC === '1' };
  let conn;
  try { conn = await metaConnection(env, me.id); }
  catch { return json(500, { ...base, error: 'تعذّرت قراءة بيانات الربط — تأكد من تشغيل ملف upgrade-meta-ads.sql' }); }
  if (!conn) return json(200, { ...base, connected: false });
  return json(200, { ...base, connected: true, name: conn.fb_name || '' });
}
async function metaAdsAccounts(request, env) {
  if (!metaReady(env)) return json(503, { error: 'ربط Meta غير مفعّل بعد على الخادم' });
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  const conn = await metaConnection(env, me.id);
  if (!conn) return json(409, { error: 'حساب فيسبوك غير مربوط', reconnect: true });
  try {
    const token = await metaToken(env, conn);
    const j = await metaCall(env, '/me/adaccounts', { fields: 'account_id,name,currency,account_status', limit: '100' }, token);
    return json(200, { accounts: (j.data || []).map(a => ({ id: a.account_id, name: a.name || a.account_id, currency: a.currency || '', status: a.account_status })) });
  } catch (e) { return metaFail(e); }
}
const META_RANGES = { today: 1, yesterday: 1, last_7d: 1, last_30d: 1, this_month: 1, last_month: 1 };
async function metaAdsInsights(request, env) {
  if (!metaReady(env)) return json(503, { error: 'ربط Meta غير مفعّل بعد على الخادم' });
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  const body = await request.json().catch(() => ({}));
  const id = String(body.account_id || '');
  const range = META_RANGES[body.range] ? body.range : 'last_30d';
  if (!/^\d{1,30}$/.test(id)) return json(400, { error: 'حساب إعلانات غير صالح' });
  const conn = await metaConnection(env, me.id);
  if (!conn) return json(409, { error: 'حساب فيسبوك غير مربوط', reconnect: true });
  try {
    const token = await metaToken(env, conn);
    const fields = 'spend,reach,impressions,clicks,ctr,cpc';
    // صلاحية الوصول للحساب بتتحقق منها Meta نفسها عبر توكن المستخدم
    const total = await metaCall(env, `/act_${id}/insights`, { level: 'account', date_preset: range, fields }, token);
    const rows = await metaCall(env, `/act_${id}/insights`, {
      level: 'campaign', date_preset: range, fields: 'campaign_id,campaign_name,' + fields, limit: '200', sort: 'spend_descending'
    }, token);
    return json(200, {
      range, total: (total.data && total.data[0]) || null, campaigns: rows.data || [],
      truncated: !!(rows.paging && rows.paging.next)
    });
  } catch (e) { return metaFail(e); }
}
async function metaAdsDisconnect(request, env) {
  const me = await currentUser(request, env);
  if (!me) return json(401, { error: 'سجّل الدخول أولًا' });
  const conn = await metaConnection(env, me.id);
  if (!conn) return json(200, { ok: true });
  // منسحب الإذن من Meta كمان؛ إذا فشل (توكن منتهي مثلاً) منكمّل الحذف عنا
  let revoked = false;
  if (metaReady(env)) {
    try {
      const token = await metaToken(env, conn);
      const u = new URL(metaGraph(env) + '/me/permissions');
      u.searchParams.set('access_token', token);
      revoked = (await fetch(u.toString(), { method: 'DELETE' })).ok;
    } catch { revoked = false; }
  }
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/meta_ads_connections?user_id=eq.${encodeURIComponent(me.id)}`, { method: 'DELETE', headers: sbHeaders(env) });
  if (!r.ok) return json(500, { error: 'تعذّر حذف بيانات الربط' });
  return json(200, { ok: true, revoked });
}
// Meta بتنادي هالمسارين لما المستخدم يشيل التطبيق أو يطلب حذف بياناتو
async function metaAdsPlatformDelete(request, env, isDeletion) {
  if (!metaReady(env)) return json(503, { error: 'not configured' });
  const form = await request.formData().catch(() => null);
  const [sig, payload] = String((form && form.get('signed_request')) || '').split('.');
  if (!sig || !payload) return json(400, { error: 'bad signed_request' });
  let data;
  try {
    if (!metaSame(metaUnb64(sig), await metaHmac(env.META_APP_SECRET, payload))) return json(400, { error: 'bad signature' });
    data = JSON.parse(new TextDecoder().decode(metaUnb64(payload)));
  } catch { return json(400, { error: 'bad signed_request' }); }
  if (!/^\d+$/.test(String(data.user_id || ''))) return json(400, { error: 'bad user' });
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/meta_ads_connections?fb_user_id=eq.${data.user_id}`, { method: 'DELETE', headers: sbHeaders(env) });
  if (!r.ok) return json(500, { error: 'delete failed' });
  if (!isDeletion) return json(200, { ok: true });
  const code = await sha256Hex('meta-del:' + data.user_id + ':' + Date.now());
  return json(200, { url: (env.WEBSITE_URL || 'https://libanapps.com') + '/privacy#data-deletion', confirmation_code: code.slice(0, 16) });
}
// META-ADS-END

// ============================================================
//  «وصلة» (Wasla) — صفحة روابط لكل زبون:  /l/<slug>
//  · الصفحة بتنبنى بالـworker مع بياناتها (سريعة + معاينة واتساب/فيسبوك صحيحة)
//  · الزيارات والنقرات بتنعدّ هون بمفتاح الخدمة (link_track مش مفتوحة للعموم)
// ============================================================
const LINK_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const LINK_BOT_RE = /bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegram|discord|preview|headless|lighthouse|pingdom|curl|wget|python|go-http/i;
function linkDevice(ua) { return /ipad|tablet/i.test(ua) ? 't' : (/mobi|android|iphone/i.test(ua) ? 'm' : 'd'); }
async function linkTrack(env, args) {
  if (!env.SUPABASE_SERVICE_KEY) return;
  await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/link_track`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify(args)
  }).catch(() => {});
}
// بيانات الصفحة: كاش Cloudflare 20 ثانية — التعديل من اللوحة بيبين خلال ثواني
async function linkData(env, slug, ctx, fresh) {
  const key = new Request('https://link-cache.libanapps.internal/v1/' + encodeURIComponent(slug));
  const cache = caches.default;
  if (!fresh) { const hit = await cache.match(key); if (hit) return hit.json(); }
  const ac = new AbortController(), to = setTimeout(() => ac.abort(), 4000);
  let d;
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/link_public`, {
      method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_slug: slug }), signal: ac.signal
    });
    if (!r.ok) throw new Error('link_public ' + r.status);
    d = await r.json();
  } finally { clearTimeout(to); }
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(d), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=20' } })));
  return d;
}
async function serveLink(request, env, url, slug, ctx, onDomain) {
  const res = await env.ASSETS.fetch(new URL('/link.html', url.origin));
  let html = await res.text();
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
  // معاينة لوحة التحكم: الصفحة فاضية وبتستقبل البيانات من اللوحة — ما منعدّ زيارة
  if (url.searchParams.get('preview') === '1') {
    return new Response(html.replace('<!--LP-HEAD-->', '<meta name="robots" content="noindex">'), { status: 200, headers });
  }
  if (!LINK_SLUG_RE.test(slug)) {
    return new Response(html.replace('<!--LP-HEAD-->', '<meta name="robots" content="noindex">')
      .replace('<!--LP-DATA-->', () => '<script id="lp-data" type="application/json">{"ok":false,"reason":"not_found"}</script>'), { status: 404, headers });
  }
  let d = null;
  try { d = await linkData(env, slug, ctx, url.searchParams.has('fresh')); } catch (e) { console.error('link data', e); d = null; }
  if (!d) return new Response(html, { status: 200, headers });   // الصفحة بتجيب بياناتها بنفسها
  const pg = d.page || {};
  // الرابط الأساسي: الدومين الخاص إذا مفعّل (حتى لو الزيارة عبر /l/<slug>) — غوغل بيعتبرهم صفحة وحدة
  let canon = (env.WEBSITE_URL || url.origin) + '/l/' + encodeURIComponent(slug);
  if (onDomain) canon = 'https://' + url.hostname + '/';
  else { const ld = await linkDomainOf(env, slug); if (ld) canon = 'https://' + ld + '/'; }
  let head = '';
  if (d.ok) {
    const title = pg.seo_title || pg.title || slug;
    const desc = pg.seo_desc || pg.bio || title;
    const img = pg.og_image || pg.avatar_url || '';
    head = [
      `<meta name="description" content="${attrEsc(plainText(desc, 160))}">`,
      `<link rel="canonical" href="${attrEsc(canon)}">`,
      `<meta property="og:type" content="profile">`,
      `<meta property="og:title" content="${attrEsc(title)}">`,
      `<meta property="og:description" content="${attrEsc(plainText(desc, 200))}">`,
      `<meta property="og:url" content="${attrEsc(canon)}">`,
      img ? `<meta property="og:image" content="${attrEsc(url.origin + imgPath(img))}">` : '',
      `<meta name="twitter:card" content="${pg.og_image ? 'summary_large_image' : 'summary'}">`,
      img ? `<link rel="icon" href="${attrEsc(imgPath(img) + (imgPath(img).startsWith('/img/') ? '?w=160' : ''))}">` : ''
    ].filter(Boolean).join('\n');
    html = html.replace('<title>Wasla — LibanApps</title>', () => `<title>${xmlEsc(title)}</title>`);
    if (pg.bg_color) html = html.replace('<meta name="theme-color" content="#f4f4f5">', () => `<meta name="theme-color" content="${attrEsc(pg.bg_color)}">`);
    const lang = ['ar', 'en', 'fr'].includes(pg.default_lang) ? pg.default_lang : 'ar';
    html = html.replace('<html lang="ar" dir="rtl">', `<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">`);
    // عدّ الزيارة (مش للبوتات ولا معاينات الروابط)
    const ua = request.headers.get('User-Agent') || '';
    // _x=1 = نفس الزيارة انفتحت من تيك توك بالمتصفح، ما منعدّها مرّتين
    if (request.method === 'GET' && ua && !LINK_BOT_RE.test(ua) && !url.searchParams.has('_x')) {
      let src = '';
      try { const rf = new URL(request.headers.get('Referer') || ''); if (rf.hostname !== url.hostname) src = rf.hostname; } catch (e) {}
      ctx.waitUntil(linkTrack(env, { p_slug: slug, p_item: null, p_country: (request.cf && request.cf.country) || '', p_device: linkDevice(ua), p_src: src }));
    }
  } else {
    head = '<meta name="robots" content="noindex">';
  }
  const safe = JSON.stringify(d).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  html = html.replace('<!--LP-HEAD-->', () => head)
             .replace('<!--LP-DATA-->', () => '<script id="lp-data" type="application/json">' + safe + '</script>');
  return new Response(html, { status: d.ok || d.reason !== 'not_found' ? 200 : 404, headers });
}
// ---------- «وصلة»: دومين خاص (Cloudflare for SaaS) ----------
const linkDomCache = new Map(), linkDomOfCache = new Map();
async function resolveLinkDomain(env, ctx, host) {
  const c = linkDomCache.get(host);
  if (c && c.exp > Date.now()) return c.v;
  let row;
  try { row = (await sbGet(env, `link_domains?domain=eq.${encodeURIComponent(host)}&select=id,page_id,status,link_pages(slug)&limit=1`))[0]; }
  catch (e) { return c ? c.v : null; }
  const v = row && row.link_pages && row.link_pages.slug ? { slug: row.link_pages.slug, pid: row.page_id } : null;
  // وصلنا طلب على هالدومين = Cloudflare فعّله
  if (row && row.status !== 'active' && ctx && ctx.waitUntil)
    ctx.waitUntil(sbPatch(env, `link_domains?id=eq.${row.id}`, { status: 'active', verified_at: new Date().toISOString() }));
  linkDomCache.set(host, { v, exp: Date.now() + (v ? 300000 : 60000) });
  return v;
}
// الدومين المفعّل لصفحة (للـcanonical) — كاش 5 دقايق
async function linkDomainOf(env, slug) {
  const c = linkDomOfCache.get(slug);
  if (c && c.exp > Date.now()) return c.v;
  let v = null;
  try {
    const r = await sbGetTO(env, `link_pages?slug=eq.${encodeURIComponent(slug)}&select=link_domains(domain,status)&limit=1`, 1500);
    const d = r[0] && r[0].link_domains; const row = Array.isArray(d) ? d[0] : d;
    v = row && row.status === 'active' ? row.domain : null;
  } catch (e) { return c ? c.v : null; }
  linkDomOfCache.set(slug, { v, exp: Date.now() + 300000 });
  return v;
}
async function serveLinkOnDomain(request, env, url, ld, ctx) {
  if (url.pathname === '/__link_ping') return new Response('ok', { headers: { 'x-link-page': ld.pid, 'Cache-Control': 'no-store' } });
  if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  if (/\.[a-z0-9]{2,5}$/i.test(url.pathname)) {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return withCache(asset, url.pathname);
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (/^\/admin\/?$/.test(url.pathname)) return await serveLinkAdmin(env, url, ld.slug);
  if ((url.pathname.replace(/\/+$/, '') || '/') !== '/') return Response.redirect('https://' + url.hostname + '/', 301);
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  return await serveLink(request, env, url, ld.slug, ctx, true);
}
// API لوحة التحكم: get / add / refresh / remove
async function linkDomain(request, env) {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'method not allowed' });
  const me = await currentUser(request, env);
  if (!me) return json(401, { ok: false, error: 'login' });
  let body; try { body = await request.json(); } catch { return json(400, { ok: false, error: 'bad_json' }); }
  const pid = String(body.page_id || '');
  if (!/^[0-9a-f-]{36}$/i.test(pid)) return json(400, { ok: false, error: 'bad_page' });
  const page = (await sbGet(env, `link_pages?id=eq.${pid}&select=id,client_id,slug&limit=1`))[0];
  if (!page) return json(404, { ok: false, error: 'not_found' });
  const cl = (await sbGet(env, `clients?id=eq.${page.client_id}&select=user_id&limit=1`))[0];
  let allowed = !!(cl && cl.user_id === me.id);
  if (!allowed) allowed = (await adminRows(env, request)).length > 0;
  if (!allowed) return json(403, { ok: false, error: 'forbidden' });

  const cfOn = !!(env.CF_API_TOKEN && env.CF_ZONE_ID);
  const target = env.STORE_CNAME_TARGET || 'stores.libanapps.com';
  const existing = (await sbGet(env, `link_domains?page_id=eq.${pid}&select=*&limit=1`))[0];
  const out = (row, extra) => json(200, { ok: true, domain: row || null, cname_target: target, cf: cfOn, ...(extra || {}) });
  const forget = (d) => { linkDomCache.delete(d); linkDomOfCache.delete(page.slug); };
  const action = body.action || 'get';
  if (action === 'get') return out(existing);
  if (action === 'add') {
    if (existing) return json(400, { ok: false, error: 'dom_exists' });
    const domain = normalizeDomain(body.domain);
    if (!domain) return json(400, { ok: false, error: 'dom_bad' });
    if (isPlatformHost(domain, env)) return json(400, { ok: false, error: 'dom_reserved' });
    const q = `?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`;
    const [a, b, c, h] = await Promise.all([sbGet(env, 'link_domains' + q), sbGet(env, 'store_domains' + q), sbGet(env, 'motor_domains' + q), sbGet(env, 'hissa_domains' + q).catch(() => [])]);
    if (a.length || b.length || c.length || h.length) return json(400, { ok: false, error: 'dom_taken' });
    let info = { cname_target: target };
    let cfId = null, mapped = { status: 'pending', cf_status: '', ssl_status: '' };
    if (cfOn) {
      const r = await cfEnsureHostname(env, domain);
      if (r.error) return json(400, { ok: false, error: 'dom_cf', detail: r.error });
      cfId = r.res.id; mapped = mapCf(r.res);
      const ov = r.res.ownership_verification;
      if (ov && ov.name) { info.txt_name = ov.name; info.txt_value = ov.value; }
      // www وبدون www مع بعض: منربط النسخة التانية تلقائياً
      info = await ensureAltHostname(env, domain, info);
      info = await ensureCustomerZone(env, domain, info);
    }
    const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/link_domains`, {
      method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ page_id: pid, domain, cf_hostname_id: cfId, info, ...mapped })
    });
    if (!ins.ok) {
      if (cfOn && cfId) await cfApi(env, 'DELETE', `/custom_hostnames/${cfId}`);
      if (cfOn && info.alt_hostname_id) await cfApi(env, 'DELETE', `/custom_hostnames/${info.alt_hostname_id}`);
      await dropCustomerZone(env, info);
      return json(500, { ok: false, error: 'dom_save', detail: (await ins.text()).slice(0, 120) });
    }
    forget(domain);
    return out((await ins.json())[0]);
  }
  if (!existing) return json(404, { ok: false, error: 'dom_none' });
  if (action === 'refresh') {
    let upd = {};
    if (cfOn && existing.cf_hostname_id) {
      const j = await cfApi(env, 'GET', `/custom_hostnames/${existing.cf_hostname_id}`);
      if (!j.success) return json(400, { ok: false, error: 'dom_cf', detail: cfError(j) });
      upd = mapCf(j.result);
      const ov = j.result.ownership_verification, info = { ...(existing.info || {}) };
      if (ov && ov.name) { info.txt_name = ov.name; info.txt_value = ov.value; }
      const vr = (j.result.ssl && j.result.ssl.validation_errors) || j.result.verification_errors || [];
      info.errors = vr.map(x => (x && x.message) || String(x)).slice(0, 3);
      // بيكمّل النسخة التانية (www / بدون www) — كمان للدومينات يلّي انربطت قبل هالميزة
      const info0 = await ensureAltHostname(env, existing.domain, info);
      upd.info = await refreshCustomerZone(env, existing.domain, info0, upd.status === 'active' && (!info0.alt_domain || info0.alt_error || info0.alt_status === 'active'));
    }
    // فحص فعلي: هل الدومين عم يوصل لعنّا؟
    let live = false;
    try {
      const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 6000);
      const r = await fetch('https://' + existing.domain + '/__link_ping', { signal: ac.signal, redirect: 'manual' });
      clearTimeout(tm);
      live = r.headers.get('x-link-page') === pid;
    } catch (e) {}
    if (live) upd.status = 'active';
    upd.verified_at = (upd.status || existing.status) === 'active' ? (existing.verified_at || new Date().toISOString()) : null;
    await sbPatch(env, `link_domains?id=eq.${existing.id}`, upd);
    forget(existing.domain);
    return out({ ...existing, ...upd }, { live });
  }
  if (action === 'remove') {
    if (cfOn && existing.cf_hostname_id) await cfApi(env, 'DELETE', `/custom_hostnames/${existing.cf_hostname_id}`);
    const altId = existing.info && existing.info.alt_hostname_id;
    if (cfOn && altId) await cfApi(env, 'DELETE', `/custom_hostnames/${altId}`);
    await dropCustomerZone(env, existing.info);
    await fetch(`${env.SUPABASE_URL}/rest/v1/link_domains?id=eq.${existing.id}`, { method: 'DELETE', headers: sbHeaders(env) });
    forget(existing.domain);
    if (existing.info && existing.info.alt_domain) forget(existing.info.alt_domain);
    return out(null);
  }
  return json(400, { ok: false, error: 'bad_op' });
}

// ---------- «وصلة»: دخول لوحة التحكم باسم مستخدم وكلمة مرور (/l/<slug>/admin) ----------
//  بيعطي جلسة لحساب داخلي خاص بهالصفحة بس (link-<page_id>@panel.libanapps.com) — ما إلو وصول لحساب الزبون
const LINK_PANEL_DOMAIN = 'panel.libanapps.com';
async function linkPanelUser(env, pageId) {
  const email = `link-${pageId}@${LINK_PANEL_DOMAIN}`;
  const pw = Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('');
  const cr = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: pw, email_confirm: true, user_metadata: { link_panel: pageId } })
  });
  if (cr.ok) return (await cr.json()).id;
  const t = await cr.text();
  if (!/already|exists|registered/i.test(t)) throw new Error(t.slice(0, 150));
  const lk = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(email)}`, { headers: sbHeaders(env) });
  const lj = lk.ok ? await lk.json() : {};
  const hit = (lj.users || []).find(u => String(u.email).toLowerCase() === email);
  if (!hit) throw new Error('panel user not found');
  return hit.id;
}
async function linkLogin(request, env) {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'method not allowed' });
  let b; try { b = await request.json(); } catch { return json(400, { ok: false, error: 'bad_json' }); }
  const slug = String(b.slug || '').trim().toLowerCase();
  if (!LINK_SLUG_RE.test(slug)) return json(200, { ok: false, error: 'bad' });
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/link_panel_login`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_slug: slug, p_user: String(b.username || '').slice(0, 60), p_pass: String(b.password || '').slice(0, 200) })
  });
  if (!r.ok) return json(500, { ok: false, error: 'server', detail: (await r.text()).slice(0, 150) });
  const d = await r.json();
  if (!d || !d.ok) return json(200, { ok: false, error: (d && d.reason) || 'bad', minutes: d && d.minutes, left: d && d.left });
  let uid = d.uid;
  try {
    if (!uid) {
      uid = await linkPanelUser(env, d.page_id);
      await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/link_panel_set_uid`, {
        method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_page: d.page_id, p_uid: uid })
      });
    }
  } catch (e) { return json(500, { ok: false, error: 'server', detail: String(e.message || e) }); }
  const sess = await waSessionFor(env, uid);
  if (sess.error) return json(500, { ok: false, error: 'server', detail: sess.error });
  return json(200, { ok: true, hashed_token: sess.token, slug: d.slug });
}
async function serveLinkAdmin(env, url, slug) {
  const res = await env.ASSETS.fetch(new URL('/link-admin.html', url.origin));
  let html = await res.text();
  html = html.replace('<head>', '<head><script>window.LINK_PANEL=' + JSON.stringify({ slug }) + ';</script>');
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// «وصلة»: فتح رابط مشاركة خرائط Google القصير (maps.app.goo.gl) لمعرفة المكان — نتبع التحويلات لمواقع Google فقط
async function linkMaps(request) {
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  let b; try { b = await request.json(); } catch { return json(400, { error: 'bad json' }); }
  let u = String((b && b.url) || '').trim();
  const okHost = h => /^(maps\.app\.goo\.gl|goo\.gl|g\.co|(www\.|maps\.)?google\.[a-z.]{2,6})$/i.test(h);
  try { if (!okHost(new URL(u).hostname)) return json(400, { error: 'not a Google Maps link' }); } catch { return json(400, { error: 'bad url' }); }
  for (let i = 0; i < 4; i++) {
    let host; try { host = new URL(u).hostname; } catch { break; }
    if (!okHost(host) || /^(www\.|maps\.)?google\./i.test(host)) break;
    const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 5000);
    let r; try { r = await fetch(u, { redirect: 'manual', signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0' } }); } catch { clearTimeout(tm); break; }
    clearTimeout(tm);
    const loc = r.headers.get('Location');
    if (!loc || r.status < 300 || r.status > 399) break;
    u = new URL(loc, u).toString();
  }
  return json(200, { url: u.slice(0, 2000) });
}

// نقرة على زر بصفحة «وصلة» (sendBeacon من الصفحة)
async function linkHit(request, env) {
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  let b = null;
  try { b = await request.json(); } catch (e) { return json(400, { error: 'bad body' }); }
  const slug = String((b && b.s) || '').toLowerCase(), item = b && b.i ? String(b.i) : null;
  if (!LINK_SLUG_RE.test(slug)) return json(400, { error: 'bad slug' });
  if (item && !/^[0-9a-f-]{36}$/i.test(item)) return json(400, { error: 'bad item' });
  const ua = request.headers.get('User-Agent') || '';
  if (LINK_BOT_RE.test(ua)) return new Response(null, { status: 204 });
  let src = '';
  if (!item) { try { const rf = new URL(request.headers.get('Referer') || ''); if (rf.hostname !== new URL(request.url).hostname) src = rf.hostname; } catch (e) {} }
  await linkTrack(env, { p_slug: slug, p_item: item, p_country: (request.cf && request.cf.country) || '', p_device: linkDevice(ua), p_src: src });
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

// ============================================================
//  «حصّة» (Hissa) — منصّة دروس واشتراكات للأساتذة
//  · /h/<slug>            صفحة التلاميذ (تسجيل، دخول، الباقات، الدروس)
//  · /h/<slug>/admin      لوحة الأستاذ (admin / 0000 أو حساب LibanApps)
//  · /api/hissa/sign      روابط موقّعة قصيرة العمر للفيديو وصفحات العروض
//  · /api/hissa/m/<tok>   بث الملف من المخزن الخاص (مع Range) — ما في رابط عام أبداً
//  · /api/hissa/whish/*   تطبيق «Whish Auto» على تلفون الأستاذ (نفس بروتوكول لوحة SMM)
//  · /api/hissa/wa/*      دخول التلميذ / تغيير رقمه بكود واتساب (كل الدول ما عدا إسرائيل)
//  · /api/hissa/2fa/*     التحقق بخطوتين (TOTP) للتلميذ
//  · /api/hissa/login, /api/hissa/admin-wa/*   دخول لوحة الأستاذ
//  · /api/hissa/domain    دومين خاص (Cloudflare for SaaS) — متل «وصلة»
// ============================================================
const HISSA_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const HISSA_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HISSA_VIDEO_TTL = 4 * 3600;     // رابط الفيديو صالح 4 ساعات
const HISSA_SLIDE_TTL = 30 * 60;      // صفحة العرض صالحة نص ساعة

function hHex(n) { return Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join(''); }
function hB64u(bytes) {
  let s = ''; const a = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function hFromB64u(s) {
  const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4));
  const a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a;
}
function hEq(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function hRpc(env, fn, args) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify(args || {})
  });
  const t = await r.text();
  let d = null; try { d = t ? JSON.parse(t) : null; } catch (e) { d = t; }
  if (!r.ok) throw new Error((d && d.message) || String(t).slice(0, 200) || ('rpc ' + fn + ' ' + r.status));
  return d;
}
// نفس الدالة بس بجلسة المستخدم نفسه (حتى تنطبق صلاحياته — hissa_owned)
async function hRpcUser(env, request, fn, args) {
  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return { error: 'login' };
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_ANON_KEY || 'sb_publishable_ypfm_aulpcqBpeFpyD_7iw_mA4DNlR5', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {})
  });
  if (!r.ok) return { error: (await r.text()).slice(0, 200) };
  return { data: await r.json() };
}
async function hBody(request) { try { return await request.json(); } catch (e) { return null; } }

// ---------- توقيع روابط الملفات ----------
let HISSA_KEY = null;
async function hissaKey(env) {
  if (HISSA_KEY) return HISSA_KEY;
  const seed = new TextEncoder().encode('hissa-media|' + String(env.HISSA_MEDIA_SECRET || env.SUPABASE_SERVICE_KEY || ''));
  const raw = await crypto.subtle.digest('SHA-256', seed);
  HISSA_KEY = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return HISSA_KEY;
}
async function hissaSign(env, obj) {
  const p = hB64u(new TextEncoder().encode(JSON.stringify(obj)));
  const sig = await crypto.subtle.sign('HMAC', await hissaKey(env), new TextEncoder().encode(p));
  return p + '.' + hB64u(sig);
}
async function hissaVerify(env, tok) {
  const m = String(tok || '').match(/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  let ok = false;
  try { ok = await crypto.subtle.verify('HMAC', await hissaKey(env), hFromB64u(m[2]), new TextEncoder().encode(m[1])); } catch (e) { return null; }
  if (!ok) return null;
  let o; try { o = JSON.parse(new TextDecoder().decode(hFromB64u(m[1]))); } catch (e) { return null; }
  if (!o || !o.p || !o.e || o.e < Math.floor(Date.now() / 1000)) return null;
  return o;
}

// POST /api/hissa/sign { token, lesson }  (التلميذ)
//      أو Authorization: Bearer <jwt> + { lesson, owner: true }  (معاينة الأستاذ)
async function hissaSignApi(request, env) {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'method' });
  const b = await hBody(request);
  if (!b || !HISSA_UUID_RE.test(String(b.lesson || ''))) return json(400, { ok: false, error: 'bad_lesson' });
  let m, who;
  if (b.owner) {
    const r = await hRpcUser(env, request, 'hissa_owner_media', { p_lesson: b.lesson });
    if (r.error) return json(401, { ok: false, error: 'login' });
    m = r.data; who = 'owner';
  } else {
    if (!/^[0-9a-f]{48}$/.test(String(b.token || ''))) return json(401, { ok: false, error: 'session' });
    try { m = await hRpc(env, 'hissa_media', { p_token: b.token, p_lesson: b.lesson }); }
    catch (e) { return json(500, { ok: false, error: 'server', detail: String(e.message || e) }); }
    who = m && m.student_id;
  }
  if (!m || !m.ok) return json(200, { ok: false, error: (m && m.reason) || 'locked' });
  const now = Math.floor(Date.now() / 1000);
  const out = { ok: true, kind: m.kind };
  if (m.kind === 'video') {
    if (!m.video_path) return json(200, { ok: false, error: 'no_file' });
    out.video = '/api/hissa/m/' + await hissaSign(env, { p: m.video_path, t: m.video_mime || '', u: who, e: now + HISSA_VIDEO_TTL });
  } else if (m.kind === 'slides') {
    const list = Array.isArray(m.slides) ? m.slides : [];
    out.slides = [];
    for (const p of list) out.slides.push('/api/hissa/m/' + await hissaSign(env, { p, t: '', u: who, e: now + HISSA_SLIDE_TTL }));
  }
  // سلسلة مقاطع صوتية (درس «صوتيات» أو مرفقة بدرس فيديو)
  if (m.kind === 'audio' || m.kind === 'video') {
    const al = Array.isArray(m.audios) ? m.audios : [];
    out.audios = [];
    for (const a of al) {
      if (!a || !a.p) continue;
      out.audios.push({ t: String(a.t || '').slice(0, 120),
        u: '/api/hissa/m/' + await hissaSign(env, { p: String(a.p), t: String(a.m || '').slice(0, 60), u: who, e: now + HISSA_VIDEO_TTL }) });
    }
    if (m.kind === 'audio' && !out.audios.length) return json(200, { ok: false, error: 'no_file' });
  }
  return json(200, out);
}

// GET /api/hissa/m/<tok> — بث الملف (يدعم Range للفيديو). ما بينفتح كصفحة لحالو.
async function hissaMediaGet(request, env, tok) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  const o = await hissaVerify(env, tok);
  if (!o) return new Response('Link expired', { status: 403, headers: { 'Cache-Control': 'no-store' } });
  // فتح الرابط مباشرة بالمتصفح (صفحة / تنزيل) ممنوع — بس من جوّا صفحة «حصّة» نفسها
  const dest = request.headers.get('Sec-Fetch-Dest') || '';
  const site = request.headers.get('Sec-Fetch-Site') || '';
  if (dest === 'document' || dest === 'iframe' || dest === 'embed' || dest === 'object') return new Response('Forbidden', { status: 403 });
  if (site && site !== 'same-origin') return new Response('Forbidden', { status: 403 });
  const ref = request.headers.get('Referer') || '';
  if (ref) { try { if (new URL(ref).host !== new URL(request.url).host) return new Response('Forbidden', { status: 403 }); } catch (e) {} }

  // الملفات الجديدة على Cloudflare R2 (بلا رسوم مشاهدة) — والقديمة/الاحتياط على Supabase
  if (env.HISSA_R2) {
    const obj = await env.HISSA_R2.get(String(o.p), { range: request.headers });
    if (obj) {
      const oh = new Headers();
      let ct0 = o.t || (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream';
      if (/^text\/html|svg|xml|javascript/i.test(ct0)) ct0 = 'application/octet-stream';
      oh.set('Content-Type', ct0); oh.set('Accept-Ranges', 'bytes'); oh.set('ETag', obj.httpEtag);
      oh.set('Cache-Control', 'private, no-store, max-age=0'); oh.set('Content-Disposition', 'inline');
      oh.set('X-Robots-Tag', 'noindex, nofollow'); oh.set('Cross-Origin-Resource-Policy', 'same-origin');
      let status = 200;
      if (obj.range && request.headers.get('Range')) {
        const off = obj.range.offset != null ? obj.range.offset : (obj.range.suffix != null ? obj.size - obj.range.suffix : 0);
        const len = obj.range.length != null ? obj.range.length : (obj.range.suffix != null ? obj.range.suffix : obj.size - off);
        oh.set('Content-Range', `bytes ${off}-${off + len - 1}/${obj.size}`); oh.set('Content-Length', String(len)); status = 206;
      } else oh.set('Content-Length', String(obj.size));
      return new Response(request.method === 'HEAD' ? null : obj.body, { status, headers: oh });
    }
  }
  const h = { ...sbHeaders(env) };
  const range = request.headers.get('Range');
  if (range) h.Range = range;
  const up = await fetch(`${env.SUPABASE_URL}/storage/v1/object/authenticated/hissa/${String(o.p).split('/').map(encodeURIComponent).join('/')}`, { method: request.method, headers: h });
  if (!up.ok && up.status !== 206) {
    return new Response(up.status === 416 ? 'Range not satisfiable' : 'File not found', { status: up.status === 416 ? 416 : 404, headers: { 'Cache-Control': 'no-store' } });
  }
  const out = new Headers();
  for (const k of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified']) { const v = up.headers.get(k); if (v) out.set(k, v); }
  let ct = o.t || up.headers.get('Content-Type') || 'application/octet-stream';
  if (/^text\/html|svg|xml|javascript/i.test(ct)) ct = 'application/octet-stream';
  out.set('Content-Type', ct);
  out.set('Accept-Ranges', 'bytes');
  out.set('Cache-Control', 'private, no-store, max-age=0');
  out.set('Content-Disposition', 'inline');
  out.set('X-Robots-Tag', 'noindex, nofollow');
  out.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(up.body, { status: up.status, headers: out });
}

// ---------- Whish Auto (تطبيق الأندرويد) ----------
// طلب موقّع: X-Device-Token + X-Timestamp + X-Signature = HMAC-SHA256(secret, ts + "." + body)
function parseWhish(title, text) {
  const all = (String(title || '') + ' \n ' + String(text || '')).replace(/ /g, ' ');
  const out = { amount: 0, currency: '', note: '', sender: '' };
  let m = all.match(/transferred\s+(?:(USD|LBP|LL|L\.L\.?|\$)\s*)?([0-9][0-9,]*(?:\.[0-9]+)?)\s*(USD|LBP|LL|L\.L\.?|\$)?/i);
  if (m) {
    out.amount = Number(m[2].replace(/,/g, '')) || 0;
    out.currency = String(m[1] || m[3] || '').toUpperCase().replace(/\.$/, '');
    if (out.currency === 'LL' || out.currency === 'L.L') out.currency = 'LBP';
    if (out.currency === '$') out.currency = 'USD';
  }
  const n = all.match(/note\s*[:：]\s*([^\n]*)/i);
  if (n) out.note = n[1].trim().slice(0, 200);
  const s = String(text || '').match(/^\s*(.+?)\s+transferred/i);
  if (s) out.sender = s[1].trim().slice(0, 120);
  return out;
}
async function hissaWhish(request, env, op) {
  if (request.method !== 'POST') return json(405, { error: 'method' });
  const raw = await request.text();
  const tok = request.headers.get('X-Device-Token') || '';
  const ts = request.headers.get('X-Timestamp') || '';
  const sig = (request.headers.get('X-Signature') || '').toLowerCase();
  if (!/^hd_[0-9a-f]{36}$/.test(tok)) return json(401, { error: 'device' });
  let dev;
  try { dev = await hRpc(env, 'hissa_device_get', { p_token: tok }); } catch (e) { return json(500, { error: 'server' }); }
  if (!dev || !dev.id || !dev.is_active) return json(401, { error: 'device' });
  if (!/^\d{9,11}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 900) return json(401, { error: 'time' });
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(dev.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ts + '.' + raw))), b => b.toString(16).padStart(2, '0')).join('');
  if (!hEq(mac, sig)) return json(401, { error: 'signature' });
  const app = (request.headers.get('X-App-Version') || '').slice(0, 20);
  if (op === 'ping') {
    try { await hRpc(env, 'hissa_device_ping', { p_device: dev.id, p_app: app }); } catch (e) {}
    return json(200, { ok: true, status: 'ok' });
  }
  let b; try { b = JSON.parse(raw || '{}'); } catch (e) { return json(400, { error: 'bad json' }); }
  const text = String(b.text || '').slice(0, 2000);
  if (!/transferred/i.test(text)) return json(200, { status: 'ignored' });
  const p = parseWhish(b.title, text);
  const nkey = (String(b.key || '').slice(0, 200) + '|' + String(b.posted_at || '')).slice(0, 240);
  try {
    if (app) hRpc(env, 'hissa_device_ping', { p_device: dev.id, p_app: app }).catch(() => {});
    const r = await hRpc(env, 'hissa_whish_ingest', {
      p_device: dev.id, p_key: nkey, p_amount: p.amount, p_currency: p.currency, p_note: p.note, p_sender: p.sender,
      p_raw: (String(b.title || '') + ' | ' + text).slice(0, 1000)
    });
    return json(200, { ok: true, status: (r && r.status) || 'review' });
  } catch (e) {
    return json(500, { error: 'server', detail: String(e.message || e).slice(0, 150) });
  }
}

// ---------- دخول لوحة الأستاذ (admin / 0000) ----------
async function hissaPanelUser(env, pageId) {
  const email = `hissa-${pageId}@panel.libanapps.com`;
  const cr = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: hHex(24), email_confirm: true, user_metadata: { hissa_panel: pageId } })
  });
  if (cr.ok) return (await cr.json()).id;
  const t = await cr.text();
  if (!/already|exists|registered/i.test(t)) throw new Error(t.slice(0, 150));
  const lk = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(email)}`, { headers: sbHeaders(env) });
  const lj = lk.ok ? await lk.json() : {};
  const hit = (lj.users || []).find(u => String(u.email).toLowerCase() === email);
  if (!hit) throw new Error('panel user not found');
  return hit.id;
}
async function hissaPanelSession(env, d) {
  let uid = d.uid;
  if (!uid) {
    uid = await hissaPanelUser(env, d.page_id);
    await hRpc(env, 'hissa_panel_set_uid', { p_page: d.page_id, p_uid: uid });
  }
  const sess = await waSessionFor(env, uid);
  if (sess.error) throw new Error(sess.error);
  return sess.token;
}
async function hissaLogin(request, env) {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'method' });
  const b = await hBody(request) || {};
  const slug = String(b.slug || '').trim().toLowerCase();
  if (!HISSA_SLUG_RE.test(slug)) return json(200, { ok: false, error: 'bad' });
  let d;
  try { d = await hRpc(env, 'hissa_panel_login', { p_slug: slug, p_user: String(b.username || '').slice(0, 60), p_pass: String(b.password || '').slice(0, 200) }); }
  catch (e) { return json(500, { ok: false, error: 'server', detail: String(e.message || e) }); }
  if (!d || !d.ok) return json(200, { ok: false, error: (d && d.reason) || 'bad', minutes: d && d.minutes, left: d && d.left });
  try { return json(200, { ok: true, hashed_token: await hissaPanelSession(env, d), slug: d.slug }); }
  catch (e) { return json(500, { ok: false, error: 'server', detail: String(e.message || e) }); }
}
function hMask(p) { p = String(p || ''); return p.length > 5 ? '+' + p.slice(0, 3) + ' ••• ' + p.slice(-3) : '+' + p; }
// POST /api/hissa/admin-wa/send|verify { slug, code? }   — كود على رقم الأستاذ المحفوظ
// POST /api/hissa/admin-wa/own-send|own-verify { page_id, phone, code? } + Bearer — حفظ/تغيير الرقم
async function hissaAdminWa(request, env, op) {
  if (request.method !== 'POST') return json(405, { error: 'method' });
  const b = await hBody(request) || {};
  if (!waEnabled(env)) return json(403, { error: 'الدخول عبر واتساب متوقف حالياً' });
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (op === 'send' || op === 'verify') {
    const slug = String(b.slug || '').trim().toLowerCase();
    if (!HISSA_SLUG_RE.test(slug)) return json(400, { error: 'bad' });
    let d; try { d = await hRpc(env, 'hissa_panel_wa', { p_slug: slug }); } catch (e) { return json(500, { error: 'server' }); }
    if (!d || !d.ok) return json(200, { ok: false, error: 'ما في رقم واتساب محفوظ لهاللوحة — ادخل بكلمة المرور وضيف رقمك من الإعدادات' });
    if (op === 'send') {
      const r = await otpIssue(env, d.wa_phone, ip);
      const j = await r.json();
      return json(r.status, { ...j, phone: hMask(d.wa_phone) });
    }
    const code = String(b.code || '').replace(/\D/g, '');
    if (code.length !== 6) return json(400, { error: 'أدخل الرمز المكوّن من ٦ أرقام' });
    const chk = await otpCheck(env, d.wa_phone, code);
    if (chk.resp) return chk.resp;
    await sbPatch(env, `phone_otps?id=eq.${chk.otp.id}`, { used_at: new Date().toISOString() });
    try { return json(200, { ok: true, hashed_token: await hissaPanelSession(env, d), slug: d.slug }); }
    catch (e) { return json(500, { ok: false, error: String(e.message || e) }); }
  }
  // حفظ الرقم: لازم يكون صاحب الصفحة / حساب اللوحة
  const pid = String(b.page_id || '');
  if (!HISSA_UUID_RE.test(pid)) return json(400, { error: 'bad_page' });
  const own = await hRpcUser(env, request, 'hissa_panel_info', { p_page: pid });
  if (own.error || !own.data) return json(403, { error: 'forbidden' });
  if (op === 'own-remove') { await hRpc(env, 'hissa_panel_set_wa', { p_page: pid, p_phone: '' }); return json(200, { ok: true }); }
  const phone = normPhone(b.phone);
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  if (op === 'own-send') return otpIssue(env, phone, ip);
  if (op === 'own-verify') {
    const code = String(b.code || '').replace(/\D/g, '');
    if (code.length !== 6) return json(400, { error: 'أدخل الرمز المكوّن من ٦ أرقام' });
    const chk = await otpCheck(env, phone, code);
    if (chk.resp) return chk.resp;
    await sbPatch(env, `phone_otps?id=eq.${chk.otp.id}`, { used_at: new Date().toISOString() });
    await hRpc(env, 'hissa_panel_set_wa', { p_page: pid, p_phone: phone });
    return json(200, { ok: true, phone });
  }
  return json(400, { error: 'bad_op' });
}

// ---------- التلميذ: دخول / تغيير الرقم بكود واتساب ----------
// POST /api/hissa/wa/config
// POST /api/hissa/wa/send   { slug, phone, purpose: 'login' | 'phone', token? }
// POST /api/hissa/wa/verify { slug, phone, code, purpose, token?, label? }
async function hissaWa(request, env, op) {
  if (op === 'config') return json(200, { enabled: waEnabled(env) });
  if (request.method !== 'POST') return json(405, { error: 'method' });
  if (!waEnabled(env)) return json(403, { error: 'الدخول عبر واتساب متوقف حالياً' });
  const b = await hBody(request) || {};
  const slug = String(b.slug || '').trim().toLowerCase();
  if (!HISSA_SLUG_RE.test(slug)) return json(400, { error: 'bad' });
  const phone = normPhone(b.phone);
  if (!validPhone(phone)) return json(400, { error: 'رقم الهاتف غير صحيح' });
  const purpose = b.purpose === 'phone' ? 'phone' : 'login';
  const pg = (await sbGet(env, `hissa_pages?slug=eq.${encodeURIComponent(slug)}&select=id&limit=1`).catch(() => []))[0];
  if (!pg) return json(404, { error: 'not_found' });
  const st = (await sbGet(env, `hissa_students?page_id=eq.${pg.id}&phone=eq.${phone}&select=id&limit=1`).catch(() => []))[0];
  if (purpose === 'login' && !st) return json(404, { error: 'هذا الرقم غير مسجّل — اعمل حساب جديد أولاً' });
  if (purpose === 'phone') {
    if (!/^[0-9a-f]{48}$/.test(String(b.token || ''))) return json(401, { error: 'session' });
    if (st) return json(409, { error: 'هذا الرقم مسجّل لحساب آخر' });
  }
  if (op === 'send') return otpIssue(env, phone, request.headers.get('CF-Connecting-IP') || '');
  if (op !== 'verify') return json(400, { error: 'bad_op' });
  const code = String(b.code || '').replace(/\D/g, '');
  if (code.length !== 6) return json(400, { error: 'أدخل الرمز المكوّن من ٦ أرقام' });
  const chk = await otpCheck(env, phone, code);
  if (chk.resp) return chk.resp;
  await sbPatch(env, `phone_otps?id=eq.${chk.otp.id}`, { used_at: new Date().toISOString() });
  try {
    if (purpose === 'login') {
      const r = await hRpc(env, 'hissa_wa_login', { p_slug: slug, p_phone: phone, p_label: String(b.label || '').slice(0, 80), p_device: String(b.device || '').slice(0, 80) });
      return json(200, r);
    }
    const r = await hRpc(env, 'hissa_wa_set_phone', { p_token: b.token, p_phone: phone });
    return json(200, r);
  } catch (e) { return json(500, { ok: false, error: String(e.message || e).slice(0, 150) }); }
}

// ---------- التحقق بخطوتين (TOTP — Google Authenticator وأمثالو) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32enc(bytes) {
  let bits = 0, val = 0, out = '';
  for (const x of bytes) { val = (val << 8) | x; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32dec(s) {
  s = String(s || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const ch of s) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
async function totpAt(secret, counter) {
  const key = await crypto.subtle.importKey('raw', b32dec(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const buf = new ArrayBuffer(8); const dv = new DataView(buf);
  dv.setUint32(0, Math.floor(counter / 4294967296)); dv.setUint32(4, counter >>> 0);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, '0');
}
async function totpOk(secret, code) {
  code = String(code || '').replace(/\D/g, '');
  if (!secret || code.length !== 6) return false;
  const c = Math.floor(Date.now() / 30000);
  for (const d of [0, -1, 1]) if (hEq(await totpAt(secret, c + d), code)) return true;
  return false;
}
// POST /api/hissa/2fa/login   { ticket, code }  → { ok, token }
// POST /api/hissa/2fa/setup   { token }         → { secret, uri }
// POST /api/hissa/2fa/enable  { token, code }
// POST /api/hissa/2fa/disable { token, code }
async function hissaTotp(request, env, op) {
  if (request.method !== 'POST') return json(405, { error: 'method' });
  const b = await hBody(request) || {};
  try {
    if (op === 'login') {
      const t = await hRpc(env, 'hissa_2fa_ticket', { p_ticket: String(b.ticket || '') });
      if (!t || !t.ok) return json(200, { ok: false, error: 'expired' });
      if (!await totpOk(t.secret, b.code)) return json(200, { ok: false, error: 'bad_code' });
      return json(200, await hRpc(env, 'hissa_2fa_ticket_finish', { p_ticket: String(b.ticket || '') }));
    }
    if (!/^[0-9a-f]{48}$/.test(String(b.token || ''))) return json(401, { ok: false, error: 'session' });
    const g = await hRpc(env, 'hissa_2fa_get', { p_token: b.token });
    if (!g || !g.ok) return json(200, { ok: false, error: (g && g.reason) || 'session' });
    if (op === 'setup') {
      if (g.on) return json(200, { ok: false, error: 'already_on' });
      const secret = b32enc(crypto.getRandomValues(new Uint8Array(20)));
      await hRpc(env, 'hissa_2fa_set', { p_token: b.token, p_op: 'pending', p_secret: secret });
      const host = new URL(request.url).host;
      const label = encodeURIComponent(host + ':' + (g.code || g.phone));
      return json(200, { ok: true, secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(host)}&digits=6&period=30` });
    }
    if (op === 'enable') {
      if (!g.pending || !await totpOk(g.pending, b.code)) return json(200, { ok: false, error: 'bad_code' });
      await hRpc(env, 'hissa_2fa_set', { p_token: b.token, p_op: 'enable' });
      return json(200, { ok: true });
    }
    if (op === 'disable') {
      if (!g.on || !await totpOk(g.secret, b.code)) return json(200, { ok: false, error: 'bad_code' });
      await hRpc(env, 'hissa_2fa_set', { p_token: b.token, p_op: 'disable' });
      return json(200, { ok: true });
    }
  } catch (e) { return json(500, { ok: false, error: String(e.message || e).slice(0, 150) }); }
  return json(400, { ok: false, error: 'bad_op' });
}

// ---------- الصفحات ----------
async function hissaPublicData(env, slug) {
  try { return await hRpc(env, 'hissa_public', { p_slug: slug }); } catch (e) { return null; }
}
async function serveHissa(env, url, slug, onDomain) {
  const res = await env.ASSETS.fetch(new URL('/hissa.html', url.origin));
  let html = await res.text();
  const d = await hissaPublicData(env, slug);
  const pg = (d && d.page) || {};
  const title = pg.title || slug;
  const icon = pg.avatar_url ? imgPath(pg.avatar_url) : '';
  const boot = { slug, domain: !!onDomain, data: d };
  const safe = JSON.stringify(boot).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const pwa = JSON.stringify({ name: String(title).slice(0, 45), icon: icon && icon.startsWith('/img/') ? icon + '?w=512' : '' }).replace(/</g, '\\u003c');
  const head = [
    `<title>${attrEsc(title)}</title>`,
    `<meta name="description" content="${attrEsc(String(pg.subtitle || pg.bio || '').slice(0, 160))}">`,
    `<meta property="og:title" content="${attrEsc(title)}">`,
    icon ? `<meta property="og:image" content="${attrEsc(icon.startsWith('/') ? url.origin + icon + (icon.startsWith('/img/') ? '?w=640' : '') : icon)}">` : '',
    icon && icon.startsWith('/img/') ? `<link rel="icon" href="${attrEsc(icon)}?w=160"><link rel="apple-touch-icon" href="${attrEsc(icon)}?w=240">` : '',
    `<meta name="theme-color" content="${attrEsc(/^#[0-9a-f]{6}$/i.test(pg.color || '') ? pg.color : '#4f46e5')}">`,
    `<script>window.HISSA=${safe};window.LA_PWA=${pwa};</script>`
  ].join('\n');
  html = html.replace('<!--H-HEAD-->', () => head);
  return new Response(html, { status: d && (d.ok || d.reason !== 'not_found') ? 200 : 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
async function serveHissaAdmin(env, url, slug, onDomain) {
  const res = await env.ASSETS.fetch(new URL('/hissa-admin.html', url.origin));
  let html = await res.text();
  html = html.replace('<head>', '<head><script>window.HISSA_PANEL=' + JSON.stringify({ slug, domain: !!onDomain }) + ';</script>');
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// ---------- دومين خاص ----------
const hissaDomCache = new Map();
async function resolveHissaDomain(env, ctx, host) {
  const c = hissaDomCache.get(host);
  if (c && c.exp > Date.now()) return c.v;
  let row;
  try { row = (await sbGet(env, `hissa_domains?domain=eq.${encodeURIComponent(host)}&select=id,page_id,status,hissa_pages(slug)&limit=1`))[0]; }
  catch (e) { return c ? c.v : null; }
  const v = row && row.hissa_pages && row.hissa_pages.slug ? { slug: row.hissa_pages.slug, pid: row.page_id } : null;
  if (row && row.status !== 'active' && ctx && ctx.waitUntil)
    ctx.waitUntil(sbPatch(env, `hissa_domains?id=eq.${row.id}`, { status: 'active', verified_at: new Date().toISOString() }));
  hissaDomCache.set(host, { v, exp: Date.now() + (v ? 300000 : 60000) });
  return v;
}
async function serveHissaOnDomain(request, env, url, hd) {
  if (url.pathname === '/__hissa_ping') return new Response('ok', { headers: { 'x-hissa-page': hd.pid, 'Cache-Control': 'no-store' } });
  if (url.pathname === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  if (/\.[a-z0-9]{2,5}$/i.test(url.pathname)) {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return withCache(asset, url.pathname);
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (/^\/admin\/?$/.test(url.pathname)) return await serveHissaAdmin(env, url, hd.slug, true);
  if ((url.pathname.replace(/\/+$/, '') || '/') !== '/') return Response.redirect('https://' + url.hostname + '/', 301);
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
  return await serveHissa(env, url, hd.slug, true);
}
// POST /api/hissa/domain { page_id, action: get|add|refresh|remove, domain? }
async function hissaDomain(request, env) {
  if (request.method !== 'POST') return json(405, { ok: false, error: 'method not allowed' });
  const body = await hBody(request);
  if (!body) return json(400, { ok: false, error: 'bad_json' });
  const pid = String(body.page_id || '');
  if (!HISSA_UUID_RE.test(pid)) return json(400, { ok: false, error: 'bad_page' });
  const own = await hRpcUser(env, request, 'hissa_panel_info', { p_page: pid });
  if (own.error || !own.data) return json(403, { ok: false, error: 'forbidden' });
  const page = (await sbGet(env, `hissa_pages?id=eq.${pid}&select=id,slug&limit=1`))[0];
  if (!page) return json(404, { ok: false, error: 'not_found' });

  const cfOn = !!(env.CF_API_TOKEN && env.CF_ZONE_ID);
  const target = env.STORE_CNAME_TARGET || 'stores.libanapps.com';
  const existing = (await sbGet(env, `hissa_domains?page_id=eq.${pid}&select=*&limit=1`))[0];
  const out = (row, extra) => json(200, { ok: true, domain: row || null, cname_target: target, cf: cfOn, ...(extra || {}) });
  const forget = (d) => { if (d) hissaDomCache.delete(d); };
  const action = body.action || 'get';
  if (action === 'get') return out(existing);
  if (action === 'add') {
    if (existing) return json(400, { ok: false, error: 'dom_exists' });
    const domain = normalizeDomain(body.domain);
    if (!domain) return json(400, { ok: false, error: 'dom_bad' });
    if (isPlatformHost(domain, env)) return json(400, { ok: false, error: 'dom_reserved' });
    const q = `?domain=eq.${encodeURIComponent(domain)}&select=id&limit=1`;
    const taken = await Promise.all(['hissa_domains', 'link_domains', 'store_domains', 'motor_domains'].map(t => sbGet(env, t + q).catch(() => [])));
    if (taken.some(x => x.length)) return json(400, { ok: false, error: 'dom_taken' });
    let info = { cname_target: target };
    let cfId = null, mapped = { status: 'pending', cf_status: '', ssl_status: '' };
    if (cfOn) {
      const r = await cfEnsureHostname(env, domain);
      if (r.error) return json(400, { ok: false, error: 'dom_cf', detail: r.error });
      cfId = r.res.id; mapped = mapCf(r.res);
      const ov = r.res.ownership_verification;
      if (ov && ov.name) { info.txt_name = ov.name; info.txt_value = ov.value; }
      info = await ensureAltHostname(env, domain, info);
      info = await ensureCustomerZone(env, domain, info);
    }
    const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/hissa_domains`, {
      method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ page_id: pid, domain, cf_hostname_id: cfId, info, ...mapped })
    });
    if (!ins.ok) {
      if (cfOn && cfId) await cfApi(env, 'DELETE', `/custom_hostnames/${cfId}`);
      if (cfOn && info.alt_hostname_id) await cfApi(env, 'DELETE', `/custom_hostnames/${info.alt_hostname_id}`);
      await dropCustomerZone(env, info);
      return json(500, { ok: false, error: 'dom_save', detail: (await ins.text()).slice(0, 120) });
    }
    forget(domain);
    return out((await ins.json())[0]);
  }
  if (!existing) return json(404, { ok: false, error: 'dom_none' });
  if (action === 'refresh') {
    let upd = {};
    if (cfOn && existing.cf_hostname_id) {
      const j = await cfApi(env, 'GET', `/custom_hostnames/${existing.cf_hostname_id}`);
      if (!j.success) return json(400, { ok: false, error: 'dom_cf', detail: cfError(j) });
      upd = mapCf(j.result);
      const ov = j.result.ownership_verification, info = { ...(existing.info || {}) };
      if (ov && ov.name) { info.txt_name = ov.name; info.txt_value = ov.value; }
      const vr = (j.result.ssl && j.result.ssl.validation_errors) || j.result.verification_errors || [];
      info.errors = vr.map(x => (x && x.message) || String(x)).slice(0, 3);
      const info0 = await ensureAltHostname(env, existing.domain, info);
      upd.info = await refreshCustomerZone(env, existing.domain, info0, upd.status === 'active' && (!info0.alt_domain || info0.alt_error || info0.alt_status === 'active'));
    }
    let live = false;
    try {
      const ac = new AbortController(), tm = setTimeout(() => ac.abort(), 6000);
      const r = await fetch('https://' + existing.domain + '/__hissa_ping', { signal: ac.signal, redirect: 'manual' });
      clearTimeout(tm);
      live = r.headers.get('x-hissa-page') === pid;
    } catch (e) {}
    if (live) upd.status = 'active';
    upd.verified_at = (upd.status || existing.status) === 'active' ? (existing.verified_at || new Date().toISOString()) : null;
    await sbPatch(env, `hissa_domains?id=eq.${existing.id}`, upd);
    forget(existing.domain);
    return out({ ...existing, ...upd }, { live });
  }
  if (action === 'remove') {
    if (cfOn && existing.cf_hostname_id) await cfApi(env, 'DELETE', `/custom_hostnames/${existing.cf_hostname_id}`);
    const altId = existing.info && existing.info.alt_hostname_id;
    if (cfOn && altId) await cfApi(env, 'DELETE', `/custom_hostnames/${altId}`);
    await dropCustomerZone(env, existing.info);
    await fetch(`${env.SUPABASE_URL}/rest/v1/hissa_domains?id=eq.${existing.id}`, { method: 'DELETE', headers: sbHeaders(env) });
    forget(existing.domain);
    if (existing.info && existing.info.alt_domain) forget(existing.info.alt_domain);
    return out(null);
  }
  return json(400, { ok: false, error: 'bad_op' });
}

// ---------- رفع الملفات (مع حد المساحة لكل أستاذ) ----------
//  R2 مفعّل (binding HISSA_R2): كل شي بيمرّ من هون — صور العروض بطلب واحد، الفيديو بقطع 20MB
//  بدون R2: الصور بتنرفع من هون على Supabase، والفيديو بـTUS من المتصفح ثم «complete» بيسجّل حجمو
const HISSA_PART = 20 * 1024 * 1024;
async function hissaOwnerOf(request, env, pid) {
  if (!HISSA_UUID_RE.test(String(pid || ''))) return false;
  const r = await hRpcUser(env, request, 'hissa_panel_info', { p_page: pid });
  return !r.error && !!r.data;
}
function hissaKeyOk(pid, key) {
  key = String(key || '');
  return key.startsWith('h-' + pid + '/') && key.length < 300 && !key.includes('..') && /^[A-Za-z0-9._\/-]+$/.test(key);
}
function hQuotaErr(q, extra) {
  return json(200, { ok: false, error: 'quota', used: q.used, limit: q.limit, gb_price: q.gb_price, need: extra });
}
async function sbObjectSize(env, key) {
  const i = key.lastIndexOf('/');
  const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/list/hissa`, {
    method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefix: key.slice(0, i), search: key.slice(i + 1), limit: 5 })
  });
  const j = r.ok ? await r.json() : [];
  const hit = (j || []).find(x => x.name === key.slice(i + 1));
  return hit && hit.metadata ? Number(hit.metadata.size) || 0 : -1;
}
async function hissaDeleteKeys(env, pid, keys) {
  const rows = await hRpc(env, 'hissa_file_del', { p_page: pid, p_paths: keys }).catch(() => []);
  const sbKeys = [];
  for (const k of keys) {
    const row = (rows || []).find(x => x.path === k);
    if (env.HISSA_R2 && (!row || row.store === 'r2')) { try { await env.HISSA_R2.delete(k); } catch (e) {} }
    if (!row || row.store === 'sb') sbKeys.push(k);
  }
  if (sbKeys.length) await fetch(`${env.SUPABASE_URL}/storage/v1/object/hissa`, {
    method: 'DELETE', headers: { ...sbHeaders(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: sbKeys })
  }).catch(() => {});
}
// POST /api/hissa/upload/<op>   (Authorization: Bearer <jwt الأستاذ>)
//   quota   { page_id }
//   put     ?page=&key=  (body = الملف، حتى 20MB) — صور العروض
//   init    { page_id, key, size, type }  → { mode: 'r2', upload_id, part_size } | { mode: 'tus' }
//   part    ?page=&key=&upload=&n=  (body = قطعة)
//   complete{ page_id, key, upload_id?, parts? }
//   abort   { page_id, key, upload_id }
//   delete  { page_id, keys: [] }
async function hissaUpload(request, env, url, op) {
  if (request.method !== 'POST' && request.method !== 'PUT') return json(405, { ok: false, error: 'method' });
  const isBody = op === 'put' || op === 'part';
  const b = isBody ? {} : (await hBody(request) || {});
  const pid = isBody ? url.searchParams.get('page') : b.page_id;
  if (!await hissaOwnerOf(request, env, pid)) return json(403, { ok: false, error: 'forbidden' });
  const quota = () => hRpc(env, 'hissa_quota_svc', { p_page: pid });
  try {
    if (op === 'quota') return json(200, { ok: true, quota: await quota(), r2: !!env.HISSA_R2 });
    if (op === 'delete') {
      const keys = (Array.isArray(b.keys) ? b.keys : []).filter(k => hissaKeyOk(pid, k)).slice(0, 500);
      if (keys.length) await hissaDeleteKeys(env, pid, keys);
      return json(200, { ok: true, quota: await quota() });
    }
    const key = isBody ? url.searchParams.get('key') : b.key;
    if (!hissaKeyOk(pid, key)) return json(400, { ok: false, error: 'bad_key' });
    if (op === 'put') {
      const len = Number(request.headers.get('Content-Length') || 0);
      if (len > HISSA_PART) return json(413, { ok: false, error: 'too_large' });
      const q = await quota();
      if (q.used + len > q.limit) return hQuotaErr(q, len);
      const buf = await request.arrayBuffer();
      if (buf.byteLength > HISSA_PART) return json(413, { ok: false, error: 'too_large' });
      if (q.used + buf.byteLength > q.limit) return hQuotaErr(q, buf.byteLength);
      const type = (request.headers.get('Content-Type') || 'application/octet-stream').slice(0, 80);
      let store = 'r2';
      if (env.HISSA_R2) await env.HISSA_R2.put(key, buf, { httpMetadata: { contentType: type } });
      else {
        store = 'sb';
        const r = await fetch(`${env.SUPABASE_URL}/storage/v1/object/hissa/${key.split('/').map(encodeURIComponent).join('/')}`, {
          method: 'POST', headers: { ...sbHeaders(env), 'Content-Type': type, 'x-upsert': 'true' }, body: buf });
        if (!r.ok) return json(500, { ok: false, error: 'store', detail: (await r.text()).slice(0, 150) });
      }
      return json(200, { ok: true, quota: await hRpc(env, 'hissa_file_add', { p_page: pid, p_path: key, p_size: buf.byteLength, p_store: store }) });
    }
    if (op === 'init') {
      const size = Number(b.size) || 0;
      const q = await quota();
      if (size <= 0) return json(400, { ok: false, error: 'bad_size' });
      if (q.used + size > q.limit) return hQuotaErr(q, size);
      if (!env.HISSA_R2) return json(200, { ok: true, mode: 'tus' });
      const mpu = await env.HISSA_R2.createMultipartUpload(key, { httpMetadata: { contentType: String(b.type || 'application/octet-stream').slice(0, 80) } });
      return json(200, { ok: true, mode: 'r2', upload_id: mpu.uploadId, part_size: HISSA_PART });
    }
    if (op === 'part') {
      if (!env.HISSA_R2) return json(400, { ok: false, error: 'no_r2' });
      const n = Number(url.searchParams.get('n')), up = url.searchParams.get('upload') || '';
      if (!(n >= 1 && n <= 10000) || !up) return json(400, { ok: false, error: 'bad_part' });
      const buf = await request.arrayBuffer();
      if (buf.byteLength > HISSA_PART) return json(413, { ok: false, error: 'too_large' });
      const part = await env.HISSA_R2.resumeMultipartUpload(key, up).uploadPart(n, buf);
      return json(200, { ok: true, part_number: part.partNumber, etag: part.etag });
    }
    if (op === 'abort') {
      if (env.HISSA_R2 && b.upload_id) { try { await env.HISSA_R2.resumeMultipartUpload(key, String(b.upload_id)).abort(); } catch (e) {} }
      return json(200, { ok: true });
    }
    if (op === 'complete') {
      let size = 0, store = 'r2';
      if (env.HISSA_R2 && b.upload_id) {
        const parts = (Array.isArray(b.parts) ? b.parts : []).map(x => ({ partNumber: Number(x.part_number), etag: String(x.etag) }));
        const obj = await env.HISSA_R2.resumeMultipartUpload(key, String(b.upload_id)).complete(parts);
        size = obj.size;
      } else {
        store = 'sb'; size = await sbObjectSize(env, key);
        if (size < 0) return json(404, { ok: false, error: 'not_uploaded' });
      }
      const q = await quota();
      if (q.used + size > q.limit) {   // حد المساحة: الملف بينحذف
        if (store === 'r2') await env.HISSA_R2.delete(key).catch(() => {});
        else await hissaDeleteKeys(env, pid, [key]);
        return hQuotaErr(q, size);
      }
      return json(200, { ok: true, size, quota: await hRpc(env, 'hissa_file_add', { p_page: pid, p_path: key, p_size: size, p_store: store }) });
    }
  } catch (e) { return json(500, { ok: false, error: 'server', detail: String(e.message || e).slice(0, 200) }); }
  return json(400, { ok: false, error: 'bad_op' });
}

// موجّه مسارات /api/hissa/*
async function hissaApi(request, env, url) {
  const p = url.pathname;
  if (p.startsWith('/api/hissa/m/')) return hissaMediaGet(request, env, p.slice('/api/hissa/m/'.length));
  if (p === '/api/hissa/sign') return hissaSignApi(request, env);
  if (p === '/api/hissa/whish/notification') return hissaWhish(request, env, 'notification');
  if (p === '/api/hissa/whish/ping') return hissaWhish(request, env, 'ping');
  if (p === '/api/hissa/login') return hissaLogin(request, env);
  if (p === '/api/hissa/domain') return hissaDomain(request, env);
  let u = p.match(/^\/api\/hissa\/upload\/(quota|put|init|part|complete|abort|delete)$/);
  if (u) return hissaUpload(request, env, url, u[1]);
  let m = p.match(/^\/api\/hissa\/admin-wa\/(send|verify|own-send|own-verify|own-remove)$/);
  if (m) return hissaAdminWa(request, env, m[1]);
  m = p.match(/^\/api\/hissa\/wa\/(config|send|verify)$/);
  if (m) return hissaWa(request, env, m[1]);
  m = p.match(/^\/api\/hissa\/2fa\/(login|setup|enable|disable)$/);
  if (m) return hissaTotp(request, env, m[1]);
  return json(404, { error: 'not found' });
}

// ---------- أي صفحة نعرض لأي مسار ----------
function pageFor(pathname) {
  var p = pathname.replace(/\/+$/, '') || '/';
  if (p === '/')              return '/index.html';
  if (p === '/menus')         return '/product-menus.html';
  if (p === '/industrial')    return '/product-industrial.html';
  if (p === '/menus-info')    return '/product-menus.html';
  if (p === '/trade-info')    return '/product-trade.html';
  if (p === '/signup')        return '/signup.html';
  if (p === '/login')         return '/login.html';
  if (p === '/privacy' || p === '/privacy-policy') return '/privacy.html';
  if (p === '/reset')         return '/reset.html';
  if (p === '/account')       return '/account.html';
  if (p === '/acc-pair')      return '/acc-pair.html';
  if (p === '/alum')          return '/app-alum.html';
  if (p === '/trade')         return '/app-trade.html';
  if (p === '/store-info' || p === '/portal-store') return '/product-store.html';
  if (p === '/club-info')     return '/product-club.html';
  if (p === '/motor-info')    return '/product-motor.html';
  if (/^\/portal-store\/[^/]+\/admin\/?$/.test(p)) return '/store-admin.html';
  if (/^\/portal-store\/[^/]+\/?$/.test(p)) return '/store.html';
  // «وصلة»: صفحة التعريف / لوحة التحكم (الصفحة العامة /l/<slug> بتنخدم من serveLink)
  if (p === '/link-info') return '/product-link.html';
  if (p === '/portal-link') return '/link-admin.html';
  if (/^\/portal-link\/[^/]+\/admin\/?$/.test(p)) return '/link-admin.html';
  // برنامج النوادي: صفحة التلاميذ / لوحة الإدارة / شاشة الباب
  // «حصّة»: صفحة التعريف + لوحة الأستاذ من حساب LibanApps (/h/<slug> و /h/<slug>/admin بيخدمهم serveHissa)
  if (p === '/hissa-info') return '/product-hissa.html';
  if (p === '/portal-hissa') return '/hissa-admin.html';
  if (p === '/portal-club') return '/club-admin.html';
  if (/^\/portal-club\/[^/]+\/admin\/?$/.test(p)) return '/club-admin.html';
  if (/^\/portal-club\/[^/]+\/door\/?$/.test(p))  return '/club-door.html';
  if (/^\/portal-club\/[^/]+\/?$/.test(p))         return '/club.html';
  if (p.startsWith('/i/'))    return '/invoice.html';
  if (p === '/t' || p.startsWith('/t/')) return '/track.html';    // رابط تتبع الطلب للزبون
  if (p === '/d' || p.startsWith('/d/')) return '/driver.html';   // صفحة موظف التوصيل
  if (p.startsWith('/v/'))     return '/vendor.html';   // لوحة طلبات المطعم/المحل (وضع المحلات)
  // رابط لوحة تحكم مطعم محدد: /اسم-المحل/admin
  if (/^\/[^/]+\/admin\/?$/.test(p)) return '/admin.html';
  // رابط برنامج ألمنيوم مخصص لزبون معيّن: /portal/اسم-محله
  if (/^\/portal\/[^/]+\/?$/.test(p))  return '/app-alum.html';
  // رابط برنامج تجارة مخصص لزبون معيّن: /portal-trade/اسم-محله
  if (/^\/portal-trade\/[^/]+\/?$/.test(p)) return '/app-trade.html';
  // برنامج اشتراكات المولّدات (motorapp): /portal-motor/اسم-المولّد
  if (p === '/pay-suyool')    return '/pay-suyool.html';   // صفحة الدفع عبر Suyool بشعار LibanApps
  if (p === '/pay')           return '/pay.html';   // صفحة الدفع (QR + رمز Whish) بشعار LibanApps
  if (p === '/chat' || p === '/chat/') return '/chat.html';   // LibanApps Chat (محادثات واتساب)
  if (p === '/motor' || p === '/portal-motor') return '/app-motor.html';
  if (/^\/portal-motor\/[^/]+\/?$/.test(p)) return '/app-motor.html';
  if (p.startsWith('/admin')) return '/admin.html';
  if (p.startsWith('/super')) return '/super.html';
  return '/menu.html';   // أي مسار آخر = رابط مطعم
}

// ============================================================
//  طبقة أمان عامة حوالين كل الطلبات:
//  · HTTPS إجباري  · Security Headers  · Rate limiting خفيف للمسارات الحساسة
// ============================================================
// حد بسيط بالذاكرة (لكل نسخة Worker) — بيوقف السكربتات اللي بتضرب نفس المسار بسرعة.
// للحماية الكاملة: قاعدة Rate Limiting من لوحة Cloudflare (Security › WAF).
const _rl = new Map();
function rateLimited(ip, bucket, max, winMs) {
  const k = bucket + '|' + ip, now = Date.now();
  let e = _rl.get(k);
  if (!e || e.r < now) { e = { n: 0, r: now + winMs }; _rl.set(k, e); }
  e.n++;
  if (_rl.size > 5000) _rl.clear();
  return e.n > max;
}
const RL_RULES = [
  [/^\/api\/(otp\/verify|checkout-otp\/verify|app-wa\/verify|app-wa\/own-verify|mfa\/backup-codes\/verify|auth\/reset-with-backup|account\/password)$/, 'auth', 20],
  [/^\/api\/(otp\/send|phone\/send|app-wa\/send)$/, 'otp', 10],
  [/^\/api\/portal-token$/, 'portal', 30],
  [/^\/api\/app\/img-(fetch|search)$/, 'img', 60],
  [/^\/api\/store\/import-image$/, 'imp', 60],
  [/^\/api\/link\/hit$/, 'lhit', 120],
  [/^\/api\/hissa\/(login|2fa\/login)$/, 'hlog', 12],
  [/^\/api\/hissa\/(wa|admin-wa)\/(send|own-send)$/, 'otp', 10],
  [/^\/api\/hissa\/(wa|admin-wa)\/(verify|own-verify)$/, 'auth', 20],
  [/^\/api\/hissa\/sign$/, 'hsign', 240],
  [/^\/api\/hissa\/domain$/, 'hdom', 30],
  [/^\/api\/link\/domain$/, 'ldom', 30],
  [/^\/api\/link\/login$/, 'llog', 12],
  [/^\/api\/link\/maps$/, 'lmap', 30],
  [/^\/api\/admin\/client-email$/, 'cem', 20],
  [/^\/api\/account\/email$/, 'aem', 10],
];
function securityHeaders(res, url, env, request) {
  if (!res || res.status === 101) return res;   // WebSocket
  const out = new Response(res.body, res);
  const h = out.headers;
  const ct = (h.get('Content-Type') || '').toLowerCase();
  if (!h.has('X-Content-Type-Options')) h.set('X-Content-Type-Options', 'nosniff');
  if (!h.has('Referrer-Policy')) h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  const host = url.hostname.toLowerCase();
  let site = ''; try { site = new URL(env.WEBSITE_URL || '').hostname.toLowerCase(); } catch (e) {}
  if (site && (host === site || host === 'www.' + site)) h.set('Strict-Transport-Security', 'max-age=31536000');
  if (ct.includes('text/html') && isPlatformHost(host, env)) {
    // صفحات الإدارة والبرامج ما بتنفتح جوّا iframe بموقع غريب (Clickjacking)
    // المنيو والمتجر بيضلّوا مسموحين (في زباين بيحطّوهم بمواقعهم)
    const pth = url.pathname;
    const page = /\.[a-z0-9]{2,5}$/i.test(pth) ? pth : pageFor(pth);
    const embeddable = page === '/menu.html' || pth.startsWith('/portal-store/') || /^\/(store|invoice|track)\.html$/.test(page);
    if (!embeddable) {
      h.set('X-Frame-Options', 'SAMEORIGIN');
      h.set('Content-Security-Policy', "frame-ancestors 'self'");
    }
  }
  return out;
}

const LA_WORKER = {
  async scheduled(event, env, ctx) {
    if (event.cron === '*/15 * * * *') ctx.waitUntil(motorPayQueueCron(env).catch(() => {}));
    else ctx.waitUntil(motorGdCron(env).catch(() => {}));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // HTTPS إجباري (308 بيحافظ على نوع الطلب POST/GET)
    if (url.protocol === 'http:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      url.protocol = 'https:';
      return new Response(null, { status: 308, headers: { Location: url.toString() } });
    }
    if (url.pathname.startsWith('/api/') && request.method !== 'OPTIONS') {
      const ip = request.headers.get('CF-Connecting-IP') || '';
      for (const [re, bucket, max] of RL_RULES) {
        if (re.test(url.pathname)) {
          if (ip && rateLimited(ip, bucket, max, 60000))
            return new Response(JSON.stringify({ error: 'طلبات كثيرة — حاول بعد دقيقة' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '60', 'Cache-Control': 'no-store' } });
          break;
        }
      }
    }
    let res;
    try { res = await LA_WORKER.handle(request, env, ctx, url); }
    catch (e) { console.error('unhandled', url.pathname, e); res = new Response('Internal error', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }); }
    return securityHeaders(res, url, env, request);
  },
  async handle(request, env, ctx, url) {

    // 00) رابط نسخة محلية (shop1.libanapps.com أو دومين الزبون): الطلب بيكمّل للنفق على كمبيوتر الزبون
    if (await isLocalTunnelHost(url.hostname, env)) return await localPassthrough(request, env, url);

    // 0) الصور — قبل أي شي، لتنخدم من الكاش
    if (url.pathname.startsWith('/img/')) return imageProxy(request, env, ctx, url);

    // 0.5) أي طلب لـ sw.js تحت أي مسار (كان ممكن ينسجّل من مكان مختلف قبل هيك)
    //      لازم ياخد نفس ملف الإلغاء الحقيقي، مش يروح غلط لصفحة تانية
    if (url.pathname.endsWith('/sw.js') || url.pathname === '/sw.js') {
      const swAsset = await env.ASSETS.fetch(new Request(new URL('/sw.js', url), request));
      if (swAsset.status !== 404) {
        const h = new Headers(swAsset.headers);
        h.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        h.set('Content-Type', 'application/javascript; charset=utf-8');
        return new Response(swAsset.body, { status: swAsset.status, headers: h });
      }
    }

    // 0.65) تثبيت الموقع كتطبيق (PWA): manifest بيفتح على نفس الصفحة اللي ثبّت منها الزبون
    //       (مثلاً /portal-trade/<محله>) — فكل زبون بيطلعلو تطبيقو هو.
    if (url.pathname === '/app.webmanifest') {
      let start = url.searchParams.get('s') || '/';
      if (!/^\/(?!\/)[^\s<>"\\]*$/.test(start) || start.length > 300) start = '/';
      let name = (url.searchParams.get('n') || '').replace(/[<>"\\\u0000-\u001f]/g, '').trim().slice(0, 45) || 'LibanApps';
      const m = {
        id: start, name, short_name: name.length > 12 ? 'LibanApps' : name,
        start_url: start, scope: '/', display: 'standalone', orientation: 'any',
        background_color: '#F2F4F6', theme_color: '#10283C', lang: 'ar', dir: 'auto',
        icons: [
          { src: '/assets/logo/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/assets/logo/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/assets/logo/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      };
      // «حصّة»: أيقونة الأستاذ (صورة من المخزن العام hissa-pub عبر /img/) واسم التطبيق متل ما هو
      const ic = (url.searchParams.get('i') || '').replace(/\?.*$/, '');
      if (/^\/img\/hissa-pub\/[A-Za-z0-9._\/-]{3,200}$/.test(ic) && ic.indexOf('..') < 0) {
        m.short_name = name.slice(0, 24);
        m.icons.unshift({ src: ic + '?w=192', sizes: '192x192', purpose: 'any' }, { src: ic + '?w=512', sizes: '512x512', purpose: 'any' });
      }
      return new Response(JSON.stringify(m), { headers: { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
    }

    // 0.7) تنزيل النسخة المحلية (Windows): رابط ثابت بيحوّل لآخر installer مسجّل بـ offline-update.json
    if (url.pathname === '/download/offline' || url.pathname === '/download/offline/') {
      try {
        const r = await env.ASSETS.fetch(new URL('/offline-update.json', url.origin));
        const j = r.ok ? await r.json() : {};
        if (j.installer && j.installer.url) return Response.redirect(j.installer.url, 302);
      } catch (e) {}
      return new Response('ملف التثبيت مش جاهز هلّق — جرّب بعد شوي', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    // 1) الـAPI — أي مسار تحت /api/ يرجّع JSON دائماً، حتى لو صار خطأ داخلي
    if (url.pathname === '/chat/pay') return await chatPayPage(env, url);
    if (url.pathname.startsWith('/api/')) {
      try {
        // النسخة المحلية (LibanApps Local) بتسأل: شو بصمة آخر نسخة من صفحات البرنامجين؟
        // «وصلة»: عدّ النقرات
        // «حصّة»: الملفات المحمية، Whish Auto، الدخول بواتساب، التحقق بخطوتين، الدومين
        if (url.pathname.startsWith('/api/hissa/')) return await hissaApi(request, env, url);
        if (url.pathname === '/api/link/hit') return await linkHit(request, env);
        if (url.pathname === '/api/link/domain') return await linkDomain(request, env);
        if (url.pathname === '/api/link/login') return await linkLogin(request, env);
        if (url.pathname === '/api/link/maps') return await linkMaps(request);
        if (url.pathname === '/api/offline/manifest') return await offlineManifest(env, url);
        // النسخة المحلية: «فعّل الرابط» — بيعمل نفق Cloudflare + رابط subdomain للزبون بكبسة وحدة
        if (url.pathname === '/api/tunnel/provision') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await tunnelProvision(request, env);
        }
        if (url.pathname === '/api/tunnel/domain') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await tunnelDomain(request, env);
        }
        if (url.pathname === '/api/addon/pay') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await addonPay(request, env);
        }
        if (url.pathname === '/api/addon/verify') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await addonVerify(request, env);
        }
        if (url.pathname === '/api/addon/callback-success') return await addonCallbackSuccess(request, env);
        if (url.pathname === '/api/pay/info') return await payInfo(env, url);
        if (url.pathname === '/api/pay/test') return await laPayTest(env, url);
        if (url.pathname === '/api/pay/code') { if (request.method !== 'POST') return json(405, { error: 'method not allowed' }); return await payNewCode(env, url); }
        if (url.pathname === '/api/pay/status') return await payStatus(env, url);
        if (url.pathname === '/api/addon/callback-failure') return await addonCallbackFailure(request, env);
        if (url.pathname === '/api/track/osmand' || url.pathname === '/api/track/push') {
          return await trackPush(request, env, url);
        }
        if (url.pathname === '/api/store-invoice') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await storeInvoice(request, env);
        }
        if (url.pathname === '/api/whish/create') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await whishCreate(request, env);
        }
        if (url.pathname === '/api/whish/callback-success') return await whishSuccess(request, env);
        if (url.pathname === '/api/whish/callback-failure') return await whishFailure(request, env);
        if (url.pathname === '/api/store/pay/create') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await payCreate(request, env);
        }
        if (url.pathname === '/api/store/pay/verify') return await payVerify(request, env);
        if (url.pathname === '/api/store/pay/webhook') return await payWebhook(request, env);
        if (url.pathname === '/api/app/img-search') return await appImgSearch(url);
        if (url.pathname === '/api/app/img-fetch') return await appImgFetch(url);
        if (url.pathname === '/api/store/import-image') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await importImage(request, env);
        }
        if (url.pathname === '/api/store/pay/test') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await payTest(request, env);
        }
        if (url.pathname === '/api/store/whish/callback-success') return await storeWhishSuccess(request, env);
        if (url.pathname === '/api/store/whish/callback-failure') return await storeWhishFailure(request, env);
        if (url.pathname === '/api/store/domain') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await storeDomain(request, env);
        }
        if (url.pathname === '/api/buy/create') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await buyCreate(request, env);
        }
        if (url.pathname === '/api/buy/verify') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await buyVerify(request, env);
        }
        if (url.pathname === '/api/buy/callback-success') return await buySuccess(request, env);
        if (url.pathname === '/api/buy/callback-failure') return await buyFailure(request, env);
        if (url.pathname === '/api/suyool/cb') return await suyoolCallback(request, env);
        if (url.pathname === '/api/suyool/card-cb') return await suyoolCardCallback(request, env);
        if (url.pathname === '/api/suyool/frame') return await suyoolFrame(env, url);
        if (url.pathname === '/api/suyool/status') return await suyoolStatus(env, url);
        if (url.pathname === '/api/pay/methods') return await payMethods(env);
        if (url.pathname === '/api/create-owner') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await createOwner(request, env);
        }
        if (url.pathname === '/api/admin/new-license') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await adminNewLicense(request, env);
        }
        if (url.pathname === '/api/admin/extend-license') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await adminExtendLicense(request, env);
        }
        if (url.pathname === '/api/mfa/backup-codes/generate') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await mfaBackupGenerate(request, env);
        }
        if (url.pathname === '/api/mfa/backup-codes/status') return await mfaBackupStatus(request, env);
        if (url.pathname === '/api/mfa/backup-codes/verify') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await mfaBackupVerify(request, env);
        }
        if (url.pathname === '/api/otp/config') {
          // الصفحة بتسأل: تبويب الواتس اب ظاهر أو لأ؟ (ما بيظهر قبل ما ينحط مفتاح VerifyWay)
          return json(200, { enabled: waEnabled(env) });
        }
        if (url.pathname.startsWith('/api/app-wa/')) {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          if (url.pathname === '/api/app-wa/config') return await appWaConfig(request, env);
          if (url.pathname === '/api/app-wa/send') return await appWaSend(request, env);
          if (url.pathname === '/api/app-wa/verify') return await appWaVerify(request, env);
          if (url.pathname === '/api/app-wa/own-verify') return await appWaOwnVerify(request, env);
          return json(404, { error: 'not found' });
        }
        if (url.pathname.startsWith('/api/meta-ads/')) {
          if (url.pathname === '/api/meta-ads/callback') return await metaAdsCallback(request, env, url);
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          if (url.pathname === '/api/meta-ads/status') return await metaAdsStatus(request, env);
          if (url.pathname === '/api/meta-ads/connect') return await metaAdsConnect(request, env);
          if (url.pathname === '/api/meta-ads/accounts') return await metaAdsAccounts(request, env);
          if (url.pathname === '/api/meta-ads/insights') return await metaAdsInsights(request, env);
          if (url.pathname === '/api/meta-ads/disconnect') return await metaAdsDisconnect(request, env);
          if (url.pathname === '/api/meta-ads/deauthorize') return await metaAdsPlatformDelete(request, env, false);
          if (url.pathname === '/api/meta-ads/data-deletion') return await metaAdsPlatformDelete(request, env, true);
          return json(404, { error: 'not found' });
        }
        if (url.pathname === '/api/account/email') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await accountEmail(request, env);
        }
        if (url.pathname === '/api/admin/client-email') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await adminClientEmail(request, env);
        }
        if (url.pathname === '/api/phone/status' || url.pathname === '/api/phone/send' || url.pathname === '/api/phone/link' || url.pathname === '/api/account/password') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          if (url.pathname === '/api/phone/status') return await phoneStatus(request, env);
          if (url.pathname === '/api/phone/send') return await phoneSend(request, env);
          if (url.pathname === '/api/phone/link') return await phoneLink(request, env);
          return await accountPassword(request, env);
        }
        if (url.pathname === '/api/otp/send') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await otpSend(request, env);
        }
        if (url.pathname === '/api/otp/verify') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await otpVerify(request, env);
        }
        if (url.pathname === '/api/checkout-otp/verify') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await checkoutOtpVerify(request, env);
        }
        if (url.pathname === '/api/auth/reset-with-backup') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await resetWithBackup(request, env);
        }
        if (url.pathname === '/api/mfa/backup-codes/clear') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await mfaBackupClear(request, env);
        }
        if (url.pathname === '/api/admin/mfa-status') return await adminMfaStatus(request, env);
        if (url.pathname === '/api/admin/mfa-disable') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await adminMfaDisable(request, env);
        }
        if (url.pathname === '/api/admin/delete-client') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await adminDeleteClient(request, env);
        }
        if (url.pathname === '/api/portal-token') {
          if (request.method !== 'GET') return json(405, { error: 'method not allowed' });
          return await portalToken(request, env);
        }
        if (url.pathname === '/api/motor-gdrive/callback') return await motorGdCallback(url, env);
        if (url.pathname === '/api/acc-int' || url.pathname === '/api/acc-int/upload' || url.pathname === '/api/acc-int/pair') {
          if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' } });
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          const res = await accInt(request, env, url);
          const h = new Headers(res.headers); h.set('Access-Control-Allow-Origin', '*');
          return new Response(res.body, { status: res.status, headers: h });
        }
        if (url.pathname === '/api/motor-gdrive') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await motorGd(request, env);
        }
        if (url.pathname.startsWith('/api/wachat-hook/')) {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await waHook(request, env, ctx, url.pathname.slice('/api/wachat-hook/'.length));
        }
        if (url.pathname === '/api/wachat-upload') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await waUpload(request, env, url);
        }
        if (url.pathname === '/api/wachat-media') return await waMedia(request, env, url);
        if (url.pathname === '/api/wachat') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await waApi(request, env);
        }
        if (url.pathname.startsWith('/api/motor-wa-hook/')) {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await motorWaHook(request, env, ctx, url.pathname.slice('/api/motor-wa-hook/'.length));
        }
        if (url.pathname === '/api/motor-domain') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await motorDomain(request, env);
        }
        if (url.pathname === '/api/motor-wa') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await motorWa(request, env);
        }
        if (url.pathname === '/api/motor-photo') {
          if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
          return await motorPhoto(request, env);
        }
        if (url.pathname === '/api/portal-client') {
          if (request.method !== 'GET') return json(405, { error: 'method not allowed' });
          return await portalClient(request, env);
        }
        return json(404, { error: 'unknown endpoint: ' + url.pathname });
      } catch (e) {
        console.error('API error on', url.pathname, e);
        return json(500, {
          error: (e && (e.message || e.code)) || 'internal error',
          where: url.pathname
        });
      }
    }

    // 1.4) زبون شغّال عالنسخة المحلية (عندو نفق): الرابط القديم /portal-trade/<slug> أو /portal/<slug>
    //      بيتحوّل لرابط النفق — حتى كل المستخدمين يشتغلوا على نفس البيانات (كمبيوتر المحل) وما تنقسم الداتا.
    //      ?cloud=1 بيفتح نسخة السحابة (للإدارة).
    if (isPlatformHost(url.hostname, env) && (request.method === 'GET' || request.method === 'HEAD') && !url.searchParams.has('cloud')) {
      const pm = url.pathname.match(/^\/(portal-trade|portal)\/([^/]+)\/?$/);
      if (pm) {
        try {
          const product = pm[1] === 'portal-trade' ? 'trade' : 'alum';
          const st = await sbGetTO(env, `app_settings?product_code=eq.${product}&slug=eq.${encodeURIComponent(decodeURIComponent(pm[2]).toLowerCase())}&select=client_id&limit=1`, 2500);
          const cid = st && st[0] && st[0].client_id;
          if (cid) {
            const tun = await sbGetTO(env, `local_tunnels?client_id=eq.${cid}&tunnel_id=not.is.null&select=hostname&limit=1`, 2500);
            if (tun && tun[0] && tun[0].hostname) return Response.redirect(`https://${tun[0].hostname}/${product}`, 302);
          }
        } catch (e) { /* إذا في مشكلة منكمّل عالسحابة متل العادة */ }
      }
    }

    // 1.5) دومين خاص بمتجر زبون — أي مسار غير الـAPI والصور بيعرض متجره
    if (!isPlatformHost(url.hostname, env)) {
      const host = url.hostname.toLowerCase();
      // دومين خاص بمولّد (motorapp) قبل المتاجر
      const md = await resolveMotorDomain(env, ctx, host);
      if (md) return await serveMotorOnDomain(env, request, url, md);
      // دومين خاص بصفحة «وصلة»
      const ldm = await resolveLinkDomain(env, ctx, host);
      if (ldm) return await serveLinkOnDomain(request, env, url, ldm, ctx);
      // دومين خاص بصفحة «حصّة»
      const hdm = await resolveHissaDomain(env, ctx, host);
      if (hdm) return await serveHissaOnDomain(request, env, url, hdm);
      let slug = await resolveDomain(env, ctx, host);
      if (slug === undefined) return new Response('Temporary error, try again', { status: 503, headers: { 'Retry-After': '120', 'Cache-Control': 'no-store' } });
      // www وبدون www بيشتغلوا مع بعض: لو واحد منهم بس مسجّل بنخدم التاني لنفس المتجر،
      // وبنختار رابط أساسي واحد (canonical) حتى غوغل ما يعتبرهم موقعين مكرّرين
      const altHost = host.startsWith('www.') ? host.slice(4) : 'www.' + host;
      const altSlug = await peekDomain(env, altHost);
      let primary = host;
      if (!slug && altSlug) { slug = altSlug; primary = altHost; }
      else if (slug && altSlug === slug && altHost.startsWith('www.')) primary = altHost;
      if (!slug) {
        // النسخة التانية (www / بدون www) لدومين مولّد أو «وصلة» → 301 للدومين المسجّل
        const mdAlt = await resolveMotorDomain(env, null, altHost);
        const ldAlt = !mdAlt && await resolveLinkDomain(env, null, altHost);
        const hdAlt = !mdAlt && !ldAlt && await resolveHissaDomain(env, null, altHost);
        if ((mdAlt || ldAlt || hdAlt) && (request.method === 'GET' || request.method === 'HEAD')) {
          return Response.redirect('https://' + altHost + url.pathname + url.search, 301);
        }
        return new Response('This domain is not connected to any store.', {
          status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      if (url.pathname.replace(/\/+$/, '').endsWith('/admin')) {
        return Response.redirect(`${env.WEBSITE_URL}/portal-store/${slug}/admin`, 302);
      }
      // رابط واحد للموقع: النسخة التانية (www أو بدونها) بتتحوّل 301 للأساسية
      // حتى غوغل ما يشوف موقعين مكرّرين، والـSitemap يكون على نفس الدومين اللي بالـSearch Console
      if (host !== primary && (request.method === 'GET' || request.method === 'HEAD')) {
        return Response.redirect('https://' + primary + url.pathname + url.search, 301);
      }
      if (url.pathname === '/_sp.json') return await storePublicResponse(env, slug, url, ctx);
      if (url.pathname === '/sitemap.xml') return await storeSitemap(env, slug, 'https://' + primary + '/');
      if (url.pathname === '/robots.txt') {
        return new Response('User-agent: *\nAllow: /\nSitemap: https://' + primary + '/sitemap.xml\n',
          { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
      }
      if (url.pathname === '/llms.txt') return await storeLlms(env, slug, 'https://' + primary + '/', ctx);
      if (/\.[a-z0-9]{2,5}$/i.test(url.pathname)) {
        return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      // أي مسار غير الجذر ما بيستعمله المتجر الجديد (بيشتغل بـ / و ?p= و #) — يعني رابط قديم أو غلط
      const lpath = url.pathname.replace(/\/+$/, '') || '/';
      if (lpath !== '/' && (request.method === 'GET' || request.method === 'HEAD')) {
        const hit = await legacyRoute(env, slug, lpath);
        if (hit === 'gone') return new Response('410 Gone', { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' } });
        if (hit === 'home') return Response.redirect('https://' + url.hostname + '/', 301);
        if (hit) return Response.redirect('https://' + url.hostname + '/?p=' + hit, 301);
        const shell = await serveStore(env, url, slug, primary, ctx);       // 404 حقيقي (مش 200) + بنعرض المتجر للزائر
        return new Response(shell.body, { status: 404, headers: shell.headers });
      }
      return await serveStore(env, url, slug, primary, ctx);
    }

    // 1.55) «حصّة»: /h/<slug> صفحة التلاميذ — /h/<slug>/admin لوحة الأستاذ — /portal-hissa/<slug>[/admin] بيتحوّل
    const hsa = url.pathname.match(/^\/h\/([a-z0-9-]{2,31})\/admin\/?$/i);
    if (hsa) return await serveHissaAdmin(env, url, hsa[1].toLowerCase(), false);
    const hsm = url.pathname.match(/^\/h\/([a-z0-9-]{2,31})\/?$/i);
    if (hsm && (request.method === 'GET' || request.method === 'HEAD')) return await serveHissa(env, url, hsm[1].toLowerCase(), false);
    const hsp = url.pathname.match(/^\/portal-hissa\/([a-z0-9-]{2,31})(\/admin)?\/?$/i);
    if (hsp) return Response.redirect(url.origin + '/h/' + hsp[1].toLowerCase() + (hsp[2] || '') + url.search, 301);

    // 1.6) «وصلة»: /l/<slug> (والرابط القديم /portal-link/<slug> بيتحوّل عليه)
    const lka = url.pathname.match(/^\/l\/([a-z0-9-]{2,31})\/admin\/?$/i);
    if (lka) return await serveLinkAdmin(env, url, lka[1].toLowerCase());
    const lkm = url.pathname.match(/^\/l\/([^/]+)\/?$/);
    if (lkm && (request.method === 'GET' || request.method === 'HEAD')) return await serveLink(request, env, url, decodeURIComponent(lkm[1]).toLowerCase(), ctx);
    const lkp = url.pathname.match(/^\/portal-link\/([^/]+)\/?$/);
    if (lkp) return Response.redirect(url.origin + '/l/' + lkp[1] + url.search, 301);

    // 1.7) خريطة الموقع لمتجر على دومين المنصة: /portal-store/<slug>/sitemap.xml
    const smm = url.pathname.match(/^\/portal-store\/([^/]+)\/sitemap\.xml$/);
    if (smm) {
      const sl = decodeURIComponent(smm[1]).toLowerCase();
      return await storeSitemap(env, sl, url.origin + '/portal-store/' + encodeURIComponent(sl));
    }
    const spj = url.pathname.match(/^\/portal-store\/([^/]+)\/_sp\.json$/);
    if (spj) return await storePublicResponse(env, decodeURIComponent(spj[1]).toLowerCase(), url, ctx);
    const spm = url.pathname.match(/^\/portal-store\/([^/]+)\/?$/);
    if (spm && request.method === 'GET') return await serveStore(env, url, decodeURIComponent(spm[1]).toLowerCase(), null, ctx);

    // 2) طلب لملف حقيقي (فيه امتداد صريح متل .css / .js / .png) — نخدمه متل ما هو
    if (/\.[a-z0-9]{2,5}$/i.test(url.pathname)) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return withCache(asset, url.pathname);
      // ملف ناقص — نرجّع 404 صريح بدل ما نرجّع HTML
      // وإلا بيوصل للمتصفح HTML مكان css/js والصفحة بتطلع بيضا بلا سبب واضح
      return new Response('Not found: ' + url.pathname, {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }

    // 3) مسار صفحة (بدون امتداد) — نحدد الصفحة الصحيحة بأنفسنا دايماً،
    //    بدون ما نسأل Cloudflare مباشرة (تفادياً لأي تخمين افتراضي غير متوقع منه)
    const page = pageFor(url.pathname);
    const res = await env.ASSETS.fetch(new URL(page, url.origin));
    return new Response(res.body, {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });
  }
};
export default LA_WORKER;
