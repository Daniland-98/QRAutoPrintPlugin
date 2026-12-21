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

function isSellerUrl(value) {
  try {
    return new URL(value).origin === SELLER_ORIGIN;
  } catch {
    return false;
  }
}

function isOzonBlob(value) {
  return typeof value === 'string' && value.startsWith('blob:') && isSellerUrl(value);
}

function getDownloadedPosting(item) {
  if (item.byExtensionId || ![item.url, item.finalUrl].some(isSellerUrl)) return null;
  return SINGLE_LABEL_FILENAME.exec(item.filename || '')?.[1] || null;
}

async function sendStatus(click, text, failed = false) {
  const message = { type: 'print-status', text, failed };
  await chrome.storage.session.set({ lastJob: { text, failed, time: Date.now() } }).catch(console.error);
  await chrome.tabs.sendMessage(click.tabId, message, { documentId: click.documentId }).catch(() => {});
}

async function callHost(message) {
  try {
    return await chrome.runtime.sendNativeMessage(HOST_NAME, message);
  } catch (error) {
    const missing = /host not found|specified native messaging host was not found/i.test(error.message);
    return {
      ok: false,
      error: missing
        ? `Служба печати Windows не установлена. ${SETUP_MESSAGE}`
        : 'Не удалось подключиться к службе печати Windows. Переустановите её или выберите режим Chrome.'
    };
  }
}

async function openPdfInChrome(click, filename) {
  const path = /^([a-z]:)\\(.+\.pdf)$/iu.exec(filename);
  if (!path) {
    return sendStatus(click, 'Откройте скачанную этикетку в разделе «Загрузки» Chrome.', true);
  }
  try {
    const fileUrl = `file:///${path[1]}/${path[2].split('\\').map(encodeURIComponent).join('/')}`;
    await chrome.tabs.create({ url: fileUrl, windowId: click.windowId });
    await sendStatus(click, 'PDF открыт в Chrome. Для печати нажмите Ctrl+P.');
  } catch {
    await sendStatus(click, 'Chrome не открыл PDF. Проверьте доступ к файлам в настройках расширения или откройте его из загрузок.', true);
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

function enqueuePrint(click, item) {
  const generation = printGeneration;
  const { preview } = item;
  printQueue = printQueue.then(async () => {
    const settings = await getPrintSettings({ wbSource: 'preview', wbTokenAvailable: false, wbPrintOnRowMenu: false });
    const { enabled, mode, saveOzonLabel, saveWbLabel } = settings;
    if (!enabled || mode !== click.mode || generation !== printGeneration) return;
    if (item.orderId && (settings.wbSource !== 'api' || !settings.wbTokenAvailable ||
        (item.fromRowMenu && !settings.wbPrintOnRowMenu))) return;
    if (click.mode === 'chrome') {
      await openPdfInChrome(click, item.filename);
      return;
    }
    if (preview && wbLivePreviews.get(preview.tabId) !== preview) return;
    await sendStatus(click, 'Отправляем этикетку на печать…');
    const destination = { printer: click.printer, chromeProfile: click.chromeProfile };
    const request = { ...destination };
    const saveCopy = item.ozonPdf ? saveOzonLabel : Boolean(item.orderId || item.pdf) && saveWbLabel;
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
    if (generation !== printGeneration || (preview && wbLivePreviews.get(preview.tabId) !== preview)) return;
    const response = await callHost(request);
    const error = response?.error === 'Неизвестная команда службы печати.'
      ? `Нужно обновить службу печати. ${SETUP_MESSAGE}`
      : response?.error;
    const source = item.orderId ? 'WB (API)' : item.pdf ? 'WB (предпросмотр)' : 'Ozon';
    const printed = `Этикетка ${source} отправлена на принтер ${response?.printer}.`;
    const detail = item.apiFallback ? ' ID сборочного задания в строке не подтверждён.' : '';
    const saved = response?.ok && saveCopy ? await saveLabelCopy(click, item, response) : '';
    await sendStatus(click,
      response?.ok ? printed + detail + saved : error || 'Печать этикетки не удалась.',
      !response?.ok);
    if (response?.ok && preview && wbLivePreviews.get(preview.tabId) === preview) {
      await chrome.tabs.remove(preview.tabId).catch(() => {});
    }
  }).catch(console.error).finally(() => {
    if (preview && wbLivePreviews.get(preview.tabId) === preview) wbLivePreviews.delete(preview.tabId);
  });
}

function handleDownloadEvents(action) {
  const task = downloadEvents.then(action);
  downloadEvents = task.catch(console.error);
  return task;
}

function getPrintSettings(defaults = {}) {
  return chrome.storage.local.get({
    enabled: true, mode: 'windows', printer: '', chromeProfile: '', saveOzonLabel: false, saveWbLabel: false, ...defaults
  });
}

async function reconcileDownloads() {
  const now = Date.now();
  const { clicks = [], seen = {} } = await chrome.storage.session.get(['clicks', 'seen']);
  if (!clicks.length) return;

  const items = await chrome.downloads.search({
    startedAfter: new Date(Math.min(...clicks.map((click) => click.time)) - 1).toISOString(),
    orderBy: ['startTime']
  });
  const dispatch = [];
  for (const item of items) {
    if (seen[item.id] || item.state === 'in_progress') continue;
    const postingNumber = getDownloadedPosting(item);
    if (!postingNumber) continue;

    const start = Date.parse(item.startTime);
    const clickIndex = clicks.findIndex((click) => (
      click.downloadUrl === item.url && click.postingNumber === postingNumber &&
      start >= click.time && start - click.time <= DOWNLOAD_WINDOW_MS
    ));
    if (clickIndex < 0) continue;

    const [click] = clicks.splice(clickIndex, 1);
    seen[item.id] = now;
    dispatch.push({ click, item });
  }

  const expired = clicks.filter((click) => now - click.time >= DOWNLOAD_WINDOW_MS);
  const pending = clicks.filter((click) => !expired.includes(click));
  for (const id of Object.keys(seen)) {
    if (now - seen[id] > 2 * DOWNLOAD_WINDOW_MS) delete seen[id];
  }
  await chrome.storage.session.set({ clicks: pending, seen });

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
    getPrintSettings().then(async ({ printer, chromeProfile }) => {
      const response = await callHost({ command: 'print-settings', printer, chromeProfile });
      return response?.error === 'Неизвестная команда службы печати.'
        ? { ok: false, error: `Нужно обновить службу печати. ${SETUP_MESSAGE}` }
        : response;
    }).then(respond, () => respond({ ok: false, error: 'Не удалось прочитать настройки печати.' }));
    return true;
  }

  if (sender.frameId !== 0 || !sender.tab || !sender.documentId || !isSellerUrl(sender.url)) return;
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
      const { enabled, mode } = await getPrintSettings();
      if (!enabled || (!fromDownload && mode !== 'windows')) return { ok: false };
      const { clicks = [] } = await chrome.storage.session.get('clicks');
      const index = clicks.findIndex((click) => click.clickId === message.clickId &&
        click.postingNumber === postingNumber && click.mode === mode && !click.downloadUrl &&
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
    documentId: sender.documentId,
    windowId: sender.tab.windowId
  };
  handleDownloadEvents(async () => {
    const { enabled, mode, printer, chromeProfile } = await getPrintSettings();
    if (!enabled) return;
    if (typeof click.postingNumber !== 'string' || !POSTING_NUMBER.test(click.postingNumber)) {
      await sendStatus(click, 'Не удалось однозначно определить номер отправления в строке. PDF можно открыть в загрузках Chrome.', true);
      return;
    }
    const { clicks = [] } = await chrome.storage.session.get('clicks');
    if (clicks.some((saved) => saved.clickId === click.clickId && saved.documentId === click.documentId)) {
      return { ok: true };
    }
    await chrome.storage.session.set({ clicks: [...clicks, { ...click, mode, printer, chromeProfile }] });
    await reconcileDownloads();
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
  if (area === 'local' && (changes.enabled?.newValue === false || 'mode' in changes)) {
    printGeneration++;
    void handleDownloadEvents(async () => {
      await chrome.storage.session.remove('clicks');
      await chrome.alarms.clear(EXPIRY_ALARM);
    });
  }
});

async function attachSellerTab(tabId) {
  const target = { tabId };
  await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['ozon-download.js'] });
  await chrome.scripting.executeScript({ target, files: ['content-status.js', 'pdf-blob.js', 'content.js'] });
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return;
  try {
    const tabs = await chrome.tabs.query({ url: [`${SELLER_ORIGIN}/*`, `${WB_ORIGIN}/*`] });
    await Promise.allSettled(tabs.map((tab) => isWbUrl(tab.url) ? attachWbTab(tab.id) : attachSellerTab(tab.id)));
  } catch (error) {
    console.warn('Не удалось подключиться к открытым вкладкам Ozon Seller.', error.message);
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs.get(tabId).then((tab) => {
    if (isSellerUrl(tab.url)) return attachSellerTab(tabId);
    if (isWbUrl(tab.url)) return attachWbTab(tabId);
  }).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === EXPIRY_ALARM) void handleDownloadEvents(reconcileDownloads);
});
