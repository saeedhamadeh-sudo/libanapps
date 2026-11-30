/* ============================================================
   LibanApps — تثبيت الموقع كتطبيق (Android + iPhone + الكمبيوتر)
   · أندرويد/كروم/إيدج: زر «تثبيت» يفتح نافذة التثبيت الرسمية للمتصفح
   · آيفون/آيباد: شرح خطوتين (زر المشاركة ← «إضافة إلى الشاشة الرئيسية»)
   · التطبيق المثبّت يفتح على نفس الصفحة اللي تثبّت منها (رابط برنامج الزبون)
   · ما بيظهر بالنسخة المحلية (LibanApps Local) ولا داخل التطبيق المثبّت
   ============================================================ */
(function(){
  'use strict';
  var W=window, D=document, UA=navigator.userAgent||'';
  if(W.__laPwa) return; W.__laPwa=1;
  if(W.LA_LOCAL || /Electron/i.test(UA)) return;

  var standalone = (W.matchMedia && W.matchMedia('(display-mode: standalone)').matches) || navigator.standalone===true;
  var IOS = /iPhone|iPad|iPod/i.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints>1);
  var KEY='la_pwa_later', LATER_DAYS=14;

  /* ---------- اسم التطبيق حسب الصفحة ---------- */
  var path=location.pathname||'/';
  var CFG=W.LA_PWA||{};   // صفحة بتحدد اسم وأيقونة تطبيقها (مثلاً «حصّة»: اسم الأستاذ وصورته)
  function appName(){
    if(CFG.name) return String(CFG.name);
    if(/^\/(portal-trade\/|trade$|app-trade)/i.test(path)) return 'LibanApps — محاسبة التجارة';
    if(/^\/(portal\/|alum$)/i.test(path) || /app-alum/i.test(path)) return 'LibanApps — محاسبة الصناعيين';
    if(/^\/(portal-motor\/|app-motor)/i.test(path)) return 'LibanApps — المولّدات';
    return 'LibanApps';
  }

  /* ---------- manifest + أيقونات ---------- */
  function head(tag,attrs){ var e=D.createElement(tag); for(var k in attrs) e.setAttribute(k,attrs[k]); D.head.appendChild(e); return e; }
  var murl='/app.webmanifest?s='+encodeURIComponent(path+(location.search||''))+'&n='+encodeURIComponent(appName())+(CFG.icon?'&i='+encodeURIComponent(String(CFG.icon).replace(/\?.*$/,'')):'');
  var ml=D.querySelector('link[rel="manifest"]');
  if(ml) ml.setAttribute('href',murl); else head('link',{rel:'manifest',href:murl});
  if(!D.querySelector('link[rel="apple-touch-icon"]')) head('link',{rel:'apple-touch-icon',href:CFG.icon?String(CFG.icon).replace(/\?.*$/,'')+'?w=240':'/assets/logo/icon-180.png'});
  if(!D.querySelector('meta[name="apple-mobile-web-app-capable"]')){
    head('meta',{name:'apple-mobile-web-app-capable',content:'yes'});
    head('meta',{name:'mobile-web-app-capable',content:'yes'});
    head('meta',{name:'apple-mobile-web-app-title',content:CFG.name?String(CFG.name).slice(0,24):'LibanApps'});
    head('meta',{name:'apple-mobile-web-app-status-bar-style',content:'default'});
  }
  // Service Worker (مطلوب للتثبيت على أندرويد) — نفس ملف برامج المحاسبة، ما بيخزّن غير صفحاتها
  try{ if('serviceWorker' in navigator && location.protocol==='https:') navigator.serviceWorker.register('/app-sw.js').catch(function(){}); }catch(e){}

  if(standalone) return;

  /* ---------- النصوص (عربي · English · Français) ---------- */
  var TX={
    ar:{title:'ثبّت LibanApps على جهازك',sub:'يفتح كتطبيق من الشاشة الرئيسية، بنقرة واحدة.',install:'تثبيت',later:'لاحقًا',
        iosTitle:'تثبيت LibanApps على الآيفون',s1:'اضغط زر المشاركة',s1b:'في أسفل الشاشة (أو أعلاها على الآيباد).',
        s2:'اختر «إضافة إلى الشاشة الرئيسية»',s2b:'إذا لم يظهر، مرّر القائمة إلى الأسفل.',s3:'اضغط «إضافة»',s3b:'تظهر أيقونة LibanApps بين تطبيقاتك.',
        safari:'على الآيفون، افتح هذه الصفحة في Safari لتتمكّن من تثبيتها.',done:'تم',close:'إغلاق',btn:'ثبّت التطبيق',mTitle:'تثبيت LibanApps',m1:'افتح قائمة المتصفح',m1b:'النقاط الثلاث ⋮ أعلى الشاشة (أو أسفلها).',m2:'اختر «تثبيت التطبيق» أو «إضافة إلى الشاشة الرئيسية»',m2b:'على الكمبيوتر: أيقونة التثبيت في شريط العنوان.',m3:'اضغط «تثبيت»',m3b:'تظهر أيقونة LibanApps مع تطبيقاتك.',inapp:'أنت داخل متصفح تطبيق (فيسبوك/واتساب…). افتح الصفحة في Chrome لتتمكّن من التثبيت.'},
    en:{title:'Install LibanApps on your device',sub:'Opens like an app from your home screen, in one tap.',install:'Install',later:'Later',
        iosTitle:'Install LibanApps on iPhone',s1:'Tap the Share button',s1b:'At the bottom of the screen (top on iPad).',
        s2:'Choose “Add to Home Screen”',s2b:'If you don’t see it, scroll the menu down.',s3:'Tap “Add”',s3b:'The LibanApps icon appears with your apps.',
        safari:'On iPhone, open this page in Safari to install it.',done:'Done',close:'Close',btn:'Install app',mTitle:'Install LibanApps',m1:'Open the browser menu',m1b:'The three dots ⋮ at the top (or bottom) of the screen.',m2:'Choose “Install app” or “Add to Home screen”',m2b:'On a computer: the install icon in the address bar.',m3:'Tap “Install”',m3b:'The LibanApps icon appears with your apps.',inapp:'You are inside an app browser (Facebook/WhatsApp…). Open this page in Chrome to install it.'},
    fr:{title:'Installez LibanApps sur votre appareil',sub:'S’ouvre comme une application depuis l’écran d’accueil.',install:'Installer',later:'Plus tard',
        iosTitle:'Installer LibanApps sur iPhone',s1:'Touchez le bouton Partager',s1b:'En bas de l’écran (en haut sur iPad).',
        s2:'Choisissez « Sur l’écran d’accueil »',s2b:'S’il n’apparaît pas, faites défiler le menu.',s3:'Touchez « Ajouter »',s3b:'L’icône LibanApps apparaît parmi vos applications.',
        safari:'Sur iPhone, ouvrez cette page dans Safari pour l’installer.',done:'Terminé',close:'Fermer',btn:'Installer l’app',mTitle:'Installer LibanApps',m1:'Ouvrez le menu du navigateur',m1b:'Les trois points ⋮ en haut (ou en bas) de l’écran.',m2:'Choisissez « Installer l’application » ou « Ajouter à l’écran d’accueil »',m2b:'Sur ordinateur : l’icône d’installation dans la barre d’adresse.',m3:'Touchez « Installer »',m3b:'L’icône LibanApps apparaît avec vos applications.',inapp:'Vous êtes dans le navigateur d’une app (Facebook/WhatsApp…). Ouvrez cette page dans Chrome pour l’installer.'}
  };
  if(CFG.name){
    var NM=String(CFG.name).replace(/[&<>"']/g,function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; });
    for(var lk in TX) for(var kk in TX[lk]) TX[lk][kk]=String(TX[lk][kk]).replace(/LibanApps/g,NM);
  }
  function lang(){
    var l=null;
    try{ if(typeof W.siteLang==='function') l=W.siteLang(); }catch(e){}
    if(!l){ try{ l=localStorage.getItem('la_acc_lang')||localStorage.getItem('la_site_lang'); }catch(e){} }
    return (l==='en'||l==='fr')?l:'ar';
  }
  function t(k){ return TX[lang()][k]; }
  function dirOf(){ return lang()==='ar'?'rtl':'ltr'; }

  /* ---------- الشكل ---------- */
  var CSS='.la-pwa{position:fixed;z-index:2147483000;inset-inline:12px;bottom:12px;margin:0 auto;max-width:480px;background:#fff;color:#10283C;'+
    'border:1px solid #D8DEE4;border-radius:16px;box-shadow:0 18px 40px -18px rgba(16,40,60,.55);padding:14px;display:flex;gap:12px;align-items:center;'+
    'font-family:Alexandria,Cairo,system-ui,-apple-system,"Segoe UI",sans-serif;line-height:1.45;animation:laPwaIn .25s ease-out both}'+
    '@keyframes laPwaIn{from{transform:translateY(16px);opacity:0}to{transform:none;opacity:1}}'+
    '@media (prefers-reduced-motion:reduce){.la-pwa{animation:none}}'+
    '.la-pwa img{width:48px;height:48px;border-radius:12px;flex:none}'+
    '.la-pwa .tx{flex:1;min-width:0}.la-pwa b{display:block;font-size:15px;font-weight:700}.la-pwa small{display:block;font-size:13px;color:#5A6B7A;margin-top:2px}'+
    '.la-pwa .bt{display:flex;flex-direction:column;gap:6px;flex:none}'+
    '.la-pwa button,.la-pwa-d button{font:inherit;cursor:pointer;border:0;border-radius:10px;padding:9px 16px;font-size:14px;font-weight:600}'+
    '.la-pwa .go,.la-pwa-d .go{background:#B4560D;color:#fff}.la-pwa .go:hover,.la-pwa-d .go:hover{background:#9A4808}'+
    '.la-pwa .no{background:transparent;color:#5A6B7A;padding:6px 10px}'+
    '.la-pwa-m{position:fixed;inset:0;z-index:2147483001;background:rgba(10,25,40,.55);overflow-y:auto;-webkit-overflow-scrolling:touch;padding:24px 14px;display:flex}'+
    '.la-pwa-d{margin:auto;width:100%;max-width:420px;background:#fff;color:#10283C;border-radius:18px;padding:22px;font-family:Alexandria,Cairo,system-ui,-apple-system,sans-serif;line-height:1.55}'+
    '.la-pwa-d h3{margin:0 0 14px;font-size:19px;font-weight:700;display:flex;align-items:center;gap:10px}.la-pwa-d h3 img{width:36px;height:36px;border-radius:9px}'+
    '.la-pwa-d ol{list-style:none;margin:0;padding:0;counter-reset:s}.la-pwa-d li{counter-increment:s;display:grid;grid-template-columns:32px 1fr;gap:12px;padding:12px 0;border-top:1px solid #E7EBEF}'+
    '.la-pwa-d li::before{content:counter(s);width:28px;height:28px;border-radius:50%;background:#10283C;color:#fff;display:grid;place-items:center;font-size:13px;font-weight:600}'+
    '.la-pwa-d li b{display:flex;align-items:center;gap:8px;font-size:15px}.la-pwa-d li span{display:block;font-size:13.5px;color:#5A6B7A;margin-top:2px}'+
    '.la-pwa-d li svg{width:22px;height:22px;flex:none}.la-pwa-d .note{background:#FFF6EC;border-radius:10px;padding:10px 12px;font-size:13.5px;margin:0 0 12px}'+
    '.la-pwa-d .ac{display:flex;justify-content:flex-end;margin-top:16px}'+
    '.la-inst{display:inline-flex;align-items:center;gap:6px;flex-shrink:0;white-space:nowrap;font:inherit;font-size:14px;font-weight:600;cursor:pointer;'+
      'border:1px solid #146C45;color:#146C45;background:#fff;border-radius:9px;padding:7px 12px;transition:background-color .15s ease,color .15s ease}'+
    '.la-inst:hover{background:#146C45;color:#fff}.la-inst svg{width:18px;height:18px;flex:none}'+
    '@media(max-width:640px){.la-inst span{display:none}.la-inst{padding:7px 9px}}@media(max-width:430px){.la-inst{padding:6px 7px}.la-inst svg{width:17px;height:17px}}';
  function style(){ if(D.getElementById('laPwaCss')) return; var s=D.createElement('style'); s.id='laPwaCss'; s.textContent=CSS; D.head.appendChild(s); }
  var SHARE='<svg viewBox="0 0 24 24" fill="none" stroke="#1F6FEB" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M5 11v8a2 2 0 002 2h10a2 2 0 002-2v-8"/></svg>';
  var ADD='<svg viewBox="0 0 24 24" fill="none" stroke="#10283C" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8v8M8 12h8"/></svg>';

  var ICO=CFG.icon?String(CFG.icon).replace(/\?.*$/,'')+'?w=192':'/assets/logo/icon-192.png';
  var deferred=null, bar=null;
  function laterSet(){ try{ localStorage.setItem(KEY,String(Date.now())); }catch(e){} }
  function laterActive(){ try{ var v=+localStorage.getItem(KEY)||0; return Date.now()-v < LATER_DAYS*864e5; }catch(e){ return false; } }
  function hideBar(){ if(bar){ bar.remove(); bar=null; } }

  function showBar(){
    if(bar || laterActive()) return;
    style();
    bar=D.createElement('div'); bar.className='la-pwa'; bar.setAttribute('role','dialog'); bar.setAttribute('aria-label',t('title')); bar.dir=dirOf();
    bar.setAttribute('data-la-noi18n','');
    bar.innerHTML='<img src="'+ICO+'" alt=""><div class="tx"><b>'+t('title')+'</b><small>'+t('sub')+'</small></div>'+
      '<div class="bt"><button type="button" class="go">'+t('install')+'</button><button type="button" class="no">'+t('later')+'</button></div>';
    bar.querySelector('.go').addEventListener('click',install);
    bar.querySelector('.no').addEventListener('click',function(){ laterSet(); hideBar(); });
    D.body.appendChild(bar);
  }

  function iosHelp(){
    style();
    var m=D.createElement('div'); m.className='la-pwa-m'; m.dir=dirOf(); m.setAttribute('data-la-noi18n','');
    var inSafari=/Safari/i.test(UA) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA|FBAN|FBAV|Instagram/i.test(UA);
    m.innerHTML='<div class="la-pwa-d" role="dialog" aria-modal="true"><h3><img src="'+ICO+'" alt="">'+t('iosTitle')+'</h3>'+
      (inSafari?'':'<p class="note">'+t('safari')+'</p>')+
      '<ol><li><div><b>'+t('s1')+' '+SHARE+'</b><span>'+t('s1b')+'</span></div></li>'+
      '<li><div><b>'+t('s2')+' '+ADD+'</b><span>'+t('s2b')+'</span></div></li>'+
      '<li><div><b>'+t('s3')+'</b><span>'+t('s3b')+'</span></div></li></ol>'+
      '<div class="ac"><button type="button" class="go">'+t('done')+'</button></div></div>';
    // لا تُغلق بالضغط خارجها — فقط بالزر
    m.querySelector('.go').addEventListener('click',function(){ m.remove(); laterSet(); hideBar(); });
    D.body.appendChild(m);
  }

  function menuHelp(){
    style();
    var inApp=/FBAN|FBAV|Instagram|WhatsApp|Line\/|wv\)/i.test(UA);
    var m=D.createElement('div'); m.className='la-pwa-m'; m.dir=dirOf();
    var DOTS='<svg viewBox="0 0 24 24" fill="#10283C" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>';
    m.innerHTML='<div class="la-pwa-d" role="dialog" aria-modal="true"><h3><img src="'+ICO+'" alt="">'+t('mTitle')+'</h3>'+
      (inApp?'<p class="note">'+t('inapp')+'</p>':'')+
      '<ol><li><div><b>'+t('m1')+' '+DOTS+'</b><span>'+t('m1b')+'</span></div></li>'+
      '<li><div><b>'+t('m2')+' '+ADD+'</b><span>'+t('m2b')+'</span></div></li>'+
      '<li><div><b>'+t('m3')+'</b><span>'+t('m3b')+'</span></div></li></ol>'+
      '<div class="ac"><button type="button" class="go">'+t('done')+'</button></div></div>';
    m.querySelector('.go').addEventListener('click',function(){ m.remove(); });
    D.body.appendChild(m);
  }
  // زر ثابت «ثبّت التطبيق» بالشريط العلوي (موجود دائمًا، مش بس لما المتصفح يعرض التثبيت)
  var IC='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M12 7v7M9 11l3 3 3-3"/></svg>';
  function navButton(){
    var row=D.querySelector('nav .row'); if(!row || row.querySelector('.la-inst')) return;
    style();
    var b=D.createElement('button'); b.type='button'; b.className='la-inst'; b.setAttribute('data-la-noi18n','');
    var paint=function(){ b.innerHTML=IC+'<span>'+t('btn')+'</span>'; b.setAttribute('aria-label',t('btn')); b.title=t('btn'); };
    paint(); b.addEventListener('click',function(){ W.LAInstall(); });
    var lang=row.querySelector('.lang-btns');
    if(lang) row.insertBefore(b,lang.nextSibling); else row.appendChild(b);
    var lb=D.getElementById('langBtns'); if(lb) lb.addEventListener('click',function(){ setTimeout(paint,30); });
  }
  if(D.readyState==='loading') D.addEventListener('DOMContentLoaded',navButton); else navButton();
  function install(){
    if(deferred){
      var p=deferred; deferred=null;
      p.prompt();
      (p.userChoice||Promise.resolve({})).then(function(c){ if(c && c.outcome==='dismissed') laterSet(); hideBar(); });
      return;
    }
    if(IOS){ iosHelp(); return; }
    hideBar(); menuHelp();
  }
  // متاح للصفحات (مثلاً زر «ثبّت التطبيق» بأي مكان): window.LAInstall()
  W.LAInstall=function(){ try{ localStorage.removeItem(KEY); }catch(e){} install(); };
  W.LAInstallable=function(){ return !!deferred || IOS; };

  W.addEventListener('beforeinstallprompt',function(e){
    e.preventDefault(); deferred=e;
    if(D.body) showBar(); else D.addEventListener('DOMContentLoaded',showBar);
  });
  W.addEventListener('appinstalled',function(){ hideBar(); laterSet(); });
  if(IOS){ setTimeout(function(){ if(D.body) showBar(); }, 3500); }
})();
