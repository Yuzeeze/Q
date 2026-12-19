import { memo, useLayoutEffect, useRef, useState, type ComponentType } from 'react';

import type { StudioCard } from '../../../shared/studio.ts';

// Card callbacks capture the current model, course and attachment state.
// Forward them to the latest committed render while keeping memoized props stable.

export function isolateCard<P extends {card:StudioCard}>(Component: ComponentType<P>) {
  const Body = memo(Component);
  return function CardBoundary({defer, ...rest}:P & {defer:boolean}) {
    const props=rest as unknown as P;
    const [visited,setVisited]=useState(!defer);
    const slot=useRef<HTMLElement>(null);
    // Once mounted, keep the actual DOM for drafts, highlights, selections
    // and scroll offsets. CSS skips painting it when it leaves the viewport.
    useLayoutEffect(()=>{
      if (!defer) { setVisited(true); return; }
      if (visited || !slot.current) return;
      const observer=new IntersectionObserver(entries=>{
        if (entries.some(entry=>entry.isIntersecting)) setVisited(true);
      },{rootMargin:'500px'});
      observer.observe(slot.current);
      return ()=>observer.disconnect();
    },[visited,defer]);
    const current=useRef(props);
    const handlers=useRef(new Map<string, (...args:unknown[])=>unknown>());
    useLayoutEffect(()=>{ current.current=props; });
    const next={...props};
    for (const name of Object.keys(props)) {
      const key=name as keyof P;
      if (typeof props[key] !== 'function') continue;
      if (!handlers.current.has(name)) {
        handlers.current.set(name,(...args) => {
          const fn=current.current[key];
          if (typeof fn === 'function') return fn(...args);
        });
      }
      next[key]=handlers.current.get(name) as P[keyof P];
    }
    const {frame,id}=props.card;
    if (!visited && defer) return (
      <section ref={slot} className="studio-window studio-card-placeholder" aria-hidden="true"
        data-studio-card={id} style={{left:frame.x,top:frame.y,width:frame.w,height:frame.h,zIndex:frame.z}}/>
    );
    return <Body {...next}/>;
  };
}
