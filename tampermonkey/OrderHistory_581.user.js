// ==UserScript==
// @name         Amazon OrderHistory Sync – V5.8.1 SAFE CONSERVATIVE
// @namespace    amazon-orderhistory-sync
// @version      5.8.5
// @description  Mode conservateur : cache local, Fill uniquement sur clic explicite, contrôles stricts, aucune soumission/navigation automatique, aucune tentative de camouflage.
// @match        https://www.amazon.fr/review/create-review*
// @match        https://www.amazon.fr/*/review/create-review*
// @match        https://www.amazon.fr/-/*/review/create-review*
// @match        https://www.amazon.fr/vine/*
// @match        https://www.amazon.fr/-/*/vine/*
// @match        https://amazon.fr/vine/*
// @match        https://amazon.fr/review/create-review*
// @noframes
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      script.google.com
// @connect      script.googleusercontent.com
// ==/UserScript==

(function () {
  'use strict';

  const configKey='oh_private_config_v1';
  const {url:API_URL='',token:API_TOKEN=''}=GM_getValue(configKey,{})||{};
  function validConfig(url,token){
    return /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)&&!!token;
  }
  function importConfig(){
    const file=document.createElement('input');
    file.type='file';file.accept='.js,.txt';
    file.onchange=async()=>{
      const f=file.files[0];if(!f)return;
      const src=await f.text();
      const url=src.match(/const API_URL\s*=\s*['"]([^'"]+)['"]/)?.[1];
      const token=src.match(/const API_TOKEN\s*=\s*['"]([^'"]+)['"]/)?.[1];
      if(!validConfig(url,token))return alert('Choisis le fichier privé original V5.8 ou V5.5 en .txt ou .js.');
      GM_setValue(configKey,{url,token});location.reload();
    };
    file.click();
  }
  GM_registerMenuCommand('Importer les réglages privés OrderHistory',importConfig);
  GM_registerMenuCommand('Effacer les réglages privés',()=>{if(confirm('Effacer les réglages de synchronisation sur cet appareil ?')){GM_setValue(configKey,{});location.reload();}});
  const K_ACCOUNT_ID = 'oh_sync_account_id_v3';
  const K_ACCOUNT_NAME = 'oh_sync_account_name_v3';
  const K_PHONE_LABEL = 'oh_sync_phone_label_v3';
  const K_CACHE_PREFIX = 'oh_sync_account_cache_v53_';
  const K_CACHE_VERSION_PREFIX = 'oh_sync_account_cache_version_v53_';
  const SAFE_MODE_MAX = true;

  let panelExpanded = false;
  let waitGptTimer = null;
  let waitGptPollCount = 0;
  let currentItem = null;
  let fillInProgress = false;

  const $ = (sel, root=document) => root.querySelector(sel);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const onVine = /\/vine\//.test(location.pathname);
  const DAY=86400000;
  const paris=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Paris',year:'numeric',month:'2-digit',day:'2-digit'});
  const today=()=>paris.format(new Date());
  const iso=n=>new Date(n).toISOString().slice(0,10);
  const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
  const fold=s=>clean(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  function dateOf(s){
    const t=fold(s).replace(/\b(\d{1,2}\/\d{1,2}\/)(\d{2})\b/g,(_,d,y)=>d+'20'+y);
    const isoDate=t.match(/\b(20\d\d-\d\d-\d\d)\b/);
    if(isoDate&&Number.isFinite(Date.parse(isoDate[1]))&&iso(Date.parse(isoDate[1]))===isoDate[1])return isoDate[1];
    const m=t.match(/\b(\d{1,2})(?:er)?[ .\/-]+([a-z]+|\d{1,2})[ .\/-]+(20\d\d)\b/);
    if(!m)return '';
    const n=Number(m[2])||['jan','fev','mar','avr','mai','jui','jul','aou','sep','oct','nov','dec'].indexOf(m[2].startsWith('juil')?'jul':m[2].slice(0,3))+1;
    const d=Date.UTC(+m[3],n-1,+m[1]);
    return n&&new Date(d).getUTCDate()===+m[1]&&new Date(d).getUTCFullYear()===+m[3]?iso(d):'';
  }
  function windows(end=today()){
    const d=new Date(end), y=d.getUTCFullYear(),m=d.getUTCMonth()-3;
    return [iso(Date.UTC(y,m,Math.min(d.getUTCDate(),new Date(Date.UTC(y,m+1,0)).getUTCDate()))),iso(+d-179*DAY)];
  }
  function stats(list,from,end=today()){
    const rows=list.filter(x=>x.date>=from&&x.date<=end);
    const n=rows.length,k=rows.filter(x=>x.ok).length;
    return {n,k,rate:n?Math.floor(k*10000/n)/100:null,need:p=>Math.max(0,Math.ceil(n*p/100)-k)};
  }
  const key57=a=>'oh57_'+a.id;
  const read57=a=>GM_getValue(key57(a),{});
  const update57=(a,changes)=>GM_setValue(key57(a),{...read57(a),...changes});
  const pct=v=>v==null?'—':v.toLocaleString('fr-FR',{maximumFractionDigits:2})+' %';
  const stamp=t=>new Date(t).toLocaleString('fr-FR',{timeZone:'Europe/Paris',dateStyle:'short',timeStyle:'short'});
  let task=null,notice='',expanded=onVine,collapsed=false;
  const accountPage=()=>/\/vine\/account\/?$/.test(location.pathname);
  function cardRate(doc){
    // Le titre, la valeur et l'objectif Gold peuvent être dans trois blocs frères.
    const title=/ratio\s*(?:commentaires?|avis)\s*(?:\/|par|sur)\s*commandes?/;
    const values=new Set();
    for(const n of doc.querySelectorAll('h1,h2,h3,h4,h5,h6,dt,b,strong,div,span,p,section,article,td,label')){
      if(n.closest?.('template,script,style,[hidden],#oh-version-561,[aria-hidden=true]'))continue;
      const t=fold(n.textContent).replace(/[\u200b-\u200f]/g,'');
      if(t.length>900||!title.test(t))continue;
      const rest=t.split(title);
      if(rest.length!==2||rest[0].length>40)continue;
      const current=rest[1].split(/mainten|minimum|seuil|objectif|au moins|conserv|requis|devez|pour (?:rester|passer|obtenir)|atteign|gold|exemple|cible/)[0];
      const hits=[...current.matchAll(/(\d+(?:[.,]\d+)?)\s*%/g)];
      if(hits.length!==1||hits[0].index>130||/\d/.test(current.slice(0,hits[0].index)))continue;
      const v=Number(hits[0][1].replace(',','.'));
      if(v<=100)values.add(v);
    }
    return values.size>1?null:values.values().next().value;
  }
  function parseRate(doc){
    const card=cardRate(doc);
    if(card!==undefined)return card;
    const matches=new Set();
    for(const node of doc.querySelectorAll('p,span,div,li,td,dd,strong,h2,h3,progress,[aria-valuenow],[id*="review"]')){
      if(node.closest?.('script,style,template,#oh-version-561,[hidden]'))continue;
      const s=fold(node.textContent);
      if(s.length>280||/au moins|minimum|maximum|seuil|devez|atteignez|doit|requis|necessaire|maintenez|plus de|moins de|exige|obtenir|continuez|pour rester|pour devenir|pour passer|must|need to|should|example|devez|objectif|maintenir|conserver|atteindre|exemple|at least|maintain|precedent|qualite|pertinence|inclu.*photo/.test(s))continue;
      const tag=fold([node.id,node.className,node.getAttribute?.('aria-label')].join(' '));
      const metric=/(review|avis|comment|evalua).{0,35}(percent|ratio|taux|pourcentage)|(percent|ratio|taux|pourcentage).{0,35}(review|avis|comment|evalua)/.test(tag)&&!/quality|photo|media|helpful|goal|target/.test(tag);
      const values=[...s.matchAll(/(\d+(?:[.,]\d+)?)\s*%/g)];
      if(values.length>1)continue;
      const raw=values[0]?.[1]??(metric&&(!node.getAttribute?.('aria-valuemax')||node.getAttribute('aria-valuemax')==='100')?node.getAttribute?.('aria-valuenow'):null);
      if(raw==null||!/^\d{1,3}([.,]\d+)?$/.test(raw))continue;
      const v=Number(raw.replace(',','.'));
      const label=/(?:ratio|taux|pourcentage).{0,55}(?:avis|commentaire|evalu|review)|(?:avis|commentaire|review).{0,14}(?:command|order)|(?:vous avez|vous avez redige|you.ve|you have).{0,45}(?:evalu|comment|examin|review|avis)|(?:article|produit|commande|item|order).{0,40}(?:evalu|comment|examin|review|avis)|(?:avis|commentaire|review).{0,45}(?:article|produit|commande|item|order)/;
      if(v<=100&&(metric||label.test(s)))matches.add(v);
    }
    return matches.size===1?[...matches][0]:null;
  }
  const scope=()=>JSON.stringify([savedAccount()?.id,getAsin(),location.href]);
  let resolvedFor='', choices=null;
  function identity(row){
    const links=Array.from(row.querySelectorAll('a[href]'),a=>a.getAttribute('href')).join(' ');
    const text=clean(row.textContent);
    const products=new Set(Array.from(links.matchAll(/(?:\/dp\/|\/gp\/(?:product|aw\/d)\/|[?&]asin=)([a-z0-9]{10})\b/ig),m=>m[1].toUpperCase()));
    for(const el of [row,...row.querySelectorAll('[data-asin]')]){
      const x=el.getAttribute?.('data-asin');if(x)products.add(x.toUpperCase());
    }
    if(!products.size)for(const x of text.match(/\bB0[A-Z0-9]{8}\b/g)||[])products.add(x);
    const ids=new Set((links+' '+text+' '+(row.getAttribute?.('data-order-id')||'')).match(/\b\d{3}-\d{7}-\d{7}\b/g)||[]);
    const explicitDate=fold(text).match(/date de (?:la )?commande\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/);
    const date=dateOf(explicitDate?.[1]||'')||dateOf(row.querySelector('[class*="--date"],[class*="order-date"]')?.textContent)||dateOf(text);
    return {asin:products.size===1?[...products][0]:'',id:ids.size===1?[...ids][0]:'',date};
  }
  if(onVine&&location.pathname.includes('/vine/vine-reviews'))document.addEventListener('click',e=>{
    const a=savedAccount();if(!a)return;
    for(let n=e.target.closest?.('a,button,input,[role=button],.a-button');n&&n!==document.body;n=n.parentElement){
      const x=identity(n);
      if(x.asin&&x.date&&n.querySelectorAll('tr,.vvp-reviews-table--row').length<2){
        GM_setValue('oh_click_'+a.id,{...x,at:Date.now()});break;
      }
      if(n.matches('tr,.vvp-reviews-table--row'))break;
    }
  },true);
  let dateHint=null;
  function pendingDelivery(){
    const a=savedAccount(),asin=getAsin();
    const click=a&&GM_getValue('oh_click_'+a.id,{});
    const recent=click&&click.asin===asin&&Date.now()-click.at>=0&&Date.now()-click.at<300000&&(!click.id||!order()||click.id===order());
    const date=recent?click.date:dateHint?.key===scope()&&dateHint.id===order()?dateHint.date:'';
    return 'Livraison non confirmée'+(date===today()?' · Commandé aujourd’hui':'');
  }
  async function findOrder(a,asin,token,limit){
    const click=GM_getValue('oh_click_'+a.id,{});
    const hint=click.asin===asin&&Date.now()-click.at<300000?click:null;
    const job={id:a.id,lookup:true,token};
    let url=new URL('/vine/orders',location.origin);
    const seen=new Set(),found=new Map();
    const originScope=scope();
    for(let page=0;page<limit;page++){
      if(seen.has(url.href)||!url.pathname.endsWith('/vine/orders'))break;
      seen.add(url.href);
      const doc=await loadPage(url.href,job);
      const rows=readRows(doc);
      if(!rows.length)break;
      for(const row of rows)if(row.asin===asin&&row.date&&(!hint||hint.date===row.date)){
        if(dateHint&&dateHint.date!==row.date)dateHint.date='';
        else dateHint={key:originScope,date:row.date,id:row.id||''};
      }
      for(const x of rows){
        if(x.asin!==asin||!orderPattern.test(x.id)||!x.date)continue;
        if(hint&&(hint.date!==x.date||hint.id&&hint.id!==x.id))continue;
        found.set(x.id,x.date);
      }
      const next=doc.querySelector('li.a-last:not(.a-disabled) a[href],a[rel="next"],a[aria-label="Page suivante"]');
      if(!next||(hint&&rows.every(x=>x.date&&x.date<hint.date))){
        if(found.size===1&&!(!next&&doc.querySelector('.a-pagination li.a-last:not(.a-disabled)')))return found.keys().next().value;
        break;
      }
      if(found.size>1)break;
      url=new URL(next.getAttribute('href'),url);
    }
    if(found.size&&token===serial&&scope()===originScope)choices={key:originScope,found};
    return '';
  }
  function readRows(doc){
    const list=[];
    const selectors='tr.vvp-orders-table--row,tr.vvp-reviews-table--row,.vvp-orders-table--row,.vvp-reviews-table--row,#vvp-orders-table tbody tr,#vvp-reviews-table tbody tr,table.a-normal tbody tr';
    const specific=doc.querySelectorAll(selectors.split(',table.a-normal')[0]);
    const rows=new Set(specific.length?specific:doc.querySelectorAll('table.a-normal tbody tr'));
    if(!specific.length)for(const link of doc.querySelectorAll('a[href*="orderID="],a[href*="orderId="],[data-order-id]')){
      if(!link.parentElement||link.closest?.("table.a-normal tbody tr"))continue;
      for(let n=link.parentElement;n&&n!==doc.body;n=n.parentElement){
        const x=identity(n);
        if(x.asin&&x.id&&x.date){rows.add(n);break;}
      }
    }
    for(const row of rows){
      if(row.querySelector('th')&&!row.querySelector('td'))continue;
      const {asin,id,date}=identity(row);
      const status=Array.from(row.querySelectorAll('td,[class*="--status"],td .a-badge-text,td .a-color-success'),el=>fold(el.textContent));
      const ok=status.some(t=>/^(?:(?:statut|avis)\s*:?\s*)?(?:approuve[es]*|approved|publie[es]*|published)$/.test(t))&&!status.some(t=>/refuse|rejete|en attente|non approuve|pending|rejected/.test(t));
      if(asin&&!/^[A-Z0-9]{10}$/.test(asin))throw Error('ASIN illisible.');
      if(asin||id||date||row.matches('[class*="vvp-"]'))list.push({asin,id,date,ok});
    }
    return list;
  }
  function combine(orders,reviews){
    const ids=new Map(), singles=new Map();
    for(const x of orders){
      if(!x.id||!x.date)throw Error('Commande ou date illisible. Historique précédent conservé.');
      const key=x.id+'|'+x.asin;
      if(!ids.has(key))ids.set(key,{...x,ok:false});
    }
    for(const x of ids.values())singles.set(x.asin,(singles.get(x.asin)||0)+1);
    for(const r of reviews){
      if(!r.ok||!r.asin)continue;
      const x=r.id?ids.get(r.id+'|'+r.asin):singles.get(r.asin)===1?[...ids.values()].find(x=>x.asin===r.asin&&r.date===x.date):null;
      if(x)x.ok=true;
    }
    return [...ids.values()];
  }
  function checkJob(job){
    if((job.lookup?job.token!==serial:job!==task)||job.stop||savedAccount()?.id!==job.id)throw Error('Lecture interrompue. Historique précédent conservé.');
  }
  async function loadPage(path,job){
    checkJob(job);
    const url=new URL(path,location.origin);
    if(url.origin!==location.origin||!/^\/(?:-\/[^/]+\/)?vine\/(orders|vine-reviews|account)\/?$/.test(url.pathname))throw Error('Lien Vine non reconnu.');
    const controller=new AbortController();job.controller=controller;
    const timeout=setTimeout(()=>controller.abort(),20000);
    try{
      const r=await fetch(url.href,{credentials:'same-origin',cache:'no-store',signal:controller.signal});
      const final=new URL(r.url);
      if(!r.ok||final.origin!==url.origin||final.pathname!==url.pathname)throw Error('Page inaccessible. Vérifie la connexion Amazon.');
      const html=await r.text();checkJob(job);
      const doc=new DOMParser().parseFromString(html,'text/html');
      if(doc.querySelector('#captchacharacters,#ap_password,form[action*="validateCaptcha"]'))throw Error('Amazon demande une vérification. Lecture arrêtée.');
      return doc;
    }finally{clearTimeout(timeout);}
  }
  function reviewedLink(doc,base){
    for(const a of doc.querySelectorAll('a[href]')){
      const u=new URL(a.getAttribute('href'),base);
      if(u.pathname.endsWith('/vine/vine-reviews')&&(/^(reviewed|completed)$/i.test(u.searchParams.get('review-type')||'')||/^(examines|evalues|deja evalues|avis soumis|avis rediges|reviewed|verifies)(\s*\(\d+\))?$/.test(fold(a.textContent))))return u.href;
    }
    return '';
  }
  async function collect(job,review){
    let url=new URL(review?'/vine/vine-reviews':'/vine/orders',location.origin).href;
    const out=[],seen=new Set(),pages=new Set();
    const from=windows()[1];
    if(review){
      const first=await loadPage(url,job);
      url=reviewedLink(first,url)||new URL('/vine/vine-reviews?review-type=reviewed',location.origin).href;
    }
    for(let i=1;i<=250;i++){
      checkJob(job);
      if(seen.has(url))throw Error('Pagination répétée. Lecture arrêtée.');
      seen.add(url);notice=(review?'Avis':'Commandes')+' · page '+i+' · '+out.length+' lignes';showVersion();
      await sleep(1100);
      const doc=await loadPage(url,job),rows=readRows(doc);
      if(!rows.length)throw Error((review?'Avis':'Commandes')+' non reconnus ou liste vide. Consulte Mon compte.');
      const fingerprint=JSON.stringify(rows);
      if(pages.has(fingerprint))throw Error('Amazon renvoie la même page.');
      pages.add(fingerprint);
      if(!review&&rows.some(x=>!x.date||x.date>today()||!x.id||!x.asin))throw Error('Date ou numéro de commande manquant. Import incomplet ignoré.');
      out.push(...rows);
      const next=doc.querySelector('li.a-last:not(.a-disabled) a[href],a[rel="next"],a[aria-label="Page suivante"]');
      const old=rows.every(x=>x.date&&x.date<from);
      if(old||!next){
        if(!old&&!next&&doc.querySelector('.a-pagination li.a-last:not(.a-disabled),[aria-label="Page suivante"]:not([disabled]):not([aria-disabled=true])'))throw Error('Pagination illisible.');
        if(review&&!out.some(x=>x.ok))throw Error('Aucun avis approuvé identifiable. Aucun taux déduit.');
        return out.filter(x=>review||x.date>=from);
      }
      const u=new URL(next.getAttribute('href'),url);
      if(u.pathname!==new URL(url).pathname)throw Error('Page suivante inattendue.');
      if(review&&new URL(url).searchParams.has('review-type')&&u.searchParams.get('review-type')!==new URL(url).searchParams.get('review-type'))throw Error('Onglet des avis modifié.');
      url=u.href;
    }
    throw Error('Limite de lecture atteinte. Import incomplet ignoré.');
  }
  function pickRate(){
    const a=savedAccount();if(!a||task)return;
    collapsed=true;showVersion();
    const bar=document.createElement('button');
    bar.type='button';bar.textContent='Touche le % sous Ratio commentaire/commande · Annuler';
    bar.style.cssText='position:fixed;bottom:10px;left:2%;width:96%;z-index:2147483647;background:#123448;color:white;padding:12px;border-radius:10px';
    document.body.appendChild(bar);
    function stop(){
      document.removeEventListener('click',select,true);bar.remove();collapsed=false;showVersion();
    }
    function select(e){
      e.preventDefault();e.stopImmediatePropagation();
      if(e.target===bar||savedAccount()?.id!==a.id||!accountPage()){stop();return;}
      for(let n=e.target;n&&n!==document.body;n=n.parentElement){
        const t=clean(n.textContent);
        const m=t.match(/^(\d{1,3}(?:[.,]\d+)?)\s*%$/);
        if(!m)continue;
        const v=Number(m[1].replace(',','.'));
        if(v<=100&&confirm('Enregistrer '+pct(v)+' comme ratio commentaire/commande pour '+accountLabel(a)+' ?')&&savedAccount()?.id===a.id){
          update57(a,{rate:v,rateAt:Date.now(),source:'Sélectionné'});notice='Taux sélectionné sur la page du compte.';
        }
        stop();return;
      }
      bar.textContent='Touche directement le chiffre suivi de % · Annuler';
    }
    document.addEventListener('click',select,true);
  }
  async function scan(full){
    const a=savedAccount();if(!a||task)return;
    if(!confirm('Le compte Amazon connecté correspond-il à '+accountLabel(a)+' ? '+(full?'Lecture des commandes et avis Vine sur 180 jours. Laisse cet onglet ouvert.':'Lecture de la page Mon compte Vine.')))return;
    const job=task={id:a.id};notice='Lecture de Mon compte…';showVersion();
    try{
      const live=accountPage();
      let rate=live?parseRate(document):null;
      for(let i=0;live&&rate==null&&i<6;i++){
        await new Promise(done=>setTimeout(done,500));checkJob(job);rate=parseRate(document);
      }
      if(rate==null)rate=parseRate(await loadPage('/vine/account',job));checkJob(job);
      if(rate!=null)update57(a,{rate,rateAt:Date.now(),source:'Amazon'});
      notice=rate==null?(live?'Touche « Choisir le % », puis le chiffre sous Ratio commentaire/commande.':'Ouvre « Voir Amazon », puis « Lire le taux ».'):'Taux Amazon relevé.';
      if(full){
        const orders=await collect(job,false);
        if(!orders.length)throw Error('Aucune commande reconnue dans la période.');
        const reviews=await collect(job,true);checkJob(job);
        const rows=combine(orders,reviews);
        if(!rows.some(x=>x.ok))throw Error('Aucun avis rapproché avec certitude. Vérifie Mon compte.');
        update57(a,{rows,at:Date.now()});notice='Lecture terminée. Estimation limitée aux lignes reconnues.';
      }
    }catch(e){notice=job.stop?'Lecture arrêtée.':e.name==='AbortError'?'Délai dépassé.':e.message;}
    finally{task=null;showVersion();}
  }
  function showVersion(){
    if(!document.body)return;
    let host=document.getElementById('oh-version-561');
    if(!host){
      host=document.createElement('aside');host.id='oh-version-561';
      host.style.cssText='position:fixed;left:7px;top:7px;z-index:2147483645;max-width:calc(100vw - 14px)';
      document.body.appendChild(host);host.attachShadow({mode:'open'});
    }
    const a=savedAccount(),data=a?read57(a):{},end=today(),[from3,from180]=windows(end);
    const ready=!onVine&&!!checked&&checked===context()&&Date.now()<checkedUntil&&!unlocked();
    const target=end<'2027-01-06'?60:80,rows=data.rows||[],lock=onVine?'':unlocked()?'Avis débloqué · livraison et test confirmés':!a?'Choisis un compte':!getAsin()?'Avis bloqué · article non identifié':ready?state:'Avis bloqué · '+(busy?state:pendingDelivery()+(state==='Numéro de commande introuvable'||state==='Livraison non confirmée par Amazon'?'':' · '+state));
    const done=a?Object.keys(recent(a)).length:0;
    const token=JSON.stringify([a,end,lock,done,data.at,data.rateAt,data.warn,notice,expanded,collapsed,!!task,busy,ready,choices?[choices.key, ...choices.found]:null]);
    if(host.dataset.msg===token)return;
    host.dataset.msg=token;
    const root=host.shadowRoot;
    const tone=v=>v==null?'':v<target?'red':v<90?'amber':'green';
    const color=(x,c)=>'<b class="'+c+'">'+esc(x)+'</b>';
    function section(from,title,p,gold){
      const x=stats(rows,from,end);
      if(!x.n)return '<div>'+title+' · aucune commande lue</div>';
      return '<section>'+title+' <small>depuis le '+from.split('-').reverse().join('/')+'</small><br>'+
        color(pct(x.rate),x.rate<p?'red':'green')+' · '+x.k+' avis approuvés reconnus / '+x.n+' articles'+
        '<progress max="100" value="'+x.rate+'"></progress>'+
        (x.need(p)?color('Manque '+x.need(p)+' avis pour '+p+' %',p===80?'amber':''):'Objectif de '+p+' % atteint sur ces lignes')+
        (gold&&x.n<80?'<br>Volume Gold · encore '+(80-x.n)+' articles pour atteindre 80':'')+
        (!gold&&target===60&&x.need(60)?'<br>Encore '+x.need(60)+' avis pour 60 %':'')+'</section>';
    }
    const official=data.rate!=null?data.source+' '+pct(data.rate):'Taux à relever';
    const warning='Dès le 06/01/2027, un avis avant livraison confirmée entraîne un avertissement la première fois et la fermeture définitive de Vine la deuxième fois.';
    root.innerHTML=`<style>
    *{box-sizing:border-box}main{font:13px/1.4 Arial,sans-serif;background:#102237;color:#f4f8fc;width:min(385px,calc(100vw - 14px));max-height:${onVine?'78':'40'}vh;overflow:auto;border:1px solid #43748b;border-radius:13px;padding:10px;box-shadow:0 6px 24px #0004}
    header{display:flex;align-items:center;gap:6px;flex-wrap:wrap}strong{margin-right:auto}button,a{display:inline-block;background:#25425a;color:white;font:600 12px Arial;padding:7px;border-radius:7px;border:0;cursor:pointer;text-decoration:none;margin:3px 2px}button:hover,a:hover{background:#38607e}button:disabled{opacity:.55}button.primary{background:#93eed7;color:#102237}section{border-top:1px solid #426075;margin-top:8px;padding-top:7px}small{color:#c1d5e5;font-size:11px}.red{color:#ff9999}.amber{color:#ffdc94}.green{color:#86f1cf}progress{width:100%;height:7px;accent-color:#73e8c9;display:block;margin:5px 0}article{background:#482a32;color:#ffdcda;padding:6px 8px;border-radius:7px;font-size:12px;margin:6px 0}p{margin:5px 0}b{font-size:14px}
    </style><main><header><strong>Vine · V5.8.5 · ${esc(a?accountLabel(a)||a.id:'Sans compte')}</strong><span id="top"></span></header>
    <div>${color(official,tone(data.rate))} · ${target===60?'60 % → 80 % le 06/01/27':'Minimum 80 %'} · Gold 90 %</div>
    ${lock?color(lock,unlocked()?'green':'amber'):''}
    <article>${warning}${data.warn?'<br><b>⚠ Avertissement déclaré le '+esc(data.warn)+'</b>':''}</article>
    <div id="actions"></div>
    ${expanded&&a?`<section><b>Mon compte Vine</b> · ${esc(official)}<br>
    <small>${data.rateAt?'Relevé du '+stamp(data.rateAt)+' · période affichée par Vine':'Période et taux à vérifier sur Amazon'}</small>
    ${data.rate!=null&&data.rate<target?'<p class="red">Taux relevé sous '+target+' %. Vérifie les commandes récentes.</p>':data.rate!=null&&data.rate<80?'<p class="amber">Sous le futur seuil de 80 %.</p>':''}
    <div id="source"></div></section>
    <section><b>Estimations locales</b> · ${done} DONE sur 180 j<br><small>Les DONE ne comptent pas comme avis approuvés.</small></section>
    ${data.at?section(from3,'Activité · 3 mois',80,false)+section(from180,'Gold · 180 jours',90,true)+'<p><small>Import du '+stamp(data.at)+'. Dates des commandes, dénominateur fixe. Les avis non rapprochés peuvent réduire le taux estimé. Les nouvelles commandes exigent une actualisation.</small></p>':'<p>Lance la lecture pour estimer les taux sur 3 mois et 180 jours.</p>'}
    <div id="sync"></div><p class="amber" role="status">${esc(notice)}</p>
    <small>Gold · 80 produits et 90 %. Après une alerte d’activité, vise plus de 80 % pendant deux semaines. Historique local par compte et navigateur.</small>
    <section id="warning"></section><small>Seul un avertissement reçu d’Amazon doit être déclaré. Un clic bloqué ne compte pas.</small>`:''}</main>`;
    function btn(where,title,fn,primary=false,disabled=false){
      const b=document.createElement('button');b.type='button';b.textContent=title;b.onclick=fn;b.disabled=disabled;
      if(primary)b.className='primary';root.getElementById(where).appendChild(b);
    }
    if(collapsed){
      root.querySelector('main').style.width='auto';root.querySelector('main').replaceChildren();
      const b=document.createElement('button');b.textContent='V5.8.5 · '+(lock||official)+' ▾';b.onclick=()=>{collapsed=false;showVersion()};root.querySelector('main').appendChild(b);return;
    }
    btn('top','−',()=>{collapsed=true;showVersion()});
    if(!validConfig(API_URL,API_TOKEN))btn('actions','Importer les réglages privés',importConfig,true);
    btn('actions',a?'Compte':'Choisir mon compte',chooseAccount,!a,!!task);
    if(!onVine&&a){
      if(ready)btn('actions','Confirmer réception et test',acceptDelivery,true);
      else btn('actions',busy?'Recherche en cours…':'Vérifier la livraison',()=>verify(false),true,busy);
      if(!unlocked()&&!busy&&!ready)btn('actions','Voir la commande ↗',()=>{
        const id=order();window.open(orderPattern.test(id)?'/gp/your-account/order-details?orderID='+id:'/vine/orders','_blank','noopener');
      });
    }
    if(!onVine&&choices&&choices.key===scope()&&!order()){
      const list=choices;
      for(const [id,date] of list.found)btn('actions','Vérifier le '+date.split('-').reverse().join('/')+' · '+id,()=>{
        if(busy||choices!==list||list.key!==scope()||order())return;
        manual=id;resolvedFor=list.key;void verify(false);
      });
    }
    if(a)btn('actions',expanded?'Réduire':'Statistiques',()=>{expanded=!expanded;showVersion()});
    if(!expanded||!a)return;
    const link=document.createElement('a');link.href='/vine/account';link.target='_blank';link.rel='noopener';link.textContent='Voir Amazon ↗';root.getElementById('source').appendChild(link);
    btn('source','Lire le taux',()=>scan(false),false,!!task);
    if(accountPage())btn('source','Choisir le %',pickRate,false,!!task);
    btn('source','Saisir le taux',()=>{
      const v=prompt('Pourcentage affiché dans Mon compte Vine, de 0 à 100',String(data.rate??''));
      if(v===null)return;
      const n=v.trim().replace(',','.').replace(/\s*%$/,'');
      if(!/^\d{1,3}(?:\.\d{1,2})?$/.test(n)||+n>100)return alert('Taux invalide');
      update57(a,{rate:+n,source:'Saisi',rateAt:Date.now()});notice='';showVersion();
    },false,!!task);
    if(data.at&&rows.length){
      btn('sync','Exporter CSV',()=>{
        const table=['Commande;ASIN;Date;Avis approuvé reconnu'];
        for(const x of rows) table.push([x.id,x.asin,x.date,x.ok?'Oui':'Non confirmé'].join(';'));
        const url=URL.createObjectURL(new Blob(['\uFEFF'+table.join('\r\n')],{type:'text/csv;charset=utf-8'}));
        const el=document.createElement('a');el.href=url;el.download='Vine_'+today()+'.csv';el.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
      });
    }
    if(task)btn('sync','Arrêter',()=>{task.stop=true;task.controller?.abort()},true);
    else btn('sync','Lire les 180 jours',()=>scan(true),true);
    btn('warning',data.warn?'Corriger la déclaration':'Déclarer un avertissement Amazon',()=>{
      if(confirm(data.warn?'Effacer uniquement le rappel local ?':'As-tu réellement reçu un premier avertissement Amazon pour un avis avant livraison ?')){
        update57(a,{warn:data.warn?'':today()});showVersion();
      }
    });
  }
  // Preuve temporaire, liée à l'onglet, à la commande et au compte choisi.
  let proof='', expires=0, manual='', state='Livraison à vérifier', serial=0;
  const orderPattern=/^\d{3}-\d{7}-\d{7}$/;
  function order(item=currentItem){
    const p=new URL(location.href).searchParams;
    const ids=[...p.getAll('orderId'),...p.getAll('orderID'),...p.getAll('orderNumber'),item?.orderId,item?.orderNumber,item?.amazonOrderId].filter(Boolean).map(x=>String(x).trim());

    if(!ids.length)return resolvedFor===scope()?manual:'';
    // Les identifiants explicites priment sur un ancien import.
    return ids.every(x=>orderPattern.test(x)&&x===ids[0])?ids[0]:'conflit';
  }
  function context(){
    const a=savedAccount(), asin=getAsin(), id=order();
    if(!a||!asin||!isTrustedReviewPage()||!orderPattern.test(id))return '';
    if(currentItem && (String(currentItem.asin).toUpperCase()!==asin ||
      (currentItem.accountId && String(currentItem.accountId)!==String(a.id))))return '';
    return JSON.stringify([a.id,asin,id,location.href]);
  }
  function unlocked(){return !!proof && Date.now()<expires && proof===context();}
  function mobileDelivery(doc,asin,id,info){
    const fail=reason=>{info.reason=reason;return false;};
    const ids=new Set(doc.body.textContent.match(/\d{3}-\d{7}-\d{7}/g)||[]);
    if(ids.size!==1||!ids.has(id))return fail('Plusieurs commandes dans le détail Amazon');
    const products=new Map();
    for(const n of doc.querySelectorAll('a[href],[data-asin],[data-href],[data-url],input[name="asin" i]')){
      if(n.closest('nav,footer,header,[data-component*="recommend" i],.a-carousel-container'))continue;
      const codes=new Set();
      const raw=n.getAttribute('data-asin')|| (n.matches('input')?n.getAttribute('value'):'');
      if(raw&&/^[a-z0-9]{10}$/i.test(raw))codes.add(raw.toUpperCase());
      for(const attr of ['href','data-href','data-url']){
        const path=n.getAttribute(attr);if(!path)continue;
        try{
          const u=new URL(path,location.origin);
          if(u.origin!==location.origin)continue;
          const m=decodeURIComponent(u.pathname).match(/\/(?:dp|gp\/(?:product|aw\/d)|exec\/obidos\/ASIN)\/([a-z0-9]{10})(?:\/|$)/i);
          if(m)codes.add(m[1].toUpperCase());
          if(/\/(?:review\/create-review|gp\/product|gp\/aw\/d|product-reviews|gp\/buyagain)\b/i.test(u.pathname))
            for(const [k,v] of u.searchParams)if(/^asin$/i.test(k)&&/^[a-z0-9]{10}$/i.test(v))codes.add(v.toUpperCase());
        }catch{}
      }
      if(codes.size)products.set(n,codes);
    }
    const refs=[...products].filter(([,codes])=>codes.has(asin)).map(([n])=>n);
    if(!refs.length)return fail('Référence produit absente du détail Amazon');
    const markers=[...doc.querySelectorAll('h1,h2,h3,h4,h5,h6,strong,b,span,p,div,section,summary,li,td,[role="heading"]')].filter(n=>{
      const t=clean(n.textContent);
      return t.length<=85&&validMarker(t);
    });
    const dates=markers.filter(n=>!markers.some(x=>x!==n&&n.contains(x)));
    if(!dates.length)return fail('Aucune date de livraison confirmée dans le détail mobile');
    const matches=new Set(),linked=new Set();
    for(const ref of refs){
      for(let box=ref.parentElement;box&&box!==doc.body;box=box.parentElement){
        const t=fold(box.textContent);
        if(t.length>5000||/recapitulatif de commande|autres articles a decouvrir|recommandations pour vous/.test(t))break;
        const labels=dates.filter(x=>box.contains(x));
        if(!labels.length)continue;
        if(labels.length!==1)return fail('Plusieurs dates de livraison dans le même bloc');
        if(!/suiv(?:ez|re) (?:le|votre) colis|masquer les details|afficher votre article|ecrire un commentaire sur le produit/.test(t))continue;
        if([...products].some(([n,codes])=>box.contains(n)&&(codes.size!==1||!codes.has(asin))))return fail('Plusieurs articles dans le même bloc mobile');
        if(/annule|rembourse|retour a l.expediteur|echec|non livr|pas (?:encore )?livr|en cours de livraison|not delivered|out for delivery|livraison (?:prevue|estimee)|arrive (?:le|demain|aujourd)|en transit|retarde|expedie le/.test(t))return fail('Statuts contradictoires dans le détail mobile');
        if((t.match(/suiv(?:ez|re) (?:le|votre) colis/g)||[]).length>1)return fail('Plusieurs suivis de colis dans ce bloc');
        matches.add(labels[0]);linked.add(ref);break;
      }
    }
    if(matches.size!==1)return fail('Date et référence produit non reliées à un colis unique');
    if(dates.length>1||linked.size!==refs.length)return fail('Plusieurs colis sur la page mobile · association incertaine');
    info.label=clean([...matches][0].textContent);
    return true;
  }
  function delivered(html,asin,id,info={}){
    const doc=new DOMParser().parseFromString(html,'text/html');
    doc.querySelectorAll('script,style,template,noscript,[hidden],[aria-hidden=true]').forEach(n=>n.remove());
    if(!doc.body.textContent.includes(id)){info.reason='Numéro absent du détail Amazon';return false;}
    const parcels=new Set();let unmapped=false;
    for(const a of doc.querySelectorAll('a[href]')){
      const m=a.getAttribute('href').match(/\/(?:dp|gp\/(?:product|aw\/d))\/([a-z0-9]{10})(?:[/?#]|$)/i);
      if(m?.[1].toUpperCase()!==asin)continue;
      const parcel=a.closest('.shipment,.shipment-box,[data-component="shipment"],[data-component="shipmentContainer"],[data-shipment-id]');
      if(parcel)parcels.add(parcel);else if(a.closest('[data-component=orderItem],.shipment-item'))unmapped=true;
    }
    if(!parcels.size)return mobileDelivery(doc,asin,id,info);
    if(unmapped||parcels.size>1){info.reason='Article associé à plusieurs colis';return false;}
    if(/annule|rembourse|retour a l.expediteur|echec de livraison|non livr|pas (?:encore )?livr|en cours de livraison|not delivered|out for delivery|livraison prevue/.test(fold([...parcels][0].textContent)))return false;
    info.reason='Statut de livraison non reconnu dans le colis';
    const labels=[...[...parcels][0].querySelectorAll('.delivery-box__primary-text,.shipment-status,.delivery-status,[data-component="shipmentStatus"],.delivery-box__primary-text--large')];
    if(!labels.length)return mobileDelivery(doc,asin,id,info);
    if(!labels.every(n=>validMarker(n.textContent)))return false;
    info.label=clean(labels[0].textContent);return true;
  }
  function validMarker(raw){
    const t=fold(raw).replace(/[.!]$/,'').replace(/^(livree?s?)\s*[:–-]\s*/, '$1 ');
    if(/^(livree?s? (?:aujourd[’']hui|hier)|delivered (?:today|yesterday))$/.test(t))return true;
    const m=t.match(/^livree?s? (?:le )?(?:(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche) )?(\d{1,2})(?:er)? (janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)(?: (20\d\d))?$/);
    if(!m)return false;
    const now=today(),year=Number(now.slice(0,4));
    const d=dateOf(m[1]+' '+m[2]+' '+(m[3]||year));
    if(!d)return false;
    if(d<=now)return true;
    return !m[3]&&now.slice(5,7)==='01'&&m[2]==='decembre';
  }
  let checked='',checkedUntil=0,attempted='',busy=false;
  function acceptDelivery(){
    if(!checked||checked!==context()||Date.now()>=checkedUntil)return false;
    const k=checked;
    if(!confirm('Amazon indique livré pour '+getAsin()+' · '+order()+'. Vérifie le numéro de commande. As-tu personnellement reçu et testé cet article ?'))return false;
    if(k!==context()||checked!==k||Date.now()>=checkedUntil)return false;
    proof=k;expires=checkedUntil;state='Vérification expirée';paint();return true;
  }
  async function verify(background=false){
    background=background===true;
    if(busy)return false;
    checked='';
    const ticket=++serial;choices=null;dateHint=null;
    proof='';
    if(!order()&&savedAccount()&&getAsin()&&isTrustedReviewPage()){
      const startScope=scope();
      busy=true;attempted=startScope;state='Recherche dans les commandes Vine…';paint();
      try{
        const id=await findOrder(savedAccount(),getAsin(),ticket,background?6:20);
        if(ticket!==serial||scope()!==startScope)return false;
        if(!order()){
          if(!id){state=choices?'Choisis la commande dans le bandeau Vine':'Numéro de commande introuvable';return false;}
          manual=id;resolvedFor=startScope;
        }
      }catch{if(ticket===serial)state='Commandes Vine inaccessibles · vérifie la connexion';return false;}
      finally{busy=false;paint();}
    }
    const key=context(), id=order(), asin=getAsin();
    if(!key){state='Compte, ASIN ou commande à vérifier';paint();return;}
    busy=true;attempted=key;state='Vérification en cours…';paint();
    try{
      const r=await fetch('/gp/your-account/order-details?orderID='+id,{credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout?.(12000)});
      const url=new URL(r.url);
      if(!r.ok||url.origin!==location.origin||!url.pathname.includes('order-details')||![url.searchParams.get('orderID'),url.searchParams.get('orderId')].includes(id))throw Error();
      const info={},ok=delivered(await r.text(),asin,id,info);
      if(ticket!==serial||key!==context())return;
      if(ok){
        checked=key;checkedUntil=Date.now()+600000;state='Amazon · '+info.label+' · réception et test à confirmer';
        if(!background)acceptDelivery();
      }else state=info.reason||'Livraison non confirmée par Amazon';
    }catch{if(ticket===serial)state='Commande inaccessible ou session expirée';}
    finally{busy=false;paint();}
    return unlocked();
  }
  function checkOnOpen(){
    if(onVine||busy||document.visibilityState==='hidden')return;
    const k=context()||(!order()&&savedAccount()&&getAsin()&&isTrustedReviewPage()?scope():'');
    if(k&&k!==attempted)void verify(true);
  }
  async function beforeNotes(acc,item){
    if(!item||savedAccount()?.id!==acc.id||getAsin()!==String(item.asin||'').toUpperCase()||
      (item.accountId&&String(item.accountId)!==String(acc.id))||order(item)!==order()){
      alert('Compte, article ou commande incohérent. Actualise la fiche.');return false;
    }
    if(busy){alert('Vérification Amazon en cours. Réessaie dans un instant.');return false;}
    if(!unlocked()){
      if(checked&&checked===context()&&Date.now()<checkedUntil){if(!acceptDelivery())return false;}
      else if(!await verify(false))return false;
    }
    return permit(acc,item);
  }
  function ledger(acc){return 'oh_done180_v1_'+acc.id;}
  function recent(acc,now=Date.now()){
    return Object.fromEntries(Object.entries(GM_getValue(ledger(acc),{})).filter(([,t])=>Number.isFinite(t)&&t<=now&&t>now-180*86400000));
  }
  function record(acc,key){
    const rows=recent(acc);
    rows[key]??=Date.now();
    GM_setValue(ledger(acc),rows);
  }
  function paint(){

    if(checked&&(checked!==context()||Date.now()>=checkedUntil)){checked=proof='';state='Livraison à revérifier';}
    if(document.body)showVersion();
    const label=$('#oh-lock');
    if(!label)return;
    const ok=unlocked(), a=savedAccount();
    const msg=(ok?'🔓 Livraison confirmée':'🔒 '+(state==='Numéro de commande introuvable'?pendingDelivery():state))+' · DONE sur 180 j : '+(a?Object.keys(recent(a)).length:'—');
    if(label.textContent!==msg)label.textContent=msg;
    label.style.color=ok?'#92edac':'#ffd788';
  }
  function addGuard(box){
    const row=document.createElement('div'), label=document.createElement('span');
    label.id='oh-lock';row.append(label,button('Vérifier',verify));
    row.append(button('Rechercher',()=>{if(busy)return;manual='';proof='';verify();}));
    row.append(button('Commande ↗',()=>{const id=order();window.open(orderPattern.test(id)?'/gp/your-account/order-details?orderID='+id:'/vine/orders','_blank','noopener');}));
    box.prepend(row);paint();setTimeout(checkOnOpen,150);
  }
  function permit(acc,item){
    if(unlocked()&&(!item.accountId||String(item.accountId)===String(acc.id))&&savedAccount()?.id===acc.id&&String(item.asin).toUpperCase()===getAsin()&&order(item)===order())return true;
    alert('Action bloquée. Vérifie la livraison de cet article dans le panneau OrderHistory.');return false;
  }
  function intercept(e){
    if(onVine||unlocked()||!isTrustedReviewPage()||e.target.closest?.('#oh-version-561,#oh-sync-panel-v53,#oh-sync-chooser-v53'))return;
    if(e.type==='keydown'){
      if(e.key!=='Enter'||e.target.matches('textarea,[contenteditable=true],input[type=search]')||e.target.closest?.('header,#navbar,form[role=search]'))return;
    }else if(e.type==='submit'){
      if(e.target.matches('form[role=search],#nav-search-bar-form'))return;
    }else{
      const b=e.target.closest?.('button,input,[role=button],a,.a-button,[data-hook*="submit" i]');
      if(!b||b.closest('header,#navbar,form[role=search]'))return;
      const txt=[b.innerText,b.value,b.getAttribute('aria-label'),b.id,b.getAttribute('data-hook'),b.name].join(' ');
      if(!b.matches('input[type=submit],button[type=submit],form button:not([type])')&&!/envoyer|publier|soumettre|submit|post review|valider|send review/i.test(txt))return;
    }
    e.preventDefault();e.stopImmediatePropagation();
    if(e.type==='click'||e.type==='submit')alert('Envoi bloqué. Clique sur Vérifier dans OrderHistory pour confirmer la livraison.');
  }
  if(!onVine)for(const name of ['keydown','click','submit','pointerdown','mousedown','touchstart'])window.addEventListener(name,intercept,{capture:true,passive:false});
  window.addEventListener('pagehide',()=>{checked=attempted=proof='';serial++;if(task){task.stop=true;task.controller?.abort();}});
  setInterval(paint,15000);
  GM_registerMenuCommand('OrderHistory V5.8.5 • Afficher le bandeau',()=>{collapsed=false;expanded=true;showVersion();});

  function esc(s) { return String(s ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }
  function norm(s) { return String(s ?? '').replace(/\r\n/g,'\n').trim(); }

  function isTrustedReviewPage() {
    return location.protocol === 'https:' && ['amazon.fr','www.amazon.fr'].includes(location.hostname) && /\/review\/create-review/i.test(location.pathname);
  }

  function hasExplicitUserGesture() {
    try {
      return !navigator.userActivation || navigator.userActivation.isActive === true;
    } catch (_) { return true; }
  }

  function getAsin() {
    try {
      const u = new URL(location.href);
      const candidates=[...u.searchParams.getAll('asin'),...u.searchParams.getAll('ASIN'),...Array.from(document.querySelectorAll?.('input[name="asin"],input[name="ASIN"],[data-review-asin]')||[],e=>e.getAttribute('data-review-asin')||e.value)].filter(Boolean).map(x=>String(x).trim().toUpperCase());
      if(new Set(candidates).size>1)return '';
      if(candidates.length)return /^[A-Z0-9]{10}$/.test(candidates[0])?candidates[0]:'';
      for (const key of ['asin','ASIN']) {
        const q = String(u.searchParams.get(key)||'').trim().toUpperCase();
        if (/^[A-Z0-9]{10}$/.test(q)) return q;
      }
    } catch (_) {}
    for (const sel of ['form [data-asin]','input[name="asin"]','input[name="ASIN"]','[data-review-asin]']) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const raw = String(el.getAttribute('data-asin') || el.getAttribute('data-review-asin') || el.value || '').trim().toUpperCase();
      if (/^[A-Z0-9]{10}$/.test(raw)) return raw;
    }
    const canonical = document.querySelector('link[rel="canonical"]')?.href || '';
    const m = canonical.match(/\bB0[A-Z0-9]{8}\b/i);
    return m ? m[0].toUpperCase() : '';
  }

  function apiGet(params) {
    if(!validConfig(API_URL,API_TOKEN))return Promise.reject(Error('Importe les réglages privés depuis le bandeau OrderHistory.'));
    return new Promise((resolve,reject) => {
      if (!/^https:\/\//i.test(API_URL) || API_URL.includes('COLLER_ICI')) return reject(new Error('API_URL non configurée'));
      const u = new URL(API_URL);
      Object.entries({token:API_TOKEN,...params}).forEach(([k,v]) => u.searchParams.set(k,String(v??'')));
      GM_xmlhttpRequest({method:'GET',url:u.toString(),timeout:20000,
        onload:r=>{try{const o=JSON.parse(r.responseText);if(!o.ok)return reject(new Error(o.error||'API error'));resolve(o);}catch(e){reject(e);}},
        onerror:()=>reject(new Error('Erreur réseau')),ontimeout:()=>reject(new Error('Délai dépassé'))});
    });
  }

  function apiPost(payload) {
    if(!validConfig(API_URL,API_TOKEN))return Promise.reject(Error('Importe les réglages privés depuis le bandeau OrderHistory.'));
    return new Promise((resolve,reject) => {
      GM_xmlhttpRequest({method:'POST',url:API_URL,timeout:20000,headers:{'Content-Type':'application/json'},
        data:JSON.stringify({token:API_TOKEN,...payload}),
        onload:r=>{try{const o=JSON.parse(r.responseText);if(!o.ok)return reject(new Error(o.error||'API error'));resolve(o);}catch(e){reject(e);}},
        onerror:()=>reject(new Error('Erreur réseau')),ontimeout:()=>reject(new Error('Délai dépassé'))});
    });
  }

  async function copyText(text) {
    const s=String(text||''); if(!s) throw new Error('Champ vide');
    if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(s);return;}
    const ta=document.createElement('textarea');ta.value=s;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove();
  }

  function savedAccount(){const id=GM_getValue(K_ACCOUNT_ID,'');return id?{id,name:GM_getValue(K_ACCOUNT_NAME,''),phoneLabel:GM_getValue(K_PHONE_LABEL,'')}:null;}
  function saveAccount(a){notice='';clearWaitTimer();currentItem=null;checked=attempted=proof=manual='';state='Livraison à vérifier';serial++;GM_setValue(K_ACCOUNT_ID,a.id||'');GM_setValue(K_ACCOUNT_NAME,a.name||'');GM_setValue(K_PHONE_LABEL,a.phoneLabel||'');}
  function clearAccount(){notice='';clearWaitTimer();currentItem=null;checked=attempted=proof=manual='';serial++;GM_setValue(K_ACCOUNT_ID,'');GM_setValue(K_ACCOUNT_NAME,'');GM_setValue(K_PHONE_LABEL,'');}
  function cacheKey(acc){return K_CACHE_PREFIX+String(acc||'');}
  function cacheVersionKey(acc){return K_CACHE_VERSION_PREFIX+String(acc||'');}
  function loadAccountCache(acc){try{const o=GM_getValue(cacheKey(acc),{});return o&&typeof o==='object'?o:{};}catch(_){return {};}}
  function saveAccountCache(acc,map,version){try{GM_setValue(cacheKey(acc),map||{});if(version)GM_setValue(cacheVersionKey(acc),String(version));}catch(_){}}
  function cacheItem(acc,item){if(!item?.asin)return;const m=loadAccountCache(acc);m[String(item.asin).toUpperCase()]=item;GM_setValue(cacheKey(acc),m);}

  async function syncAccountCache(acc, force=false) {
    const meta=await apiGet({action:'version'});
    const serverV=String(meta.dataVersion||'');
    const localV=String(GM_getValue(cacheVersionKey(acc.id),'')||'');
    if(!force && serverV && serverV===localV) return {changed:false,version:serverV};
    const res=await apiGet({action:'accountCache',account:acc.id});
    const map={}; (res.items||[]).forEach(it=>{if(it?.asin)map[String(it.asin).toUpperCase()]=it;});
    saveAccountCache(acc.id,map,String(res.dataVersion||serverV||''));
    return {changed:true,version:String(res.dataVersion||serverV||''),map};
  }

  function ensurePanel(){let box=$('#oh-sync-panel-v53');if(box)return box;box=document.createElement('div');box.id='oh-sync-panel-v53';box.style.cssText='position:fixed;right:8px;bottom:8px;z-index:2147483646;background:#111;color:#fff;border:1px solid #555;border-radius:11px;font:13px/1.35 Arial,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.35)';document.body.appendChild(box);return box;}
  function button(label,fn,disabled=false){const b=document.createElement('button');b.textContent=label;b.disabled=!!disabled;b.style.cssText='margin:5px 5px 0 0;padding:7px 9px;border:0;border-radius:7px;background:'+(disabled?'#777':'#eee')+';color:#111;font-weight:600;opacity:'+(disabled?'.55':'1')+';';if(!disabled)b.onclick=fn;return b;}
  function accountLabel(acc){return acc.phoneLabel?`${acc.phoneLabel} — ${acc.name}`:acc.name;}
  function clearWaitTimer(){if(waitGptTimer)clearTimeout(waitGptTimer);waitGptTimer=null;}

  function renderCompact(acc,asin,item,message='') {
    panelExpanded=false; const box=ensurePanel(); box.innerHTML=''; box.style.cssText+=';width:auto;max-width:calc(100vw - 16px);max-height:none;overflow:visible;padding:7px 8px;';
    const status=String(item?.status||'').toUpperCase();
    const line=document.createElement('span');
    line.innerHTML=`🛡️ <b>${esc(acc.phoneLabel||acc.name||'Compte')}</b> · <b>${esc(asin||item?.asin||'')}</b> ${status?`· ${esc(status)}`:''}${message?` · ${esc(message)}`:''}`;
    box.appendChild(line);addGuard(box);
    if(item && status==='READY') box.appendChild(button('⚡ Fill',()=>fillAmazonReview(acc,item)));
    if(item && status==='WAIT_NOTES') box.appendChild(button('✏️ Notes',()=>editExperience(acc,item)));
    if(item && status==='DONE') { const done=document.createElement('span');done.textContent=' ✅ déjà terminé';done.style.cssText='margin-left:6px;color:#9be49b;font-weight:700';box.appendChild(done); }
    box.appendChild(button('Ouvrir',()=>{panelExpanded=true;renderFull(acc,asin,item);}));
  }

  function renderFull(acc,asin,item) {
    panelExpanded=true; currentItem=item||null; const box=ensurePanel(); box.innerHTML='';
    box.style.cssText+=';width:min(410px,calc(100vw - 16px));max-height:56vh;overflow:auto;padding:11px;';
    if(!item){box.innerHTML=`<b>OrderHistory Sync V5.8.5 🛡️ SAFE CONSERVATIVE</b><br>📱 ${esc(accountLabel(acc))}<br>🔎 ${esc(asin)}<br><span style="color:#ff9f9f">Fiche introuvable.</span><br>`;box.appendChild(button('🔄 Actualiser',()=>refresh({forceServer:true})));box.appendChild(button('➖ Réduire',()=>renderCompact(acc,asin,null)));addGuard(box);return;}
    const status=String(item.status||'WAIT_NOTES').toUpperCase();
    const title=item.title?esc(item.title):'<i>vide</i>', body=item.body?esc(item.body).slice(0,900):'<i>pas encore généré</i>';
    const notes=item.experienceNotes?esc(item.experienceNotes).slice(0,450):'<i>à renseigner</i>';
    box.innerHTML=`<b>OrderHistory Sync V5.8.5 🛡️ SAFE CONSERVATIVE</b><br>📱 ${esc(accountLabel(acc))}<br>🔎 <b>${esc(item.asin||asin)}</b> · ${esc(status)}<br>`+
      `<div style="margin-top:6px;color:#ccc">${esc(item.productName||'')}</div>`+
      `<div style="margin-top:8px"><b>Expérience :</b> ${item.experienceStars?esc(item.experienceStars)+' ⭐':'—'}<br><span style="color:#ccc">${notes}</span></div>`+
      (status==='WAIT_GPT'?'<div style="margin-top:8px;color:#ffdb7d"><b>⏳ GPT-4o-mini…</b> Mise à jour automatique.</div>':'')+
      (status==='DONE'?'<div style="margin-top:8px;color:#9be49b"><b>✅ Déjà terminé : Fill désactivé.</b></div>':'')+
      `<div style="margin-top:8px"><b>Titre :</b> ${title}</div><div style="margin-top:6px"><b>Brouillon :</b><br><span style="color:#ddd">${body}</span></div>`;
    addGuard(box);box.appendChild(button('✏️ Saisir / modifier expérience',()=>editExperience(acc,item)));
    const canFill=status==='READY' && !!norm(item.title) && !!norm(item.body);
    box.appendChild(button('⚡ Fill',()=>fillAmazonReview(acc,item),!canFill));
    box.appendChild(button('Copier titre',async()=>{if(!permit(acc,item))return;try{await copyText(item.title);}catch(e){alert(e.message);}}));
    box.appendChild(button('Copier commentaire',async()=>{if(!permit(acc,item))return;try{await copyText(item.body);}catch(e){alert(e.message);}}));
    if(status!=='DONE') box.appendChild(button('✅ DONE',async()=>{if(!permit(acc,item)||!confirm('Avis envoyé ? Marquer DONE et compter cette fiche ?'))return;const entry=order()+'|'+asin;try{const r=await apiPost({action:'setStatus',account:acc.id,asin:item.asin||asin,status:'DONE'});if(r.ok===false||r.error||(r.item&&r.item.status!=='DONE'))throw Error('DONE non confirmé');record(acc,entry);if(r.item)cacheItem(acc.id,r.item);await refresh({forceServer:true});}catch(e){alert('Erreur : '+e.message);}}));
    box.appendChild(button('🔄 Actualiser',()=>refresh({forceServer:true})));
    box.appendChild(button('➖ Réduire',()=>renderCompact(acc,asin,item)));
    box.appendChild(button('Changer compte',chooseAccount));
  }

  function removeChooser(){const old=$('#oh-sync-chooser-v53');if(old)old.remove();}
  async function chooseAccount(){removeChooser();const overlay=document.createElement('div');overlay.id='oh-sync-chooser-v53';overlay.style.cssText='position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;padding:14px;font-family:Arial,sans-serif;';overlay.innerHTML='<div style="width:min(520px,96vw);max-height:86vh;overflow:auto;background:#fff;border-radius:14px;padding:16px;color:#111"><div style="font-size:18px;font-weight:700;margin-bottom:6px">Choisir le compte de ce téléphone</div><div id="oh-sync-accounts">Chargement…</div><button id="oh-sync-cancel" style="margin-top:12px;padding:10px 14px">Fermer</button></div>';document.body.appendChild(overlay);$('#oh-sync-cancel',overlay).onclick=removeChooser;try{const res=await apiGet({action:'accounts'});const host=$('#oh-sync-accounts',overlay);host.innerHTML='';(res.accounts||[]).forEach(a=>{const b=document.createElement('button');b.innerHTML=`<b>${esc(a.phoneLabel?`${a.phoneLabel} — ${a.name}`:a.name)}</b><br><span style="font-size:12px">${Number(a.todo||0)} à faire / ${Number(a.total||0)} total</span>`;b.style.cssText='display:block;width:100%;text-align:left;margin:7px 0;padding:12px;border:1px solid #bbb;border-radius:10px;background:#fafafa;color:#111;';b.onclick=()=>{saveAccount(a);removeChooser();panelExpanded=false;refresh({forceServer:true});};host.appendChild(b);});}catch(e){$('#oh-sync-accounts',overlay).textContent='Erreur : '+e.message;}}

  async function editExperience(acc,item){if(!await beforeNotes(acc,item))return;if(String(item.status||'').toUpperCase()==='DONE' && !confirm('Cette fiche est DONE. Modifier quand même les notes ?'))return;const s=prompt('Note réelle pour ce compte (1 à 5) :',String(item.experienceStars||''));if(s===null)return;const stars=Number(String(s).trim());if(!(Number.isInteger(stars)&&stars>=1&&stars<=5)){alert('La note doit être entre 1 et 5.');return;}const notes=prompt('Notes spécifiques à CE compte/commande, séparées par ;',String(item.experienceNotes||''));if(notes===null)return;if(String(notes).trim().length<5){alert('Ajoute au moins quelques mots.');return;}if(!permit(acc,item))return;try{const r=await apiPost({action:'setExperience',account:acc.id,asin:item.asin,stars,notes:String(notes).trim()});if(r.item)cacheItem(acc.id,r.item);panelExpanded=false;renderCompact(acc,item.asin,r.item||item);scheduleWaitGptPoll(acc,item.asin);}catch(e){alert('Erreur : '+e.message);}}

  function setAmazonFieldValue(el,value){if(!el)return false;const v=String(value??'');try{const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;const setter=Object.getOwnPropertyDescriptor(proto,'value')?.set;if(setter)setter.call(el,v);else el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return true;}catch(_){return false;}}
  function findReviewTitleField(){return document.querySelector('#reviewHeadline')||document.querySelector('input[name="reviewTitle"]')||document.querySelector('input[data-hook="review-title"]')||document.querySelector('input[placeholder*="important" i]');}
  function findReviewBodyField(){return document.querySelector('#reviewText')||document.querySelector('textarea[name="reviewText"]')||document.querySelector('textarea[data-hook="review-body"]')||document.querySelector('textarea[placeholder*="clients" i]');}
  function parseStarLabel(s){const m=String(s||'').match(/(?:^|\D)([1-5])\s*(?:étoile|etoile|star)/i);return m?Number(m[1]):null;}
  function getSelectedStars(){const checked=document.querySelector('input[type="radio"]:checked');if(checked){const n=Number(checked.value);if(n>=1&&n<=5)return n;const x=parseStarLabel(checked.getAttribute('aria-label'));if(x)return x;}for(const sel of ['[aria-checked="true"][aria-label]','[aria-pressed="true"][aria-label]']){const el=document.querySelector(sel);if(el){const x=parseStarLabel(el.getAttribute('aria-label'));if(x)return x;}}return null;}
  function clickReviewStars(stars){const n=Number(stars);if(!(n>=1&&n<=5))return false;const radios=Array.from(document.querySelectorAll('input[type="radio"]'));const radio=radios.find(r=>Number(r.value)===n||parseStarLabel(r.getAttribute('aria-label'))===n);if(radio){radio.click();return true;}const spans=Array.from(document.querySelectorAll('span.in-context-ryp__form-field--starRating-single'));if(spans.length>=5){spans[n-1].click();return true;}const clickable=Array.from(document.querySelectorAll('button[aria-label],span[aria-label],label[aria-label],a[aria-label]'));const target=clickable.find(el=>parseStarLabel(el.getAttribute('aria-label'))===n);if(target){target.click();return true;}return false;}

  async function fillAmazonReview(acc,item){
    // SAFE MAX : cette fonction ne peut être appelée utilement que par le clic explicite sur le bouton Fill.
    if(!permit(acc,item))return;
    if(fillInProgress){alert('Fill déjà en cours.');return;}
    if(!isTrustedReviewPage()){alert('Fill bloqué : page Amazon Avis non reconnue.');return;}
    if(document.visibilityState !== 'visible'){alert('Fill bloqué : la page doit être visible.');return;}
    if(!hasExplicitUserGesture()){alert('Fill bloqué : clique directement sur le bouton Fill.');return;}
    fillInProgress=true;
    try {
      const pageAsin=getAsin(), itemAsin=String(item?.asin||'').toUpperCase(), status=String(item?.status||'').toUpperCase();
      const title=norm(item?.title), body=norm(item?.body), stars=Number(item?.experienceStars||0);
      if(status==='DONE'){alert('Fill bloqué : cette fiche est déjà DONE.');return;}
      if(status!=='READY'){alert(`Fill bloqué : statut ${status||'?'} au lieu de READY.`);return;}
      if(!pageAsin||pageAsin!==itemAsin){alert(`Fill bloqué : ASIN page ${pageAsin||'?'} ≠ fiche ${itemAsin||'?'}.`);return;}
      if(String(item?.accountId||'') && String(item.accountId)!==String(acc.id)){alert('Fill bloqué : le compte de la fiche ne correspond pas au compte actif.');return;}
      if(!title||!body||!(stars>=1&&stars<=5)){alert('Fill bloqué : titre, commentaire ou note invalide.');return;}

      // Aucune écriture DOM n'a lieu avant d'avoir validé tous les contrôles ci-dessus.
      let titleEl=null,bodyEl=null;
      for(let i=0;i<10;i++){titleEl=findReviewTitleField();bodyEl=findReviewBodyField();if(titleEl&&bodyEl)break;await sleep(100);}
      if(!titleEl||!bodyEl){alert('Fill bloqué : champs Amazon introuvables.');return;}

      // Un seul passage déterministe : pas de frappe simulée, pas de temporisation aléatoire, pas de retry automatique de clic.
      if(!permit(acc,item))return;
      const okT=setAmazonFieldValue(titleEl,title);
      const okB=setAmazonFieldValue(bodyEl,body);
      await sleep(80);
      if(!permit(acc,item))return;
      const clicked=clickReviewStars(stars);
      await sleep(120);

      const verifyT=norm(titleEl.value)===title, verifyB=norm(bodyEl.value)===body, selected=getSelectedStars();
      const starsKnown=selected!==null, verifyS=starsKnown?selected===stars:clicked;
      if(!okT||!okB||!verifyT||!verifyB||!verifyS){
        panelExpanded=true;renderFull(acc,pageAsin,item);
        alert(`Fill incomplet : titre ${verifyT?'OK':'ERREUR'}, commentaire ${verifyB?'OK':'ERREUR'}, étoiles ${starsKnown?(verifyS?'OK':'ERREUR'):'à contrôler'}. Aucun nouvel essai automatique.`);
        return;
      }
      const msg=starsKnown?'🛡️ Fill vérifié':'🛡️ Texte OK · étoiles à contrôler';
      renderCompact(acc,pageAsin,item,msg);
      // Important : aucun clic sur Envoyer, aucune navigation, aucun passage automatique à DONE.
    } finally {
      fillInProgress=false;
    }
  }

  async function lookupCurrent(acc,asin){const res=await apiGet({action:'lookup',account:acc.id,asin});if(res.item)cacheItem(acc.id,res.item);return res.item||null;}
  function scheduleWaitGptPoll(acc,asin){clearWaitTimer();waitGptPollCount++;const delay=waitGptPollCount<=20?1200:(waitGptPollCount<=45?2200:5000);waitGptTimer=setTimeout(async()=>{if(document.visibilityState!=='visible'){scheduleWaitGptPoll(acc,asin);return;}try{const it=await lookupCurrent(acc,asin);if(it){currentItem=it;if(panelExpanded)renderFull(acc,asin,it);else renderCompact(acc,asin,it);if(String(it.status||'').toUpperCase()==='WAIT_GPT')scheduleWaitGptPoll(acc,asin);else{clearWaitTimer();waitGptPollCount=0;}}else scheduleWaitGptPoll(acc,asin);}catch(_){scheduleWaitGptPoll(acc,asin);}},delay);}

  async function refresh(opts={}){
    showVersion();if(onVine)return;
    const acc=savedAccount(), asin=getAsin();
    if(!acc){clearWaitTimer();const box=ensurePanel();box.innerHTML='';box.style.cssText+=';padding:8px;';box.appendChild(document.createTextNode('Aucun compte choisi. '));box.appendChild(button('Choisir le compte',chooseAccount));return;}
    if(!asin){renderCompact(acc,'',null,'ASIN non détecté');return;}
    const cache=loadAccountCache(acc.id), cached=cache[asin]||null; currentItem=cached;
    if(cached){if(panelExpanded)renderFull(acc,asin,cached);else renderCompact(acc,asin,cached,'⚡ cache');if(String(cached.status||'').toUpperCase()==='WAIT_GPT')scheduleWaitGptPoll(acc,asin);}else renderCompact(acc,asin,null,'chargement…');
    if(document.visibilityState!=='visible' && !opts.forceServer) return;
    try{
      const sync=await syncAccountCache(acc,!!opts.forceServer);
      const fresh=(sync.map||loadAccountCache(acc.id))[asin]||null;
      if(fresh){currentItem=fresh;if(panelExpanded)renderFull(acc,asin,fresh);else renderCompact(acc,asin,fresh);if(String(fresh.status||'').toUpperCase()==='WAIT_GPT')scheduleWaitGptPoll(acc,asin);else{clearWaitTimer();waitGptPollCount=0;}}
      else if(!cached){const one=await lookupCurrent(acc,asin);if(one){currentItem=one;if(panelExpanded)renderFull(acc,asin,one);else renderCompact(acc,asin,one);}else renderCompact(acc,asin,null,'aucune fiche');}
    }catch(e){if(!cached)renderCompact(acc,asin,null,'réseau indisponible');}
  }

  GM_registerMenuCommand('OrderHistory : changer de compte',()=>{clearAccount();chooseAccount();});
  GM_registerMenuCommand('OrderHistory : actualiser',()=>refresh({forceServer:true}));
  GM_registerMenuCommand('OrderHistory : vider cache du compte',()=>{const a=savedAccount();if(a){GM_setValue(cacheKey(a.id),{});GM_setValue(cacheVersionKey(a.id),'');refresh({forceServer:true});}});

  // SAFE MAX : aucune écriture dans le formulaire lors du chargement. Le cache/réseau ne fait que lire nos propres données Apps Script.
  function start(){
    if(onVine&&accountPage()&&savedAccount()){
      const id=savedAccount().id;
      function preview(retries){
        if(task||notice||savedAccount()?.id!==id)return;
        const r=parseRate(document);
        if(r!=null){notice='Ratio détecté · '+pct(r)+' · appuie sur Lire le taux pour enregistrer.';showVersion();}
        else if(retries)setTimeout(()=>preview(retries-1),1000);
      }
      preview(5);
    }
  showVersion();if(onVine){window.addEventListener('focus',showVersion);return;}
  setTimeout(checkOnOpen,350);
  setTimeout(()=>refresh({forceServer:false}),80);
  setTimeout(()=>{if(!getAsin())refresh({forceServer:false});},700);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')refresh({forceServer:false});}); 
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start();
})();
