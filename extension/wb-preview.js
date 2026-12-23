(() => {
  const open = window.open;
  if (open.qrAutoPrintWb) return;

  const fetch = window.fetch;
  const orderEndpoint = 'https://marketplace.wildberries.ru/ns/image-gen/marketplace-remote-wh/api/v3/portal/images/orders/stickers';
  const supplyOrdersPath = /^\/ns\/marketplace-app\/marketplace-remote-wh\/api\/v3\/portal\/supplies\/[^/]+\/orders\/[^/]+$/;
  const maxPdfBytes = 2 * 1024 * 1024;
  const maxEncodedLength = Math.ceil(maxPdfBytes / 3) * 4;
  const previewWindowMs = 15_000;
  let orderClick;
  let portalSession;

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

  function getRequestOrder(body) {
    const { ids } = JSON.parse(body);
    if (!Array.isArray(ids) || ids.length !== 1) return null;
    return typeof ids[0] === 'string' || Number.isSafeInteger(ids[0]) ? String(ids[0]) : null;
  }

  async function getStickerPdf(response, matched = true) {
    if (!response.ok || Number(response.headers.get('Content-Length')) > maxEncodedLength + 4096) return null;
    const copy = response.clone();
    if (!await matched) return null;
    const result = await copy.json();
    const file = (result?.result ?? result?.data ?? result)?.file;
    return typeof file === 'string' && file.length <= maxEncodedLength && file.startsWith('JVBERi0')
      ? file : null;
  }

  function rememberPortalSession(input, options) {
    try {
      const request = input instanceof Request ? input : null;
      const url = new URL(request?.url ?? input, location.href);
      if (url.origin !== 'https://marketplace.wildberries.ru' || !supplyOrdersPath.test(url.pathname) ||
          String(options?.method ?? request?.method ?? 'GET').toUpperCase() !== 'GET' ||
          (options?.credentials ?? request?.credentials) !== 'include') return;
      // Reuse the current seller context only in this page and only for the WB sticker endpoint.
      portalSession = { page: location.href, headers: new Headers(options?.headers ?? request?.headers) };
    } catch {
      // The portal's own fetch still runs.
    }
  }

  window.addEventListener('qr-autoprint:wb-mark-printed', async (event) => {
    if (event.target !== window || portalSession?.page !== location.href ||
        typeof event.detail !== 'string' || event.detail.length > 256) return;
    try {
      const { orderId, clickId } = JSON.parse(event.detail) || {};
      if (typeof clickId !== 'string' || clickId.length !== 36 ||
          typeof orderId !== 'string' || !/^[1-9]\d{0,18}$/.test(orderId)) return;
      const session = portalSession;
      const id = Number(orderId);
      const headers = new Headers(session.headers);
      for (const name of ['if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if-range', 'range']) {
        headers.delete(name);
      }
      headers.set('Content-Type', 'application/json');
      const response = await fetch(orderEndpoint, {
        method: 'POST', credentials: 'include', redirect: 'error', headers,
        body: JSON.stringify({ ids: [Number.isSafeInteger(id) ? id : orderId] }),
        signal: AbortSignal.timeout(previewWindowMs)
      });
      if (!await getStickerPdf(response) || location.href !== session.page) return;
      window.dispatchEvent(new CustomEvent('qr-autoprint:wb-marked-printed', {
        detail: JSON.stringify({ orderId, clickId })
      }));
    } catch {
      // Keep WB's existing indicator if the portal could not confirm the update.
    }
  });

  window.fetch = function (input, options) {
    rememberPortalSession(input, options);
    const click = orderClick;
    const waitingForPreview = click && !click.response && Date.now() < click.expires;
    const body = waitingForPreview ? readOrderRequest(input, options) : null;
    const pending = Reflect.apply(fetch, this, arguments);
    if (!body) return pending;
    const orderId = body.then(getRequestOrder).catch(() => null);
    click.response = pending.then((response) =>
      getStickerPdf(response, orderId.then((id) => id === click.orderId))).catch(() => null);
    return pending;
  };

  async function readPreviewBytes(url) {
    const response = await fetch(url);
    if (!response.ok || Number(response.headers.get('Content-Length')) > maxPdfBytes) return null;
    const blob = await response.blob();
    return blob.size <= maxPdfBytes ? new Uint8Array(await blob.arrayBuffer()) : null;
  }

  function matchesPdf(bytes, file) {
    if (!bytes || !file) return false;
    const expected = atob(file);
    return bytes.length === expected.length && bytes.every((value, index) => value === expected.charCodeAt(index));
  }

  async function offerOrderPreview(click, url) {
    if (!click?.response || Date.now() >= click.expires) return;
    try {
      // Reading starts before the portal can revoke the URL.
      const [file, bytes] = await Promise.all([click.response, readPreviewBytes(url)]);
      if (orderClick !== click || Date.now() >= click.expires ||
          !matchesPdf(bytes, file)) return;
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
