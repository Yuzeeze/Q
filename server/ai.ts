import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { registerHistory } from './aiHistory.ts';
import { registerStudio } from './studio.ts';
import { inspectRasterImage } from './rasterImage.ts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import OpenAI from 'openai';
import { ChatGPTError, type ChatGPTClient } from '@siwc/local';
import { chatSchema, providerSchema, type Chat, type Provider } from '../shared/ai.ts';
import { createAccount, protection } from './chatgpt.ts';
import { AppError, atomicWrite, hasCode } from './filesystem.ts';

const endpoints = {
  deepseek: 'https://api.deepseek.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/',
};
const connection = z.strictObject({ provider: providerSchema });
const credentials = z.strictObject({
  provider: z.enum(['deepseek','gemini']), key: z.string().trim().regex(/^[!-~]{10,512}$/),
});
const testRequest = z.strictObject({
  provider: providerSchema,
  key: z.string().trim().regex(/^[!-~]{10,512}$/).optional(),
});

function parse<T>(schema: z.ZodType<T>, body: unknown) {
  const result = schema.safeParse(body);
  if (!result.success) throw new AppError(400, 'ai_invalid', '检查模型、密钥格式和消息长度。');
  return result.data;
}

function failure(error: unknown) {
  if (error instanceof AppError) return error;
  const status = error instanceof ChatGPTError || error instanceof OpenAI.APIError ? error.status : undefined;
  const code = error instanceof ChatGPTError ? error.code : 'ai_failed';
  const message = status === 429 || code.includes('limit') ? '已达到使用限制，请查看额度或稍后重试。'
    : status === 402 ? '余额不足，未自动切换计费方式。'
    : status === 401 || status === 403 || code.includes('sharing') ? '授权、套餐或模型不可用，请检查连接和使用权限。'
    : '连接失败，请检查网络、账号和模型后重试。';
  return new AppError(502, code, message);
}

export function registerAi(app: FastifyInstance, directory: string, client?: ChatGPTClient) {
  let launch: ((url:string)=>void) | undefined;
  let loginError: string | undefined;
  const account = client ?? createAccount(directory, url => launch?.(url));
  const root = resolve(directory, 'ai');
  registerHistory(app, root);
  registerStudio(app, root);
  const file = (provider: Provider) => resolve(root, provider + '.protected');
  const keyFingerprints = new Map<Provider, string>();
  const hashAccount = (provider: Provider, value: string) =>
    createHash('sha256').update(`${provider}:${value}`).digest('hex').slice(0, 16);
  const openai = (provider: keyof typeof endpoints, apiKey: string) => new OpenAI({ apiKey, baseURL: endpoints[provider], organization: null, project: null,
    maxRetries: 0, logLevel: 'off', fetchOptions: {redirect:'error'},
    defaultHeaders: { authorization: 'Bearer ' + apiKey, 'openai-organization': null, 'openai-project': null } });
  const other = async (provider: keyof typeof endpoints) => {
    const bytes = await readFile(file(provider)).catch(() => { throw new AppError(409,'no_key','请先连接 API 密钥。'); });
    const apiKey = await protection.decrypt(bytes);
    keyFingerprints.set(provider, hashAccount(provider, apiKey));
    return openai(provider, apiKey);
  };
  app.addHook('preClose', async () => account.cancelSignIn());
  app.post('/api/ai/status', async request => {
    const {provider} = parse(connection, request.body);
    if (provider === 'chatgpt') {
      const {status,sharing,profileLabel} = await account.getSession();
      const accountId = status === 'connected' && profileLabel ? hashAccount('chatgpt', profileLabel) : undefined;
      return {status,sharing,label:profileLabel,loginError,accountId};
    }
    const exists = await stat(file(provider)).then(() => true, error => {
      if (!hasCode(error,'ENOENT')) throw error;
      return false;
    });
    let accountId = exists ? keyFingerprints.get(provider) : undefined;
    if (exists && !accountId) {
      const bytes = await readFile(file(provider)).catch(() => undefined);
      if (bytes) {
        accountId = createHash('sha256').update(provider + ':file:').update(bytes.subarray(0, 128)).digest('hex').slice(0, 16);
        keyFingerprints.set(provider, accountId);
      }
    }
    return { status: exists ? 'connected' : 'disconnected', sharing:false, ...(accountId ? { accountId } : {}) };
  });
  app.post('/api/ai/login', async request => {
    const {reconsent} = parse(z.strictObject({reconsent:z.boolean()}),request.body);
    if (launch) throw new AppError(409,'pending','登录正在进行，请完成或取消后重试。');
    loginError = undefined;
    return new Promise((resolve,reject) => {
      launch = url => resolve({url});
      void account.signIn({reconsent}).catch(e=>{
        const error = failure(e);
        loginError = error.code;
        reject(error);
      }).finally(()=>{ launch = undefined; });
    });
  });
  app.post('/api/ai/cancel',async () => {
    account.cancelSignIn();
    return {cancelled:true};
  });
  app.post('/api/ai/key', async request => {
    const {provider,key} = parse(credentials,request.body);
    await mkdir(root,{recursive:true});
    await atomicWrite(file(provider),await protection.encrypt(key));
    keyFingerprints.set(provider, hashAccount(provider, key));
    return {saved:true};
  });
  app.post('/api/ai/disconnect', async request => {
    const {provider} = parse(connection,request.body);
    try {
      if (provider === 'chatgpt') await account.disconnect();
      else await rm(file(provider),{force:true});
      keyFingerprints.delete(provider);
      return {removed:true};
    } catch { throw new AppError(502,'disconnect_failed','未能确认撤销，请检查账号授权状态。'); }
  });
  app.post('/api/ai/models', async request => {
    const {provider} = parse(connection,request.body);
    const signal = AbortSignal.timeout(25000);
    try {
      if (provider === 'chatgpt') {
        try { return await account.listModels({signal}); }
        catch (error) {
          // Only retry read-only discovery. Never replay a generation or authorization.
          if (!(error instanceof ChatGPTError) || !['network_error','connection_error'].includes(error.code)) throw error;
          await delay(350,undefined,{signal});
          return await account.listModels({signal});
        }
      }
      const result = await (await other(provider)).models.list({signal});
      return result.data.map(({id}) => ({slug:id.replace(/^models\//,''),displayName:id}));
    } catch(e) { throw failure(e); }
  });
  app.post('/api/ai/test', async request => {
    const {provider,key} = parse(testRequest,request.body);
    const t0 = Date.now();
    const signal = AbortSignal.timeout(15000);
    try {
      if (provider === 'chatgpt') {
        const models = await account.listModels({signal});
        return { ok: true, latencyMs: Date.now() - t0, models };
      }
      const client = key ? openai(provider, key) : await other(provider);
      const result = await client.models.list({signal});
      return {
        ok: true,
        latencyMs: Date.now() - t0,
        models: result.data.map(({id}) => ({slug:id.replace(/^models\//,''),displayName:id})),
      };
    } catch(e) { throw failure(e); }
  });

  async function answer({provider,model,input,images,reasoningEffort}: Chat, signal: AbortSignal, delta: (s:string)=>void) {
    if (provider === 'chatgpt') {
      return (await account.streamResponse({model,input,imageUrls:images,reasoningEffort,signal,onDelta:delta})).text;
    }
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [...input];
    if (images?.length) messages[messages.length-1] = {role:'user',content:[
      {type:'text',text:input.at(-1)!.content},
      ...images.map(url=>({type:'image_url' as const,image_url:{url}})),
    ]};
    const stream = await (await other(provider)).chat.completions.create({model,messages,stream:true},{signal});
    let text = '', finished = false;
    for await (const event of stream) {
      const choice = event.choices[0];
      if (choice?.delta.content) {
        text += choice.delta.content;
        delta(choice.delta.content);
      }
      if (choice?.finish_reason === 'stop') finished = true;
    }
    if (!finished || !text) throw new AppError(502,'incomplete','回答未完整生成，请检查模型或缩短问题。');
    return text;
  }

  let active = 0;
  app.post('/api/ai/chat',{bodyLimit:12*1024*1024}, async (request,reply) => {
    const chat = parse(chatSchema,request.body);
    for (const image of chat.images ?? []) {
      const {mime} = inspectRasterImage(Buffer.from(image.slice(image.indexOf(',')+1),'base64'));
      if (!image.startsWith('data:'+mime+';')) throw new AppError(415,'invalid_image','图片类型不匹配。');
    }
    if (active >= 2) throw new AppError(429,'ai_busy','已有两个回答正在生成。');
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(180000)]);
    const output = new Readable({read() {}});
    const push = (event:object) => {
      if (!output.destroyed) output.push(JSON.stringify(event)+'\n');
    };
    reply.raw.once('close',() => controller.abort());
    active++;
    void answer(chat,signal,delta=>push({delta})).then(text=>push({done:true,text}),error=>{
      const {code,message} = failure(error);
      if (chat.reasoningEffort && error instanceof ChatGPTError && error.status === 400 && (!error.param || error.param.startsWith('reasoning'))) {
        push({ error: '请求未被接受，当前模型可能不支持该推理档位。请改为「模型默认」后重试。', code });
        return;
      }
      push({error:chat.images?.length && (error instanceof OpenAI.APIError && error.status===400 || code.includes('unsupported'))
        ? '当前模型未接受图片，请换用支持图片的模型。附件已保留。' : message,code});
    }).finally(()=>{ active--; output.push(null); });
    return reply.type('application/x-ndjson; charset=utf-8').send(output);
  });
}
