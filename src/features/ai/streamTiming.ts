// Keep a small local history of numeric timings only. No prompts or identifiers.
export type AiStep = 'connection' | 'models' | 'responseHeaders' | 'firstDelta' | 'parse' | 'nextPaint';
const samples: Record<AiStep,number[]> = {
  connection:[], models:[], responseHeaders:[], firstDelta:[], parse:[], nextPaint:[],
};
export function recordAiTiming(step:AiStep,ms:number) {
  const values=samples[step];
  values.push(ms);
  if(values.length>64) values.shift();
}
export function aiTimings() {
  return structuredClone(samples);
}
