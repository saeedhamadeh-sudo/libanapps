/* ===== DAFTAR JS START — ثيم «دفتر»: الخطوط + قائمة الهاتف + «أوراق» البرامج (المصدر: assets/theme-daftar.js) ===== */
(function(){
  var d=document.documentElement, isReady=false;
  var FONTS='https://fonts.googleapis.com/css2?family=Alexandria:wght@400;500;600;700;800&family=Noto+Naskh+Arabic:wght@400;500&family=Source+Serif+4:opsz,wght@8..60,400;8..60,500&display=swap';
  function on(){ return d.getAttribute('data-theme')==='daftar'; }
  function fonts(){
    if(document.getElementById('dtFonts')) return;
    var p=document.createElement('link'); p.rel='preconnect'; p.href='https://fonts.gstatic.com'; p.crossOrigin=''; document.head.appendChild(p);
    var l=document.createElement('link'); l.id='dtFonts'; l.rel='stylesheet'; l.href=FONTS; document.head.appendChild(l);
  }
  function meta(){
    var m=document.querySelector('meta[name="theme-color"]');
    if(m){ if(!m.dataset.dtOrig) m.dataset.dtOrig=m.content; m.content= on() ? '#FFFFFF' : m.dataset.dtOrig; }
  }
  // نلفّ مبدّل الثيم الموجود (من ملف أفق) حتى نضيف/نشيل تحسينات «دفتر»
  var prev=window.LASiteTheme;
  window.LASiteTheme=function(v){
    if(typeof prev==='function') prev(v);
    else { if(!v||v==='default') d.removeAttribute('data-theme'); else d.setAttribute('data-theme',v); try{localStorage.setItem('la_site_theme',v||'default');}catch(e){} }
    if(v==='daftar') fonts();
    meta();
    if(isReady){ if(on()) enhance(); else teardown(); }
  };
  if(on()) fonts();

  /* ---------- ترجمة النصوص التي يضيفها الثيم ---------- */
  var T={
    'ميني ماركت الأرز':['Cedar Minimarket','Minimarché du Cèdre'],
    'بعقلين — الشوف':['Baaqline — Chouf','Baakline — Chouf'],
    'فاتورة':['Invoice','Facture'],
    'خبز عربي':['Pita bread','Pain libanais'],
    'لبنة بلدية':['Labneh','Labné'],
    'زيت زيتون':['Olive oil',"Huile d'olive"],
    'قهوة':['Coffee','Café'],
    'مياه معدنية':['Mineral water','Eau minérale'],
    'المجموع':['Total','Total'],
    'بالليرة':['In LBP','En LBP'],
    'ل.ل.':['LBP','LBP'],
    'سعر الصرف':['Exchange rate','Taux de change'],
    'شكرًا لزيارتكم':['Thank you for your visit','Merci de votre visite'],
    'مناقيش الضيعة':['Village Manakish','Manakich du Village'],
    'مفتوح الآن · توصيل':['Open now · Delivery','Ouvert · Livraison'],
    'مفتوح الآن':['Open now','Ouvert'],
    'توصيل':['Delivery','Livraison'],
    'مناقيش':['Manakish','Manakich'],
    'سندويشات':['Sandwiches','Sandwichs'],
    'مشروبات':['Drinks','Boissons'],
    'منقوشة زعتر':["Za'atar manousheh",'Manouché au zaatar'],
    'منقوشة جبنة':['Cheese manousheh','Manouché au fromage'],
    'لحم بعجين':['Lahm bi ajeen','Lahm bi ajine'],
    'زيت زيتون وسمّاق':['Olive oil & sumac','Huile et sumac'],
    'عكاوي وموزاريلا':['Akkawi & mozzarella','Akkawi et mozzarella'],
    'لحمة وبندورة':['Meat & tomato','Viande et tomate'],
    'أرسل الطلب عبر واتساب':['Send order via WhatsApp','Commander via WhatsApp'],
    'جدول قص — واجهة ألمنيوم':['Cut list — aluminium façade','Feuille de coupe — façade alu'],
    'القطعة':['Piece','Pièce'],
    'العرض':['Width','Largeur'],
    'الارتفاع':['Height','Hauteur'],
    'العدد':['Qty','Qté'],
    'م²':['m²','m²'],
    'شبّاك':['Window','Fenêtre'],
    'باب':['Door','Porte'],
    'منور':['Skylight','Lucarne'],
    'مجموع المساحة':['Total area','Surface totale'],
    'سعر المتر':['Price per m²','Prix au m²'],
    'المبلغ':['Amount','Montant'],
    'إشعار اشتراك المولّد':['Generator subscription notice','Avis d’abonnement générateur'],
    'تشرين الثاني':['November','Novembre'],
    'قراءة العدّاد هذا الشهر':["This month's meter reading",'Relevé du compteur ce mois-ci'],
    'القراءة السابقة':['Previous reading','Relevé précédent'],
    'القراءة الحالية':['Current reading','Relevé actuel'],
    'الاستهلاك':['Consumption','Consommation'],
    'سعر الكيلوواط':['Price per kWh','Prix du kWh'],
    'أُرسل للمشترك عبر واتساب':['Sent to the subscriber on WhatsApp','Envoyé à l’abonné sur WhatsApp'],
    'نادي الشوف الرياضي':['Chouf Sports Club','Club Sportif du Chouf'],
    'بطاقة عضوية':['Membership card','Carte de membre'],
    'كريم حدّاد':['Karim Haddad','Karim Haddad'],
    'ذهبية — حتى':['Gold — until','Or — jusqu’au'],
    'شاشة الباب':['Door screen','Écran d’entrée'],
    'الاشتراك ساري':['Membership active','Abonnement actif'],
    'دخول مسجّل':['Check-in recorded','Entrée enregistrée'],
    'بيت التقنية':['Tech House','Maison Tech'],
    'سمّاعات لاسلكية':['Wireless earbuds','Écouteurs sans fil'],
    'شاحن سريع':['Fast charger','Chargeur rapide'],
    'ساعة ذكية':['Smart watch','Montre connectée'],
    'حقيبة لابتوب':['Laptop bag','Sacoche'],
    'القائمة':['Menu','Menu']
  };
  function learn(){
    if(!window.siteLearn) return false;
    for(var k in T){ if(Object.prototype.hasOwnProperty.call(T,k)) window.siteLearn(k,T[k][0],T[k][1]); }
    if(window.siteRelang) window.siteRelang();
    return true;
  }

  /* ---------- «الأوراق» ---------- */
  function receipt(){
    return '<div class="dt-printer" aria-hidden="true"></div>'+
      '<div class="dt-rc dt-paper">'+
        '<div class="rc-h"><b>ميني ماركت الأرز</b><small>بعقلين — الشوف</small></div>'+
        '<div class="rc-meta"><span>فاتورة <span dir="ltr">#1024</span></span><span>30/11/2026 14:32</span></div>'+
        '<ul>'+
          '<li><i>2×</i><span>خبز عربي</span><em>1.80</em></li>'+
          '<li><i>1×</i><span>لبنة بلدية</span><em>3.50</em></li>'+
          '<li><i>1×</i><span>زيت زيتون</span><em>9.00</em></li>'+
          '<li><i>1×</i><span>قهوة</span><em>4.25</em></li>'+
          '<li><i>6×</i><span>مياه معدنية</span><em>2.10</em></li>'+
        '</ul>'+
        '<div class="rc-t"><b>المجموع</b><span class="usd">20.65<span>$</span></span></div>'+
        '<div class="rc-l"><span>بالليرة</span><span class="lbp">1,848,175<span>ل.ل.</span></span></div>'+
        '<div class="rc-rate"><span>سعر الصرف</span><span>1$ = 89,500</span></div>'+
        '<div class="rc-f">شكرًا لزيارتكم</div>'+
        '<div class="rc-bar" aria-hidden="true"></div>'+
      '</div>';
  }
  function menu(){
    return '<div class="dt-phone"><div class="scr dt-menu">'+
      '<div class="mh"><b>مناقيش الضيعة</b><small>مفتوح الآن · توصيل</small></div>'+
      '<div class="mc"><span class="on">مناقيش</span><span>سندويشات</span><span>مشروبات</span></div>'+
      '<div class="mi"><i class="f1"></i><div><b>منقوشة زعتر</b><small>زيت زيتون وسمّاق</small></div><div style="text-align:end"><em>1.50 $</em><span class="q">2</span></div></div>'+
      '<div class="mi"><i class="f2"></i><div><b>منقوشة جبنة</b><small>عكاوي وموزاريلا</small></div><div style="text-align:end"><em>2.50 $</em><span class="q">1</span></div></div>'+
      '<div class="mi"><i class="f3"></i><div><b>لحم بعجين</b><small>لحمة وبندورة</small></div><div style="text-align:end"><em>3.00 $</em><span class="q">1</span></div></div>'+
      '<div class="mb"><span>أرسل الطلب عبر واتساب</span><em><b class="cnt">8.50</b> $</em></div>'+
    '</div></div>';
  }
  function cut(){
    // رسم تقني بسيط لواجهة: شبّاك + باب
    var dwg='<svg class="dwg" viewBox="0 0 300 120" fill="none" stroke="#1C2A36" stroke-width="1.4" aria-hidden="true">'+
      '<rect x="12" y="10" width="120" height="96"/><line x1="72" y1="10" x2="72" y2="106"/><rect x="18" y="16" width="48" height="84" stroke-width=".8"/><rect x="78" y="16" width="48" height="84" stroke-width=".8"/>'+
      '<rect x="168" y="10" width="72" height="104"/><rect x="174" y="16" width="60" height="92" stroke-width=".8"/><circle cx="228" cy="64" r="2.4" fill="#1C2A36"/>'+
      '<g stroke="#1F5F8B" stroke-width=".9"><line x1="12" y1="116" x2="132" y2="116"/><line x1="12" y1="112" x2="12" y2="120"/><line x1="132" y1="112" x2="132" y2="120"/>'+
      '<line x1="258" y1="10" x2="258" y2="114"/><line x1="254" y1="10" x2="262" y2="10"/><line x1="254" y1="114" x2="262" y2="114"/></g>'+
      '<g fill="#1F5F8B" stroke="none" font-size="9" font-family="Alexandria,sans-serif"><text x="62" y="114" text-anchor="middle">120</text><text x="268" y="66">210</text></g></svg>';
    return '<div class="dt-cut dt-paper">'+
      '<div class="ch"><b>جدول قص — واجهة ألمنيوم</b><small>#A-217</small></div>'+ dwg +
      '<table><thead><tr><th>القطعة</th><th>العرض</th><th>الارتفاع</th><th>العدد</th><th>م²</th></tr></thead><tbody>'+
        '<tr><td>شبّاك</td><td>120</td><td>150</td><td>4</td><td>7.20</td></tr>'+
        '<tr><td>باب</td><td>90</td><td>210</td><td>2</td><td>3.78</td></tr>'+
        '<tr><td>منور</td><td>60</td><td>60</td><td>6</td><td>2.16</td></tr>'+
      '</tbody></table>'+
      '<div class="ct"><span>مجموع المساحة</span><em>13.14 m²</em></div>'+
      '<div class="ct"><span>سعر المتر</span><em>85 $</em></div>'+
      '<div class="cg"><b>المبلغ</b><em>1,116.90 $</em></div>'+
    '</div>';
  }
  function meter(){
    var digits='05046'.split('').map(function(c,i){ return '<span'+(i===4?' class="r"':'')+'>'+c+'</span>'; }).join('');
    return '<div class="dt-meter dt-paper">'+
      '<div class="mh"><b>إشعار اشتراك المولّد</b><small>تشرين الثاني</small></div>'+
      '<div class="dial" aria-hidden="true">'+digits+'</div><div class="dcap">قراءة العدّاد هذا الشهر</div>'+
      '<dl><dt>القراءة السابقة</dt><dd>4,812</dd><dt>القراءة الحالية</dt><dd>5,046</dd>'+
      '<dt>الاستهلاك</dt><dd>234 kWh</dd><dt>سعر الكيلوواط</dt><dd>0.38 $</dd></dl>'+
      '<div class="mt"><b>المجموع</b><em>88.92 $</em></div>'+
      '<div class="ml"><span>بالليرة</span><em>7,958,340 LBP</em></div>'+
      '<div class="wa"><i></i><span>أُرسل للمشترك عبر واتساب</span></div>'+
    '</div>';
  }
  function club(){
    // رمز QR شكلي ثابت
    var bits='11111110101111110001001010000101010110100110001011111011100101111100101010101010100000111000101100101111010011010011001110001111111001011001000001011010111101011110100111101010100001001111111101010111';
    var q='';
    for(var i=0;i<121;i++) q+='<i'+(bits.charAt(i%bits.length)==='1'?'':' class="o"')+'></i>';
    return '<div class="dt-club">'+
      '<div class="cd"><div><small>بطاقة عضوية</small><b>نادي الشوف الرياضي</b></div>'+
        '<div class="qr" aria-hidden="true">'+q+'</div>'+
        '<div class="nm"><small>ذهبية — حتى <span dir="ltr">12/2027</span></small><b>كريم حدّاد</b></div></div>'+
      '<div class="door"><div><span>شاشة الباب</span><em>18:04</em></div><div><span class="ok">الاشتراك ساري</span><span>دخول مسجّل</span></div></div>'+
    '</div>';
  }
  function store(){
    return '<div class="dt-store">'+
      '<div class="sb"><i></i><i></i><i></i><span>techhouse.com</span></div>'+
      '<div class="sh"><b>بيت التقنية</b><small>Hot Sale</small></div>'+
      '<div class="sg">'+
        '<div class="sp"><i class="p1"></i><b>سمّاعات لاسلكية</b><em>29 $</em><s>39 $</s></div>'+
        '<div class="sp"><i class="p2"></i><b>حقيبة لابتوب</b><em>24 $</em></div>'+
        '<div class="sp"><i class="p3"></i><b>ساعة ذكية</b><em>45 $</em><s>59 $</s></div>'+
        '<div class="sp"><i class="p4"></i><b>شاحن سريع</b><em>12 $</em></div>'+
      '</div></div>';
  }
  var ART={receipt:receipt,menu:menu,cut:cut,meter:meter,club:club,store:store};

  function pageKind(){
    var p=(location.pathname||'/').toLowerCase().replace(/\.html$/,'').replace(/\/+$/,'');
    if(p===''||p==='/index') return 'home';
    if(/trade/.test(p)) return 'trade';
    if(/menus/.test(p)) return 'menus';
    if(/industrial/.test(p)) return 'industrial';
    if(/store/.test(p)) return 'store';
    if(/club/.test(p)) return 'club';
    if(/motor/.test(p)) return 'motor';
    if(/link/.test(p)) return 'link';
    if(/signup|login|reset/.test(p)) return 'auth';
    if(/account/.test(p)) return 'account';
    return 'other';
  }
  var KIND_ART={home:'receipt',trade:'receipt',menus:'menu',industrial:'cut',store:'store',club:'club',motor:'meter'};
  var KIND_HREF={trade:'/trade-info',menus:'/menus',industrial:'/industrial',store:'/store-info',club:'/club-info',motor:'/motor-info',link:'/link-info'};

  function el(tag,cls,html){ var e=document.createElement(tag); if(cls) e.className=cls; if(html!=null) e.innerHTML=html; e.setAttribute('data-dt',''); return e; }
  var ICON_MENU='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
  function reduce(){ return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }

  function enhance(){
    if(!on() || d.classList.contains('dt-on')) return;
    d.classList.add('dt-on');
    var kind=pageKind();
    if(KIND_HREF[kind]) d.classList.add('dt-p-'+kind);
    if(kind==='home') d.classList.add('dt-p-home');

    // الرابط الحالي في القائمة
    Array.prototype.forEach.call(document.querySelectorAll('nav .links a'),function(a){
      if(KIND_HREF[kind] && a.getAttribute('href')===KIND_HREF[kind]) a.setAttribute('aria-current','page');
    });

    // قائمة الهاتف
    var nav=document.querySelector('nav'), row=document.querySelector('nav .row'), links=document.querySelector('nav .links');
    if(row && links && !row.querySelector('.dt-burger')){
      var bt=el('button','dt-burger',ICON_MENU); bt.type='button'; bt.setAttribute('aria-label','القائمة'); bt.setAttribute('aria-expanded','false');
      bt.addEventListener('click',function(){ var o=nav.classList.toggle('dt-open'); bt.setAttribute('aria-expanded',o?'true':'false'); });
      links.addEventListener('click',function(){ nav.classList.remove('dt-open'); bt.setAttribute('aria-expanded','false'); });
      row.insertBefore(bt,row.firstChild);
    }
    // الروابط بتنطوي داخل زر القائمة كل ما ما ساعت (أي شاشة، أي لغة) — بلا تداخل مع الأزرار
    if(nav && links){
      var fit=function(){
        if(!on()) return;
        if(nav.classList.contains('dt-open')) return;
        nav.classList.remove('dt-compact');
        var over = links.scrollWidth > links.clientWidth + 1 || links.clientWidth < 40;
        nav.classList.toggle('dt-compact', over);
      };
      fit();
      window.addEventListener('resize',fit,{passive:true});
      if(window.ResizeObserver) new ResizeObserver(fit).observe(row);
      if(window.MutationObserver) new MutationObserver(function(){ requestAnimationFrame(fit); }).observe(links,{subtree:true,characterData:true,childList:true});
      if(document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
    }
    // الهاتف: «تسجيل الدخول» بتصير «دخول» (نفس الكبسة، نص أقصر)
    Array.prototype.forEach.call(document.querySelectorAll('nav .row > .btn-g'),function(g){
      var fix=function(){ var t=(g.textContent||'').trim(); if(t==='تسجيل الدخول' && !g.querySelector('.dt-full')){ g.innerHTML='<span class="dt-full">تسجيل الدخول</span><span class="dt-short">دخول</span>'; } };
      fix(); if(window.MutationObserver) new MutationObserver(fix).observe(g,{childList:true});
    });
    // الهاتف: كبسة اللغة الحالية بتفتح الخيارات، واختيار لغة بيسكّرها
    var lb=document.getElementById('langBtns');
    if(lb && !lb.dataset.dtl){ lb.dataset.dtl='1';
      lb.addEventListener('click',function(e){
        if(window.innerWidth>560) return;
        var b=e.target.closest('button'); if(!b) return;
        if(!lb.classList.contains('dt-lopen') && b.classList.contains('active')){ e.stopPropagation(); e.preventDefault(); lb.classList.add('dt-lopen'); return; }
        lb.classList.remove('dt-lopen');
      },true);
      document.addEventListener('click',function(e){ if(!lb.contains(e.target)) lb.classList.remove('dt-lopen'); });
    }
    // على الهاتف: رابط الدخول/حسابي ينتقل إلى القائمة
    var g=row && row.querySelector(':scope > .btn-g');
    if(g && links && !links.querySelector('.dt-mlink')){
      var m=el('a','dt-mlink',null); m.href=g.getAttribute('href'); m.textContent=(g.textContent||'').trim();
      links.appendChild(m);
    }

    // «الورقة» في البطل
    var inner=document.querySelector('header.hero .inner');
    var ak=KIND_ART[kind];
    if(inner && ak && !inner.querySelector('.dt-art')){
      var box=el('div','dt-art dt-art-'+ak,ART[ak]());
      if(ak==='receipt' && !reduce()) box.classList.add('dt-print');
      inner.appendChild(box);
      if(!reduce() && ak!=='receipt') story(ak,box);
    }

    // الدخول/التسجيل: لوحة جانبية
    var form=document.querySelector('section > .wrap.form');
    if(form && kind==='auth' && !document.querySelector('.dt-aside')){
      var sec=form.parentNode; sec.classList.add('dt-auth'); sec.setAttribute('data-dt-auth','');
      var page=(location.pathname||'').toLowerCase();
      var title=/signup/.test(page)?'ابدأ خلال دقيقة':(/reset/.test(page)?'استعد حسابك في دقيقة':'مرحبًا بعودتك');
      var aside=el('aside','dt-aside',
        '<h3>'+title+'</h3>'+
        '<p>منيو المطاعم، ومحاسبة الصناعيين والتجّار، والمتجر الإلكتروني — بحساب واحد.</p>'+
        '<ul><li>تفعيل فوري بعد الدفع</li><li>الدولار والليرة في جميع البرامج</li><li>يعمل على الهاتف والكمبيوتر</li><li>دعم محلي باللغة العربية</li></ul>'+
        '<div class="dt-art">'+receipt()+'</div>');
      aside.setAttribute('aria-hidden','true');
      sec.appendChild(aside);
    }

    // شعار أبيض في التذييل
    var fb=document.getElementById('footBrand');
    if(fb && !document.querySelector('.dt-flogo')){
      var lg=el('img','dt-flogo',null); lg.src='/assets/logo/libanapps-logo-white.png'; lg.alt='LibanApps'; lg.width=210; lg.height=54;
      fb.parentNode.insertBefore(lg,fb);
    }
    // ظهور تدريجي للأقسام والصفوف
    if(!reduce() && ('IntersectionObserver' in window)){
      var els=document.querySelectorAll('section .head, .pcard, .nw, .feat>div, .plan, .grid2>*, .band');
      var io=new IntersectionObserver(function(list){
        list.forEach(function(en){ if(en.isIntersecting){ en.target.classList.add('dt-in'); io.unobserve(en.target); } });
      },{rootMargin:'0px 0px -6% 0px',threshold:.06});
      Array.prototype.forEach.call(els,function(x){
        var i=Array.prototype.indexOf.call(x.parentNode.children,x);
        x.style.setProperty('--dt-d',(Math.min(i,5)*0.07)+'s'); x.classList.add('dt-rv'); io.observe(x);
      });
      d.classList.add('dt-js');
      setTimeout(function(){ Array.prototype.forEach.call(document.querySelectorAll('.dt-rv:not(.dt-in)'),function(x){
        if(x.getBoundingClientRect().top<window.innerHeight) x.classList.add('dt-in'); }); },2500);
      // الباقات بتنرسم بعد التحميل — نعطيها الظهور كمان
      var pl=document.getElementById('planList');
      if(pl && window.MutationObserver) new MutationObserver(function(){
        Array.prototype.forEach.call(pl.querySelectorAll('.plan:not(.dt-rv)'),function(x,i){ x.style.setProperty('--dt-d',(i*0.08)+'s'); x.classList.add('dt-rv'); io.observe(x); });
      }).observe(pl,{childList:true});
    }
    if(!learn()){ var n=0; (function retry(){ if(!learn() && n++<40) setTimeout(retry,100); })(); }
  }
  /* ---------- قصص «الأوراق» المتحرّكة ---------- */
  function fmt(n,dec,sep){ var s=n.toFixed(dec); if(sep){ var p=s.split('.'); p[0]=p[0].replace(/\B(?=(\d{3})+(?!\d))/g,','); s=p.join('.'); } return s; }
  function count(el,to,dec,ms,sep){
    if(!el) return; var t0=null; dec=dec||0;
    function f(ts){ if(!t0) t0=ts; var k=Math.min(1,(ts-t0)/ms), e=1-Math.pow(1-k,3);
      el.textContent=fmt(to*e,dec,sep); if(k<1) requestAnimationFrame(f); }
    requestAnimationFrame(f);
  }
  function later(ms,fn){ setTimeout(fn,ms); }
  function story(kind,box){
    box.classList.add('dt-anim');
    var run=function(){
      box.classList.add('go');
      if(kind==='menu'){
        var rows=box.querySelectorAll('.mi'), bar=box.querySelector('.mb'), cnt=box.querySelector('.cnt'), tot=0, add=[3,2.5,3];
        if(cnt) cnt.textContent='0.00';
        Array.prototype.forEach.call(rows,function(r,i){
          later(250+i*420,function(){ r.classList.add('on'); });
          later(1700+i*450,function(){ r.classList.add('added'); tot+=add[i]; if(cnt) cnt.textContent=fmt(tot,2); bar.classList.add('bump'); later(220,function(){ bar.classList.remove('bump'); }); });
        });
      } else if(kind==='cut'){
        var tr=box.querySelectorAll('tbody tr'), ems=box.querySelectorAll('.ct em, .cg em');
        Array.prototype.forEach.call(tr,function(r,i){ later(700+i*380,function(){ r.classList.add('on','flash'); later(700,function(){ r.classList.remove('flash'); }); }); });
        later(1900,function(){
          if(ems[0]){ ems[0].innerHTML='<span>0</span> m²'; count(ems[0].firstChild,13.14,2,900); }
          if(ems[2]){ ems[2].innerHTML='<span>0</span> $'; count(ems[2].firstChild,1116.90,2,1200,true); }
        });
      } else if(kind==='meter'){
        var sp=box.querySelectorAll('.dial span'), from=4812, to=5046, t0=null, wa=box.querySelector('.wa'), tot=box.querySelector('.mt em'), lbp=box.querySelector('.ml em');
        var paint=function(v){ var s=String(v).padStart(5,'0'); Array.prototype.forEach.call(sp,function(x,i){ if(x.textContent!==s[i]){ x.textContent=s[i]; x.classList.remove('tick'); void x.offsetWidth; x.classList.add('tick'); } }); };
        paint(from);
        later(400,function(){ (function f(ts){ if(!t0) t0=ts; var k=Math.min(1,(ts-t0)/1800), e=1-Math.pow(1-k,3); paint(Math.round(from+(to-from)*e)); if(k<1) requestAnimationFrame(f); })(performance.now()); });
        later(2300,function(){ if(tot){ tot.innerHTML='<span>0</span> $'; count(tot.firstChild,88.92,2,900); } if(lbp){ lbp.innerHTML='<span>0</span> LBP'; count(lbp.firstChild,7958340,0,900,true); } });
        later(3300,function(){ if(wa) wa.classList.add('on'); });
      } else if(kind==='club'){
        var door=box.querySelector('.door'); later(2600,function(){ if(door) door.classList.add('ok-on'); });
      } else if(kind==='store'){
        var ps=box.querySelectorAll('.sp');
        Array.prototype.forEach.call(ps,function(x,i){ if(!x.querySelector('s')) return;
          var em=x.querySelector('em'), now=parseFloat(em.textContent), old=parseFloat(x.querySelector('s').textContent);
          em.innerHTML='<span>'+old+'</span> $';
          later(900+i*350,function(){ x.classList.add('sale'); var t1=null;
            (function f(ts){ if(!t1) t1=ts; var k=Math.min(1,(ts-t1)/700); em.firstChild.textContent=String(Math.round(old-(old-now)*k)); if(k<1) requestAnimationFrame(f); })(performance.now()); });
        });
      }
    };
    if('IntersectionObserver' in window){
      var io=new IntersectionObserver(function(l){ if(l[0].isIntersecting){ io.disconnect(); run(); } },{threshold:.35});
      io.observe(box);
    } else run();
  }
  function teardown(){
    if(!d.classList.contains('dt-on')) return;
    d.classList.remove('dt-on','dt-js','dt-p-home');
    Array.prototype.forEach.call(document.querySelectorAll('.dt-rv'),function(x){ x.classList.remove('dt-rv','dt-in'); });
    d.className=d.className.replace(/\bdt-p-\w+/g,'').trim();
    Array.prototype.forEach.call(document.querySelectorAll('[data-dt]'),function(x){ x.parentNode && x.parentNode.removeChild(x); });
    Array.prototype.forEach.call(document.querySelectorAll('[data-dt-auth]'),function(x){ x.classList.remove('dt-auth'); });
    Array.prototype.forEach.call(document.querySelectorAll('nav .links a[aria-current]'),function(a){ a.removeAttribute('aria-current'); });
    var n=document.querySelector('nav'); if(n) n.classList.remove('dt-open','dt-scrolled');
  }

  function ready(){
    isReady=true; meta();
    var nav=document.querySelector('nav');
    if(nav) window.addEventListener('scroll',function(){ if(on()) nav.classList.toggle('dt-scrolled',window.scrollY>4); },{passive:true});
    try{ if(on()) enhance(); }catch(e){ console.error('Daftar theme:',e); }
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',ready); else ready();
})();
/* ===== DAFTAR JS END ===== */
