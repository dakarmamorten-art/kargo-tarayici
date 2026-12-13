/* ===== ETİKET TARAMA (Kargo Tarayıcı uygulaması ile) ===== */
(function(){
'use strict';
const LS_ROWS='kargo_ocr_rows_v1';
const DB_NAME='kargo_ocr', DB_STORE='kv';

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
      renderPanel();
    }catch(e){showGenericAlert('❌ Rehber okunamadı: '+e.message);}
  };
  inp.click();
};

/* ---------- etiket ayrıştırma ---------- */
const KEYW=/\b(mah|mahallesi|sok|sokak|sk|cad|caddesi|apt|apartmani|blok|kat|daire|nolu|sitesi|trabzon|ortahisar|tanjant|ltd|sti|sirketi|ticaret|limited|sanayi|tekstil|dhl|ecommerce|toplam|parca|kg|ds|gon|alici|tel|ref|irs|setno|ip|sn|at|po|ua|gn|dk|paket|dosya|koli|mi|ucret|kapida|odemeli|magazacilik|a s|as|elektrik|yazilim|kitap)\b/;
const ADRK=/(\bmah(\b|\d|alle)|\bmh\b|besirli|karsiyaka|\bsok|\bsk\b|\bcad|\bcd\b|nolu|apt|blok|sitesi|evleri)/;
const TELR=/Te[l1I]\s*[:：.]?\s*[0-9OIl ]{8,}/;
const ALICI=/^\s*(a\s*l\s*[il1|!]\s*[cç]\s*[il1|!l]|alici|al10l|ici)\s*[:：]?\s*/i;
const NOISE=/\b(next\s*musteri|nextmusteri|musteri|ad soy(adi)?)\b/g;
const JUNK=/\b(teslimat|yapilamaz|kimlik|ibraz|zorunludur|ortahisar|trabzon|kargo|gon|paket|ucret|alici|yonetme|durumlarda|atalar|arena)\b/;
function fixd(s){return s.replace(/[Oo]/g,'0').replace(/[Il]/g,'1').replace(/S/g,'5').replace(/B/g,'8');}
function flipIfUpsideDown(L){
  const yOf=re=>{const l=L.find(l=>re.test(l[1]));return l?(l[0][0][1]+l[0][2][1])/2:null;};
  const yTop=yOf(/TANJANT|DK-?\s?4/i),yBot=yOf(/R?ABZON\s*H/i);
  if(yTop!=null&&yBot!=null&&yBot<yTop)return L.map(([b,t,s])=>[b.map(p=>[-p[0],-p[1]]),t,s]);
  return L;
}
function mkRows(L){
  L=flipIfUpsideDown(L);
  const ls=L.map(([b,t,s])=>{const xs=b.map(p=>p[0]),ys=b.map(p=>p[1]);return{t,s,x:Math.min(...xs),x2:Math.max(...xs),y:(ys[0]+ys[1]+ys[2]+ys[3])/4,h:Math.abs(b[3][1]-b[0][1])+1};})
    .sort((a,b)=>a.y-b.y||a.x-b.x);
  const R=[];
  ls.forEach(l=>{const r=R.find(r=>Math.abs(r[0].y-l.y)<0.6*Math.max(r[0].h,l.h));if(r)r.push(l);else R.push([l]);});
  return R.map(r=>{r.sort((a,b)=>a.x-b.x);return{t:r.map(l=>l.t).join(' '),y:r.reduce((s,l)=>s+l.y,0)/r.length};}).sort((a,b)=>a.y-b.y);
}
function cleanName(t){
  t=t.replace(TELR,'').replace(/\b\d{6,}\b/g,' ').replace(/\b(GN|P[OÖ]\s?AT|[UÜ]A\s?AT)\b\s*:?/gi,' ').replace(ALICI,'');
  let n=norm(t).replace(NOISE,' ').split(' ').filter(Boolean);
  if(n.length&&/^(gon|gonderen)$/.test(n[0]))n=n.slice(1);
  if(n.length>1&&n[0].length>=3&&n[0].length<=6&&(/\d/.test(n[0])||ratio(n[0],'alici')>=60))n=n.slice(1);
  return n.join(' ');
}
function plausible(n){const t=n.split(' ');return t.length>=2&&t.length<=4&&t.every(x=>x.length>=2&&/^[a-z]+$/.test(x))&&!JUNK.test(n);}
function bestName(n){
  if(!REH||!n)return{score:0,i:-1};
  let best=0,bi=-1;
  for(let i=0;i<REH.names.length;i++){
    const s=ratio(n,REH.names[i]);if(s>best){best=s;bi=i;}
  }
  return{score:best,i:bi};
}
function parseLabel(L){
  const txt=L.map(l=>l[1]).join('\n');
  const r={};
  let m=txt.match(/\b(T[FGH]|ZC)\s?([0-9OIlSB]{6})\b/);
  r.takip=m?m[1]+fixd(m[2]):'';
  if(!r.takip){m=txt.match(/\bT\s?[CG]\s?([0-9OIlSB]{6})\b/);if(m)r.takip='TG'+fixd(m[1]);}
  m=txt.match(/Te[l1I]\s*[:：.]?\s*([0-9OIl ]{10,12})/);
  const ph=m?fixd(m[1]).replace(/\D/g,''):'';
  r.tel=ph.length>=10?'0'+ph.slice(-10):'';
  const up=norm(txt);
  r.kapida=/kapida/.test(up);
  r.ucretAlici=/ucret alici/.test(up);
  m=txt.match(/Par[cç]a\s*[:：]?\s*(\d{4})\s*\/\s*(\d{4})/);
  r.parca=m?[parseInt(m[1],10),parseInt(m[2],10)]:null;
  const R=mkRows(L);
  const ALT=/(\d{13,}|\b(IRS|[İI]RS|REF|IP|Sn|setno)\s*[:;,.]|Yasal Uyar)/i; // barkod altı alanlar
  const isTr=x=>{const n=norm(x.t).replace(/ /g,'');return /rabzonh/.test(n)||/^\d?trabzon$/.test(n);};
  let trow=R.find(isTr);
  if(!trow){const a=R.find(x=>ALT.test(x.t));if(a)trow=a;}
  const ytr=trow?trow.y:1e9;
  let ni=-1;
  for(let i=0;i<R.length;i++){
    if(!(R[i].y<ytr&&TELR.test(R[i].t)))continue;
    if(plausible(cleanName(R[i].t))){ni=i;break;}
    // Tel satırında isim yok (ör. "Gön Tel:…"): hemen alt/üst satırlara bak
    for(const j of [i+1,i-1,i+2]){
      if(j<0||j>=R.length||R[j].y>=ytr)continue;
      const n=cleanName(R[j].t);
      if(plausible(n)&&!KEYW.test(n)){ni=j;break;}
    }
    if(ni<0&&cleanName(R[i].t).length>=3)ni=i;
    break;
  }
  if(ni<0){
    for(let i=0;i<R.length;i++){
      if(R[i].y>=ytr)break;
      if(ADRK.test(norm(R[i].t))){
        for(let j=i-1;j>Math.max(i-4,-1);j--){const n=cleanName(R[j].t);if(n.length>=3&&!/\d/.test(n)&&!KEYW.test(n)){ni=j;break;}}
        break;
      }
    }
  }
  if(ni<0){ // yedek: rehberdeki isimlere en çok benzeyen satır
    let best=0;
    for(let i=0;i<R.length;i++){
      if(R[i].y>=ytr)break;
      const n=cleanName(R[i].t);if(n.length<4||/\d/.test(n)||KEYW.test(n))continue;
      const b=bestName(n);if(b.score>best){best=b.score;ni=i;}
    }
  }
  r.isimOcr=ni>=0?cleanName(R[ni].t):'';
  // seçilen satır isim gibi durmuyorsa rehberdeki isimlere en çok benzeyen satırı dene
  if(REH&&!plausible(r.isimOcr)){
    let best=bestName(r.isimOcr).score,bi=-1;
    for(let i=0;i<R.length;i++){
      if(R[i].y>=ytr)break;
      const n=cleanName(R[i].t);if(n.length<5||/\d/.test(n)||KEYW.test(n))continue;
      const b=bestName(n);if(b.score>=85&&b.score>best){best=b.score;bi=i;}
    }
    if(bi>=0){ni=bi;r.isimOcr=cleanName(R[bi].t);}
  }
  const adr=[];
  if(ni>=0){
    for(const x of R.slice(ni+1)){
      if(x.y>=ytr||isTr(x)||ALT.test(x.t))break;
      adr.push(x.t.replace(ALICI,'').replace(/\b(REF|IRS|GN|Gon|PO AT|UA AT|DK-?\d)\b.*$/,''));
    }
  }
  if(!adr.length){ // isim satırı bulunamadıysa adres anahtar kelimesi geçen satırları al
    for(const x of R){if(x.y>=ytr)break;if(ADRK.test(norm(x.t)))adr.push(x.t.replace(ALICI,''));}
  }
  r.adresOcr=adr.join(' ').replace(/\s+/g,' ').trim();
  r.metin=R.filter(x=>x.y<ytr).map(x=>x.t).join('\n');
  return r;
}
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
function buildRow(res){
  const p=parseLabel(res.lines||[]);
  const {d,how}=matchPerson(p);
  const row={
    takip:p.takip,
    isim:d?titleTr(d[0]):titleTr(p.isimOcr),
    tel:p.tel||(d&&d[1]?('0'+String(d[1]).replace(/\D/g,'').slice(-10)):''),
    adres:(p.adresOcr&&p.adresOcr.length>=15&&ADRK.test(norm(p.adresOcr))&&(!(d&&d[2])||adresKalite(p.adresOcr)>=0.5))?p.adresOcr:(d&&d[2]?d[2]:p.adresOcr),
    adet:(p.parca&&p.parca[1]>1&&p.parca[1]<20)?p.parca[1]:1,
    kapida:p.kapida,ucretAlici:p.ucretAlici,
    kaynak:how||'yok',
    foto:res.name||'',metin:p.metin||'',ham:(res.lines||[]).map(([b,t,c])=>[Math.round(b[0][0]),Math.round(b[0][1]),Math.round(b[2][0]),Math.round(b[2][1]),t,Math.round(c*100)]),rot:res.rot||0,ms:res.ms||0,
    notlar:[]
  };
  if(!row.takip)row.notlar.push('takip no okunamadı');
  if(!d)row.notlar.push('rehberde bulunamadı');
  if(how==='tel-farkli-isim')row.notlar.push('telefon rehberde başka isimle kayıtlı');
  if(!row.tel)row.notlar.push('telefon yok');
  if(!row.adres||!ADRK.test(norm(row.adres)))row.notlar.push('adres okunamadı');
  else if(d&&row.adres===d[2]&&row.adres!==p.adresOcr)row.notlar.push('adres rehberden');
  if(p.parca&&p.parca[1]>1)row.notlar.push('parça '+p.parca[0]+'/'+p.parca[1]);
  const isimOk=!!d||plausible(norm(row.isim));
  if(!isimOk)row.notlar.unshift('isim okunamadı');
  row.durum=!isimOk?'kirmizi':(row.notlar.filter(n=>!/^(parça|adres rehberden)/.test(n)).length?'sari':'yesil');
  return row;
}

/* ---------- satır listesi ---------- */
let ROWS=[];try{ROWS=JSON.parse(localStorage.getItem(LS_ROWS)||'[]');}catch(e){ROWS=[];}
function saveRows(){try{localStorage.setItem(LS_ROWS,JSON.stringify(ROWS));}catch(e){}}
function addRow(row){
  if(row.takip){
    const ex=ROWS.find(x=>x.takip===row.takip);
    if(ex){ // aynı paket iki kez çekilmiş: eksikleri tamamla, tek satır kalsın
      ['isim','tel','adres'].forEach(k=>{if(!ex[k]&&row[k])ex[k]=row[k];});
      ex.adet=Math.max(ex.adet||1,row.adet||1);
      ex.tekrar=(ex.tekrar||0)+1;
      return;
    }
  }
  ROWS.push(row);
}

/* ---------- panel ---------- */
let scanState={on:false,i:0,n:0,ms:0};
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function renderPanel(){
  const box=document.getElementById('ocr-panel-body');if(!box)return;
  const nat=!!window.KargoOCRNative;
  const cnt={yesil:0,sari:0,kirmizi:0};ROWS.forEach(r=>cnt[r.durum]=(cnt[r.durum]||0)+1);
  const be=bugunEklenen();
  const reh=REH?REH.D.length.toLocaleString('tr-TR')+' kişi'+(be?' (bugün +'+be+')':''):'yüklenmedi';
  let h=`<div class="ocr-top">
    <div class="ocr-info">Rehber: <b>${reh}</b> <a href="#" onclick="kargoOcrRehberYukle();return false">${REH?'yenile':'yükle'}</a>${REH?' <a href="#" onclick="kargoOcrRehberIndir();return false">indir</a>':''}</div>
    ${nat?'':'<div class="ocr-warn">Tarama sadece <b>Kargo Dağıtım</b> Android uygulamasında çalışır.</div>'}
    <div class="ocr-btns">
      <button class="ocr-b" ${nat?'':'disabled'} onclick="kargoOcrGaleri()">🖼️ Galeriden seç</button>
      <button class="ocr-b" ${nat?'':'disabled'} onclick="kargoOcrKamera()">📷 Seri çekim</button>
    </div>
    ${zipOk()?'<div class="ocr-btns"><button class="ocr-b" onclick="kargoOcrClaudeZip()">🤖 Claude için hazırla (zip)</button></div>':''}`;
  if(zipState.on)h+=`<div class="ocr-prog"><div class="ocr-bar"><i style="width:${zipState.n?Math.round(100*zipState.i/zipState.n):0}%"></i></div>
      <span>${zipState.i} / ${zipState.n} küçültüldü</span>
      <button class="ocr-x" onclick="kargoOcrIptal()">Durdur</button></div>`;
  else if(zipState.msg)h+=`<div class="ocr-info">${zipState.msg}</div>`;
  if(scanState.on)h+=`<div class="ocr-prog"><div class="ocr-bar"><i style="width:${scanState.n?Math.round(100*scanState.i/scanState.n):0}%"></i></div>
      <span>${scanState.i}${scanState.n?' / '+scanState.n:''} okundu${scanState.ms?' · '+(scanState.ms/1000).toFixed(1)+' sn/foto':''}</span>
      <button class="ocr-x" onclick="kargoOcrIptal()">Durdur</button></div>`;
  if(ROWS.length)h+=`<div class="ocr-sum"><span class="d yesil"></span>${cnt.yesil} hazır <span class="d sari"></span>${cnt.sari} kontrol et <span class="d kirmizi"></span>${cnt.kirmizi} eksik · toplam ${ROWS.length}</div>`;
  h+='</div><div class="ocr-list">';
  const order={kirmizi:0,sari:1,yesil:2};
  ROWS.map((r,i)=>[r,i]).sort((a,b)=>order[a[0].durum]-order[b[0].durum]).forEach(([r,i])=>{
    h+=`<div class="ocr-row ${r.durum}">
      <div class="ocr-r1"><span class="d ${r.durum}"></span>
        <input class="ocr-in ocr-t" value="${esc(r.takip)}" placeholder="takip no" onchange="kargoOcrEdit(${i},'takip',this.value)">
        <span class="ocr-adet">${r.adet>1?'x'+r.adet:''}</span>
        <button class="ocr-del" onclick="kargoOcrSil(${i})">✕</button></div>
      <input class="ocr-in" value="${esc(r.isim)}" placeholder="isim" onchange="kargoOcrEdit(${i},'isim',this.value)">
      <input class="ocr-in" value="${esc(r.tel)}" placeholder="telefon" inputmode="tel" onchange="kargoOcrEdit(${i},'tel',this.value)">
      <textarea class="ocr-in" rows="2" placeholder="adres" onchange="kargoOcrEdit(${i},'adres',this.value)">${esc(r.adres)}</textarea>
      ${(r.kapida||r.ucretAlici)?`<div class="ocr-tag">${r.kapida?'💵 KAPIDA ÖDEMELİ':''}${r.ucretAlici?' 🚚 ÜCRET ALICI':''}</div>`:''}
      ${r.notlar&&r.notlar.length?`<div class="ocr-note">${esc(r.notlar.join(' · '))}</div>`:''}
      ${r.durum!=='yesil'&&r.metin?`<details class="ocr-raw"><summary>okunan metin</summary><pre>${esc(r.metin)}</pre></details>`:''}
    </div>`;
  });
  h+='</div>';
  if(ROWS.length)h+=`<div class="ocr-foot">
    <button class="ocr-b ghost" onclick="kargoOcrTemizle()">Listeyi temizle</button>
    <button class="ocr-b ghost" onclick="kargoOcrRapor()">📤 Rapor</button>
    <button class="ocr-b main" onclick="kargoOcrGonder()">🔍 Eşleştirmeye gönder (${ROWS.length})</button></div>`;
  box.innerHTML=h;
  const fab=document.getElementById('ocr-fab-n');if(fab)fab.textContent=ROWS.length?ROWS.length:'';
}
window.kargoOcrAc=function(){loadRehber().then(renderPanel);document.getElementById('ocr-panel').style.display='flex';renderPanel();};
window.kargoOcrKapat=function(){document.getElementById('ocr-panel').style.display='none';};
window.kargoOcrEdit=function(i,k,v){const r=ROWS[i];if(!r)return;r[k]=String(v).trim();if(k==='tel'&&r.tel&&!r.tel.startsWith('0'))r.tel='0'+r.tel;
  if(r.takip&&r.isim&&r.tel)r.durum='yesil';else if(r.takip&&r.isim)r.durum='sari';saveRows();renderPanel();};
window.kargoOcrSil=function(i){ROWS.splice(i,1);saveRows();renderPanel();};
window.kargoOcrTemizle=function(){showGenericConfirm('Taranan '+ROWS.length+' satır silinsin mi?',()=>{ROWS=[];saveRows();renderPanel();});};
async function needRehber(){
  await loadRehber();
  if(!REH){showGenericAlert('Önce müşteri rehberini yükle (Musteri_Rehberi.html). Rehber olmadan telefon ve isim tamamlanamaz.');return false;}
  return true;
}
window.kargoOcrGaleri=async function(){if(!(await needRehber()))return;window.KargoOCRNative.pickImages();};
window.kargoOcrKamera=async function(){if(!(await needRehber()))return;scanState={on:true,i:0,n:0,ms:0};renderPanel();window.KargoOCRNative.camera();};
let zipState={on:false,i:0,n:0,msg:''};
function zipOk(){return !!(window.KargoOCRNative&&typeof window.KargoOCRNative.claudeZip==='function');}
window.kargoOcrClaudeZip=function(){zipState={on:false,i:0,n:0,msg:''};window.KargoOCRNative.claudeZip();};
window.KargoOCR_onZipStart=function(n){zipState={on:true,i:0,n:Number(n)||0,msg:''};renderPanel();};
window.KargoOCR_onZipProgress=function(i,n){zipState.on=true;zipState.i=Number(i)||0;zipState.n=Number(n)||0;renderPanel();};
window.KargoOCR_onZipDone=function(n,mb,yer){zipState.on=false;
  zipState.msg=Number(n)?('✅ '+n+' fotoğraf zip yapıldı ('+mb+' MB)'+(yer?' · '+yer:'')+'. Açılan menüden Claude\'u seç, sohbette "etiketleri oku" yaz.'):'';renderPanel();};
window.kargoOcrIptal=function(){try{window.KargoOCRNative.cancel();}catch(e){}};

/* ---------- uygulamadan gelen olaylar ---------- */
window.KargoOCR_onStart=function(n){scanState={on:true,i:0,n:Number(n)||0,ms:0};renderPanel();};
window.KargoOCR_onResult=function(json,i,n){
  let res;try{res=JSON.parse(json);}catch(e){return;}
  scanState.on=true;scanState.i=Number(i)||scanState.i+1;scanState.n=Number(n)||0;
  if(res.ms)scanState.ms=scanState.ms?(scanState.ms*0.7+res.ms*0.3):res.ms;
  if(res.error){ROWS.push({takip:'',isim:'',tel:'',adres:'',adet:1,durum:'kirmizi',foto:res.name,notlar:['fotoğraf okunamadı: '+res.error]});}
  else addRow(buildRow(res));
  saveRows();renderPanel();
};
window.KargoOCR_onDone=function(){scanState.on=false;saveRows();renderPanel();};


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
  saveRows();
  return{yeni,guncel};
}
function bugunEklenen(){try{return(JSON.parse(localStorage.getItem('kargo_ocr_rehber_log')||'{}')[bugun()])||0;}catch(e){return 0;}}
window.kargoOcrRapor=function(){
  let apk='?';try{apk=window.KargoOCRNative.version();}catch(e){}
  const json=JSON.stringify({surum:'KARGO_OCR_V6',apk:apk,tarih:new Date().toISOString(),satirlar:ROWS});
  const ad='etiket_okuma_raporu_'+bugun()+'.json';
  if(window.KargoOCRNative&&typeof window.KargoOCRNative.saveFile==='function'){window.KargoOCRNative.saveFile(ad,'application/json',json);return;}
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([json],{type:'application/json'}));a.download=ad;document.body.appendChild(a);a.click();a.remove();
};
window.kargoOcrRehberIndir=async function(){
  await loadRehber(); if(!REH){showGenericAlert('Rehber yüklü değil.');return;}
  const json=JSON.stringify(REH.D);
  const ad='Musteri_Rehberi_'+bugun()+'.json';
  if(window.KargoOCRNative&&typeof window.KargoOCRNative.saveFile==='function'){window.KargoOCRNative.saveFile(ad,'application/json',json);return;}
  const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([json],{type:'application/json'}));a.download=ad;document.body.appendChild(a);a.click();a.remove();
};
/* ---------- ML Matcher'a gönder ---------- */
window.kargoOcrGonder=function(){
  const eksik=ROWS.filter(r=>r.durum==='kirmizi').length;
  const go=async()=>{
    let ek={yeni:0,guncel:0};try{ek=await rehbereEkle(ROWS);}catch(e){console.error(e);}
    const items=ROWS.map(r=>{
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
    kargoOcrKapat();
    try{setMod(0);}catch(e){}
    w.runMatcher();
    if(ek.yeni||ek.guncel)setTimeout(()=>showGenericAlert('📒 Rehber güncellendi: '+ek.yeni+' yeni kişi eklendi'+(ek.guncel?', '+ek.guncel+' kişinin kargo sayısı arttı':'')+'. Toplam '+REH.D.length.toLocaleString('tr-TR')+' kişi.'),400);
  };
  if(eksik)showGenericConfirm(eksik+' satırda eksik bilgi var (kırmızı). Yine de eşleştirmeye gönderilsin mi?',go);else go();
};

/* ---------- arayüz ---------- */
function injectUi(){
  const css=document.createElement('style');
  css.textContent=`
#ocr-fab{position:fixed;right:14px;bottom:86px;z-index:900;border:0;border-radius:28px;background:#1D9E75;color:#fff;font-weight:700;font-size:14px;padding:12px 16px;box-shadow:0 4px 14px rgba(0,0,0,.25);display:none}
body.ocr-ml #ocr-fab{display:block}
#ocr-fab-n{background:#fff;color:#1D9E75;border-radius:10px;padding:0 6px;margin-left:6px;font-size:12px}
#ocr-fab-n:empty{display:none}
#ocr-panel{position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.45);display:none;align-items:flex-end;justify-content:center}
#ocr-panel .ocr-sheet{background:var(--bg,#fff);width:100%;max-width:640px;max-height:92vh;border-radius:16px 16px 0 0;display:flex;flex-direction:column;overflow:hidden}
.ocr-head{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-bottom:1px solid rgba(0,0,0,.08);font-weight:700}
.ocr-head button{border:0;background:none;font-size:20px;color:inherit}
#ocr-panel-body{overflow:auto;padding:10px 12px 16px}
.ocr-info{font-size:13px;margin-bottom:8px}.ocr-info a{color:#1D9E75;margin-left:6px}
.ocr-warn{font-size:12px;background:#FFF3D6;color:#8A5A00;padding:8px 10px;border-radius:8px;margin-bottom:8px}
.ocr-btns,.ocr-foot{display:flex;gap:8px}.ocr-foot{position:sticky;bottom:0;padding-top:10px;background:var(--bg,#fff)}
.ocr-b{flex:1;border:1px solid #1D9E75;background:#fff;color:#1D9E75;border-radius:10px;padding:11px 8px;font-weight:700;font-size:14px}
.ocr-b.main{background:#1D9E75;color:#fff}.ocr-b.ghost{border-color:#bbb;color:#777;flex:.6}.ocr-b:disabled{opacity:.4}
.ocr-prog{display:flex;align-items:center;gap:8px;margin:10px 0;font-size:12px}.ocr-bar{flex:1;height:8px;background:#e5e5e5;border-radius:4px;overflow:hidden}.ocr-bar i{display:block;height:100%;background:#1D9E75}
.ocr-x{border:0;background:#c0392b;color:#fff;border-radius:6px;padding:5px 9px;font-size:12px}
.ocr-sum{font-size:13px;margin:10px 0 4px;display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.d{display:inline-block;width:10px;height:10px;border-radius:50%;flex-shrink:0}.d.yesil{background:#1D9E75}.d.sari{background:#E8A33D}.d.kirmizi{background:#D9453B}
.ocr-row{border:1px solid rgba(0,0,0,.1);border-left:4px solid #1D9E75;border-radius:10px;padding:8px;margin-top:8px;display:flex;flex-direction:column;gap:5px}
.ocr-row.sari{border-left-color:#E8A33D}.ocr-row.kirmizi{border-left-color:#D9453B}
.ocr-r1{display:flex;align-items:center;gap:6px}.ocr-t{flex:1;font-weight:700}
.ocr-in{width:100%;box-sizing:border-box;border:1px solid rgba(0,0,0,.12);border-radius:7px;padding:6px 8px;font-size:13px;background:transparent;color:inherit;font-family:inherit}
.ocr-adet{font-weight:800;color:#1D4ED8}.ocr-del{border:0;background:none;color:#c0392b;font-size:16px}
.ocr-note{font-size:11px;color:#8A5A00}.ocr-raw{font-size:11px;color:#777}.ocr-raw pre{white-space:pre-wrap;margin:4px 0 0;font-family:inherit;user-select:text;-webkit-user-select:text}.ocr-tag{font-size:11px;font-weight:700;color:#B42318}
html.dark #ocr-panel .ocr-sheet,html.dark .ocr-foot{background:var(--s1,#171A1E)}html.dark .ocr-b{background:transparent}`;
  document.head.appendChild(css);
  const fab=document.createElement('button');fab.id='ocr-fab';fab.innerHTML='📷 Etiket tara<span id="ocr-fab-n"></span>';fab.onclick=kargoOcrAc;
  document.body.appendChild(fab);
  const p=document.createElement('div');p.id='ocr-panel';
  p.innerHTML='<div class="ocr-sheet"><div class="ocr-head">Etiket tarama<button onclick="kargoOcrKapat()">✕</button></div><div id="ocr-panel-body"></div></div>';
  p.addEventListener('click',e=>{if(e.target===p)kargoOcrKapat();});
  document.body.appendChild(p);
  // Butonu sadece Hazırlık (ML eşleştirme) ekranında göster
  const upd=()=>{const pg=document.getElementById('inner-mlmatcher');document.body.classList.toggle('ocr-ml',!!(pg&&pg.classList.contains('active')));};
  const pg=document.getElementById('inner-mlmatcher');
  if(pg)new MutationObserver(upd).observe(pg,{attributes:true,attributeFilter:['class']});
  upd();
  const n=document.getElementById('ocr-fab-n');if(n)n.textContent=ROWS.length?ROWS.length:'';
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',injectUi);else injectUi();
loadRehber();

// Node testleri için
if(typeof module!=='undefined')module.exports={parseLabel,matchPerson,buildRow,buildRehber,norm,ratio,tokSet,tokSort,_setRows:r=>{ROWS=r;},_rows:()=>ROWS};
})();
