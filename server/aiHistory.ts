import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { providerSchema } from '../shared/ai.ts';
import { AppError, atomicWrite } from './filesystem.ts';
import { protection } from './chatgpt.ts';

const archive = z.strictObject({
  provider:providerSchema,
  model:z.string().min(1).max(200),
  title:z.string().trim().min(1).max(100),
  input:z.array(z.strictObject({
    role:z.enum(['assistant','user']),content:z.string().min(1).max(32000),
  })).min(2).max(200),
}).refine(({input})=>input.length%2===0 && input.every((item,i)=>item.role===(i%2?'assistant':'user')));
const id = z.string().regex(/^\d{13}-[0-9a-f-]{36}$/);
const command = z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('save'),chat:archive}),
  z.strictObject({action:z.literal('list'),provider:providerSchema}),
  z.strictObject({action:z.enum(['read','delete']),provider:providerSchema,id}),
]);

// User-selected snapshots are immutable. Only time and provider are visible outside DPAPI.
export function registerHistory(app:FastifyInstance,root:string) {
  app.post('/api/ai/history',{bodyLimit:384*1024},async request=>{
    const result = command.safeParse(request.body);
    if (!result.success) throw new AppError(400,'invalid_history','对话过长或格式错误，请分段保存。');
    const data=result.data;
    const provider=data.action==='save'?data.chat.provider:data.provider;
    const dir=join(root,'history',provider);
    await mkdir(dir,{recursive:true});
    if(data.action==='save') {
      const name=Date.now()+'-'+randomUUID();
      await atomicWrite(join(dir,name),await protection.encrypt(JSON.stringify(data.chat)));
      return {id:name};
    }
    if(data.action==='list') {
      return (await readdir(dir)).filter(entry=>id.safeParse(entry).success).sort().reverse();
    }
    const path=join(dir,data.id);
    if(data.action==='delete') {
      await unlink(path);
      return {removed:true};
    }
    const chat=archive.parse(JSON.parse(await protection.decrypt(await readFile(path))));
    if(chat.provider!==provider)throw new AppError(409,'provider_mismatch','对话服务不匹配。');
    return chat;
  });
}
