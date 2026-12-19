export async function prepareImage(source: File | HTMLCanvasElement) {
  if (source instanceof File && (!/^image\/(png|jpeg|webp)$/i.test(source.type) || source.size > 20*1024*1024))
    throw Error('请选择 20 MB 以内的 PNG、JPEG 或 WebP 图片。');
  const bitmap = source instanceof File ? await createImageBitmap(source) : source;
  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, 2400 / Math.max(bitmap.width,bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
    for (const quality of [1,.93,.8,.65]) {
      const data = quality === 1 ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg',quality);
      if (data.startsWith('data:image/') && data.length <= 2800000) return data;
    }
    throw Error('图片过大，请裁剪后重试。');
  } finally {
    canvas.width = canvas.height = 0;
    if (bitmap instanceof ImageBitmap) bitmap.close();
  }
}
