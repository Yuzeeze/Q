export async function readChatStream(body: NonNullable<Response['body']>, onTextSoFar: (text: string) => void): Promise<string> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let text = '';
  let first = true;
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    frame = undefined;
    onTextSoFar(text);
  };
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('回答中断，请重试。');
      buffer += chunk.value;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const data = JSON.parse(line);
        if (data.error) throw new Error(data.error + ' (' + data.code + ')');
        if (data.done && data.text) return String(data.text);
        if (data.delta) {
          text += data.delta;
          if (!first && timer === undefined && frame === undefined) {
            if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(flush);
            else timer = setTimeout(flush, 16);
          }
        }
      }
      if (first && text) {
        first = false;
        flush();
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
    await reader.cancel().catch(() => {});
  }
}
