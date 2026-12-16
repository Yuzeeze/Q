import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import { protection } from '../server/chatgpt.ts';

const host='127.0.0.1:4550';
async function setup(t:import('node:test').TestContext) {
  const directory=await mkdtemp(join(tmpdir(),'q-ai-'));
  const app=createApp({dataDirectory:directory,hostForTests:host});
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const post=(url:string,payload:object,origin='http://'+host)=>app.inject({
    method:'POST',url:'/api/ai/'+url,headers:{host,origin},payload,
  });
  return {post,directory};
}

test('AI rejects cross-origin writes, arbitrary endpoints, injected roles and unauthenticated generation',async t=>{
  const {post}=await setup(t);
  const provider='chatgpt';
  assert.equal((await post('login',{reconsent:false},'https://example.org')).statusCode,403);
  assert.equal((await post('key',{provider,key:'test-secret-1234'})).statusCode,400);
  assert.equal((await post('status',{provider,baseURL:'https://example.org'})).statusCode,400);
  assert.equal((await post('chat',{provider,model:'m',input:[{role:'developer',content:'test'}]})).statusCode,400);
  const chat = {provider,model:'m',input:[{role:'user',content:'explain'}]};
  assert.equal((await post('chat',{...chat,images:['https://example.org/remote.png']})).statusCode,400);
  assert.equal((await post('chat',{...chat,images:['data:image/png;base64,YWJj']})).statusCode,415);
  const status=await post('status',{provider});
  assert.equal(status.json().status,'disconnected');
  assert.equal(status.headers['cache-control'],'no-store');
  const reply=await post('chat',{provider,model:'m',input:[{role:'user',content:'test'}]});
  assert.ok(reply.json().error);
  assert.equal(reply.json().done,undefined);
});

test('Windows AI credentials and model adapters use only the selected provider', {skip:process.platform!=='win32'},async t=>{
  const {post,directory}=await setup(t);
  const secret='test-key-0123456789';
  const note='中文\n选区';
  assert.equal(await protection.decrypt(await protection.encrypt(note)),note);
  const chat={provider:'gemini',title:note,model:'example',input:[{role:'user',content:note},{role:'assistant',content:'答复'}]};
  const {id}=(await post('history',{action:'save',chat})).json();
  const encrypted=await readFile(join(directory,'ai','history','gemini',id));
  assert.ok(!encrypted.includes(note));
  assert.deepEqual((await post('history',{provider:'gemini',action:'list'})).json(),[id]);
  assert.deepEqual((await post('history',{provider:'gemini',action:'read',id})).json(),chat);
  assert.equal((await post('history',{provider:'gemini',action:'read',id:'../other'})).statusCode,400);
  await post('history',{provider:'gemini',action:'delete',id});
  assert.deepEqual((await post('history',{provider:'gemini',action:'list'})).json(),[]);
  const calls:string[]=[];
  t.mock.method(globalThis,'fetch',async (request:RequestInfo|URL,init?:RequestInit)=>{
    const url=String(request);
    calls.push(url);
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+secret);
    if(url.endsWith('/models'))return Response.json({data:[{id:'test-model'}]});
    const event=JSON.stringify({choices:[{index:0,delta:{content:'Q_OK'},finish_reason:'stop'}]});
    return new Response('data: '+event+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  for (const provider of ['deepseek','gemini']) {
    const save=await post('key',{provider,key:secret});
    assert.equal(save.statusCode,200);
    assert.equal(save.body.includes(secret),false);
    assert.equal((await readFile(join(directory,'ai',provider+'.protected'))).includes(secret),false);
    assert.equal((await post('status',{provider})).json().status,'connected');
    const list=await post('models',{provider});
    assert.deepEqual(list.json(),[{slug:'test-model',displayName:'test-model'}]);
    const response=await post('chat',{provider,model:'test-model',input:[{role:'user',content:note}]});
    assert.deepEqual(response.body.trim().split('\n').map(s=>JSON.parse(s)),[{delta:'Q_OK'},{done:true,text:'Q_OK'}]);
    await post('disconnect',{provider});
    assert.equal((await post('status',{provider})).json().status,'disconnected');
  }
  assert.deepEqual(calls, ['https://api.deepseek.com/','https://generativelanguage.googleapis.com/v1beta/openai/'].flatMap(base=>[base+'models',base+'chat/completions']));
});
