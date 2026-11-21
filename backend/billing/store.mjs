// SPDX-License-Identifier: AGPL-3.0-only
// Small JSON state file with atomic replacement (write temp, fsync, rename).
// Money-related changes are flushed before the caller answers; usage counters
// are batched for a short moment to avoid rewriting the file per conversion.
import {mkdir,open,readFile,rename,rm,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';

const empty=()=>({version:1,visitors:{},ipDaily:{},subscriptions:{},payments:{},keys:{}});

export async function openStore(directory,{debounceMs=2000}={}){
 await mkdir(directory,{recursive:true,mode:0o700});
 const file=join(directory,'billing.json');
 let data;
 try{data={...empty(),...JSON.parse(await readFile(file,'utf8'))};}
 catch(error){if(error.code!=='ENOENT')throw error;data=empty();}
 let chain=Promise.resolve(),timer=null,dirty=false;
 async function write(){
  dirty=false;
  const temp=join(directory,`.billing.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const handle=await open(temp,'w',0o600);
  try{await handle.writeFile(JSON.stringify(data));await handle.sync();}
  finally{await handle.close();}
  try{await rename(temp,file);await chmod(file,0o600).catch(()=>{});}
  catch(error){await rm(temp,{force:true});throw error;}
 }
 const flush=()=>{clearTimeout(timer);timer=null;chain=chain.then(write,write);return chain;};
 return {
  data,file,
  // Persist now (payments, subscriptions).
  save:flush,
  // Persist soon (usage counters).
  touch(){dirty=true;if(!timer){timer=setTimeout(()=>{flush().catch(error=>console.error('Billing store write failed',error.code||error.message));},debounceMs);timer.unref?.();}},
  async close(){if(timer||dirty)await flush();else await chain;}
 };
}

// Secret for cookie signatures: env wins, otherwise a random key kept next to
// the state (root-only service directory) so restarts keep visitors signed in.
export async function loadSecret(directory,fromEnv){
 if(fromEnv&&fromEnv.length>=32)return fromEnv;
 await mkdir(directory,{recursive:true,mode:0o700});
 const file=join(directory,'cookie-secret');
 try{const value=(await readFile(file,'utf8')).trim();if(value.length>=32)return value;}catch(error){if(error.code!=='ENOENT')throw error;}
 const value=randomBytes(32).toString('base64url');
 const handle=await open(file,'wx',0o600).catch(async error=>{if(error.code==='EEXIST')return null;throw error;});
 if(!handle)return (await readFile(file,'utf8')).trim();
 try{await handle.writeFile(value+'\n');await handle.sync();}finally{await handle.close();}
 return value;
}
