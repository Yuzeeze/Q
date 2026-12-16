/** CodeMirror offsets refer to LF-normalized text. Ignore ATX headings inside fenced examples. */
export function headingAt(source: string, offset: number) {
  const end = source.indexOf('\n', offset);
  let heading: string | undefined;
  let fence = '';
  for (const line of source.slice(0, end < 0 ? undefined : end).split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const match = /^ {0,3}#{1,6}[ \t]+(.+)$/u.exec(line);
    if (match) heading = match[1].replace(/\s+#+\s*$/u,'').trim().slice(0,160);
  }
  return heading;
}
