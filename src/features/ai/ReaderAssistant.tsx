import { lazy, Suspense, useState, useEffect } from 'react';
import { isPagesDemo } from '../../services/api.ts';

const Assistant = lazy(()=>import('./Assistant.tsx'));
export function ReaderAssistant({open,close,quote,insert,pageImage}:{pageImage?:()=>HTMLCanvasElement|null;open:boolean;close:()=>void;quote?:()=>Promise<string>;insert?:(text:string)=>void}) {
  const [visited, setVisited] = useState(false);
  useEffect(() => { if (open) setVisited(true); }, [open]);
  if (isPagesDemo || (!open && !visited)) return null;
  return <div className="ai-slot" hidden={!open}><Suspense fallback={<p>加载 AI 助手…</p>}><Assistant pageImage={pageImage} close={close} quote={quote} insert={insert}/></Suspense></div>;
}
