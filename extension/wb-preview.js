(() => {
  const open = window.open;
  if (open.qrAutoPrintWb) return;

  const fetch = window.fetch;
  const orderEndpoint = 'https://marketplace.wildberries.ru/ns/image-gen/marketplace-remote-wh/api/v3/portal/images/orders/stickers';
  const maxPdfBytes = 2 * 1024 * 1024;
  const maxEncodedLength = Math.ceil(maxPdfBytes / 3) * 4;
  const previewWindowMs = 15_000;
  let orderClick;

  window.addEventListener('qr-autoprint:wb-order-click', (event) => {
    if (event.target !== window || typeof event.detail !== 'string' || event.detail.length > 256) return;
    let data;
    try { data = JSON.parse(event.detail); } catch { return; }
    orderClick = undefined;
    if (typeof data?.clickId !== 'string' || typeof data.orderId !== 'string' || !/^[1-9]\d{0,18}$/.test(data.orderId)) return;
    const click = { clickId: data.clickId, orderId: data.orderId, expires: Date.now() + previewWindowMs };
    orderClick = click;
    setTimeout(() => {
      if (orderClick === click) orderClick = undefined;
    }, previewWindowMs);
  });

  function readOrderRequest(input, options) {
    try {
      const request = input instanceof Request ? input : null;
      const url = new URL(request?.url ?? input, location.href);
      if (url.origin + url.pathname !== orderEndpoint ||
          String(options?.method ?? request?.method).toUpperCase() !== 'POST') return null;
      if (typeof options?.body === 'string') return Promise.resolve(options.body);
      if (request && options?.body == null) return request.clone().text();
    } catch {
      // The portal's request is still handled by the original fetch.
    }
    return null;
  }

  window.fetch = function (input, options) {
    const click = orderClick;
    const requestBody = click && !click.response && Date.now() < click.expires ? readOrderRequest(input, options) : null;
    const pending = Reflect.apply(fetch, this, arguments);
    if (requestBody) {
      click.response = pending.then(async (response) => {
        if (!response.ok || Number(response.headers.get('Content-Length')) > maxEncodedLength + 4096) return null;
        const copy = response.clone();
        const { ids } = JSON.parse(await requestBody);
        if (!Array.isArray(ids) || ids.length !== 1) return null;
        const id = ids[0];
        if (!(typeof id === 'string' || Number.isSafeInteger(id)) || String(id) !== click.orderId) return null;
        const result = await copy.json();
        const file = (result?.result ?? result?.data ?? result)?.file;
        return typeof file === 'string' && file.length <= maxEncodedLength && file.startsWith('JVBERi0')
          ? file : null;
      }).catch(() => null);
    }
    return pending;
  };

  async function offerOrderPreview(click, url) {
    if (!click?.response || Date.now() >= click.expires) return;
    try {
      // Reading starts before the portal can revoke the URL.
      const [file, response] = await Promise.all([click.response, fetch(url)]);
      if (!file || !response.ok || Number(response.headers.get('Content-Length')) > maxPdfBytes) return;
      const blob = await response.blob();
      const expected = atob(file);
      if (blob.size > maxPdfBytes || blob.size !== expected.length) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (orderClick !== click || Date.now() >= click.expires ||
          !bytes.every((value, index) => value === expected.charCodeAt(index))) return;
      orderClick = undefined;
      window.dispatchEvent(new CustomEvent('qr-autoprint:wb-preview', {
        cancelable: true, detail: JSON.stringify({ key: url, clickId: click.clickId })
      }));
    } catch {
      // Let the portal's preview remain available for manual printing.
    }
  }

  window.open = function (url, target) {
    const click = window.event;
    const blob = typeof url === 'string' && url.startsWith('blob:' + location.origin + '/');
    const blank = (url == null || url === '' || url === 'about:blank') &&
      (!target || (typeof target === 'string' && target.toLowerCase() === '_blank'));
    if (!blob && !blank) return Reflect.apply(open, this, arguments);

    if (click?.type === 'click' && click.isTrusted) {
      // Keep a blank tab opened by the click identifiable while WB prepares its PDF.
      const key = blank ? 'about:blank#qr-autoprint-wb-' + crypto.randomUUID() : url;
      const unclaimed = window.dispatchEvent(new CustomEvent('qr-autoprint:wb-preview', {
        cancelable: true, detail: JSON.stringify({ key, timeStamp: click.timeStamp })
      }));
      if (!unclaimed) {
        orderClick = undefined;
        const args = [...arguments];
        if (blank) args[0] = key;
        return Reflect.apply(open, this, args);
      }
    }

    if (blob) void offerOrderPreview(orderClick, url);
    return Reflect.apply(open, this, arguments);
  };
  window.open.qrAutoPrintWb = true;
})();
