(() => {
  const runtime = chrome.runtime;
  if (!runtime?.id || globalThis.ozonLabelRuntime === runtime) return;
  globalThis.ozonLabelRuntime = runtime;

  const pendingLabels = new Map();
  const downloadOnRetry = new Set();
  const labelWindowMs = 60_000;
  let enabled = false;
  let enabledChanged = false;

  function setEnabled(value) {
    enabled = value === true;
    if (!enabled) {
      pendingLabels.clear();
      downloadOnRetry.clear();
    }
  }

  function getPostingNumber(row) {
    if (!row) return null;
    const text = row.innerText.replace(/[\u200B\u200E\u200F]/g, '')
      .replace(/\s*[-\u2010\u2011\u2013\u2212]\s*/g, '-');
    const numbers = new Set(text.match(/(?<![\d-])\d{5,20}-\d{1,20}-\d{1,20}(?![\d-])/g) || []);
    return numbers.size === 1 ? numbers.values().next().value : null;
  }

  async function onLabelClick(event) {
    if (!chrome.runtime?.id || !enabled || !event.isTrusted || !(event.target instanceof Element)) return;
    const button = event.target.closest('button');
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
    if (!button.closest('td[data-widget^="fbs-table-column-actions-"]')) return;
    if (button.textContent.trim() !== 'Этикетка') return;
    const format = button.title.match(/\b(\d+)\s*[xх×]\s*(\d+)\b/iu);
    if (format && (format[1] !== '58' || format[2] !== '40')) return;

    const time = Date.now();
    const postingNumber = getPostingNumber(button.closest('tr'));
    if (event.detail > 1) {
      if (postingNumber && pendingLabels.has(postingNumber)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    const clickId = crypto.randomUUID();
    try {
      const recorded = chrome.runtime.sendMessage({ type: 'label-click', time, postingNumber, clickId });
      if (postingNumber) {
        const previous = pendingLabels.get(postingNumber);
        if (previous && !previous.claimedUrl) {
          void runtime.sendMessage({ type: 'ozon-label-cancel', clickId: previous.clickId }).catch(() => {});
        }
        const download = downloadOnRetry.delete(postingNumber);
        const click = { clickId, recorded, time, download };
        pendingLabels.set(postingNumber, click);
        setTimeout(() => {
          if (pendingLabels.get(postingNumber) === click) pendingLabels.delete(postingNumber);
        }, labelWindowMs);
      }
      await recorded;
    } catch (error) {
      if (/context invalidated/i.test(error?.message || '')) {
        document.removeEventListener('click', onLabelClick, true);
        return;
      }
      globalThis.labelStatus.show('Обновите страницу Ozon, чтобы подключить расширение.', true);
    }
  }

  async function submitPdf(click, postingNumber, filename, url) {
    try {
      // Start reading before the website can revoke its temporary URL.
      const pdf = await readPdfBlob(url, 2 * 1024 * 1024);
      if (!pdf || !(await click.recorded)?.ok) throw new Error('Ozon label could not be read.');
      const response = await chrome.runtime.sendMessage({
        type: 'ozon-label-pdf', clickId: click.clickId, filename, pdf
      });
      if (!response?.ok) throw new Error('Ozon label could not be queued.');
    } catch {
      if (pendingLabels.get(postingNumber) !== click) return;
      pendingLabels.delete(postingNumber);
      downloadOnRetry.add(postingNumber);
      try {
        await chrome.runtime.sendMessage({ type: 'ozon-label-cancel', clickId: click.clickId });
      } catch {
        // The extension may have been reloaded while the PDF was being read.
      }
      globalThis.labelStatus.show('Не удалось передать PDF напрямую. Нажмите «Этикетка» ещё раз, чтобы использовать штатную загрузку.', true);
    }
  }

  function onPdfOffered(event) {
    if (!enabled || !chrome.runtime?.id || !event.cancelable || event.target !== window ||
        typeof event.detail !== 'string' || event.detail.length > 512) return;
    let data;
    try { data = JSON.parse(event.detail); } catch { return; }
    if (typeof data?.filename !== 'string' || typeof data?.url !== 'string' ||
        !data.url.startsWith(`blob:${location.origin}/`)) return;
    const postingNumber = /^posting-label-(\d{5,20}-\d{1,20}-\d{1,20})\.pdf$/i.exec(data.filename)?.[1];
    const click = pendingLabels.get(postingNumber);
    if (!click || Date.now() - click.time > labelWindowMs) return;
    if (click.claimedUrl) {
      if (click.claimedUrl === data.url) event.preventDefault();
      return;
    }
    click.claimedUrl = data.url;
    if (!click.download) event.preventDefault();
    if (click.download) {
      void click.recorded.then((response) => {
        if (response?.ok && pendingLabels.get(postingNumber) === click) {
          return chrome.runtime.sendMessage({
            type: 'ozon-label-download', clickId: click.clickId, filename: data.filename, url: data.url
          });
        }
      }).catch(() => {});
      return;
    }
    void submitPdf(click, postingNumber, data.filename, data.url);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && 'enabled' in changes) {
      enabledChanged = true;
      setEnabled(changes.enabled.newValue ?? true);
    }
  });
  void chrome.storage.local.get({ enabled: true }).then((settings) => {
    if (!enabledChanged) setEnabled(settings.enabled);
  }).catch(() => {});
  window.addEventListener('qr-autoprint:ozon-pdf', onPdfOffered);
  document.addEventListener('click', onLabelClick, { capture: true });
})();
