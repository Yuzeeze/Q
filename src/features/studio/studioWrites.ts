import type { StudioState } from '../../../shared/studio.ts';
import { api } from '../../services/api.ts';

// Serialize by course across unmounts. A waiting snapshot can be superseded,
// but its callers only complete once the replacement has reached disk.
export function createStudioWrites(write: (state: StudioState) => Promise<unknown>) {
  type Batch = { state: StudioState; done: Promise<void>; resolve: () => void; reject: (error:unknown) => void };
  const queues = new Map<string, { active: Batch; waiting?: Batch }>();
  async function drain(id:string) {
    const queue=queues.get(id)!;
    while (true) {
      const batch=queue.active;
      try { await write(batch.state); batch.resolve(); }
      catch (error) { batch.reject(error); }
      if (!queue.waiting) break;
      queue.active=queue.waiting;
      queue.waiting=undefined;
    }
    queues.delete(id);
  }
  return {
    enqueue(state:StudioState) {
      const queue=queues.get(state.courseId);
      if (queue?.waiting) {
        queue.waiting.state=state;
        return queue.waiting.done;
      }
      const pending=Promise.withResolvers<void>();
      const batch={state,done:pending.promise,resolve:pending.resolve,reject:pending.reject};
      if (queue) queue.waiting=batch;
      else {
        queues.set(state.courseId,{active:batch});
        void drain(state.courseId);
      }
      return batch.done;
    },
    pending(id:string) {
      const queue=queues.get(id);
      return (queue?.waiting ?? queue?.active)?.done;
    },
    async flush() {
      while (queues.size) await Promise.all(Array.from(queues.values(),q=>(q.waiting ?? q.active).done));
    },
    get busy(){return queues.size>0;},
  };
}
export const studioWrites=createStudioWrites(state=>api('/api/studio/save','POST',{state}));
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload',event=>{
    window.dispatchEvent(new Event('q-flush-studio'));
    if (studioWrites.busy) { event.preventDefault(); event.returnValue=true; }
  });
  window.addEventListener('q-before-close',event=>{
    window.dispatchEvent(new Event('q-flush-studio'));
    (event as CustomEvent<Promise<void>[]>).detail.push(studioWrites.flush());
  });
}
