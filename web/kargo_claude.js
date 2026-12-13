/* ===== CLAUDE ETİKET OKUMA (KargoDağıtım uygulaması + Claude) ===== */
(function(){
'use strict';
const DB_NAME='kargo_ocr', DB_STORE='kv';
try{if(typeof localStorage!=='undefined')localStorage.removeItem('kargo_ocr_rows_v1');}catch(e){}

/* ---------- normalize / fuzzy (rapidfuzz ile aynı mantık) ---------- */
function tr(x){
  x=String(x||'').replace(/İ/g,'i').replace(/I/g,'ı').toLowerCase();
  const a='çğıöşüâî', b='cgiosuai';
  for(let i=0;i<a.length;i++)x=x.split(a[i]).join(b[i]);
  return x.replace(/[^a-z0-9 ]/g,' ');
}
function norm(x){return tr(x).split(/\s+/).filter(Boolean).join(' ');}
function lcs(a,b){ // Indel benzerliği için en uzun ortak alt dizi
  if(!a.length||!b.length)return 0;
  if(a.length<b.length){const t=a;a=b;b=t;}
  let prev=new Uint16Array(b.length+1),cur=new Uint16Array(b.length+1);
  for(let i=1;i<=a.length;i++){
    const ca=a.charCodeAt(i-1);
    for(let j=1;j<=b.length;j++){
      cur[j]=ca===b.charCodeAt(j-1)?prev[j-1]+1:(prev[j]>cur[j-1]?prev[j]:cur[j-1]);
    }
    const t=prev;prev=cur;cur=t;cur.fill(0);
  }
  return prev[b.length];
}
function ratio(a,b){const s=a.length+b.length;return s?200*lcs(a,b)/s:100;}
function tokSort(a,b){return ratio(a.split(' ').sort().join(' '),b.split(' ').sort().join(' '));}
function tokSet(a,b){
  const A=new Set(a.split(' ').filter(Boolean)),B=new Set(b.split(' ').filter(Boolean));
  const inter=[...A].filter(x=>B.has(x)).sort(),da=[...A].filter(x=>!B.has(x)).sort(),db=[...B].filter(x=>!A.has(x)).sort();
  if(inter.length&&(!da.length||!db.length))return 100;
  const t0=inter.join(' '),t1=(t0+' '+da.join(' ')).trim(),t2=(t0+' '+db.join(' ')).trim();
  return Math.max(ratio(t0,t1),ratio(t0,t2),ratio(t1,t2));
}

/* ---------- rehber (IndexedDB) ---------- */
let REH=null; // {D, names, ns, byPhone}
function idb(){return new Promise((res,rej)=>{const r=indexedDB.open(DB_NAME,1);r.onupgradeneeded=()=>r.result.createObjectStore(DB_STORE);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});}
async function idbGet(k){const db=await idb();return new Promise((res,rej)=>{const q=db.transaction(DB_STORE).objectStore(DB_STORE).get(k);q.onsuccess=()=>res(q.result);q.onerror=()=>rej(q.error);});}
async function idbSet(k,v){const db=await idb();return new Promise((res,rej)=>{const t=db.transaction(DB_STORE,'readwrite');t.objectStore(DB_STORE).put(v,k);t.oncomplete=()=>res();t.onerror=()=>rej(t.error);});}
function buildRehber(D){
  const names=D.map(d=>norm(d[0])),ns=names.map(n=>n.replace(/ /g,''));
  const byPhone=new Map();
  D.forEach(d=>{const p=String(d[1]||'').replace(/\D/g,'').slice(-10);if(p.length===10){if(!byPhone.has(p))byPhone.set(p,[]);byPhone.get(p).push(d);}});
  const vocab=new Set();D.forEach(d=>norm(d[2]).split(' ').forEach(t=>{if(t.length>=2&&!/^\d+$/.test(t))vocab.add(t);}));
  REH={D,names,ns,byPhone,vocab};
}
async function loadRehber(){
  if(REH)return REH;
  try{const D=await idbGet('rehber');if(Array.isArray(D)&&D.length)buildRehber(D);}catch(e){}
  return REH;
}
function parseRehberText(s){
  const i=s.indexOf('const D=');
  if(i>=0){const j=s.indexOf('];',i);return JSON.parse(s.slice(i+8,j+1));}
  const v=JSON.parse(s);if(Array.isArray(v))return v;throw new Error('Rehber verisi bulunamadı');
}
window.kargoOcrRehberYukle=function(){
  const inp=document.createElement('input');inp.type='file';inp.accept='.html,.htm,.json,text/html,application/json,*/*';
  inp.onchange=async()=>{
    const f=inp.files&&inp.files[0];if(!f)return;
    try{
      const D=parseRehberText(await f.text());
      await idbSet('rehber',D);buildRehber(D);
      showGenericAlert('✅ Rehber yüklendi: '+D.length.toLocaleString('tr-TR')+' kişi');
      render();
    }catch(e){showGenericAlert('❌ Rehber okunamadı: '+e.message);}
  };
  inp.click();
};

const ADRK=/(\bmah(\b|\d|alle)|\bmh\b|besirli|karsiyaka|\bsok|\bsk\b|\bcad|\bcd\b|nolu|apt|blok|sitesi|evleri)/;
const JUNK=/\b(teslimat|yapilamaz|kimlik|ibraz|zorunludur|ortahisar|trabzon|kargo|gon|paket|ucret|alici|yonetme|durumlarda|atalar|arena)\b/;
function plausible(n){const t=n.split(' ');return t.length>=2&&t.length<=4&&t.every(x=>x.length>=2&&/^[a-z]+$/.test(x))&&!JUNK.test(n);}
function toks(a){return new Set(norm(a).split(' ').filter(x=>x.length>1&&!/^(mah|mh|mahallesi|sok|sk|sokak|cad|cd|caddesi|nolu|no|kat|daire|ortahisar|trabzon|apt|apartmani|sitesi|blok)$/.test(x)));}
function matchPerson(r){
  const m=matchPerson1(r);
  if(m.d||!r.isimOcr)return m;
  // isme yapışmış fazla kelime olabilir (ör. gönderici adı): baştan/sondan bir kelime atıp tekrar dene
  const t=r.isimOcr.split(' ');
  if(t.length>=3){
    for(const alt of [t.slice(1).join(' '),t.slice(0,-1).join(' '),t[0]+' '+t[t.length-1]]){
      const m2=matchPerson1(Object.assign({},r,{isimOcr:alt}));
      if(m2.d){r.isimOcr=alt;return m2;}
    }
  }
  return m;
}
function matchPerson1(r){
  const nl=r.isimOcr||'';
  if(!REH)return{d:null,how:null};
  if(r.tel){
    const c=REH.byPhone.get(r.tel.slice(-10));
    if(c&&c.length){
      let d=c[0],s=-1;c.forEach(x=>{const v=tokSet(norm(x[0]),nl);if(v>s){s=v;d=x;}});
      if(s>=80||!plausible(nl))return{d,how:'tel'};
      return{d:[nl.toUpperCase(),r.tel,d[2],d[3],d[4]],how:'tel-farkli-isim'};
    }
  }
  if(nl.length>=5){
    const nns=nl.replace(/ /g,''),at=toks(r.adresOcr);
    let best=null,bk=null;
    for(let i=0;i<REH.names.length;i++){
      const s=Math.max(tokSort(nl,REH.names[i]),ratio(nns,REH.ns[i]));
      if(s<86)continue;
      const d=REH.D[i];let ov=0;toks(d[2]).forEach(t=>{if(at.has(t))ov++;});
      const k=[Math.round(s/3),ov,d[3]||0];
      if(!bk||k[0]>bk[0]||(k[0]===bk[0]&&(k[1]>bk[1]||(k[1]===bk[1]&&k[2]>bk[2])))){bk=k;best=d;}
    }
    if(best)return{d:best,how:'isim'};
  }
  return{d:null,how:null};
}
function adresKalite(a){ // okunan adresteki kelimelerin ne kadarı gerçek adres kelimesi
  if(!REH||!a)return 0;
  const t=norm(a).split(' ').filter(x=>x.length>=2&&!/^\d+$/.test(x));
  if(!t.length)return 0;
  return t.filter(x=>REH.vocab.has(x)).length/t.length;
}
function titleTr(s){return String(s||'').toLocaleUpperCase('tr-TR');}

/* ---------- Claude sonucunu içe aktar ---------- */
// Satır biçimi: TAKİP | AD SOYAD | TELEFON | ADRES | NOT   (NOT: x2/x3, K)
function parseClaude(text){
  const out=[];
  String(text||'').split(/\r?\n/).forEach(l=>{
    const p=l.split('|').map(x=>x.trim());
    if(p.length<4)return;
    let tk=p[0].replace(/\s+/g,'').toUpperCase();
    if(!tk||/^TAK/.test(tk))return; // başlık satırı
    const not=(p[4]||'').toUpperCase();
    const ax=not.match(/X\s*(\d+)/);
    out.push({takip:tk,isim:p[1]||'',tel:p[2]||'',adres:p[3]||'',adet:ax?Math.min(20,Math.max(1,+ax[1])):1,kapida:/\bK\b|KAPIDA/.test(not)});
  });
  return out;
}
function telTemiz(t){const d=String(t||'').replace(/\D/g,'');return(!/\?/.test(t)&&d.length>=10)?'0'+d.slice(-10):'';}
function claudeRow(c){
  // Claude'un okuduğu isim esas alınır; rehber sadece eksik telefonu/adresi tamamlar.
  const isimEksik=/\?/.test(c.isim);
  const isimN=norm(c.isim.replace(/\?/g,' '));
  const tel=telTemiz(c.tel);
  let d=null,how=null;
  if(tel){const k=REH&&REH.byPhone.get(tel.slice(-10));if(k&&k.length){d=k[0];let s=-1;k.forEach(x=>{const v=tokSet(norm(x[0]),isimN);if(v>s){s=v;d=x;}});how=s>=80?'tel':'tel-farkli-isim';}}
  else if(REH&&isimN.length>=5){ // telefon yok: isim neredeyse aynıysa rehberden al
    const thr=isimEksik?85:93,at=toks(c.adres),C=[];
    for(let i=0;i<REH.names.length;i++){const x=REH.D[i];if(!String(x[1]||'').replace(/\D/g,''))continue;let s=ratio(isimN,REH.names[i]);if(s<thr&&REH.names[i].split(' ').length>=2&&tokSet(REH.names[i],isimN)===100)s=thr-0.5; if(s>=thr-0.5){let ov=0;toks(x[2]).forEach(t=>{if(at.has(t))ov++;});C.push({x,s,ov});}}
    C.sort((a,b)=>b.ov-a.ov||b.s-a.s);
    while(C.length&&C[0].s<thr&&C[0].ov<2)C.shift(); // alt küme isim eşleşmesi için adres de tutmalı
    const tel0=x=>String(x[1]||'').replace(/\D/g,'').slice(-10);
    if(C.length&&(C.length===1||C[0].ov>C[1].ov||tel0(C[0].x)===tel0(C[1].x))){d=C[0].x;how='isim';}
    else if(C.length>1)var ayniIsim=true;
  }
  const adresOk=c.adres&&c.adres.replace(/[^?]/g,'').length<=2&&c.adres.length>=10;
  const row={
    takip:c.takip,
    isim:(isimEksik&&d&&how!=='tel-farkli-isim')?titleTr(d[0]):titleTr(c.isim),
    tel:tel||(d&&d[1]?('0'+String(d[1]).replace(/\D/g,'').slice(-10)):''),
    adres:adresOk?c.adres:(d&&d[2]&&how!=='tel-farkli-isim'?d[2]:c.adres),
    adet:c.adet,kapida:c.kapida,kaynak:how||'yok',notlar:[]
  };
  if(!/^(TG|TF)\d{6}$/.test(row.takip))row.notlar.push(/\?/.test(row.takip)?'takip eksik okundu':'takip biçimi farklı');
  if(/\?/.test(row.isim))row.notlar.push('isim eksik okundu');
  if(!row.tel)row.notlar.push(typeof ayniIsim!=='undefined'&&ayniIsim?'telefon yok (rehberde aynı isimde birden fazla kişi)':'telefon yok');
  if(!adresOk)row.notlar.push(d&&d[2]?'adres rehberden':'adres eksik');
  if(!tel&&row.tel)row.bilgi='telefon rehberden';
  if(!d&&tel)row.bilgi='yeni müşteri';
  return row;
}
function birlestir(rows){ // aynı takip birden fazla satırsa tek satır
  const m=new Map(),out=[];
  rows.forEach(r=>{
    const k=/^(TG|TF)\d{6}$/.test(r.takip)?r.takip:null;
    if(k&&m.has(k)){const a=m.get(k);a.adet=Math.max(a.adet,r.adet,(a._n=(a._n||1)+1));a.kapida=a.kapida||r.kapida;return;}
    if(k)m.set(k,r);out.push(r);
  });
  out.forEach(r=>{if(r._n&&r._n>1)r.notlar.push(r._n+' foto birleşti');delete r._n;});
  // aynı listede aynı isim+adres telefonlu geçiyorsa telefonu oradan al
  out.forEach(r=>{if(r.tel)return;const a=toks(r.adres);
    const o=out.find(x=>x!==r&&x.tel&&norm(x.isim)===norm(r.isim)&&[...toks(x.adres)].filter(t=>a.has(t)).length>=2);
    if(o){r.tel=o.tel;r.bilgi='telefon aynı listeden';r.notlar=r.notlar.filter(n=>!/^telefon yok/.test(n));}});
  return out;
}
let SON=null; // son içe aktarılan satırlar
window.kargoClaudeYukle=function(){
  const inp=document.createElement('input');inp.type='file';inp.accept='.txt,text/plain,*/*';
  inp.onchange=async()=>{
    const f=inp.files&&inp.files[0];if(!f)return;
    await loadRehber();
    if(!REH){showGenericAlert('Önce müşteri rehberini yükle. Rehber olmadan telefon ve isim tamamlanamaz.');return;}
    const c=parseClaude(await f.text());
    if(!c.length){showGenericAlert('Dosyada satır bulunamadı. Claude\'un verdiği etiketler.txt dosyasını seç.');return;}
    SON=birlestir(c.map(claudeRow));
    render();
  };
  inp.click();
};
window.kargoClaudeGonder=async function(){
  if(!SON||!SON.length)return;
  let ek={yeni:0,guncel:0};try{ek=await rehbereEkle(SON);}catch(e){console.error(e);}
  const items=SON.map(r=>{
    let isim=r.isim||'İsimsiz';
    if(r.kapida)isim+=' [KAPIDA ÖDEMELİ]';
    return{ALICI_MUSTERI:isim,MUSTERI_CEPTEL:r.tel||'',ALICI_ADRESI:r.adres||'',NM_PAROLA:r.takip||'',QT_ADET:r.adet||1,LATLONG:''};
  });
  const f=document.getElementById('ml-matcher-frame');
  const w=f&&f.contentWindow,d=f&&f.contentDocument;
  const ta=d&&d.getElementById('input-ta');
  if(!ta||!w||typeof w.runMatcher!=='function'){showGenericAlert('ML Matcher hazır değil, birkaç saniye sonra tekrar dene.');return;}
  ta.value=JSON.stringify(items,null,2);
  try{ta.dispatchEvent(new Event('input'));}catch(e){}
  const n=SON.length;SON=null;kargoClaudeKapat();
  try{setMod(0);}catch(e){}
  w.runMatcher();
  setTimeout(()=>showGenericAlert('✅ '+n+' kargo eşleştirmeye gönderildi.'+((ek.yeni||ek.guncel)?' 📒 Rehber: '+ek.yeni+' yeni kişi'+(ek.guncel?', '+ek.guncel+' kişinin kargo sayısı arttı':'')+'.':'')),400);
};

/* ---------- rehberi günün kargolarıyla otomatik güncelle ---------- */
function bugun(){const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
async function rehbereEkle(rows){
  await loadRehber(); if(!REH)return{yeni:0,guncel:0};
  const D=REH.D.slice(); let yeni=0,guncel=0; const gun=bugun();
  const idx=new Map(); D.forEach((d,i)=>{const p=String(d[1]||'').replace(/\D/g,'').slice(-10);if(p.length===10){const k=p+'|'+norm(d[0]);if(!idx.has(k))idx.set(k,i);}});
  rows.forEach(r=>{
    if(r.rehbereIslendi)return;
    const tel=String(r.tel||'').replace(/\D/g,'').slice(-10);
    const isim=String(r.isim||'').trim();
    if(tel.length!==10||!/^5/.test(tel)||!isim||!plausible(norm(isim)))return; // sadece cep telefonu + düzgün isim
    const k=tel+'|'+norm(isim);
    if(idx.has(k)){ // zaten var: kargo sayısını ve son tarihi güncelle, adres boşsa doldur
      const d=D[idx.get(k)]=D[idx.get(k)].slice();
      if(d[4]!==gun){d[3]=(Number(d[3])||0)+1;d[4]=gun;guncel++;}
      if(!d[2]&&r.adres)d[2]=r.adres;
    }else{
      D.push([titleTr(isim),'0'+tel,r.adres||'',1,gun]); idx.set(k,D.length-1); yeni++;
    }
    r.rehbereIslendi=true;
  });
  if(yeni||guncel){await idbSet('rehber',D);buildRehber(D);
    try{const g=JSON.parse(localStorage.getItem('kargo_ocr_rehber_log')||'{}');g[gun]=(g[gun]||0)+yeni;localStorage.setItem('kargo_ocr_rehber_log',JSON.stringify(g));}catch(e){}}
  return{yeni,guncel};
}
function bugunEklenen(){try{return(JSON.parse(localStorage.getItem('kargo_ocr_rehber_log')||'{}')[bugun()])||0;}catch(e){return 0;}}
window.kargoOcrRehberIndir=async function(){
  await loadRehber(); if(!REH){showGenericAlert('Rehber yüklü değil.');return;}
  const json=JSON.stringify(REH.D);
  const ad='Musteri_Rehberi_'+bugun()+'.json';
  if(window.KargoOCRNative&&typeof window.KargoOCRNative.saveFile==='function'){window.KargoOCRNative.saveFile(ad,'application/json',json);return;}
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([json],{type:'application/json'}));a.download=ad;document.body.appendChild(a);a.click();a.remove();
};
/* ---------- ML Matcher'a gönder ---------- */

/* ---------- zip (uygulama) ---------- */
let zipState={on:false,i:0,n:0,msg:''};
function zipOk(){return !!(window.KargoOCRNative&&typeof window.KargoOCRNative.claudeZip==='function');}
window.kargoClaudeZip=function(){zipState={on:false,i:0,n:0,msg:''};window.KargoOCRNative.claudeZip();};
window.KargoOCR_onZipStart=function(n){zipState={on:true,i:0,n:Number(n)||0,msg:''};render();};
window.KargoOCR_onZipProgress=function(i,n){zipState.on=true;zipState.i=Number(i)||0;zipState.n=Number(n)||0;render();};
window.KargoOCR_onZipDone=function(n,mb,yer){zipState.on=false;
  zipState.msg=Number(n)?('✅ '+n+' fotoğraf zip yapıldı ('+mb+' MB)'+(yer?' · '+yer:'')+'. Açılan menüden Claude\'u seç, sohbette "etiketleri oku" yaz.'):'';render();};
window.kargoClaudeIptal=function(){try{window.KargoOCRNative.cancel();}catch(e){}};

/* ---------- arayüz ---------- */
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function render(){
  const box=document.getElementById('kc-body');if(!box)return;
  const be=bugunEklenen();
  const reh=REH?REH.D.length.toLocaleString('tr-TR')+' kişi'+(be?' (bugün +'+be+')':''):'yüklenmedi';
  let h=`<div class="kc-info">Rehber: <b>${reh}</b> <a href="#" onclick="kargoOcrRehberYukle();return false">${REH?'yenile':'yükle'}</a>${REH?' <a href="#" onclick="kargoOcrRehberIndir();return false">indir</a>':''}</div>`;
  h+=`<div class="kc-adim"><b>1.</b> Etiket fotoğraflarını küçültüp zip yap, Claude'a gönder.</div>`;
  h+=zipOk()?`<button class="kc-b" onclick="kargoClaudeZip()">🤖 Claude için hazırla (zip)</button>`
           :`<div class="kc-warn">Zip hazırlama sadece <b>Kargo Dağıtım</b> Android uygulamasında çalışır.</div>`;
  if(zipState.on)h+=`<div class="kc-prog"><div class="kc-bar"><i style="width:${zipState.n?Math.round(100*zipState.i/zipState.n):0}%"></i></div><span>${zipState.i} / ${zipState.n}</span><button class="kc-x" onclick="kargoClaudeIptal()">Durdur</button></div>`;
  else if(zipState.msg)h+=`<div class="kc-ok">${zipState.msg}</div>`;
  h+=`<div class="kc-adim"><b>2.</b> Claude'un verdiği <b>etiketler.txt</b> dosyasını yükle.</div>
      <button class="kc-b" onclick="kargoClaudeYukle()">📥 Claude sonucunu yükle</button>`;
  if(SON){
    const kontrol=SON.filter(r=>r.notlar.some(n=>!/^(adres rehberden|\d+ foto birleşti)$/.test(n)));
    const dolan=SON.filter(r=>r.bilgi==='telefon rehberden').length,yeni=SON.filter(r=>r.bilgi==='yeni müşteri').length;
    const adet=SON.filter(r=>r.adet>1).length,kap=SON.filter(r=>r.kapida).length;
    h+=`<div class="kc-sum"><b>${SON.length}</b> kargo · ${SON.length-kontrol.length} hazır · <b>${kontrol.length}</b> kontrol et${adet?' · '+adet+' parçalı':''}${kap?' · '+kap+' kapıda ödeme':''}</div><div class="kc-info">${dolan} telefon rehberden dolduruldu · ${yeni} yeni müşteri rehbere eklenecek</div>`;
    if(kontrol.length)h+='<div class="kc-list">'+kontrol.map(r=>`<div class="kc-row"><div><b>${esc(r.takip)}</b> · ${esc(r.isim)}${r.adet>1?' <b class="kc-adet">x'+r.adet+'</b>':''}</div><div class="kc-tel">${esc(r.tel||'—')} · ${esc(r.adres)}</div><div class="kc-note">${esc(r.notlar.join(' · '))}</div></div>`).join('')+'</div>';
    h+=`<button class="kc-b main" onclick="kargoClaudeGonder()">🔍 Eşleştirmeye gönder (${SON.length})</button>`;
  }
  box.innerHTML=h;
}
window.kargoClaudeAc=function(){loadRehber().then(render);document.getElementById('kc-panel').style.display='flex';render();};
window.kargoClaudeKapat=function(){document.getElementById('kc-panel').style.display='none';};
function injectUi(){
  const css=document.createElement('style');
  css.textContent=`
#kc-fab{position:fixed;right:14px;bottom:86px;z-index:900;border:0;border-radius:28px;background:#1D9E75;color:#fff;font-weight:700;font-size:14px;padding:12px 16px;box-shadow:0 4px 14px rgba(0,0,0,.25);display:none}
body.kc-ml #kc-fab{display:block}
#kc-panel{position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.45);display:none;align-items:flex-end;justify-content:center}
#kc-panel .kc-sheet{background:var(--bg,#fff);width:100%;max-width:640px;max-height:92vh;border-radius:16px 16px 0 0;display:flex;flex-direction:column;overflow:hidden}
.kc-head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid rgba(0,0,0,.08);font-weight:700}
.kc-head button{border:0;background:none;font-size:20px;color:inherit}
#kc-body{overflow:auto;padding:10px 12px 18px;display:flex;flex-direction:column;gap:8px}
.kc-info{font-size:13px}.kc-info a{color:#1D9E75;margin-left:6px}
.kc-adim{font-size:13px;margin-top:6px}
.kc-warn{font-size:12px;background:#FFF3D6;color:#8A5A00;padding:8px 10px;border-radius:8px}
.kc-ok{font-size:12px;background:#E3F5EE;color:#0F6B4E;padding:8px 10px;border-radius:8px}
.kc-b{border:1px solid #1D9E75;background:#fff;color:#1D9E75;border-radius:10px;padding:12px 8px;font-weight:700;font-size:14px;width:100%}
.kc-b.main{background:#1D9E75;color:#fff;position:sticky;bottom:0}
.kc-prog{display:flex;align-items:center;gap:8px;font-size:12px}.kc-bar{flex:1;height:8px;background:#e5e5e5;border-radius:4px;overflow:hidden}.kc-bar i{display:block;height:100%;background:#1D9E75}
.kc-x{border:0;background:#c0392b;color:#fff;border-radius:6px;padding:5px 9px;font-size:12px}
.kc-sum{font-size:13px;margin-top:6px}
.kc-row{border:1px solid rgba(0,0,0,.1);border-left:4px solid #E8A33D;border-radius:10px;padding:8px;font-size:13px;display:flex;flex-direction:column;gap:3px}
.kc-tel{font-size:12px;color:#555}.kc-note{font-size:11px;color:#8A5A00}.kc-adet{color:#1D4ED8}
html.dark #kc-panel .kc-sheet{background:var(--s1,#171A1E)}html.dark .kc-b:not(.main){background:transparent}html.dark .kc-tel{color:#aaa}`;
  document.head.appendChild(css);
  const fab=document.createElement('button');fab.id='kc-fab';fab.textContent='🤖 Claude etiket';fab.onclick=kargoClaudeAc;
  document.body.appendChild(fab);
  const p=document.createElement('div');p.id='kc-panel';
  p.innerHTML='<div class="kc-sheet"><div class="kc-head">Claude ile etiket okuma<button onclick="kargoClaudeKapat()">✕</button></div><div id="kc-body"></div></div>';
  p.addEventListener('click',e=>{if(e.target===p)kargoClaudeKapat();});
  document.body.appendChild(p);
  const upd=()=>{const pg=document.getElementById('inner-mlmatcher');document.body.classList.toggle('kc-ml',!!(pg&&pg.classList.contains('active')));};
  const pg=document.getElementById('inner-mlmatcher');
  if(pg)new MutationObserver(upd).observe(pg,{attributes:true,attributeFilter:['class']});
  upd();
}
if(typeof document!=='undefined'){if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',injectUi);else injectUi();loadRehber();}

if(typeof module!=='undefined')module.exports={parseClaude,claudeRow,birlestir,buildRehber,norm,_reh:()=>REH};
})();
