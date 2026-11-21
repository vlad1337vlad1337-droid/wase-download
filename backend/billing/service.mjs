// SPDX-License-Identifier: AGPL-3.0-only
// Free-conversion limit and the «Безлимит» subscription paid through ЮKassa.
//
// State machine of a subscription:
//   pending  -> active      first payment succeeded (webhook or return-page sync)
//   pending  -> failed      first payment canceled
//   active   -> canceled    user canceled: no renewals, access until paidUntil
//   canceled -> active      user resumed before paidUntil
//   active   -> past_due    renewal charge failed; retried once a day
//   past_due -> active      a retry succeeded
//   past_due -> lapsed      retryDays failed retries (or the card permission was revoked)
//   active|canceled -> expired  paid period ended without renewal
// Every payment is verified by reading it back from the ЮKassa API; a payment
// is applied at most once (payments[id].applied).
import {createHmac,randomUUID,randomInt} from 'node:crypto';
import {plan as defaultPlan,priceValue,addMonths} from './plan.mjs';
import {YooKassaError} from './yookassa.mjs';

const day=24*3600*1000;
const keyAlphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const accessKeyPattern=/^WD-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
export class BillingError extends Error{constructor(code,status=400,message=code){super(message);this.code=code;this.status=status;}}

export function newAccessKey(){
 const part=()=>Array.from({length:4},()=>keyAlphabet[randomInt(keyAlphabet.length)]).join('');
 return `WD-${part()}-${part()}-${part()}`;
}
export function normalizeAccessKey(value){
 let raw=String(value||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
 if(raw.length===14&&raw.startsWith('WD'))raw=raw.slice(2);
 if(raw.length!==12)return null;
 const key=`WD-${raw.slice(0,4)}-${raw.slice(4,8)}-${raw.slice(8)}`;
 return accessKeyPattern.test(key)?key:null;
}

export function ipBucket(ip){
 let value=String(ip||'unknown').toLowerCase().replace(/^::ffff:(?=\d+\.)/,'');
 if(!value.includes(':'))return value;
 value=value.split('%')[0];
 const [head,tail]=value.split('::'),left=head?head.split(':'):[],right=tail!==undefined&&tail?tail.split(':'):[];
 const groups=tail===undefined?left:[...left,...Array(Math.max(0,8-left.length-right.length)).fill('0'),...right];
 return groups.slice(0,4).map(group=>group.replace(/^0+(?=.)/,'')).join(':')+'::/64';
}

export function createBilling({store,secret,yookassa=null,configured=false,test=false,siteUrl='https://wase.download',plan=defaultPlan,ipDailyFree=30,now=()=>Date.now(),log=console}){
 const data=store.data,pending=new Map(),lastSync=new Map();
 const ready=()=>configured&&!!yookassa;
 // IPv6 users get a whole /64 from their provider: count the prefix, not the address.
 const hashIP=ip=>createHmac('sha256',secret).update('ip:'+ipBucket(ip)).digest('base64url').slice(0,16);
 const dayKey=time=>new Date(time).toISOString().slice(0,10);
 // Serialize everything that touches money so a webhook, the return page and
 // the renewal timer never apply the same payment concurrently.
 let queue=Promise.resolve();
 const exclusive=fn=>{const run=queue.then(fn,fn);queue=run.catch(()=>{});return run;};

 function visitor(id,create=true){
  let entry=data.visitors[id];
  if(!entry&&create)entry=data.visitors[id]={u:0,s:null,f:now(),l:now()};
  if(entry&&now()-entry.l>3600*1000){entry.l=now();store.touch();}
  return entry;
 }
 const subscriptionOf=id=>{const sub=data.visitors[id]?.s;return sub?data.subscriptions[sub]||null:null;};
 function hasAccess(sub,time=now()){
  // A subscription bought in a test shop never unlocks the live site.
  if(!sub||(sub.test&&!test))return false;
  if(sub.status==='past_due')return true;
  if(sub.status==='active')return sub.paidUntil>time||(sub.autoRenew&&!!sub.paymentMethodId&&time-sub.paidUntil<2*day);
  if(sub.status==='canceled')return sub.paidUntil>time;
  return false;
 }

 // ---- free usage -------------------------------------------------------
 function usage(id){
  const used=data.visitors[id]?.u||0;
  return {used:Math.min(used,plan.freeConversions),limit:plan.freeConversions,remaining:Math.max(0,plan.freeConversions-used-(pending.get(id)||0))};
 }
 // Reserve one free conversion before the upload starts. commit() after a
 // successful result, release() when the conversion fails or is cancelled.
 function reserve(id,ip){
  const entry=visitor(id);
  if(hasAccess(subscriptionOf(id)))return {ok:true,unlimited:true,commit(){},release(){}};
  const held=pending.get(id)||0,ipKey=dayKey(now())+':'+hashIP(ip||'unknown');
  if(entry.u+held>=plan.freeConversions)return {ok:false,code:'limit_reached'};
  // Soft backstop against clearing cookies: a daily free budget per address.
  // Generous on purpose: many people can share one mobile/office address.
  if((data.ipDaily[ipKey]||0)+held>=ipDailyFree)return {ok:false,code:'limit_reached'};
  pending.set(id,held+1);
  let done=false;
  const finish=()=>{if(done)return false;done=true;const left=(pending.get(id)||1)-1;if(left)pending.set(id,left);else pending.delete(id);return true;};
  return {ok:true,unlimited:false,
   commit(){if(!finish())return;entry.u++;entry.l=now();data.ipDaily[ipKey]=(data.ipDaily[ipKey]||0)+1;store.touch();},
   release(){finish();}};
 }
 function consume(id,ip){const ticket=reserve(id,ip);if(!ticket.ok)return {ok:false,code:ticket.code,usage:usage(id)};ticket.commit();return {ok:true,unlimited:ticket.unlimited,usage:usage(id)};}

 // ---- status -----------------------------------------------------------
 function describe(sub){
  if(!sub)return null;
  const active=hasAccess(sub),showKey=['active','canceled','past_due','expired','lapsed'].includes(sub.status);
  return {status:sub.status,active,paidUntil:sub.paidUntil||null,autoRenew:!!sub.autoRenew&&!!sub.paymentMethodId,
   nextChargeAt:sub.autoRenew&&sub.paymentMethodId&&['active','past_due'].includes(sub.status)?sub.renewal?.nextChargeAt||sub.paidUntil:null,
   priceRub:sub.priceRub,card:sub.card||null,accessKey:showKey?sub.accessKey:null,test:!!sub.test};
 }
 async function status(id,{sync=false}={}){
  // Reading the status does not create a record: only use, payment or a key do.
  visitor(id,false);
  let sub=subscriptionOf(id);
  // Right after the redirect back from ЮKassa the webhook may still be on its
  // way: read the payment directly (throttled) so the page updates quickly.
  if(sync&&sub?.status==='pending'&&sub.initialPaymentId&&ready()&&now()-sub.createdAt<6*3600*1000&&now()-(lastSync.get(sub.id)||0)>2500){
   lastSync.set(sub.id,now());
   try{await verifyPayment(sub.initialPaymentId);}catch(error){log.error?.('Billing sync failed',error.message);}
   sub=subscriptionOf(id);
  }
  return {configured:ready(),test:ready()&&test,plan:{priceRub:plan.priceRub,periodMonths:plan.periodMonths,currency:plan.currency,freeConversions:plan.freeConversions},usage:usage(id),subscription:describe(sub)};
 }

 // ---- checkout ---------------------------------------------------------
 const returnLang=lang=>/^[a-z]{2}$/.test(lang||'')?lang:'ru';
 function checkout(id,{consent,lang}={}){return exclusive(async()=>{
  if(!ready())throw new BillingError('billing_unavailable',503,'Оплата подключается, попробуйте позже');
  if(consent!==true)throw new BillingError('consent_required',400);
  const entry=visitor(id),current=subscriptionOf(id);
  if(hasAccess(current))throw new BillingError('already_active',409);
  // A double click or a second tab reuses the payment that is already open.
  if(current?.status==='pending'&&current.confirmationUrl&&now()-current.createdAt<30*60*1000)return {confirmationUrl:current.confirmationUrl};
  const subId=randomUUID(),accessKey=newAccessKey(),time=now();
  const sub={id:subId,owner:id,status:'pending',createdAt:time,priceRub:plan.priceRub,periodMonths:plan.periodMonths,accessKey,paidUntil:0,autoRenew:false,paymentMethodId:null,card:null,test,
   initialPaymentId:null,confirmationUrl:null,renewal:{attempts:0,nextChargeAt:0,paymentId:null},history:[]};
  let payment;
  try{
   payment=await yookassa.createPayment({
    amount:{value:priceValue(sub.priceRub),currency:plan.currency},capture:true,save_payment_method:true,
    confirmation:{type:'redirect',return_url:`${siteUrl}/${returnLang(lang)}/subscription/?paid=1`},
    description:`Подписка «Безлимит» wase.download на ${sub.periodMonths} мес. Ключ доступа ${accessKey}`,
    metadata:{subscription_id:subId,access_key:accessKey,kind:'initial'}
   },'init-'+subId);
  }catch(error){
   log.error?.('Billing checkout failed',error.message);
   // A rejected configuration (wrong keys, autopayments not enabled yet) shows
   // the same calm message as missing keys; a network hiccup asks to retry.
   if(error instanceof YooKassaError&&!error.retryable)throw new BillingError('billing_unavailable',503,'Оплата подключается, попробуйте позже');
   throw new BillingError('payment_error',502);
  }
  const url=payment?.confirmation?.confirmation_url;
  if(!payment?.id||typeof url!=='string'||!url.startsWith('https://'))throw new BillingError('payment_error',502);
  sub.initialPaymentId=payment.id;sub.confirmationUrl=url;
  data.subscriptions[subId]=sub;data.payments[payment.id]={sub:subId,kind:'initial',status:'created',at:time};
  entry.s=subId;
  await store.save();
  return {confirmationUrl:url};
 });}

 // ---- applying verified payments --------------------------------------
 function remember(sub,payment,kind){sub.history.push({payment:payment.id,kind,value:payment.amount?.value,at:now()});if(sub.history.length>36)sub.history.splice(0,sub.history.length-36);}
 function renewalFailed(sub,reason){
  sub.renewal.paymentId=null;sub.renewal.attempts++;
  // Without permission to charge the card there is nothing left to retry.
  if(reason==='permission_revoked'||sub.renewal.attempts>plan.retryDays){sub.status='lapsed';sub.autoRenew=false;sub.endedAt=now();return;}
  sub.status='past_due';sub.renewal.nextChargeAt=now()+day;
 }
 // Applies a payment object that was read from the ЮKassa API (never from a
 // webhook body). Returns what happened, for logs and tests.
 function applyVerified(payment){
  const record=data.payments[payment.id],subId=record?.sub||payment.metadata?.subscription_id,sub=subId&&data.subscriptions[subId];
  if(!sub)return 'unknown';
  if(record&&payment.metadata?.subscription_id&&payment.metadata.subscription_id!==record.sub)return 'mismatch';
  const kind=record?.kind||(payment.metadata?.kind==='renewal'?'renewal':'initial');
  const entry=record||(data.payments[payment.id]={sub:subId,kind,status:payment.status,at:now()});
  if(entry.applied)return 'duplicate';
  if(payment.status==='succeeded'&&payment.paid===true){
   if(payment.amount?.value!==priceValue(sub.priceRub)||payment.amount?.currency!==plan.currency){entry.status='amount_mismatch';log.error?.('Billing amount mismatch',payment.id);return 'mismatch';}
   const time=now();
   // Renewals keep the billing date, including a retry that succeeded a day
   // or two late (access continued during those days).
   const start=kind==='renewal'&&sub.paidUntil?sub.paidUntil:Math.max(time,sub.paidUntil||0);
   sub.paidUntil=addMonths(start,sub.periodMonths);
   // A renewal that was already processing when the user canceled still pays
   // for its month, without turning renewals back on.
   sub.status=kind==='renewal'&&!sub.autoRenew?'canceled':'active';sub.lastPaymentAt=time;
   const method=payment.payment_method;
   if(method?.saved&&method.id){sub.paymentMethodId=method.id;if(kind==='initial')sub.autoRenew=true;}
   else if(kind==='initial'){sub.autoRenew=false;sub.paymentMethodId=null;}
   if(method?.card?.last4)sub.card=`${method.card.card_type||'Карта'} •• ${method.card.last4}`;
   else if(method?.title)sub.card=String(method.title).slice(0,40);
   sub.renewal={attempts:0,nextChargeAt:sub.paidUntil,paymentId:null};
   delete sub.confirmationUrl;
   data.keys[sub.accessKey]=sub.id;
   // An older payment link paid after a newer checkout: point the buyer's
   // device at the subscription that was actually paid.
   const owner=sub.owner&&data.visitors[sub.owner];
   if(owner&&owner.s!==sub.id&&!hasAccess(owner.s&&data.subscriptions[owner.s]))owner.s=sub.id;
   entry.status='succeeded';entry.applied=true;remember(sub,payment,kind);
   return 'activated';
  }
  if(payment.status==='canceled'){
   if(entry.status==='canceled')return 'duplicate';
   entry.status='canceled';
   if(kind==='initial'&&sub.status==='pending'){sub.status='failed';delete sub.confirmationUrl;return 'failed';}
   if(kind==='renewal'&&sub.renewal?.paymentId===payment.id){renewalFailed(sub,payment.cancellation_details?.reason);return 'renewal_failed';}
   return 'ignored';
  }
  entry.status=payment.status;
  return 'pending';
 }
 function verifyPayment(paymentId){return exclusive(async()=>{
  if(!ready())return 'unconfigured';
  // Only payments this server created are read back, and only until they are
  // final: forged or repeated notifications cost no ЮKassa request.
  const record=data.payments[paymentId];
  if(!record)return 'unknown';
  if(record.applied||record.status==='canceled')return 'duplicate';
  const payment=await yookassa.getPayment(paymentId);
  const result=applyVerified(payment);
  if(result!=='unknown')await store.save();
  return result;
 });}
 // A full refund made in the ЮKassa dashboard ends access for that payment.
 function verifyRefund(refundId){return exclusive(async()=>{
  if(!ready())return 'unconfigured';
  const refund=await yookassa.getRefund(refundId);
  if(refund?.status!=='succeeded')return 'pending';
  const record=data.payments[refund.payment_id],sub=record&&data.subscriptions[record.sub];
  if(!sub)return 'unknown';
  if(record.refunded)return 'duplicate';
  record.refunded=true;
  if(refund.amount?.value===priceValue(sub.priceRub)){sub.status='expired';sub.autoRenew=false;sub.paidUntil=Math.min(sub.paidUntil,now());sub.endedAt=now();}
  await store.save();
  return 'refunded';
 });}
 // Webhook body -> verified action. The body itself is only a hint.
 async function notification(body){
  const event=body?.event,id=body?.object?.id;
  if(body?.type!=='notification'||typeof event!=='string'||typeof id!=='string')throw new BillingError('bad_notification',400);
  if(event.startsWith('payment.'))return verifyPayment(id);
  if(event==='refund.succeeded')return verifyRefund(id);
  return 'ignored';
 }

 // ---- subscriber actions ----------------------------------------------
 function cancel(id){return exclusive(async()=>{
  const sub=subscriptionOf(id);
  if(!sub||!['active','past_due'].includes(sub.status))throw new BillingError('no_subscription',404);
  sub.autoRenew=false;sub.canceledAt=now();
  // An unpaid (past due) period ends now; a paid one stays until paidUntil.
  if(sub.status==='past_due'){sub.status='expired';sub.endedAt=now();}else sub.status='canceled';
  await store.save();
  return describe(sub);
 });}
 function resume(id){return exclusive(async()=>{
  const sub=subscriptionOf(id);
  if(!sub||sub.status!=='canceled'||sub.paidUntil<=now()||!sub.paymentMethodId)throw new BillingError('cannot_resume',409);
  sub.status='active';sub.autoRenew=true;sub.renewal={attempts:0,nextChargeAt:sub.paidUntil,paymentId:null};delete sub.canceledAt;
  await store.save();
  return describe(sub);
 });}
 async function redeem(id,key){
  const normalized=normalizeAccessKey(key),subId=normalized&&data.keys[normalized],sub=subId&&data.subscriptions[subId];
  if(!sub||!hasAccess(sub))throw new BillingError('invalid_key',404);
  visitor(id).s=sub.id;
  await store.save();
  return describe(sub);
 }
 // Detach this device (for shared computers).
 async function forget(id){const entry=data.visitors[id];if(entry?.s){entry.s=null;await store.save();}return true;}

 // ---- renewals ---------------------------------------------------------
 async function chargeRenewal(sub){
  const attempt=sub.renewal.attempts;
  // Same key for the same period and attempt: a crash or a restart can never
  // charge the card twice for one renewal.
  const key=`renew-${sub.id}-${sub.paidUntil}-${attempt}`.slice(0,64);
  let payment;
  try{
   payment=await yookassa.createPayment({
    amount:{value:priceValue(sub.priceRub),currency:plan.currency},capture:true,payment_method_id:sub.paymentMethodId,
    description:`Продление подписки «Безлимит» wase.download на ${sub.periodMonths} мес. Ключ доступа ${sub.accessKey}`,
    metadata:{subscription_id:sub.id,access_key:sub.accessKey,kind:'renewal'}
   },key);
  }catch(error){
   log.error?.('Billing renewal request failed',sub.id,error.message);
   // A temporary API problem retries within the hour; a refusal counts as a failed attempt.
   if(error instanceof YooKassaError&&error.retryable){sub.renewal.nextChargeAt=now()+3600*1000;return 'retry_later';}
   renewalFailed(sub,'request_rejected');return 'renewal_failed';
  }
  data.payments[payment.id]??={sub:sub.id,kind:'renewal',status:'created',at:now()};
  sub.renewal.paymentId=payment.id;
  return applyVerified(payment);
 }
 function tick(){return exclusive(async()=>{
  const time=now(),results=[];
  for(const sub of Object.values(data.subscriptions)){
   const renewing=sub.autoRenew&&sub.paymentMethodId&&['active','past_due'].includes(sub.status);
   if(!renewing){
    if(['active','canceled'].includes(sub.status)&&sub.paidUntil<=time){sub.status='expired';sub.autoRenew=false;sub.endedAt=time;results.push([sub.id,'expired']);}
    continue;
   }
   if(!ready())continue;
   try{
    if(sub.renewal.paymentId){
     // A renewal is still processing at ЮKassa: read it back.
     results.push([sub.id,applyVerified(await yookassa.getPayment(sub.renewal.paymentId))]);
    }else if(time>=sub.renewal.nextChargeAt)results.push([sub.id,await chargeRenewal(sub)]);
   }catch(error){log.error?.('Billing renewal check failed',sub.id,error.message);}
  }
  prune(time);
  await store.save();
  return results;
 });}
 // Retention promised in the privacy policy.
 function prune(time){
  const today=dayKey(time),yesterday=dayKey(time-day);
  for(const key of Object.keys(data.ipDaily))if(!key.startsWith(today)&&!key.startsWith(yesterday))delete data.ipDaily[key];
  for(const [id,entry]of Object.entries(data.visitors)){
   const keep=entry.s&&hasAccess(data.subscriptions[entry.s]);
   // Unused records (opened the site, never converted or paid) go after 2 days.
   if(!keep&&(time-entry.l>395*day||(!entry.u&&!entry.s&&time-entry.l>2*day)))delete data.visitors[id];
   else if(entry.s&&!data.subscriptions[entry.s])entry.s=null;
  }
  for(const [id,sub]of Object.entries(data.subscriptions)){
   const unpaid=['pending','failed'].includes(sub.status)&&!sub.history.length&&time-sub.createdAt>30*day;
   const old=['expired','lapsed','failed'].includes(sub.status)&&time-Math.max(sub.endedAt||0,sub.paidUntil||0,sub.createdAt)>3*365*day;
   if(unpaid||old){delete data.subscriptions[id];if(data.keys[sub.accessKey]===id)delete data.keys[sub.accessKey];for(const [payment,record]of Object.entries(data.payments))if(record.sub===id)delete data.payments[payment];}
  }
 }
 let timer=null;
 return {
  hashIP,usage,reserve,consume,status,checkout,notification,verifyPayment,verifyRefund,applyVerified,cancel,resume,redeem,forget,tick,hasAccess,
  get configured(){return ready();},
  start(intervalMs=15*60*1000){if(timer)return;const run=()=>tick().catch(error=>log.error?.('Billing tick failed',error.message));timer=setInterval(run,intervalMs);timer.unref?.();setTimeout(run,5000).unref?.();},
  async stop(){clearInterval(timer);timer=null;await queue;await store.close();}
 };
}
