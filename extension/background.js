importScripts('pdf-blob.js', 'wb-background.js');

const SELLER_ORIGIN = 'https://seller.ozon.ru';
const HOST_NAME = 'ru.ozon_label_autoprint.host';
const SETUP_MESSAGE = 'Запустите один раз QRAutoPrintPlugin-Setup.exe из комплекта расширения.';
const DOWNLOAD_WINDOW_MS = 60_000;
const SINGLE_LABEL_FILENAME = /(?:^|[\\/])posting-label-(\d{5,20}-\d{1,20}-\d{1,20})(?: \(\d+\))?\.pdf$/i;
const POSTING_NUMBER = /^\d{5,20}-\d{1,20}-\d{1,20}$/;
const EXPIRY_ALARM = 'pending-label-downloads';
let downloadEvents = Promise.resolve();
let printQueue = Promise.resolve();
let printGeneration = 0;

function isOzonBlob(value) {
  return typeof value === 'string' && value.startsWith(`blob:${SELLER_ORIGIN}/`);
}

async function sendStatus(click, text, failed = false) {
  const message = { type: 'print-status', text, failed };
  await chrome.tabs.sendMessage(click.tabId, message, { documentId: click.documentId }).catch(() => {});
}

async function callHost(message) {
  try {
    const response = await chrome.runtime.sendNativeMessage(HOST_NAME, message);
    return response?.error === 'Неизвестная команда службы печати.'
      ? { ok: false, error: `Нужно обновить службу печати. ${SETUP_MESSAGE}` }
      : response;
  } catch (error) {
    const missing = /host not found|specified native messaging host was not found/i.test(error.message);
    return {
      ok: false,
      error: missing
        ? `Служба печати Windows не установлена. ${SETUP_MESSAGE}`
        : 'Не удалось подключиться к службе печати Windows. Переустановите компонент печати.'
    };
  }
}

async function saveLabelCopy(click, item, response) {
  let filename, mimeType, content;
  if (item.orderId) {
    filename = `wb-sticker-${item.orderId}.png`;
    mimeType = 'image/png';
    content = response.stickerPng;
    if (typeof content !== 'string' || !content.startsWith('iVBORw0KGgo')) return ' Не удалось получить PNG для сохранения.';
  } else {
    const time = new Date(click.time).toISOString().replace(/[:.]/g, '-');
    filename = item.ozonPdf ? `posting-label-${click.postingNumber}.pdf` : `wb-sticker-${time}.pdf`;
    mimeType = 'application/pdf';
    content = item.ozonPdf || item.pdf;
  }
  try {
    await chrome.downloads.download({
      url: `data:${mimeType};base64,${content}`,
      filename,
      conflictAction: 'uniquify',
      saveAs: false
    });
    return ' Копия добавлена в загрузки.';
  } catch {
    return ' Не удалось начать сохранение копии.';
  }
}

function buildPrintRequest(click, item, saveCopy) {
  const request = { printer: click.printer, chromeProfile: click.chromeProfile };
  if (item.orderId) {
    request.command = 'print-wb-order';
    request.orderId = item.orderId;
    request.stickerSize = item.stickerSize || '40x30';
    request.automaticStickerSize = !item.stickerSize;
    request.saveWbLabel = saveCopy;
  } else if (item.ozonPdf || item.pdf) {
    request.command = item.ozonPdf ? 'print-ozon-pdf' : 'print-wb-pdf';
    request.pdf = item.ozonPdf || item.pdf;
  } else {
    request.command = 'print-configured';
    request.filename = item.filename;
  }
  if (click.chromeProfile) request.command += '-chrome-profile';
  return request;
}

function enqueuePrint(click, item) {
  const generation = printGeneration;
  const { preview } = item;
  printQueue = printQueue.then(async () => {
    const settings = await getPrintSettings();
    const { enabled, saveOzonLabel, saveWbLabel } = settings;
    if (!enabled || generation !== printGeneration) return;
    if (item.orderId && !canPrintWbOrder(settings, item.fromRowMenu)) return;
    if (preview && wbLivePreviews.get(preview.tabId) !== preview) return;
    await sendStatus(click, 'Отправляем этикетку на печать…');
    const saveCopy = item.ozonPdf ? saveOzonLabel : Boolean(item.orderId || item.pdf) && saveWbLabel;
    const request = buildPrintRequest(click, item, saveCopy);
    if (generation !== printGeneration || (preview && wbLivePreviews.get(preview.tabId) !== preview)) return;
    const response = await callHost(request);
    if (!response?.ok) {
      await sendStatus(click, response?.error || 'Печать этикетки не удалась.', true);
      return;
    }
    const source = item.orderId ? 'WB (API)' : item.pdf ? 'WB (предпросмотр)' : 'Ozon';
    const printed = `Этикетка ${source} отправлена на принтер ${response.printer}.`;
    const detail = item.apiFallback ? ' ID сборочного задания в строке не подтверждён.' : '';
    const saved = saveCopy ? await saveLabelCopy(click, item, response) : '';
    await sendStatus(click, printed + detail + saved);
    if (preview && wbLivePreviews.get(preview.tabId) === preview) {
      await chrome.tabs.remove(preview.tabId).catch(() => {});
    }
    return true;
  }).catch(() => sendStatus(click, 'Не удалось обработать задание печати.', true)).finally(() => {
    if (preview && wbLivePreviews.get(preview.tabId) === preview) wbLivePreviews.delete(preview.tabId);
  });
  return printQueue;
}

function handleDownloadEvents(action) {
  const task = downloadEvents.then(action);
  downloadEvents = task.catch(() => console.warn('Не удалось обработать событие загрузки этикетки.'));
  return task;
}

function getPrintSettings() {
  return chrome.storage.local.get({
    enabled: true, printer: '', chromeProfile: '', saveOzonLabel: false, saveWbLabel: false,
    wbSource: 'preview', wbTokenAvailable: false, wbPrintOnRowMenu: false, wbStickerSize: ''
  });
}

async function findDownload(click, seen) {
  // Only an explicit retry can use a Chrome download. Never scan unrelated files.
  const items = await chrome.downloads.search({
    url: click.downloadUrl,
    startedAfter: new Date(click.time - 1).toISOString(),
    orderBy: ['startTime'],
    limit: 0
  });
  return items.find((item) => {
    if (item.byExtensionId || item.url !== click.downloadUrl || seen[item.id] || item.state === 'in_progress') return false;
    const age = Date.parse(item.startTime) - click.time;
    return age >= 0 && age <= DOWNLOAD_WINDOW_MS &&
      SINGLE_LABEL_FILENAME.exec(item.filename || '')?.[1] === click.postingNumber;
  });
}

async function reconcileDownloads() {
  const now = Date.now();
  const { clicks = [], seen = {} } = await chrome.storage.session.get(['clicks', 'seen']);
  if (!clicks.length) return;

  const dispatch = [], expired = [], pending = [];
  for (const click of clicks) {
    const item = click.downloadUrl && await findDownload(click, seen);
    if (item) {
      seen[item.id] = now;
      dispatch.push({ click, item });
    } else if (now - click.time >= DOWNLOAD_WINDOW_MS) {
      expired.push(click);
    } else {
      pending.push(click);
    }
  }

  for (const id of Object.keys(seen)) {
    if (now - seen[id] > 2 * DOWNLOAD_WINDOW_MS) delete seen[id];
  }
  if (pending.length !== clicks.length) await chrome.storage.session.set({ clicks: pending, seen });

  for (const { click, item } of dispatch) {
    if (item.state === 'complete' && item.exists !== false && /^application\/pdf(?:;|$)/i.test(item.mime || '')) {
      enqueuePrint(click, item);
    } else {
      void sendStatus(click, 'Chrome не получил PDF для выбранного отправления.', true);
    }
  }
  for (const click of expired) {
    void sendStatus(click, 'Расширение не получило PDF выбранного отправления. Проверьте загрузки Chrome.', true);
  }
  if (pending.length) {
    const nextExpiry = Math.min(...pending.map((click) => click.time + DOWNLOAD_WINDOW_MS));
    await chrome.alarms.create(EXPIRY_ALARM, { when: nextExpiry });
  } else {
    await chrome.alarms.clear(EXPIRY_ALARM);
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === 'host-status' && sender.url === chrome.runtime.getURL('popup.html')) {
    getPrintSettings()
      .then(({ printer, chromeProfile }) => callHost({ command: 'print-settings', printer, chromeProfile }))
      .then(respond, () => respond({ ok: false, error: 'Не удалось прочитать настройки печати.' }));
    return true;
  }

  if (sender.frameId !== 0 || !sender.tab || !sender.documentId || !sender.url?.startsWith(`${SELLER_ORIGIN}/`)) return;
  if (message.type === 'ozon-label-cancel' && typeof message.clickId === 'string') {
    handleDownloadEvents(async () => {
      const { clicks = [] } = await chrome.storage.session.get('clicks');
      const pending = clicks.filter((click) => !(click.clickId === message.clickId &&
        click.tabId === sender.tab.id && click.documentId === sender.documentId));
      if (pending.length !== clicks.length) await chrome.storage.session.set({ clicks: pending });
    }).then(() => respond(), () => respond());
    return true;
  }
  if (message.type === 'ozon-label-pdf' || message.type === 'ozon-label-download') {
    const fromDownload = message.type === 'ozon-label-download';
    if (typeof message.filename !== 'string' || typeof message.clickId !== 'string' ||
        (fromDownload ? !isOzonBlob(message.url) :
          typeof message.pdf !== 'string' || message.pdf.length > Math.ceil(2 * 1024 * 1024 / 3) * 4 ||
          !message.pdf.startsWith('JVBERi0'))) return;
    const postingNumber = SINGLE_LABEL_FILENAME.exec(message.filename)?.[1];
    if (!postingNumber) return;
    handleDownloadEvents(async () => {
      const { enabled } = await getPrintSettings();
      if (!enabled) return { ok: false };
      const { clicks = [] } = await chrome.storage.session.get('clicks');
      const index = clicks.findIndex((click) => click.clickId === message.clickId &&
        click.postingNumber === postingNumber && !click.downloadUrl &&
        click.tabId === sender.tab.id && click.documentId === sender.documentId &&
        Date.now() - click.time <= DOWNLOAD_WINDOW_MS);
      if (index < 0) return { ok: false };
      if (fromDownload) {
        clicks[index].downloadUrl = message.url;
        await chrome.storage.session.set({ clicks });
        await reconcileDownloads();
        return { ok: true };
      }
      const [click] = clicks.splice(index, 1);
      await chrome.storage.session.set({ clicks });
      enqueuePrint(click, { ozonPdf: message.pdf });
      return { ok: true };
    }).then(respond, () => respond({ ok: false }));
    return true;
  }
  if (message.type !== 'label-click') return;
  if (!Number.isSafeInteger(message.time) || Math.abs(Date.now() - message.time) > 5000 ||
      typeof message.clickId !== 'string' || message.clickId.length !== 36) return;

  const click = {
    time: message.time,
    clickId: message.clickId,
    postingNumber: message.postingNumber,
    tabId: sender.tab.id,
    documentId: sender.documentId
  };
  handleDownloadEvents(async () => {
    const { enabled, printer, chromeProfile } = await getPrintSettings();
    if (!enabled) return;
    if (typeof click.postingNumber !== 'string' || !POSTING_NUMBER.test(click.postingNumber)) {
      await sendStatus(click, 'Не удалось однозначно определить номер отправления в строке. PDF можно открыть в загрузках Chrome.', true);
      return;
    }
    const { clicks = [] } = await chrome.storage.session.get('clicks');
    if (clicks.some((saved) => saved.clickId === click.clickId && saved.documentId === click.documentId)) {
      return { ok: true };
    }
    await chrome.storage.session.set({ clicks: [...clicks, { ...click, printer, chromeProfile }] });
    if (!clicks.length) await chrome.alarms.create(EXPIRY_ALARM, { when: click.time + DOWNLOAD_WINDOW_MS });
    return { ok: true };
  }).then(respond, () => {
    void sendStatus(click, 'Расширение не смогло обработать загрузку этикетки.', true);
    respond();
  });
  return true;
});

chrome.downloads.onChanged.addListener((change) => {
  if (change.state?.current === 'complete' || change.state?.current === 'interrupted') {
    void handleDownloadEvents(reconcileDownloads);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.enabled?.newValue === false) {
    printGeneration++;
    void handleDownloadEvents(async () => {
      await chrome.storage.session.remove('clicks');
      await chrome.alarms.clear(EXPIRY_ALARM);
    });
  }
});

// New documents load scripts through the manifest. Only already open tabs need injection.
async function attachSellerTab(tab) {
  const pattern = `${new URL(tab.url).origin}/*`;
  for (const { matches, world, js } of chrome.runtime.getManifest().content_scripts) {
    if (!matches.includes(pattern)) continue;
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, world, files: js });
  }
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return;
  try {
    const tabs = await chrome.tabs.query({ url: [`${SELLER_ORIGIN}/*`, `${WB_ORIGIN}/*`] });
    await Promise.allSettled(tabs.map(attachSellerTab));
  } catch (error) {
    console.warn('Не удалось подключиться к открытым вкладкам кабинетов.', error.message);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === EXPIRY_ALARM) void handleDownloadEvents(reconcileDownloads);
});
