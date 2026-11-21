// SPDX-License-Identifier: AGPL-3.0-only
// HTTP routes under /api/billing/ and the visitor identity used by /api/convert.
import {readCookie,verifyVisitor,newVisitorId,visitorCookie} from './cookie.mjs';
import {BillingError} from './service.mjs';
import {rateLimit,clientIP} from '../request-guard.mjs';

const json=(res,status,body)=>{if(res.headersSent||res.destroyed)return;res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(body));};

async function readJSON(req,limit){
 const declared=Number(req.headers['content-length']||0);
 if(declared>limit)throw new BillingError('too_large',413);
 const chunks=[];let size=0;
 const timer=setTimeout(()=>req.destroy(),5000);timer.unref?.();
 try{for await(const chunk of req){size+=chunk.length;if(size>limit)throw new BillingError('too_large',413);chunks.push(chunk);}}
 finally{clearTimeout(timer);}
 if(!size)return {};
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new BillingError('bad_json',400);}
}

const isObject=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const short=value=>JSON.stringify(String(value??'').slice(0,80));

export function billingHttp(billing,{secret,allowedOrigins,log=console}){
 const actions=rateLimit({limit:30,globalLimit:1200}),reads=rateLimit({limit:120,globalLimit:3000}),keys=rateLimit({limit:8,windowMs:15*60*1000,globalLimit:400}),hooks=rateLimit({limit:240,globalLimit:2000});
 // Cookies are Secure on the public HTTPS site; local development runs on http://127.0.0.1.
 const secureFor=req=>!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(req.headers.host||''));
 function identify(req,res){
  let id=verifyVisitor(secret,readCookie(req.headers.cookie));
  if(!id){id=newVisitorId();res.setHeader('Set-Cookie',visitorCookie(secret,id,{secure:secureFor(req)}));}
  return id;
 }
 const sameOrigin=req=>{const origin=req.headers.origin;return !origin||allowedOrigins.has(origin);};

 async function handle(req,res,url){
  const path=url.pathname,ip=clientIP(req);
  try{
   if(path==='/api/billing/yookassa/webhook'){
    if(req.method!=='POST')return json(res,405,{code:'method'});
    if(!hooks.allow(ip))return json(res,429,{code:'rate_limited'});
    const body=await readJSON(req,64*1024);
    if(!isObject(body))return json(res,400,{code:'bad_request'});
    const result=await billing.notification(body);
    // Untrusted fields: quoted and shortened so they cannot forge log lines.
    log.log?.('ЮKassa notification',short(body.event),short(body.object?.id),result);
    return json(res,200,{ok:true});
   }
   if(req.method==='GET'&&path==='/api/billing/status'){
    if(!reads.allow(ip))return json(res,429,{code:'rate_limited'});
    const id=identify(req,res);
    return json(res,200,await billing.status(id,{sync:url.searchParams.get('sync')==='1'}));
   }
   if(req.method!=='POST')return json(res,404,{code:'not_found'});
   if(!sameOrigin(req))return json(res,403,{code:'forbidden'});
   if(!actions.allow(ip))return json(res,429,{code:'rate_limited'});
   const id=identify(req,res);
   if(path==='/api/billing/usage'){
    // Conversions made in the browser (no upload) count towards the same limit.
    const result=billing.consume(id,ip);
    return json(res,result.ok?200:402,result.ok?{ok:true,usage:result.usage,unlimited:result.unlimited}:{code:result.code,usage:result.usage});
   }
   const body=await readJSON(req,4096);
   if(!isObject(body))return json(res,400,{code:'bad_request'});
   if(path==='/api/billing/checkout')return json(res,200,await billing.checkout(id,{consent:body.consent,lang:body.lang}));
   if(path==='/api/billing/cancel')return json(res,200,{subscription:await billing.cancel(id)});
   if(path==='/api/billing/resume')return json(res,200,{subscription:await billing.resume(id)});
   if(path==='/api/billing/forget')return json(res,200,{ok:await billing.forget(id)});
   if(path==='/api/billing/redeem'){
    if(!keys.allow(ip))return json(res,429,{code:'rate_limited'});
    return json(res,200,{subscription:await billing.redeem(id,body.key)});
   }
   return json(res,404,{code:'not_found'});
  }catch(error){
   if(error instanceof BillingError)return json(res,error.status,{code:error.code,message:error.message});
   // ЮKassa refused to show this object (unknown id): retrying will not help.
   if(error?.name==='YooKassaError'&&!error.retryable)return json(res,400,{code:'unknown_object'});
   // Unknown failures (ЮKassa outage while verifying a webhook) answer 500 so
   // ЮKassa repeats the notification later.
   log.error?.('Billing request failed',path,error.message);
   return json(res,500,{code:'server_error'});
  }
 }
 return {handle,identify};
}
