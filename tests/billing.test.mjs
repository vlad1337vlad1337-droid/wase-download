import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {signVisitor,verifyVisitor,readCookie,visitorCookie,newVisitorId,cookieName} from '../backend/billing/cookie.mjs';
import {openStore,loadSecret} from '../backend/billing/store.mjs';
import {createBilling,normalizeAccessKey,newAccessKey,accessKeyPattern,ipBucket} from '../backend/billing/service.mjs';
import {yookassaClient,yookassaConfig} from '../backend/billing/yookassa.mjs';
import {billingHttp} from '../backend/billing/http.mjs';
import {plan,addMonths,priceValue} from '../backend/billing/plan.mjs';

const secret='test-secret-0123456789-abcdefghijklmnop';
const DAY=24*3600*1000;

// An in-memory imitation of the ЮKassa v3 HTTP API (only what we use).
function fakeYooKassa({renewal='succeeded'}={}){
 const payments=new Map(),byKey=new Map(),refunds=new Map(),calls=[];let n=0;
 const reply=(status,body)=>({ok:status<300,status,json:async()=>body});
 const api={payments,refunds,calls,renewal,
  succeed(id,{saved=true}={}){const p=payments.get(id);Object.assign(p,{status:'succeeded',paid:true,payment_method:{type:'bank_card',id:'pm-'+id,saved,card:{last4:'4477',card_type:'MasterCard'}}});return p;},
  cancel(id,reason='insufficient_funds'){const p=payments.get(id);Object.assign(p,{status:'canceled',paid:false,cancellation_details:{party:'payment_network',reason}});return p;},
  async fetch(url,{method,headers,body}){
   const path=new URL(url).pathname;calls.push({method,path,headers,body:body?JSON.parse(body):null});
   assert.equal(headers.Authorization,'Basic '+Buffer.from('123456:test_secretkey_abcdef').toString('base64'));
   if(method==='POST'&&path==='/v3/payments'){
    const key=headers['Idempotence-Key'];assert.ok(key,'Idempotence-Key');
    if(byKey.has(key))return reply(200,byKey.get(key));
    const request=JSON.parse(body),id='pay'+String(++n).padStart(6,'0');
    const payment={id,status:'pending',paid:false,amount:request.amount,description:request.description,metadata:request.metadata,test:true,created_at:new Date().toISOString()};
    if(request.payment_method_id){
     if(api.renewal==='succeeded')Object.assign(payment,{status:'succeeded',paid:true,payment_method:{type:'bank_card',id:request.payment_method_id,saved:true}});
     else if(api.renewal==='pending')payment.status='pending';
     else Object.assign(payment,{status:'canceled',cancellation_details:{party:'payment_network',reason:api.renewal}});
    }else payment.confirmation={type:'redirect',confirmation_url:'https://yoomoney.ru/checkout/payments/v2/contract?orderId='+id};
    payments.set(id,payment);byKey.set(key,payment);return reply(200,payment);
   }
   const m=path.match(/^\/v3\/(payments|refunds)\/([\w-]+)$/);
   if(method==='GET'&&m){const item=(m[1]==='payments'?payments:refunds).get(m[2]);return item?reply(200,structuredClone(item)):reply(404,{type:'error',code:'not_found'});}
   return reply(404,{type:'error',code:'not_found'});
  }};
 return api;
}

async function setup({configured=true,renewal,ipDailyFree=30}={}){
 const dir=await mkdtemp(join(tmpdir(),'wase-billing-')),clock={t:Date.UTC(2026,0,31,10)},api=fakeYooKassa({renewal});
 const store=await openStore(dir,{debounceMs:5});
 const client=yookassaClient({shopId:'123456',secretKey:'test_secretkey_abcdef'},{fetch:api.fetch});
 const billing=createBilling({store,secret,yookassa:configured?client:null,configured,test:true,ipDailyFree,now:()=>clock.t,log:{error(){},log(){}}});
 return {dir,clock,api,store,billing,async done(){await billing.stop();await rm(dir,{recursive:true,force:true});}};
}
async function subscribe(ctx,visitor='visitor-a'){
 const {confirmationUrl}=await ctx.billing.checkout(visitor,{consent:true,lang:'ru'});
 const id=new URL(confirmationUrl).searchParams.get('orderId');
 ctx.api.succeed(id);
 assert.equal(await ctx.billing.notification({type:'notification',event:'payment.succeeded',object:{id}}),'activated');
 return id;
}

test('visitor cookie is signed, httpOnly and rejects tampering',()=>{
 const id=newVisitorId(),value=signVisitor(secret,id);
 assert.equal(verifyVisitor(secret,value),id);
 assert.equal(verifyVisitor('another-secret-0123456789-abcdefghij',value),null);
 assert.equal(verifyVisitor(secret,value.slice(0,-1)+(value.endsWith('A')?'B':'A')),null);
 assert.equal(verifyVisitor(secret,'x'+value.slice(1)),null);
 assert.equal(verifyVisitor(secret,id),null);
 assert.equal(verifyVisitor(secret,value+'.extra'),null);
 assert.equal(verifyVisitor(secret,null),null);
 assert.equal(readCookie(`a=1; ${cookieName}=${value}; b=2`),value);
 const header=visitorCookie(secret,id);
 assert.match(header,/HttpOnly/);assert.match(header,/SameSite=Lax/);assert.match(header,/Secure/);assert.match(header,/Path=\//);
 assert.doesNotMatch(visitorCookie(secret,id,{secure:false}),/Secure/);
 assert.throws(()=>signVisitor(secret,'bad id'));
});

test('free limit: five conversions per visitor, held while running, released on failure',async()=>{
 const ctx=await setup();
 try{
  const {billing}=ctx;
  assert.deepEqual(billing.usage('v1'),{used:0,limit:plan.freeConversions,remaining:5});
  const a=billing.reserve('v1','198.51.100.1');assert.ok(a.ok);
  assert.equal(billing.usage('v1').remaining,4,'a running conversion holds one');
  a.release();assert.equal(billing.usage('v1').remaining,5,'failure gives it back');
  a.commit();assert.equal(billing.usage('v1').remaining,5,'released ticket cannot be committed');
  const held=[];for(let i=0;i<5;i++){const t=billing.reserve('v1','198.51.100.1');assert.ok(t.ok,'reserve '+i);held.push(t);}
  assert.deepEqual(billing.reserve('v1','198.51.100.1'),{ok:false,code:'limit_reached'},'parallel requests cannot exceed the limit');
  for(const t of held){t.commit();t.commit();}
  assert.deepEqual(billing.usage('v1'),{used:5,limit:5,remaining:0});
  assert.equal(billing.consume('v1','198.51.100.1').code,'limit_reached');
  // Another visitor starts fresh.
  assert.ok(billing.consume('v2','198.51.100.2').ok);
 }finally{await ctx.done();}
});

test('per-address soft backstop stops cookie clearing but not one honest visitor',async()=>{
 const ctx=await setup({ipDailyFree:7});
 try{
  const {billing}=ctx;
  for(let i=0;i<7;i++)assert.ok(billing.consume('fresh-'+i,'203.0.113.9').ok);
  assert.equal(billing.consume('fresh-new','203.0.113.9').code,'limit_reached');
  assert.ok(billing.consume('fresh-new','203.0.113.10').ok,'other addresses are unaffected');
  ctx.clock.t+=DAY;
  assert.ok(billing.consume('fresh-new','203.0.113.9').ok,'the budget is daily');
 }finally{await ctx.done();}
});

test('checkout without ЮKassa keys answers with the calm waiting message',async()=>{
 const ctx=await setup({configured:false});
 try{
  const status=await ctx.billing.status('v');assert.equal(status.configured,false);assert.equal(status.plan.priceRub,plan.priceRub);
  await assert.rejects(ctx.billing.checkout('v',{consent:true}),error=>error.code==='billing_unavailable'&&error.status===503&&error.message==='Оплата подключается, попробуйте позже');
 }finally{await ctx.done();}
});

test('checkout creates a saved-method redirect payment and requires consent',async()=>{
 const ctx=await setup();
 try{
  await assert.rejects(ctx.billing.checkout('v',{consent:false}),{code:'consent_required'});
  const first=await ctx.billing.checkout('v',{consent:true,lang:'en'});
  const again=await ctx.billing.checkout('v',{consent:true,lang:'en'});
  assert.equal(again.confirmationUrl,first.confirmationUrl,'double click reuses the open payment');
  const create=ctx.api.calls.filter(c=>c.method==='POST');assert.equal(create.length,1);
  const body=create[0].body;
  assert.deepEqual(body.amount,{value:priceValue(),currency:'RUB'});
  assert.equal(body.capture,true);assert.equal(body.save_payment_method,true);
  assert.equal(body.confirmation.type,'redirect');assert.equal(body.confirmation.return_url,'https://wase.download/en/subscription/?paid=1');
  assert.match(body.metadata.access_key,accessKeyPattern);assert.ok(body.description.includes(body.metadata.access_key));assert.ok(body.description.length<=128);
  const status=await ctx.billing.status('v');assert.equal(status.subscription.status,'pending');assert.equal(status.subscription.accessKey,null,'key is shown only after payment');
 }finally{await ctx.done();}
});

test('webhook is verified against the API and applied exactly once',async()=>{
 const ctx=await setup();
 try{
  const {billing,api}=ctx;
  const {confirmationUrl}=await billing.checkout('v',{consent:true});const id=new URL(confirmationUrl).searchParams.get('orderId');
  // A forged "succeeded" body is ignored while ЮKassa still says pending.
  assert.equal(await billing.notification({type:'notification',event:'payment.succeeded',object:{id,status:'succeeded',paid:true}}),'pending');
  assert.equal((await billing.status('v')).subscription.active,false);
  api.succeed(id);
  const event={type:'notification',event:'payment.succeeded',object:{id}};
  assert.equal(await billing.notification(event),'activated');
  const paidUntil=(await billing.status('v')).subscription.paidUntil;
  assert.equal(paidUntil,addMonths(ctx.clock.t,1));
  ctx.clock.t+=60000;
  assert.equal(await billing.notification(event),'duplicate');
  assert.deepEqual(await Promise.all([billing.notification(event),billing.notification(event)]),['duplicate','duplicate']);
  const status=await billing.status('v');
  assert.equal(status.subscription.paidUntil,paidUntil,'a repeated webhook does not extend access');
  assert.equal(status.subscription.status,'active');assert.equal(status.subscription.autoRenew,true);
  assert.match(status.subscription.accessKey,accessKeyPattern);assert.equal(status.subscription.card,'MasterCard •• 4477');
  // Subscribers are unlimited and do not spend free conversions.
  for(let i=0;i<10;i++){const t=billing.reserve('v','198.51.100.1');assert.ok(t.ok&&t.unlimited);t.commit();}
  assert.equal(billing.usage('v').used,0);
  await assert.rejects(billing.checkout('v',{consent:true}),{code:'already_active'});
  // Unknown payments and bad bodies are rejected.
  await assert.rejects(billing.notification({event:'payment.succeeded'}),{code:'bad_notification'});
  assert.equal(await billing.notification({type:'notification',event:'payment.succeeded',object:{id:'missing0001'}}),'unknown');
  // A payment this server knows but ЮKassa does not: the error reaches the caller.
  ctx.store.data.payments.ghost0001={sub:Object.keys(ctx.store.data.subscriptions)[0],kind:'initial',status:'created',at:0};
  await assert.rejects(billing.notification({type:'notification',event:'payment.succeeded',object:{id:'ghost0001'}}),{status:404});
  delete ctx.store.data.payments.ghost0001;
  // State survives a restart.
  await ctx.store.save();const saved=JSON.parse(await readFile(ctx.store.file,'utf8'));
  assert.equal(Object.values(saved.subscriptions)[0].paidUntil,paidUntil);
  assert.equal((await stat(ctx.store.file)).mode&0o777,0o600);
 }finally{await ctx.done();}
});

test('a canceled first payment fails the checkout; a wrong amount never activates',async()=>{
 const ctx=await setup();
 try{
  const {billing,api}=ctx;
  let {confirmationUrl}=await billing.checkout('v',{consent:true});let id=new URL(confirmationUrl).searchParams.get('orderId');
  api.cancel(id);assert.equal(await billing.notification({type:'notification',event:'payment.canceled',object:{id}}),'failed');
  assert.equal((await billing.status('v')).subscription.status,'failed');
  ({confirmationUrl}=await billing.checkout('v',{consent:true}));id=new URL(confirmationUrl).searchParams.get('orderId');
  api.succeed(id);api.payments.get(id).amount={value:'1.00',currency:'RUB'};
  assert.equal(await billing.notification({type:'notification',event:'payment.succeeded',object:{id}}),'mismatch');
  assert.equal((await billing.status('v')).subscription.active,false);
 }finally{await ctx.done();}
});

test('return page sync activates without waiting for the webhook',async()=>{
 const ctx=await setup();
 try{
  const {confirmationUrl}=await ctx.billing.checkout('v',{consent:true});ctx.api.succeed(new URL(confirmationUrl).searchParams.get('orderId'));
  ctx.clock.t+=5000;
  const status=await ctx.billing.status('v',{sync:true});
  assert.equal(status.subscription.status,'active');assert.match(status.subscription.accessKey,accessKeyPattern);
 }finally{await ctx.done();}
});

test('renewal charges the saved card at the end of the period and extends by one month',async()=>{
 const ctx=await setup();
 try{
  const {billing,api,clock}=ctx;await subscribe(ctx);
  const paidUntil=(await billing.status('visitor-a')).subscription.paidUntil;
  assert.equal(paidUntil,Date.UTC(2026,1,28,10),'31 Jan + 1 month = 28 Feb');
  clock.t=paidUntil-60000;assert.deepEqual(await billing.tick(),[]);
  assert.equal(api.calls.filter(c=>c.body?.payment_method_id).length,0,'no charge before the period ends');
  clock.t=paidUntil+60000;
  const [[,result]]=await billing.tick();assert.equal(result,'activated');
  const charge=api.calls.find(c=>c.body?.payment_method_id);
  assert.equal(charge.body.payment_method_id,'pm-'+[...api.payments.keys()][0]);assert.equal(charge.body.capture,true);assert.equal(charge.body.amount.value,priceValue());
  assert.equal(charge.body.metadata.kind,'renewal');assert.match(charge.headers['Idempotence-Key'],/^renew-/);
  const status=await billing.status('visitor-a');
  assert.equal(status.subscription.paidUntil,Date.UTC(2026,2,28,10),'on-time renewal keeps the billing date');
  assert.equal(status.subscription.status,'active');
  assert.deepEqual(await billing.tick(),[],'nothing more to charge this month');
  assert.equal(api.calls.filter(c=>c.body?.payment_method_id).length,1);
 }finally{await ctx.done();}
});

test('failed renewal retries once a day for three days, then lapses',async()=>{
 const ctx=await setup({renewal:'insufficient_funds'});
 try{
  const {billing,api,clock}=ctx;await subscribe(ctx);
  const paidUntil=(await billing.status('visitor-a')).subscription.paidUntil,charges=()=>api.calls.filter(c=>c.body?.payment_method_id);
  clock.t=paidUntil+1000;assert.equal((await billing.tick())[0][1],'renewal_failed');
  let status=await billing.status('visitor-a');assert.equal(status.subscription.status,'past_due');assert.equal(status.subscription.active,true,'access continues during retries');
  // Ticks within the same day do not charge again.
  clock.t+=6*3600*1000;await billing.tick();assert.equal(charges().length,1);
  for(let day=1;day<=3;day++){
   clock.t=paidUntil+1000+day*DAY;await billing.tick();
   assert.equal(charges().length,day+1,'retry on day '+day);
  }
  status=await billing.status('visitor-a');assert.equal(status.subscription.status,'lapsed');assert.equal(status.subscription.active,false);
  clock.t+=10*DAY;await billing.tick();assert.equal(charges().length,4,'no charges after lapse');
  assert.equal(new Set(charges().map(c=>c.headers['Idempotence-Key'])).size,4,'each attempt has its own key');
  assert.equal(billing.reserve('visitor-a','198.51.100.1').unlimited,false);
 }finally{await ctx.done();}
});

test('a retry that succeeds restores the subscription; revoked permission lapses at once',async()=>{
 const ctx=await setup({renewal:'insufficient_funds'});
 try{
  const {billing,api,clock}=ctx;await subscribe(ctx);
  const paidUntil=(await billing.status('visitor-a')).subscription.paidUntil;
  clock.t=paidUntil+1000;await billing.tick();
  api.renewal='succeeded';clock.t+=DAY;assert.equal((await billing.tick())[0][1],'activated');
  const status=await billing.status('visitor-a');assert.equal(status.subscription.status,'active');assert.equal(status.subscription.paidUntil,addMonths(paidUntil,1),'a retried renewal keeps the billing date');
 }finally{await ctx.done();}
 const other=await setup({renewal:'permission_revoked'});
 try{
  await subscribe(other);const paidUntil=(await other.billing.status('visitor-a')).subscription.paidUntil;
  other.clock.t=paidUntil+1000;await other.billing.tick();
  assert.equal((await other.billing.status('visitor-a')).subscription.status,'lapsed');
 }finally{await other.done();}
});

test('pending renewal is read back instead of charged twice',async()=>{
 const ctx=await setup({renewal:'pending'});
 try{
  const {billing,api,clock}=ctx;await subscribe(ctx);
  const paidUntil=(await billing.status('visitor-a')).subscription.paidUntil;
  clock.t=paidUntil+1000;assert.equal((await billing.tick())[0][1],'pending');
  clock.t+=3600*1000;assert.equal((await billing.tick())[0][1],'pending');
  assert.equal(api.calls.filter(c=>c.body?.payment_method_id).length,1);
  const renewalId=[...api.payments.values()].find(p=>p.metadata.kind==='renewal').id;
  api.payments.get(renewalId).status='succeeded';api.payments.get(renewalId).paid=true;
  assert.equal(await billing.notification({type:'notification',event:'payment.succeeded',object:{id:renewalId}}),'activated');
  assert.equal((await billing.tick()).length,0);
  assert.equal((await billing.status('visitor-a')).subscription.paidUntil,addMonths(paidUntil,1));
 }finally{await ctx.done();}
});

test('cancel stops renewals but keeps access until the paid period ends; resume and redeem',async()=>{
 const ctx=await setup();
 try{
  const {billing,api,clock}=ctx;await subscribe(ctx);
  const sub=(await billing.status('visitor-a')).subscription;
  const canceled=await billing.cancel('visitor-a');assert.equal(canceled.status,'canceled');assert.equal(canceled.autoRenew,false);assert.equal(canceled.active,true);
  assert.equal((await billing.resume('visitor-a')).status,'active');await billing.cancel('visitor-a');
  // Another device enters the access key.
  await assert.rejects(billing.redeem('phone','WD-AAAA-AAAA-AAAA'),{code:'invalid_key'});
  const linked=await billing.redeem('phone',sub.accessKey.toLowerCase().replaceAll('-',' '));
  assert.equal(linked.status,'canceled');assert.ok(billing.reserve('phone','198.51.100.7').unlimited);
  clock.t=sub.paidUntil+1000;await billing.tick();
  assert.equal(api.calls.filter(c=>c.body?.payment_method_id).length,0,'no renewal after cancel');
  const status=await billing.status('visitor-a');assert.equal(status.subscription.status,'expired');assert.equal(status.subscription.active,false);
  await assert.rejects(billing.resume('visitor-a'),{code:'cannot_resume'});
  await assert.rejects(billing.redeem('laptop',sub.accessKey),{code:'invalid_key'},'expired keys do not unlock');
 }finally{await ctx.done();}
});

test('a full refund ends access',async()=>{
 const ctx=await setup();
 try{
  const id=await subscribe(ctx);
  ctx.api.refunds.set('refund-0001',{id:'refund-0001',status:'succeeded',payment_id:id,amount:{value:priceValue(),currency:'RUB'}});
  const event={type:'notification',event:'refund.succeeded',object:{id:'refund-0001'}};
  assert.equal(await ctx.billing.notification(event),'refunded');assert.equal(await ctx.billing.notification(event),'duplicate');
  assert.equal((await ctx.billing.status('visitor-a')).subscription.active,false);
 }finally{await ctx.done();}
});

test('access keys are readable and normalized',()=>{
 for(let i=0;i<50;i++)assert.match(newAccessKey(),accessKeyPattern);
 assert.equal(normalizeAccessKey(' wd-abcd efgh-jkmn '),'WD-ABCD-EFGH-JKMN');
 assert.equal(normalizeAccessKey('ABCDEFGHJKMN'),'WD-ABCD-EFGH-JKMN');
 assert.equal(normalizeAccessKey('WD-ABCD-EFGH-JKM0'),null);
 assert.equal(normalizeAccessKey(''),null);
});

test('test mode follows the secret key prefix or YOOKASSA_TEST',()=>{
 assert.deepEqual(yookassaConfig({}),{configured:false,test:false,shopId:'',secretKey:''});
 assert.equal(yookassaConfig({YOOKASSA_SHOP_ID:'123456',YOOKASSA_SECRET_KEY:'test_abcdefghijklmnop'}).test,true);
 assert.equal(yookassaConfig({YOOKASSA_SHOP_ID:'123456',YOOKASSA_SECRET_KEY:'live_abcdefghijklmnop'}).test,false);
 assert.equal(yookassaConfig({YOOKASSA_SHOP_ID:'123456',YOOKASSA_SECRET_KEY:'live_abcdefghijklmnop',YOOKASSA_TEST:'1'}).test,true);
 assert.equal(yookassaConfig({YOOKASSA_SHOP_ID:'shop',YOOKASSA_SECRET_KEY:'live_abcdefghijklmnop'}).configured,false);
});

test('cookie secret is generated once and kept private',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'wase-secret-'));
 try{
  const first=await loadSecret(dir),second=await loadSecret(dir);
  assert.equal(first,second);assert.ok(first.length>=32);
  assert.equal((await stat(join(dir,'cookie-secret'))).mode&0o777,0o600);
  assert.equal(await loadSecret(dir,'x'.repeat(40)),'x'.repeat(40));
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('HTTP routes: cookie identity, origin check, waiting message and webhook',async()=>{
 const ctx=await setup({configured:false});
 const routes=billingHttp(ctx.billing,{secret,allowedOrigins:new Set(['https://wase.download']),log:{error(){},log(){}}});
 const server=http.createServer((req,res)=>routes.handle(req,res,new URL(req.url,'http://localhost')));
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${server.address().port}`;
 try{
  let response=await fetch(base+'/api/billing/status');const cookie=response.headers.get('set-cookie');
  assert.match(cookie,/^wd_vid=[\w-]{22}\.[\w-]{32}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/,'local http cookie');
  const status=await response.json();assert.equal(status.usage.remaining,5);assert.equal(status.configured,false);
  const headers={Cookie:cookie.split(';')[0],Origin:'https://wase.download','Content-Type':'application/json'};
  response=await fetch(base+'/api/billing/usage',{method:'POST',headers});assert.equal(response.status,200);assert.equal((await response.json()).usage.remaining,4);
  response=await fetch(base+'/api/billing/status',{headers});assert.equal(response.headers.get('set-cookie'),null,'a valid cookie is kept');assert.equal((await response.json()).usage.used,1);
  response=await fetch(base+'/api/billing/usage',{method:'POST',headers:{...headers,Origin:'https://evil.example'}});assert.equal(response.status,403);
  response=await fetch(base+'/api/billing/checkout',{method:'POST',headers,body:JSON.stringify({consent:true,lang:'ru'})});
  assert.equal(response.status,503);assert.deepEqual(await response.json(),{code:'billing_unavailable',message:'Оплата подключается, попробуйте позже'});
  response=await fetch(base+'/api/billing/yookassa/webhook',{method:'POST',body:JSON.stringify({type:'notification',event:'payment.succeeded',object:{id:'pay000001'}})});
  assert.equal(response.status,200,'without keys a notification is acknowledged and ignored');
  response=await fetch(base+'/api/billing/yookassa/webhook',{method:'POST',body:'{'});assert.equal(response.status,400);
  for(let i=0;i<4;i++)await fetch(base+'/api/billing/usage',{method:'POST',headers});
  response=await fetch(base+'/api/billing/usage',{method:'POST',headers});assert.equal(response.status,402);assert.equal((await response.json()).code,'limit_reached');
 }finally{server.close();await ctx.done();}
});

test('review hardening: forged webhooks cost no API call, status adds no record, IPv6 counts per /64',async()=>{
 const ctx=await setup();
 try{
  const {billing,api,store}=ctx;
  const before=api.calls.length;
  assert.equal(await billing.notification({type:'notification',event:'payment.succeeded',object:{id:'not-ours-123'}}),'unknown');
  assert.equal(api.calls.length,before);
  const id=await subscribe(ctx,'visitor-h');
  const calls=api.calls.length;
  assert.equal(await billing.notification({type:'notification',event:'payment.succeeded',object:{id}}),'duplicate');
  assert.equal(api.calls.length,calls);
  await billing.status('just-looking');
  assert.equal(store.data.visitors['just-looking'],undefined);
  assert.equal(ipBucket('2a02:6b8:0:1::a1'),'2a02:6b8:0:1::/64');
  assert.equal(ipBucket('2a02:06b8:0000:0001:ffff:1:2:3'),'2a02:6b8:0:1::/64');
  assert.equal(ipBucket('::ffff:10.1.2.3'),'10.1.2.3');
  assert.equal(billing.hashIP('2a02:6b8:0:1::a1'),billing.hashIP('2a02:6b8:0:1:9::9'));
  assert.notEqual(billing.hashIP('2a02:6b8:0:1::a1'),billing.hashIP('2a02:6b8:0:2::a1'));
 }finally{await ctx.done();}
});

test('review hardening: a test-shop subscription is not valid in live mode; an older paid link is linked back',async()=>{
 const ctx=await setup();
 try{
  const {billing,store,api,clock}=ctx;
  await subscribe(ctx,'visitor-t');
  const live=createBilling({store,secret,configured:false,test:false,now:()=>clock.t,log:{error(){},log(){}}});
  assert.equal(live.hasAccess(store.data.subscriptions[store.data.visitors['visitor-t'].s]),false);
  // First link left open, a second checkout after 30 minutes, then the first link is paid.
  const first=new URL((await billing.checkout('visitor-o',{consent:true,lang:'ru'})).confirmationUrl).searchParams.get('orderId');
  clock.t+=31*60*1000;
  await billing.checkout('visitor-o',{consent:true,lang:'ru'});
  api.succeed(first);
  assert.equal(await billing.notification({type:'notification',event:'payment.succeeded',object:{id:first}}),'activated');
  assert.equal((await billing.status('visitor-o')).subscription.active,true);
 }finally{await ctx.done();}
});
