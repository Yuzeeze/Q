import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { ArrowUp, BookOpen, Copy, ExternalLink, Plus, Sparkles, Square, X } from 'lucide-react';
import { providers, type Chat, type Account, type AiModel, type Provider } from '../../../shared/ai.ts';
import { api, message } from '../../services/api.ts';
import './assistant.css';

const Preview = lazy(()=>import('../notes/MarkdownPreview.tsx'));
const names = {chatgpt:'ChatGPT',deepseek:'DeepSeek',gemini:'Gemini'};
const sites = {chatgpt:'https://chatgpt.com/',deepseek:'https://chat.deepseek.com/',gemini:'https://gemini.google.com/'};
type Props = {close:()=>void; quote?:()=>Promise<string>; insert?:(text:string)=>void};
const post = <T,>(path:string,body:object,signal?:AbortSignal)=> api<T>('/api/ai/'+path,'POST',body,signal);

async function generate(chat:Chat,signal:AbortSignal,update:(s:string)=>void) {
  const response = await fetch('/api/ai/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(chat),signal});
  if (!response.ok || !response.body) throw Error((await response.json()).message);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '', text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw Error('回答中断，请重试。');
      buffer += chunk.value;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        const data = JSON.parse(line);
        if (data.error) throw Error(data.error+' ('+data.code+')');
        if (data.done && data.text) return String(data.text);
        if (data.delta) update(text+=data.delta);
      }
    }
  } finally { await reader.cancel().catch(()=>{}); }
}

export default function Assistant(props:Props) {
  const [provider,select] = useState<Provider>('chatgpt');
  return <aside className="q-assistant" aria-label="AI 助手">
    <header><Sparkles size={18}/><strong>AI 助手</strong>
      <button className="quiet-button" onClick={props.close} aria-label="收起 AI 助手"><X size={17}/></button></header>
    <div className="q-providers">{providers.map(p=><button key={p} aria-pressed={provider===p} onClick={()=>select(p)}>{names[p]}</button>)}</div>
    {providers.map(p=><Conversation key={p} {...props} provider={p} visible={p===provider}/>)}
  </aside>;
}

function Conversation({provider,visible,quote,insert}:Props & {provider:Provider;visible:boolean}) {
  const [account,setAccount] = useState<Account>();
  const [models,setModels] = useState<AiModel[]>([]);
  const [model,setModel] = useState('');
  const [error,setError] = useState('');
  const [key,setKey] = useState('');
  const [busy,setBusy] = useState(false);
  const [loading,setLoading] = useState(false);
  const [login,setLogin] = useState('');
  const [version,reload] = useState(0);
  const [input,setInput] = useState<Chat['input']>([]);
  const [draft,setDraft] = useState('');
  const [answer,setAnswer] = useState('');
  const [sent,setSent] = useState('');
  const [notice,setNotice] = useState('');
  const [history,setHistory] = useState<string[]>();
  const [archiving,setArchiving] = useState(false);
  const controller = useRef<AbortController>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const gpt = provider==='chatgpt';
  const connected = account?.status==='connected';
  const ready = connected && (!gpt || account.sharing);
  const pending = account?.status==='connecting';
  useEffect(()=>()=>controller.current?.abort(),[]);
  useEffect(()=>{
    if (!visible) {setKey('');return;}
    const stop = new AbortController();
    let timer:number|undefined;
    async function check() {
      setLoading(true);
      try {
        const state = await post<Account>('status',{provider},stop.signal);
        if (stop.signal.aborted) return;
        setAccount(state);
        if (state.status==='connecting') {timer=window.setTimeout(check,1600);return;}
        setLogin('');
        if (state.loginError) setError('授权未完成，请重试。('+state.loginError+')');
        if (state.status==='connected' && (!gpt||state.sharing)) {
          const list = await post<AiModel[]>('models',{provider},stop.signal);
          if (stop.signal.aborted) return;
          setModels(list);
          setModel(old=>list.some(m=>m.slug===old)?old:(list.find(m=>m.slug==='deepseek-flash'||m.slug==='gpt-6-luna'||m.slug.includes('flash'))??list[0])?.slug??'');
          if (!list.length) setError('账号没有返回可用模型。');
        } else {setModels([]); setModel('');}
      } catch(e) { if (!stop.signal.aborted) setError(message(e)); }
      finally {if(!stop.signal.aborted)setLoading(false);}
    }
    setError('');
    void check();
    return ()=>{stop.abort();window.clearTimeout(timer);};
  },[provider,visible,version,gpt]);
  useEffect(()=>{if(scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight;},[answer,input,sent]);
  if (!visible) return null;

  async function archive(action:'list'|'save'|'read'|'delete',id?:string) {
    setArchiving(true);setError('');setNotice('');
    try {
      if(action==='save'){
        await post('history',{action,chat:{provider,model,input,title:input[0].content.slice(0,100)}});
        setNotice('已加密保存到本机，在「记录」中可恢复。');
      } else if(action==='read') {
        if((input.length||draft)&&!confirm('载入记录会替换当前对话及草稿，继续吗？'))return;
        const chat=await post<Chat>('history',{action,id,provider});
        setInput(chat.input);setDraft('');setHistory(undefined);
        if(models.some(m=>m.slug===chat.model))setModel(chat.model);
        setNotice('已载入本机记录。发送前请确认当前账号与模型。');
        return;
      } else if(action==='delete'){
        if(!confirm('永久删除这份本机对话记录？'))return;
        await post('history',{action,id,provider});
      }
      if(action==='list'||history)setHistory(await post<string[]>('history',{action:'list',provider}));
    }catch(e){setError(message(e));}finally{setArchiving(false);}
  }

  async function connect(path:string) {
    if (path==='disconnect' && !confirm('断开 '+names[provider]+' 并清除此面板中的对话？')) return;
    setError('');setLoading(true);
    const tab = path==='login'?window.open('about:blank','_blank'):null;
    if (tab) {tab.opener=null;tab.document.body.textContent='Q 正在打开 ChatGPT 官方授权页…';}
    try {
      if (path==='login') {
        const {url}=await post<{url:string}>('login',{reconsent:connected});
        setLogin(url);
        if(tab)tab.location.replace(url);
      } else {
        await post(path,path==='key'?{provider,key}:{provider});
        setKey('');
        if(path==='disconnect'){setInput([]);setDraft('');setAccount(undefined);setNotice('');}
      }
      reload(v=>v+1);
    } catch(e) {tab?.close();setError(message(e));}
    finally {setLoading(false);}
  }

  async function send() {
    if(!model||!draft.trim()||busy||!ready) return;
    const current = new AbortController();
    controller.current = current;
    const prompt=draft.trim();
    const next:Chat['input']=[...input.slice(-30),{role:'user',content:prompt}];
    setBusy(true);setSent(prompt);setDraft('');setError('');setNotice('');
    try {
      const text=await generate({provider,model,input:next},current.signal,setAnswer);
      setInput(old=>[...old,{role:'user',content:prompt},{role:'assistant',content:text}]);
    } catch(e){setError(current.signal.aborted?'生成已停止，问题已保留。':message(e));setDraft(prompt);}
    finally {setBusy(false);setSent('');setAnswer('');}
  }

  return <>
    <div className="q-account">
      <a href={sites[provider]} target="_blank" rel="noreferrer">打开官网 <ExternalLink size={12}/></a>
      {gpt && <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">管理用量</a>}
      <button disabled={busy||archiving} onClick={()=>history?setHistory(undefined):void archive('list')}>{history?'返回':'记录'}</button>
      {!!input.length && <button disabled={busy||archiving} onClick={()=>void archive('save')}>保存对话</button>}
      {connected && <button disabled={busy||loading} onClick={()=>void connect('disconnect')}>断开</button>}
    </div>
    {history && <div className="q-thread"><h3>本机记录 · {names[provider]}</h3>
      <p>仅手动保存的对话会留在本机。点击时间载入。</p>
      {!history.length && <small>还没有保存对话。</small>}
      {history.map(id=><div key={id} className="q-options">
        <button disabled={archiving} onClick={()=>void archive('read',id)}>{new Date(Number(id.slice(0,13))).toLocaleString()}</button>
        <button disabled={archiving} onClick={()=>void archive('delete',id)}>删除</button>
      </div>)}</div>}
    <div className="q-thread" hidden={!!history} ref={scroll}>
      {!account && loading && <p>检查本机连接…</p>}
      {pending && <div className="q-connect"><h3>等待官方授权</h3><p>请在新标签页完成登录，回到这里查看结果。</p>
        {login && <a href={login} target="_blank" rel="noreferrer">重新打开授权页</a>}
        <button onClick={()=>void connect('cancel')}>取消登录</button></div>}
      {account && !ready && !pending && <div className="q-connect">
        <BookOpen size={28}/><h3>{connected?'还需要套餐使用权限':'连接 '+names[provider]}</h3>
        {gpt ? <><p>通过官方页面授权使用 ChatGPT 套餐。这里的对话与官网历史独立。</p>
          <button className="q-primary" disabled={loading} onClick={()=>void connect('login')}>{connected?'重新授权':'Sign in with ChatGPT'}</button></> :
          <><p>官网账号可用上方链接。站内问答需要单独的 API 密钥，可能产生费用。密钥仅保存在本机，使用 Windows 用户加密。</p>
            <a href={provider==='deepseek'?'https://platform.deepseek.com/api_keys':'https://aistudio.google.com/apikey'} target="_blank" rel="noreferrer">前往官方密钥管理</a>
            <input aria-label="API 密钥" autoComplete="off" type="password" placeholder="API Key" value={key} onChange={e=>setKey(e.target.value)}/>
            <button className="q-primary" disabled={loading||!key.trim()} onClick={()=>void connect('key')}>加密保存并获取模型</button></>}
      </div>}
      {ready && !input.length && !busy && <div className="q-connect">
        <BookOpen size={26}/><h3>想从哪里开始？</h3>
        <p>{quote?'先引用资料，检查内容后再发送。':'可以粘贴一道题，或打开教材边读边问。'}</p>
        {['给我一点提示，先别给答案','一步步推导这个结论','围绕这段内容出三道自测题'].map(t=><button key={t} onClick={()=>setDraft(d=>d+(d?'\n':'')+t)}>{t}</button>)}
      </div>}
      {input.map(({role,content},i)=>role==='user'?<p className="q-question" key={i}>{content}</p>:
        <div key={i} className="q-answer"><Suspense fallback={content}><Preview text={content}/></Suspense>
          <button onClick={()=>void navigator.clipboard.writeText(content).then(()=>setNotice('已复制回答'),()=>setError('无法复制，请手动选择回答。'))}><Copy size={13}/> 复制</button>
          {insert && <button onClick={()=>{insert(content);setNotice('已追加到笔记草稿，请检查后保存。');}}>追加到笔记</button>}
        </div>)}
      {busy && <><p className="q-question">{sent}</p><p className="q-partial">{answer||'正在思考…'}</p></>}
    </div>
    {notice && <small role="status">{notice}</small>}
    {error && <div className="q-failure" role="alert">{error} <button disabled={loading} onClick={()=>reload(v=>v+1)}>刷新连接</button></div>}
    {ready && !history && <div className="q-compose">
      <div className="q-options">
        <select aria-label="AI 模型" disabled={busy||loading} value={model} onChange={e=>setModel(e.target.value)}>
          {!models.length && <option value="">{loading?'正在获取模型':'模型列表不可用'}</option>}
          {models.map(m=><option value={m.slug} key={m.slug}>{m.displayName}</option>)}
        </select>
        <button title="新对话" aria-label="新对话" disabled={busy} onClick={()=>{if(!input.length||confirm('清空本次对话？')){setInput([]);setDraft('');setNotice('');}}}><Plus size={16}/></button>
      </div>
      <textarea rows={3} aria-label="提问内容" maxLength={32000} disabled={busy} value={draft}
        onChange={e=>setDraft(e.target.value)} placeholder="输入问题，Shift + Enter 换行"
        onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();void send();}}}/>
      <div className="q-options">
        {quote && <button disabled={busy} onClick={()=>void quote().then(text=>{
          if(!text.trim())throw Error('未找到文字，请选择可复制的文本。');
          if(text.length+draft.length>31998)throw Error('引用过长，请缩短选区。');
          setDraft(d=>d+(d?'\n':'')+text+'\n');setError('');
        }).catch(e=>setError(message(e)))}>引用资料</button>}
        <small>{gpt?'使用 ChatGPT 套餐':'API 可能计费'}</small>
        <button className="q-primary" aria-label={busy?'停止生成':'发送问题'} disabled={!busy&&(!draft.trim()||!model||loading)} onClick={()=>busy?controller.current?.abort():void send()}>{busy?<Square size={15}/>:<ArrowUp size={16}/>}</button>
      </div>
      <small>发送至 {names[provider]} · 当前输入及最近 {Math.min(15,input.length/2)} 轮对话</small>
      {!!input.length && <small>收起后保留对话。关闭阅读器或刷新前请手动保存。</small>}
    </div>}
  </>;
}
