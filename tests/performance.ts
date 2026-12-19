import { createApp } from '../server/app.ts';
import { defaultStudioState, type StudioCard } from '../shared/studio.ts';
import { chromium } from 'playwright-core';
import { cp, mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir, freemem } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { protection } from '../server/chatgpt.ts';
import { readChatStream } from '../src/features/ai/readChatStream.ts';

const dir = await mkdtemp(join(tmpdir(),'q-perf-'));
const soak = Number(process.env.Q_SOAK_SECONDS || (process.argv.includes('--soak') ? 7200 : 0));
const clock = () => performance.now();
const report = (name:string, samples:number[]) => {
  const sorted = samples.slice().sort((a,b)=>a-b);
  const percentile = (p:number) => Math.round(sorted[Math.ceil(p*sorted.length)-1]*100)/100;
  console.log(JSON.stringify({name,n:samples.length,median:percentile(.5),p95:percentile(.95),max:percentile(1),freeMB:Math.round(freemem()/1048576)}));
};
function card(i:number, length=80):StudioCard {
  return {id:'c'+i,title:'测试'+i,kind:'qa',provider:'chatgpt',model:'',templateId:'tpl-custom',color:'#0F766E',
    frame:{x:i%8*430,y:Math.floor(i/8)*400,w:420,h:380,z:i+1,open:true,collapsed:false},
    messages:[{role:'assistant',content:'x'.repeat(length)}],createdAt:1,updatedAt:1,
    source:{surface:'free',title:'Test',quote:'',contextSnippet:''}};
}
// Keep worker URLs valid if another build runs during a long test.
const staticDirectory = soak ? join(dir,'build') : resolve('dist');
if (soak) await cp(resolve('dist'), staticDirectory, {recursive:true});
const app = createApp({dataDirectory:join(dir,'data'),staticDirectory,deferBackgroundInit:true});
const browser = await chromium.launch({channel:'msedge',headless:true});
try {
  if (process.platform==='win32' && !soak && !process.argv.includes('--edge-only')) for(const phase of ['cold','warm']) {
    const env = {...process.env,MLW_SKIP_ELECTRON_SINGLE_LOCK:'1',MLW_DATA_DIR:join(dir,'desktop'),MLW_ELECTRON_USER_DATA:join(dir,'profile'),MLW_SPAWN_EPOCH_MS:String(Date.now())};
    Reflect.deleteProperty(env,'ELECTRON_RUN_AS_NODE');
    const out = execFileSync(resolve('node_modules/electron/dist/electron.exe'),['electron/main.cjs','--measure-boot'],{env,windowsHide:true,timeout:60000,encoding:'utf8'});
    const line = out.split('\n').find(l=>l.includes('BOOT_TIMINGS:'));
    assert.ok(line);
    assert.equal(JSON.parse(line.split('BOOT_TIMINGS:')[1]).interactiveDomMetrics.ready,true);
    console.log(phase,line);
  }
  const address=await app.listen({host:'127.0.0.1',port:0});
  const page=await browser.newPage({viewport:{width:1380,height:880}});
  page.setDefaultTimeout(soak ? 45000 : 12000);
  page.on('pageerror',err=>console.error('page error',err.message));
  page.on('response',res=>{
    if(res.status()>=400) console.log('response',res.status(),new URL(res.url()).pathname);
  });
  let replies=0;
  await page.route('**/api/ai/**',r=>{
    if(!soak)return r.fulfill({json:{status:'disconnected'}});
    if(r.request().url().endsWith('/models'))return r.fulfill({json:[{slug:'test',displayName:'Mock'}]});
    if(r.request().url().endsWith('/chat')){
      const title=String(r.request().postDataJSON()?.input?.[0]?.content).includes('拟一个简短标题');
      const text=title?'矩阵':'模拟回答 '+(replies++ * 10)+' **矩阵** $x^2$';
      return r.fulfill({contentType:'application/x-ndjson',body:JSON.stringify({delta:text})+'\n'+JSON.stringify({done:true,text})+'\n'});
    }
    return r.fulfill({json:{status:'connected',sharing:true}});
  });
  let saves=0, writes=0;
  page.on('request',r=>{ if(r.url().endsWith('/studio/save')) saves++; if(r.method()==='PUT') writes++; });
  const start=clock();
  await page.goto(address);
  await page.getByRole('heading',{name:'习惯打卡'}).waitFor();
  report('home',[clock()-start]);
  const nav=page.getByRole('navigation',{name:'课程列表'});
  const btn=(name:string)=>(name==='精读画布'?page:page.locator('.studio-shell, .studio-qa-expanded-sheet')).getByRole('button',{name,exact:true}).first();
  const paint=()=>page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  const times=[];
  for(let i=0;i<(soak?2:100);i++){
    const name=i%2?'线性代数':'微积分';
    const t=clock();
    await nav.getByRole('link',{name,exact:true}).evaluate(el=>(el as HTMLElement).click());
    await page.getByRole('heading',{name,exact:true}).waitFor();
    await paint(); times.push(clock()-t);
  }
  await page.waitForTimeout(350);
  report('navigate',times); console.log({writes});
  const studio=async()=>{
    const t=clock();
    await btn('精读画布').evaluate(el=>{
      const start=performance.now();
      const observer=new MutationObserver(()=>{
        if(!document.querySelector('.studio-shell .studio-topbar'))return;
        observer.disconnect();
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          document.documentElement.dataset.perfStudio=String(performance.now()-start);
        }));
      });
      delete document.documentElement.dataset.perfStudio;
      observer.observe(document.body,{childList:true,subtree:true});
      (el as HTMLElement).click();
    });
    await btn('自由问答').waitFor(); await paint();
    const elapsed=clock()-t;
    console.log('studio visible after two frames',await page.evaluate(()=>document.documentElement.dataset.perfStudio));
    return elapsed;
  };
  report('studio',[await studio()]);
  const t=clock();
  const add=[];
  for(let i=0;i<4;i++){
    const a=clock();
    await btn('自由问答').evaluate(el=>(el as HTMLElement).click());
    await page.locator('.studio-qa-window').nth(i).waitFor();await paint();add.push(clock()-a);
  }
  await page.getByText('画布已加密保存',{exact:true}).waitFor({timeout:60000});
  report('fourThroughPaintAndSave',[clock()-t]);report('add',add); console.log({saves});
  const cycle=async()=>{
    const t=clock();await btn('展开精读').evaluate(el=>(el as HTMLElement).click());
    await btn('关闭精读，返回画布').waitFor();await paint();
    const mid=clock();await btn('关闭精读，返回画布').evaluate(el=>(el as HTMLElement).click());
    await page.locator('.studio-qa-window').first().waitFor();await paint();
    return [mid-t,clock()-mid];
  };
  const samples=[];
  for(let i=0;i<6;i++)samples.push(await cycle());
  report('expand',samples.map(x=>x[0]));report('restore',samples.map(x=>x[1]));
  if(!soak) {
    const input=page.locator('.studio-qa-window').last().getByLabel('卡片追问输入');
    const typing=[];
    for(let i=0;i<20;i++){
      const time=clock();
      await input.evaluate((element,i)=>{
        const field=element as HTMLTextAreaElement;
        field.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,'草稿'+i);
        field.dispatchEvent(new Event('input',{bubbles:true}));
      },i);
      await paint();
      typing.push(clock()-time);
      assert.equal(await input.inputValue(),'草稿'+i);
    }
    report('inputToTwoFrames',typing);
    const burst=[];
    for(let i=0;i<8;i++){
      const before=saves;
      const start=clock();
      await page.locator('.studio-qa-window').last().evaluate(card=>{
        for(let i=0;i<4;i++)card.querySelector<HTMLButtonElement>('[aria-label="折叠卡片"],[aria-label="展开卡片"]')!.click();
      });
      await page.waitForFunction(()=>document.querySelector('.studio-save-pill')?.textContent==='画布已加密保存');
      assert.ok(saves>before);
      burst.push(clock()-start);
    }
    report('warmFourToggles',burst);
    const fail = page.route('**/api/studio/save',r=>r.fulfill({status:503,json:{message:'测试写入失败',code:'test_failure'}}),{times:1});
    await fail;
    await btn('折叠卡片').evaluate(el=>(el as HTMLElement).click());
    await btn('重试保存').click();
    await page.getByText('画布已加密保存',{exact:true}).waitFor();
    await btn('展开卡片').evaluate(el=>(el as HTMLElement).click());
    await page.evaluate(async()=>{
      const detail:Promise<void>[]=[];
      window.dispatchEvent(new CustomEvent('q-before-close',{detail}));
      if(!detail.length) throw Error('No shutdown handler');
      await Promise.all(detail);
    });
    await btn('返回课程').click();
    report('reopen',[await studio()]);
    assert.equal(await page.locator('.studio-qa-window').count(),4);
  }
  if(soak) {
    const video=await browser.newPage();
    await video.setContent('<video muted autoplay></video>');
    await video.evaluate(async()=>{
      const c=document.createElement('canvas'); c.width=640; c.height=360;
      const v=document.querySelector('video')!;
      v.srcObject=c.captureStream(10);
      const ctx=c.getContext('2d')!;
      setInterval(()=>{ctx.clearRect(0,0,640,360); ctx.fillText(String(Date.now()),30,30)},100);
      await v.play();
    });
    await page.bringToFront();
    const cdp=await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await page.evaluate(()=>{
      let frames=0,last=performance.now(),max=0;
      const frame=(now:number)=>{ frames++;max=Math.max(max,now-last);last=now;requestAnimationFrame(frame); };
      requestAnimationFrame(frame);
      Object.assign(window,{sampleFrames:()=>{const result={frames,max};frames=0;max=0;return result;}});
    });
    const epoch=clock();
    let last=epoch,turn=0;
    while(clock()-epoch<soak*1000) {
      const sample=await cycle();
      const input=page.locator('.studio-qa-window').first().getByLabel('卡片追问输入');
      await input.fill('解释矩阵的秩 '+turn);
      if(turn%10===0) {
        await input.press('Enter');
        await page.locator('.studio-qa-answer').getByText('模拟回答 '+turn,{exact:false}).first().waitFor();
      }
      await btn('教材示例.pdf').click();
      const pdf=page.locator('.pdf-page-stage canvas');
      await pdf.waitFor().catch(async error=>{
        console.error('reader',await page.locator('.studio-reader-pane').innerText());
        throw error;
      });
      const next=await btn('下一页').isEnabled()?'下一页':'上一页';
      await btn(next).click();
      await page.locator('.pdf-page-stage canvas[aria-label="PDF 第 '+(next==='下一页'?2:1)+' 页"]').waitFor();
      const width=await pdf.evaluate(c=>c.clientWidth);
      await btn('放大').click();
      await page.waitForFunction(w=>document.querySelector<HTMLCanvasElement>('.pdf-page-stage canvas')!.clientWidth>w,width);
      await btn('缩小').click();
      await page.waitForFunction(w=>document.querySelector<HTMLCanvasElement>('.pdf-page-stage canvas')!.clientWidth===w,width);
      await page.waitForTimeout(120);
      const span=page.locator('.pdf-page-stage .pdf-text-host .textLayer span').filter({hasText:/Learning/}).first();
      await span.waitFor({state:'visible'});
      await span.evaluate(el=>{const r=document.createRange();r.selectNodeContents(el);const sel=getSelection()!;sel.removeAllRanges();sel.addRange(r);if(!sel.toString())throw Error('PDF selection');sel.removeAllRanges()});
      await btn('线性代数.md').click();
      await page.locator('.studio-reader-pane .markdown-preview').first().waitFor();
      await page.waitForTimeout(Math.min(14000,Math.max(0,soak*1000-clock()+epoch)));
      const stats=await cdp.send('Performance.getMetrics');
      const frame=await page.evaluate(()=> (window as unknown as {sampleFrames:()=>{frames:number;max:number}}).sampleFrames());
      const now=clock();
      console.log(JSON.stringify({turn,elapsed:(now-epoch)/1000,sample,fps:frame.frames*1000/(now-last),maxFrame:frame.max,saves,
        videoTime:await video.locator('video').evaluate(v=>(v as HTMLVideoElement).currentTime),
        ...Object.fromEntries(stats.metrics.filter(m=>['JSHeapUsedSize','Nodes','TaskDuration','Documents','JSEventListeners'].includes(m.name)).map(m=>[m.name,m.value]))}));
      last=now;turn++;
      if(turn%200===0) {
        await btn('自由问答').click();
        await page.getByRole('button',{name:'隐藏卡片'}).first().click();
      }
    }
    console.log('SOAK COMPLETE',turn);
  }
  if(!soak) for(const kb of [16,128,512,990]){
    const state=defaultStudioState('test'+kb);
    const n=Math.ceil(kb*1024/30000);
    state.cards=Array.from({length:n},(_,i)=>card(i,Math.floor(kb*1024/n)-500));
    const ms=[];
    for(let i=0;i<4;i++){
      state.viewport.x=i;
      const t=clock();
      const res=await fetch(address+'/api/studio/save',{method:'POST',headers:{origin:address,'content-type':'application/json'},body:JSON.stringify({state})});
      assert.equal(res.status,200,'save '+kb+' KiB');
      ms.push(clock()-t);
    }
    if(ms.length)report('save'+kb,ms);
    if(ms.length===4) {
      const raw=await readFile(join(dir,'data','ai','studio',state.courseId+'.protected'));
      assert.deepEqual(JSON.parse(await protection.decrypt(raw)),state);
    }
  }
  for(const size of [1000,10000,50000]){
    const text='**Test** $x^2$\n\n`code`\n\n'.repeat(size).slice(0,size);
    const t=clock();let first=0;
    const body=new ReadableStream<Uint8Array<ArrayBuffer>>({start(c){
      const send=(data:object)=>c.enqueue(new TextEncoder().encode(JSON.stringify(data)+'\n'));
      send({delta:text.slice(0,10)});
      setTimeout(()=>{send({delta:text.slice(10)});send({done:true,text});c.close()},80);
    }});
    assert.equal(await readChatStream(body,()=>{first ||=clock()-t}),text);
    report('streamFirstCallback'+size,[first]);
  }
  if(!soak) {
    await btn('返回课程').evaluate(el=>(el as HTMLElement).click());
    await page.route('**/api/studio/load',route=>{
      const state=defaultStudioState(route.request().postDataJSON().courseId);
      const conversation=card(0);
      conversation.messages=Array.from({length:40},(_,i)=>i%2
        ? {role:'assistant',content:'模拟回答 '+i+' **矩阵** $x^2$'}
        : {role:'user',content:'解释矩阵 '+i});
      state.cards=[conversation];
      return route.fulfill({json:state});
    });
    await studio();
    const thread=page.locator('.studio-qa-thread');
    await thread.locator('.katex').nth(19).waitFor({state:'attached'});
    const originalThread=await thread.elementHandle();
    const longOpen=[], longClose=[];
    for(let i=0;i<10;i++){
      const [a,b]=await cycle();longOpen.push(a);longClose.push(b);
      assert.equal(await thread.locator('.katex').count(),20);
      assert.equal(await thread.evaluate((el, original)=>el===original,originalThread),true);
      assert.ok(await thread.evaluate(el=>el.clientHeight>0));
    }
    report('longOpen',longOpen);report('longClose',longClose);
  }
  if(!soak) for(const n of [10,50,100,200,300]){
    await btn('返回课程').evaluate(el=>(el as HTMLElement).click());
    await page.unroute('**/api/studio/load');
    await page.route('**/api/studio/load',route=>{
      const state=defaultStudioState(route.request().postDataJSON().courseId);
      state.cards=Array.from({length:n},(_,i)=>card(i));
      return route.fulfill({json:state});
    });
    const t=clock();await studio();
    await page.locator('.studio-canvas-scene > .studio-window').nth(n-1).waitFor({state:'attached'});
    await paint();report('render'+n,[clock()-t]);
    report('cycle'+n,await cycle());
    if(n>=50){
      await page.getByLabel('卡片布局').selectOption('list');
      const target=page.locator('[data-studio-card="c'+Math.floor(n/2)+'"]');
      await target.evaluate(el=>el.scrollIntoView({block:'center'}));
      await target.getByLabel('卡片追问输入').waitFor();
      await page.getByLabel('卡片布局').selectOption('free');
      await paint();
      await page.locator('[data-studio-card="c0"]').getByLabel('卡片追问输入').waitFor();
    }
  }
} finally {await browser.close();await app.close();await rm(dir,{recursive:true,force:true});}
