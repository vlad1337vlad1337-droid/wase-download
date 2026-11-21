// SPDX-License-Identifier: AGPL-3.0-only
// Signed visitor identifier. The cookie only carries a random id and an HMAC;
// all usage and subscription state stays on the server.
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

export const cookieName='wd_vid';
const idPattern=/^[A-Za-z0-9_-]{22}$/;
const maxAge=400*24*3600;

export const newVisitorId=()=>randomBytes(16).toString('base64url');
const mac=(secret,id)=>createHmac('sha256',secret).update('visitor:'+id).digest('base64url').slice(0,32);

export function signVisitor(secret,id){
 if(!idPattern.test(id))throw new TypeError('Invalid visitor id');
 return id+'.'+mac(secret,id);
}

export function verifyVisitor(secret,value){
 if(typeof value!=='string'||value.length>80)return null;
 const [id,signature,extra]=value.split('.');
 if(extra!==undefined||!idPattern.test(id||'')||typeof signature!=='string')return null;
 const expected=Buffer.from(mac(secret,id)),actual=Buffer.from(signature);
 return expected.length===actual.length&&timingSafeEqual(expected,actual)?id:null;
}

export function readCookie(header,name=cookieName){
 if(typeof header!=='string'||header.length>8192)return null;
 for(const part of header.split(';')){
  const index=part.indexOf('=');if(index<0)continue;
  if(part.slice(0,index).trim()===name)return part.slice(index+1).trim();
 }
 return null;
}

export function visitorCookie(secret,id,{secure=true}={}){
 return `${cookieName}=${signVisitor(secret,id)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure?'; Secure':''}`;
}
