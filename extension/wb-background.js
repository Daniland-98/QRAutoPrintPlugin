const WB_ORIGIN = 'https://seller.wildberries.ru';
const WB_PREVIEW_WINDOW_MS = 15_000;
const WB_PDF_LIMIT_BYTES = 2 * 1024 * 1024;
const wbClicks = new Map();
const wbPreviews = new Map();
const wbLivePreviews = new Map();
const wbApiClicks = new Set();
const WB_ORDER_ID = /^[1-9]\d{0,18}$/;
const WB_BLANK_PREVIEW = /^about:blank#qr-autoprint-wb-[\da-f-]{36}$/;
let wbTokenPort;

async function updateWbTokenStatus() {
  const response = await callHost({ command: 'wb-token-status' });
  const available = response?.ok === true && response.available === true;
  await chrome.storage.local.set({ wbTokenAvailable: available });
  return { ...response, available };
}

function openWbTokenSettings() {
  if (wbTokenPort) return;
  const port = chrome.runtime.connectNative(HOST_NAME);
  wbTokenPort = port;
  port.onMessage.addListener((response) => {
    void chrome.storage.local.set({ wbTokenAvailable: response?.ok === true && response.available === true });
  });
  port.onDisconnect.addListener(() => {
    wbTokenPort = undefined;
    if (chrome.runtime.lastError) void updateWbTokenStatus().catch(console.error);
  });
  port.postMessage({ command: 'wb-token-settings' });
}

function isWbUrl(value) {
  try {
    return new URL(value).origin === WB_ORIGIN;
  } catch {
    return false;
  }
}

function isWbBlob(value) {
  return typeof value === 'string' && value.startsWith('blob:') && isWbUrl(value);
}

function isWbPreviewKey(value) {
  return typeof value === 'string' && value.length <= 256 && (WB_BLANK_PREVIEW.test(value) || isWbBlob(value));
}

async function attachWbTab(tabId) {
  const target = { tabId };
  await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['wb-preview.js'] });
  await chrome.scripting.executeScript({ target, files: ['content-status.js', 'wb-content.js'] });
}

function matchWbPreview(preview) {
  const click = wbClicks.get(preview.key);
  if (!click || click.tabId !== preview.sourceTabId || !preview.url ||
      preview.timeStamp < click.time || Date.now() - click.time > WB_PREVIEW_WINDOW_MS) return;
  wbClicks.delete(preview.key);
  wbPreviews.delete(preview.tabId);
  wbLivePreviews.set(preview.tabId, preview);
  void processWbPreview(click, preview);
}

async function processWbPreview(click, preview) {
  const { tabId, url } = preview;
  let queued = false;
  try {
    const { enabled, mode, printer, chromeProfile } = await getPrintSettings();
    if (!enabled || mode !== 'windows' || wbLivePreviews.get(tabId) !== preview) return;
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: click.tabId, documentIds: [click.documentId] },
      func: readPdfBlob,
      args: [url, WB_PDF_LIMIT_BYTES]
    });
    if (wbLivePreviews.get(tabId) !== preview) return;
    if (!result?.result) throw new Error('WB preview did not contain a supported PDF.');
    enqueuePrint({ ...click, mode, printer, chromeProfile }, {
      pdf: result.result, preview, apiFallback: click.apiFallback
    });
    queued = true;
  } catch {
    if (wbLivePreviews.get(tabId) === preview) {
      await sendStatus(click, 'Не удалось прочитать PDF стикера WB. Он открыт в предпросмотре Chrome.', true);
    }
  } finally {
    if (!queued && wbLivePreviews.get(tabId) === preview) wbLivePreviews.delete(tabId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url === chrome.runtime.getURL('popup.html')) {
    if (message.type === 'wb-token-status') {
      updateWbTokenStatus().then(respond, () => respond({ ok: false, available: false }));
      return true;
    }
    if (message.type === 'wb-token-open') {
      try {
        openWbTokenSettings();
        respond({ ok: true });
      } catch {
        respond({ ok: false });
      }
    }
    return;
  }

  if (sender.frameId !== 0 || !sender.tab || !sender.documentId || !isWbUrl(sender.url)) return;
  if (!Number.isSafeInteger(message.time) || Math.abs(Date.now() - message.time) > 5000) return;
  if (message.type === 'wb-api-click') {
    if (typeof message.orderId !== 'string' || !WB_ORDER_ID.test(message.orderId) ||
        typeof message.clickId !== 'string' || message.clickId.length !== 36) return;
    const click = { tabId: sender.tab.id, documentId: sender.documentId, time: message.time };
    const key = click.documentId + ':' + message.clickId;
    if (wbApiClicks.has(key)) {
      respond({ ok: true });
      return;
    }
    wbApiClicks.add(key);
    setTimeout(() => wbApiClicks.delete(key), 10_000);
    getPrintSettings({ wbSource: 'preview', wbTokenAvailable: false, wbStickerSize: '', wbPrintOnRowMenu: false }).then((settings) => {
      if (!settings.enabled || settings.mode !== 'windows'
          || settings.wbSource !== 'api' || !settings.wbTokenAvailable
          || (message.fromRowMenu === true && settings.wbPrintOnRowMenu !== true)) return { ok: false };
      enqueuePrint({ ...click, mode: settings.mode, printer: settings.printer, chromeProfile: settings.chromeProfile }, {
        orderId: message.orderId,
        stickerSize: ['40x30', '58x40'].includes(settings.wbStickerSize) ? settings.wbStickerSize : '',
        fromRowMenu: message.fromRowMenu === true
      });
      return { ok: true };
    }).then(respond, () => respond({ ok: false }));
    return true;
  }
  if (message.type !== 'wb-label-click' || !isWbPreviewKey(message.previewKey)) return;
  const key = message.previewKey;
  if (wbClicks.has(key)) return;
  const click = {
    tabId: sender.tab.id, documentId: sender.documentId, time: message.time,
    apiFallback: message.apiFallback === true
  };
  wbClicks.set(key, click);
  for (const preview of wbPreviews.values()) {
    if (preview.key === key) matchWbPreview(preview);
  }
  setTimeout(async () => {
    if (wbClicks.get(key) !== click) return;
    wbClicks.delete(key);
    const { enabled, mode } = await getPrintSettings().catch(() => ({}));
    if (enabled && mode === 'windows') {
      await sendStatus(click, 'Не удалось связать предпросмотр WB с нажатием. Проверьте открытый PDF.', true);
    }
  }, WB_PREVIEW_WINDOW_MS);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceFrameId, sourceTabId, tabId, timeStamp, url }) => {
  if (sourceFrameId !== 0 || !isWbPreviewKey(url)) return;
  const preview = { sourceTabId, tabId, timeStamp, key: url };
  wbPreviews.set(tabId, preview);
  setTimeout(() => {
    if (wbPreviews.get(tabId) === preview) wbPreviews.delete(tabId);
  }, WB_PREVIEW_WINDOW_MS);
});

chrome.webNavigation.onCommitted.addListener(({ frameId, tabId, url }) => {
  if (frameId !== 0) return;
  if (wbLivePreviews.get(tabId)?.url !== url) wbLivePreviews.delete(tabId);
  const preview = wbPreviews.get(tabId);
  if (!preview || (url === preview.key && WB_BLANK_PREVIEW.test(url))) return;
  if (!preview.url && isWbBlob(url) && (preview.key === url || WB_BLANK_PREVIEW.test(preview.key))) {
    preview.url = url;
    matchWbPreview(preview);
  } else {
    wbPreviews.delete(tabId);
  }
});

chrome.webNavigation.onBeforeNavigate.addListener(({ frameId, tabId, url }) => {
  if (frameId !== 0) return;
  if (url !== wbLivePreviews.get(tabId)?.url) wbLivePreviews.delete(tabId);
  const preview = wbPreviews.get(tabId);
  if (preview?.url && url !== preview.url) wbPreviews.delete(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  wbPreviews.delete(tabId);
  wbLivePreviews.delete(tabId);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.enabled?.newValue === false || 'mode' in changes)) {
    wbClicks.clear();
    wbPreviews.clear();
    wbLivePreviews.clear();
  }
});
