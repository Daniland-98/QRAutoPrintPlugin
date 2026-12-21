(() => {
  const runtime = chrome.runtime;
  if (!runtime?.id || globalThis.ozonLabelRuntime === runtime) return;
  globalThis.ozonLabelRuntime = runtime;

  let toast;
  let dismissTimer;

  function showStatus(message, failed) {
    if (!document.body) return;
    if (!toast?.isConnected) {
      toast = document.createElement('div');
      toast.style.cssText = 'all: initial; position: fixed; bottom: 24px; right: 24px; z-index: 2147483647';
      const notice = document.createElement('div');
      notice.setAttribute('role', 'status');
      notice.style.cssText = 'max-width: 340px; padding: 12px 16px; border-radius: 8px; color: white; font: 14px/1.45 system-ui; box-shadow: 0 4px 16px #0003';
      toast.attachShadow({ mode: 'open' }).append(notice);
      document.body.append(toast);
    }

    const notice = toast.shadowRoot.firstChild;
    notice.style.background = failed ? '#932525' : '#24415d';
    notice.textContent = message;
    clearTimeout(dismissTimer);
    dismissTimer = setTimeout(() => toast?.remove(), failed ? 9000 : 3500);
  }

  function getPostingNumber(row) {
    if (!row) return null;
    const text = row.innerText.replace(/[\u200B\u200E\u200F]/g, '')
      .replace(/\s*[-\u2010\u2011\u2013\u2212]\s*/g, '-');
    const numbers = new Set(text.match(/(?<![\d-])\d{5,20}-\d{1,20}-\d{1,20}(?![\d-])/g) || []);
    return numbers.size === 1 ? numbers.values().next().value : null;
  }

  async function onLabelClick(event) {
    if (!event.isTrusted || event.detail > 1 || !(event.target instanceof Element)) return;
    const button = event.target.closest('button');
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
    if (!button.closest('td[data-widget^="fbs-table-column-actions-"]')) return;
    if (button.textContent.trim() !== 'Этикетка') return;
    const format = button.title.match(/\b(\d+)\s*[xх×]\s*(\d+)\b/iu);
    if (format && (format[1] !== '58' || format[2] !== '40')) return;

    const time = Date.now();
    const postingNumber = getPostingNumber(button.closest('tr'));
    try {
      await chrome.runtime.sendMessage({ type: 'label-click', time, postingNumber });
    } catch (error) {
      if (/context invalidated/i.test(error?.message || '')) {
        document.removeEventListener('click', onLabelClick, true);
        return;
      }
      showStatus('Обновите страницу Ozon, чтобы подключить расширение.', true);
    }
  }

  document.addEventListener('click', onLabelClick, { capture: true });
  runtime.onMessage.addListener((message) => {
    if (message.type === 'print-status') showStatus(message.text, message.failed);
  });
})();
