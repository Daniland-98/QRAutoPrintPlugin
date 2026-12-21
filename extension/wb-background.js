const WB_ORIGIN = 'https://seller.wildberries.ru';
const WB_PREVIEW_WINDOW_MS = 15_000;
const WB_PDF_LIMIT_BYTES = 2 * 1024 * 1024;
const wbClicks = new Map();
const wbEarlyPreviews = new Map();
const wbLivePreviews = new Map();
const WB_ORDER_ID = /^[1-9]\d{0,18}$/;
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
  return value?.startsWith('blob:') && isWbUrl(value);
}

function attachWbTab(tabId) {
  return chrome.scripting.executeScript({ target: { tabId }, files: ['content-status.js', 'wb-content.js'] });
}

function assignWbPreview(click, preview) {
  if (preview.timeStamp < click.time || preview.timeStamp - click.time > WB_PREVIEW_WINDOW_MS) return;
  if (click.previewTabId !== undefined && click.previewTabId !== preview.tabId) {
    wbClicks.delete(click.tabId);
    return;
  }
  click.previewTabId = preview.tabId;
  if (isWbBlob(preview.url)) click.previewUrl = preview.url;
  if (preview.committedUrl) onWbPreviewNavigation({ frameId: 0, tabId: preview.tabId, url: preview.committedUrl });
}

async function processWbPreview(click, url) {
  if (click.reading) return;
  click.reading = true;
  let queued = false;
  try {
    const { enabled, mode, printer, chromeProfile } = await click.settings;
    if (!enabled || mode === 'chrome' || wbClicks.get(click.tabId) !== click) return;
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: click.tabId, documentIds: [click.documentId] },
      func: readPdfBlob,
      args: [url, WB_PDF_LIMIT_BYTES]
    });
    if (wbClicks.get(click.tabId) !== click) return;
    if (!result?.result) throw new Error('WB preview did not contain a supported PDF.');
    enqueuePrint({ ...click, mode, printer, chromeProfile }, {
      pdf: result.result, previewTabId: click.previewTabId, previewUrl: url, apiFallback: click.apiFallback
    });
    queued = true;
  } catch {
    if (wbClicks.get(click.tabId) === click) {
      await sendStatus(click, 'Не удалось прочитать PDF стикера WB. Он открыт в предпросмотре Chrome.', true);
    }
  } finally {
    if (wbClicks.get(click.tabId) === click) wbClicks.delete(click.tabId);
    if (!queued) wbLivePreviews.delete(click.previewTabId);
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
  if (message.type === 'wb-cancel') {
    wbClicks.delete(sender.tab.id);
    return;
  }
  if (!Number.isSafeInteger(message.time) || Math.abs(Date.now() - message.time) > 5000) return;
  if (message.type === 'wb-api-click') {
    if (typeof message.orderId !== 'string' || !WB_ORDER_ID.test(message.orderId)) return;
    const click = { tabId: sender.tab.id, documentId: sender.documentId };
    getPrintSettings({ wbSource: 'preview', wbTokenAvailable: false, wbStickerSize: '', wbPrintOnRowMenu: false }).then((settings) => {
      if (!settings.enabled || settings.mode !== 'windows'
          || settings.wbSource !== 'api' || !settings.wbTokenAvailable
          || (message.fromRowMenu === true && settings.wbPrintOnRowMenu !== true)) return;
      enqueuePrint({ ...click, mode: settings.mode, printer: settings.printer, chromeProfile: settings.chromeProfile }, {
        orderId: message.orderId,
        stickerSize: ['40x30', '58x40'].includes(settings.wbStickerSize) ? settings.wbStickerSize : ''
      });
    }).then(() => respond(), () => respond());
    return true;
  }
  if (message.type !== 'wb-label-click') return;
  const click = {
    tabId: sender.tab.id, documentId: sender.documentId, time: message.time,
    apiFallback: message.apiFallback === true, settings: getPrintSettings()
  };
  if (wbClicks.has(click.tabId)) {
    wbClicks.delete(click.tabId);
    void click.settings.then(({ enabled, mode }) => {
      if (enabled && mode === 'windows') {
        return sendStatus(click, 'WB открыл несколько предпросмотров. Выберите нужный стикер для ручной печати.', true);
      }
    }).catch(console.error);
    return;
  }

  wbClicks.set(click.tabId, click);
  const early = wbEarlyPreviews.get(click.tabId);
  if (early) {
    wbEarlyPreviews.delete(click.tabId);
    assignWbPreview(click, early);
  }
  setTimeout(async () => {
    if (wbClicks.get(click.tabId) !== click) return;
    wbClicks.delete(click.tabId);
    const { enabled, mode } = await click.settings.catch(() => ({}));
    if (enabled && mode === 'windows') {
      await sendStatus(click, 'В новом окне WB не появился PDF стикера.', true);
    }
  }, WB_PREVIEW_WINDOW_MS);
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((preview) => {
  if (preview.sourceFrameId !== 0) return;
  if (preview.url && preview.url !== 'about:blank' && !isWbBlob(preview.url)) return;
  const click = wbClicks.get(preview.sourceTabId);
  if (click) {
    assignWbPreview(click, preview);
  } else {
    wbEarlyPreviews.set(preview.sourceTabId, preview);
    setTimeout(() => {
      if (wbEarlyPreviews.get(preview.sourceTabId) === preview) wbEarlyPreviews.delete(preview.sourceTabId);
    }, 1000);
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  const click = wbClicks.get(tab.openerTabId);
  const url = tab.pendingUrl || tab.url;
  if (click && (!url || url === 'about:blank' || isWbBlob(url))) {
    assignWbPreview(click, { tabId: tab.id, timeStamp: Date.now(), url });
  }
});

function onWbPreviewNavigation({ frameId, tabId, url }) {
  if (frameId !== 0) return;
  if (url !== wbLivePreviews.get(tabId)) wbLivePreviews.delete(tabId);
  if (url === 'about:blank') return;
  for (const click of wbClicks.values()) {
    if (click.previewTabId !== tabId) continue;
    if (isWbBlob(url) && (!click.previewUrl || click.previewUrl === url)) {
      wbLivePreviews.set(tabId, url);
      void processWbPreview(click, url);
    } else {
      wbClicks.delete(click.tabId);
    }
    return;
  }
  for (const preview of wbEarlyPreviews.values()) {
    if (preview.tabId === tabId && isWbBlob(url)) preview.committedUrl = url;
  }
}

chrome.webNavigation.onCommitted.addListener(onWbPreviewNavigation);
chrome.webNavigation.onBeforeNavigate.addListener(({ frameId, tabId, url }) => {
  if (frameId === 0 && url !== wbLivePreviews.get(tabId)) wbLivePreviews.delete(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => wbLivePreviews.delete(tabId));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.enabled?.newValue === false) {
    wbClicks.clear();
    wbEarlyPreviews.clear();
  }
});
