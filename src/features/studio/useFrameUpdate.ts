import { useLayoutEffect, useRef } from 'react';

export function useFrameUpdate<T>(apply: (next:T)=>void) {
  const pending = useRef<T | undefined>(undefined);
  const frame = useRef<number | undefined>(undefined);
  function flush() {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    if (pending.current !== undefined) apply(pending.current);
    pending.current = undefined;
  }
  useLayoutEffect(() => () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    pending.current = undefined;
  }, []);
  function schedule(value:T) {
    pending.current = value;
    frame.current ??= requestAnimationFrame(flush);
  }
  return {schedule, flush, pending};
}
