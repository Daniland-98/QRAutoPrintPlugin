async function readPdfBlob(url, maxBytes) {
  const response = await fetch(url);
  if (!response.ok || !/^application\/pdf(?:;|$)/i.test(response.headers.get('Content-Type') || '')) return null;
  if (Number(response.headers.get('Content-Length')) > maxBytes) return null;
  const blob = await response.blob();
  if (blob.size < 5 || blob.size > maxBytes || await blob.slice(0, 5).text() !== '%PDF-') return null;
  const urlData = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
  return urlData.split(',')[1];
}
