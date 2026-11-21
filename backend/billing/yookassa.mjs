// SPDX-License-Identifier: AGPL-3.0-only
// Minimal ЮKassa API v3 client: create a payment, read a payment or refund.
// https://yookassa.ru/developers/api
const apiBase='https://api.yookassa.ru/v3';
const idPattern=/^[A-Za-z0-9_-]{8,64}$/;

export class YooKassaError extends Error{
 constructor(message,{status=0,code='',retryable=false}={}){super(message);this.name='YooKassaError';this.status=status;this.code=code;this.retryable=retryable;}
}

export function yookassaConfig(env=process.env){
 const shopId=(env.YOOKASSA_SHOP_ID||'').trim(),secretKey=(env.YOOKASSA_SECRET_KEY||'').trim();
 const configured=/^\d{3,12}$/.test(shopId)&&secretKey.length>=16;
 // Test shops issue secret keys that start with "test_".
 const test=env.YOOKASSA_TEST==='1'||secretKey.startsWith('test_');
 return {configured,test,shopId,secretKey};
}

export function yookassaClient({shopId,secretKey},{fetch:fetchImpl=globalThis.fetch,timeoutMs=15000}={}){
 const auth='Basic '+Buffer.from(`${shopId}:${secretKey}`).toString('base64');
 async function call(method,path,{body,idempotenceKey}={}){
  const headers={Authorization:auth,Accept:'application/json'};
  if(body){headers['Content-Type']='application/json';headers['Idempotence-Key']=idempotenceKey;}
  let response;
  try{response=await fetchImpl(apiBase+path,{method,headers,body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(timeoutMs)});}
  catch(error){throw new YooKassaError('ЮKassa is unreachable: '+(error.name||'network'),{retryable:true});}
  let payload=null;try{payload=await response.json();}catch{}
  if(!response.ok){
   // 5xx and 429 are temporary; repeating with the same idempotence key is safe.
   throw new YooKassaError(`ЮKassa ${response.status} ${payload?.code||''} ${payload?.description||''}`.trim(),{status:response.status,code:payload?.code||'',retryable:response.status>=500||response.status===429});
  }
  return payload;
 }
 return {
  createPayment(body,idempotenceKey){
   if(!idempotenceKey||idempotenceKey.length>64)throw new TypeError('Idempotence-Key required');
   return call('POST','/payments',{body,idempotenceKey});
  },
  getPayment(id){if(!idPattern.test(String(id)))throw new YooKassaError('Bad payment id',{status:400});return call('GET','/payments/'+id);},
  getRefund(id){if(!idPattern.test(String(id)))throw new YooKassaError('Bad refund id',{status:400});return call('GET','/refunds/'+id);}
 };
}
