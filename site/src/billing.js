// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Wase Download contributors
// Free-conversion counter, the «Безлимит» header button, the paywall dialog and
// the subscription management page. The server is the source of truth; when
// the API cannot be reached (browser-only mode) a local counter keeps the same
// limit so the paywall still appears.
import {languageTag} from './locales.js';
import './billing.css';

const store={get(key){try{return JSON.parse(localStorage.getItem(key)||'null');}catch{return null;}},set(key,value){try{localStorage.setItem(key,JSON.stringify(value));}catch{}}};
const fill=(text,values={})=>String(text).replace(/\{(\w+)\}/g,(match,key)=>values[key]??match);
const cacheKey='wase-billing';

export function initBilling(){
 const node=document.getElementById('billing-data');
 if(!node)return null;
 let config;try{config=JSON.parse(node.textContent);}catch{return null;}
 const {lang,plan,copy:b,email}=config,$=id=>document.getElementById(id);
 const date=time=>new Intl.DateTimeFormat(languageTag(lang),{day:'numeric',month:'long',year:'numeric'}).format(new Date(time));
 const cached=store.get(cacheKey)||{};
 let state={online:false,configured:false,test:false,usage:{used:cached.used||0,limit:plan.freeConversions,remaining:Math.max(0,plan.freeConversions-(cached.used||0))},subscription:cached.until>Date.now()?{active:true,status:'active',paidUntil:cached.until}:null};
 const listeners=new Set();
 const unlimited=()=>!!state.subscription?.active;
 function remember(){store.set(cacheKey,{used:state.usage.used,until:unlimited()?state.subscription.paidUntil||Date.now()+86400000:0});}
 function apply(next){state={...state,...next,online:true};remember();paint();listeners.forEach(fn=>fn(state));}

 async function request(path,{method='GET',body}={}){
  const response=await fetch(path,{method,credentials:'same-origin',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout?.(15000)});
  let data=null;try{data=await response.json();}catch{}
  return {ok:response.ok,status:response.status,data:data||{}};
 }
 async function refresh({sync=false}={}){
  try{const {ok,data}=await request('/api/billing/status'+(sync?'?sync=1':''));if(ok&&data.usage){apply(data);return state;}}catch{}
  paint();return state;
 }

 // ---- header and usage line -------------------------------------------
 const planButton=$('plan-button'),usageLine=$('free-usage');
 const checkIcon='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
 function paint(){
  if(planButton){
   if(unlimited()){
    planButton.href=`/${lang}/subscription/`;planButton.classList.add('is-active');planButton.removeAttribute('data-billing-open');
    planButton.innerHTML=`<span class="plan-name">${checkIcon}<span></span></span><span class="plan-price"></span>`;
    planButton.querySelector('.plan-name span').textContent=b.active;planButton.querySelector('.plan-price').textContent=b.manage;
   }else if(planButton.classList.contains('is-active')){
    const [name,price]=b.button.split(' · ');planButton.href=`/${lang}/pricing/`;planButton.classList.remove('is-active');planButton.setAttribute('data-billing-open','');
    planButton.innerHTML='<span class="plan-name"></span><span class="plan-price"></span>';planButton.querySelector('.plan-name').textContent=name;planButton.querySelector('.plan-price').textContent=price;
   }
  }
  if(usageLine){
   usageLine.hidden=false;
   usageLine.classList.toggle('is-empty',!unlimited()&&state.usage.remaining<=0);
   usageLine.classList.toggle('is-unlimited',unlimited());
   usageLine.href=unlimited()?`/${lang}/subscription/`:`/${lang}/pricing/`;
   usageLine.textContent=unlimited()?b.unlimited:state.usage.remaining>0?fill(b.remaining,{n:state.usage.remaining,limit:state.usage.limit}):b.remainingNone;
  }
 }

 // ---- paywall ----------------------------------------------------------
 const dialog=$('paywall'),consent=$('paywall-consent'),pay=$('paywall-pay'),payStatus=$('paywall-status');
 let opener=null;
 function say(node,text,error=false){if(!node)return;node.textContent=text||'';node.classList.toggle('is-error',!!error);}
 function openPaywall(reason='open'){
  if(!dialog)return;
  if(unlimited()&&reason==='open'){location.href=`/${lang}/subscription/`;return;}
  opener=document.activeElement;
  const limit=reason==='limit';
  $('paywall-title').textContent=limit?b.paywallTitle:b.openTitle;
  $('paywall-lead').textContent=limit?b.paywallLead:b.openLead;
  say(payStatus,state.test?b.testMode:'');
  pay.disabled=false;
  if(!dialog.open)dialog.showModal();
  (limit?pay:dialog.querySelector('[data-close]'))?.focus({preventScroll:true});
 }
 if(dialog){
  dialog.querySelector('[data-close]').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
  dialog.addEventListener('close',()=>{if(opener?.isConnected)opener.focus({preventScroll:true});});
  consent.addEventListener('change',()=>{if(consent.checked&&payStatus.classList.contains('is-error'))say(payStatus,'');});
  pay.addEventListener('click',async()=>{
   if(!consent.checked){say(payStatus,b.consentRequired,true);consent.focus();return;}
   pay.disabled=true;say(payStatus,b.redirecting);
   try{
    const {ok,status,data}=await request('/api/billing/checkout',{method:'POST',body:{consent:true,lang}});
    if(ok&&typeof data.confirmationUrl==='string'&&data.confirmationUrl.startsWith('https://')){location.assign(data.confirmationUrl);return;}
    if(data.code==='already_active'){await refresh();location.href=`/${lang}/subscription/`;return;}
    say(payStatus,data.code==='billing_unavailable'?b.unavailable:status===429?b.tooMany:data.code==='payment_error'?b.payError:b.serverDown,true);
   }catch{say(payStatus,b.serverDown,true);}
   pay.disabled=false;
  });
 }
 document.addEventListener('click',event=>{
  const trigger=event.target.closest?.('[data-billing-open]');
  if(!trigger||!dialog)return;
  if(event.metaKey||event.ctrlKey||event.shiftKey||event.button===1)return;
  event.preventDefault();openPaywall('open');
 });

 // ---- subscription page -------------------------------------------------
 const panel=$('subscription-panel');
 function button(text,className,onClick){const node=document.createElement('button');node.type='button';node.className=className;node.textContent=text;node.addEventListener('click',onClick);return node;}
 function line(text,className=''){const node=document.createElement('p');if(className)node.className=className;node.textContent=text;return node;}
 let polls=0,pollTimer=null;
 function renderPanel(message=''){
  if(!panel)return;
  panel.setAttribute('aria-busy','false');
  const sub=state.subscription,price=sub?.priceRub||plan.priceRub,nodes=[];
  const returned=new URLSearchParams(location.search).has('paid');
  if(message)nodes.push(line(message,'subscription-message'));
  if(!state.online){nodes.push(line(b.serverDown,'is-error'));panel.replaceChildren(...nodes);return;}
  if(!sub||sub.status==='failed'&&!returned){
   nodes.push(line(b.noSubscription),line(fill(b.remaining,{n:state.usage.remaining,limit:state.usage.limit}),'muted'));
   const cta=button(b.subscribeCta,'primary',()=>openPaywall('open'));nodes.push(cta);
   panel.replaceChildren(...nodes);return;
  }
  if(sub.status==='pending'){nodes.push(line(returned?b.checking:b.pendingText));panel.replaceChildren(...nodes);return;}
  if(sub.status==='failed'){nodes.push(line(b.failedText,'is-error'),button(b.subscribeCta,'primary',()=>openPaywall('open')));panel.replaceChildren(...nodes);return;}
  const card=document.createElement('div');card.className='subscription-card'+(sub.active?' is-active':'');
  const title=document.createElement('h2');title.textContent=b.planName;const badge=document.createElement('span');badge.className='subscription-badge';badge.textContent=sub.active?b.active:b.expiredText;title.append(badge);card.append(title);
  if(returned&&sub.active&&sub.status==='active')card.append(line(b.paidWelcome,'subscription-message'));
  if(sub.status==='active'&&sub.active){card.append(line(fill(b.statusActive,{date:date(sub.paidUntil)})));card.append(line(sub.autoRenew?fill(b.nextCharge,{price,date:date(sub.nextChargeAt||sub.paidUntil)}):fill(b.noRenewText,{date:date(sub.paidUntil)}),'muted'));}
  else if(sub.status==='canceled'&&sub.active)card.append(line(fill(b.canceledText,{date:date(sub.paidUntil)})));
  else if(sub.status==='past_due')card.append(line(fill(b.pastDueText,{date:date(sub.nextChargeAt||Date.now()+86400000)}),'is-error'));
  else card.append(line(b.expiredText));
  if(sub.card)card.append(line(`${b.cardLabel}: ${sub.card}`,'muted'));
  if(sub.test)card.append(line(b.testMode,'muted'));
  if(sub.accessKey){
   const key=document.createElement('div');key.className='access-key';
   const label=document.createElement('span');label.textContent=b.keyTitle;const code=document.createElement('code');code.dir='ltr';code.textContent=sub.accessKey;
   const copyButton=button(b.copy,'secondary',async()=>{try{await navigator.clipboard.writeText(sub.accessKey);copyButton.textContent=b.copied;setTimeout(()=>{copyButton.textContent=b.copy;},1600);}catch{const range=document.createRange();range.selectNodeContents(code);getSelection().removeAllRanges();getSelection().addRange(range);}});
   key.append(label,code,copyButton);card.append(key,line(b.keyHint,'muted'));
  }
  const actions=document.createElement('div');actions.className='subscription-actions';
  if(['active','past_due'].includes(sub.status)&&(sub.autoRenew||sub.status==='past_due')){
   actions.append(button(b.cancel,'danger-button',()=>{
    const confirmBox=document.createElement('div');confirmBox.className='confirm-box';confirmBox.setAttribute('role','group');
    const keep=button(b.keep,'secondary',()=>renderPanel());
    const yes=button(b.cancelYes,'danger-button',async()=>{yes.disabled=true;const {ok,data}=await request('/api/billing/cancel',{method:'POST',body:{}}).catch(()=>({ok:false,data:{}}));if(ok){state.subscription=data.subscription;apply({subscription:data.subscription});renderPanel(b.canceledDone);}else{yes.disabled=false;renderPanel(b.serverDown);}});
    confirmBox.append(line(fill(b.cancelConfirm,{date:date(sub.paidUntil)})),yes,keep);actions.replaceChildren(confirmBox);yes.focus();
   }));
  }
  if(sub.status==='canceled'&&sub.active&&sub.card)actions.append(button(b.resume,'secondary',async()=>{const {ok,data}=await request('/api/billing/resume',{method:'POST',body:{}}).catch(()=>({ok:false,data:{}}));if(ok){apply({subscription:data.subscription});renderPanel(b.resumedDone);}else renderPanel(b.serverDown);}));
  if(!sub.active)actions.append(button(b.subscribeCta,'primary',()=>openPaywall('open')));
  actions.append(button(b.forget,'text-button',async()=>{const {ok}=await request('/api/billing/forget',{method:'POST',body:{}}).catch(()=>({ok:false}));if(ok){await refresh();renderPanel(b.forgetDone);}}));
  card.append(actions);nodes.push(card);
  panel.replaceChildren(...nodes);
 }
 async function pollReturn(){
  await refresh({sync:true});renderPanel();
  if(state.subscription?.status==='pending'&&polls++<40){pollTimer=setTimeout(pollReturn,3000);}
  else if(state.subscription?.status==='pending')renderPanel(b.pendingText);
 }
 if(panel){
  if(new URLSearchParams(location.search).has('paid'))pollReturn();
  else refresh().then(()=>renderPanel());
  const form=$('redeem-form'),input=$('redeem-key'),redeemStatus=$('redeem-status');
  form?.addEventListener('submit',async event=>{
   event.preventDefault();const key=input.value.trim();if(!key){input.focus();return;}
   say(redeemStatus,'');const submit=form.querySelector('button');submit.disabled=true;
   try{
    const {ok,status,data}=await request('/api/billing/redeem',{method:'POST',body:{key}});
    if(ok){apply({subscription:data.subscription});await refresh();renderPanel();say(redeemStatus,b.redeemOk);input.value='';}
    else say(redeemStatus,status===429?b.tooMany:data.code==='invalid_key'?b.invalidKey:b.serverDown,true);
   }catch{say(redeemStatus,b.serverDown,true);}
   submit.disabled=false;
  });
  if(location.hash==='#redeem')setTimeout(()=>input?.focus({preventScroll:false}),50);
  window.addEventListener('pagehide',()=>clearTimeout(pollTimer));
 }else refresh();
 paint();

 // ---- converter hooks ---------------------------------------------------
 return {
  get state(){return state;},
  get unlimited(){return unlimited();},
  // Whether another conversion may start now.
  canConvert(){return unlimited()||state.usage.remaining>0;},
  openPaywall,
  onChange(fn){listeners.add(fn);},
  // The server counted a successful conversion (X-Free-Remaining header).
  serverCounted(remaining){
   if(remaining===null||remaining===undefined||remaining==='')return;
   const left=Math.max(0,Number(remaining));if(!Number.isFinite(left))return;
   state.usage={...state.usage,remaining:left,used:state.usage.limit-left};remember();paint();
  },
  // Browser-only conversions: count on the server, or locally without it.
  async localCounted(){
   if(unlimited())return;
   try{const {status,data}=await request('/api/billing/usage',{method:'POST',body:{}});if(data.usage){state.usage=data.usage;state.online=true;remember();paint();return;}if(status<500&&status!==404)return;}catch{}
   const used=Math.min(state.usage.limit,state.usage.used+1);state.usage={...state.usage,used,remaining:Math.max(0,state.usage.limit-used)};remember();paint();
  },
  limitReached(){state.usage={...state.usage,used:state.usage.limit,remaining:0};remember();paint();openPaywall('limit');},
  refresh
 };
}
