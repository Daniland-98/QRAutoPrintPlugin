(() => {
  const runtime = chrome.runtime;
  if (!runtime?.id || globalThis.labelStatus?.runtime === runtime) return;

  let toast;
  let dismissTimer;
  function show(text, failed) {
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
    notice.textContent = text;
    clearTimeout(dismissTimer);
    dismissTimer = setTimeout(() => toast?.remove(), failed ? 9000 : 3500);
  }

  globalThis.labelStatus = { runtime, show };
  runtime.onMessage.addListener(({ type, text, failed }) => {
    if (type === 'print-status') show(text, failed);
  });
})();
