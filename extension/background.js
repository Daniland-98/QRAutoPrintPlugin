const SELLER_ORIGIN = 'https://seller.ozon.ru';
const HOST_NAME = 'ru.ozon_label_autoprint.host';
const SETUP_MESSAGE = 'Запустите один раз OzonLabelAutoPrint-Setup.exe из комплекта расширения.';
const DOWNLOAD_WINDOW_MS = 60_000;
const SINGLE_LABEL_FILENAME = /(?:^|[\\/])posting-label-(\d{5,20}-\d{1,20}-\d{1,20})(?: \(\d+\))?\.pdf$/i;
const POSTING_NUMBER = /^\d{5,20}-\d{1,20}-\d{1,20}$/;
const EXPIRY_ALARM = 'pending-label-downloads';
let downloadEvents = Promise.resolve();
let printQueue = Promise.resolve();

function isSellerUrl(value) {
  try {
    return new URL(value).origin === SELLER_ORIGIN;
  } catch {
    return false;
  }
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

function enqueuePrint(click, item) {
  printQueue = printQueue.then(async () => {
    const { enabled } = await getPrintSettings();
    if (!enabled) return;
    if (click.mode === 'chrome') {
      await openPdfInChrome(click, item.filename);
      return;
    }
    await sendStatus(click, 'PDF получен. Отправляем этикетку на печать…');
    const response = await callHost({ command: 'print-configured', printer: click.printer, filename: item.filename });
    const error = response?.error === 'Неизвестная команда службы печати.'
      ? `Нужно обновить службу печати. ${SETUP_MESSAGE}`
      : response?.error;
    await sendStatus(click,
      response?.ok ? `Этикетка отправлена на ${response.printer}.` : error || 'Печать этикетки не удалась.',
      !response?.ok);
  }).catch(console.error);
}

function handleDownloadEvents(action) {
  const task = downloadEvents.then(action);
  downloadEvents = task.catch(console.error);
  return task;
}

function getPrintSettings() {
  return chrome.storage.local.get({ enabled: true, mode: 'windows', printer: '' });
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
      click.postingNumber === postingNumber && start >= click.time && start - click.time <= DOWNLOAD_WINDOW_MS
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
    void sendStatus(click, 'В загрузках Chrome не появился PDF с номером выбранного отправления.', true);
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
    chrome.storage.local.get('printer').then(async ({ printer }) => {
      const response = await callHost({ command: 'print-settings', printer });
      return response?.error === 'Неизвестная команда службы печати.'
        ? { ok: false, error: `Нужно обновить службу печати. ${SETUP_MESSAGE}` }
        : response;
    }).then(respond, () => respond({ ok: false, error: 'Не удалось прочитать настройки печати.' }));
    return true;
  }

  if (message.type !== 'label-click' || sender.frameId !== 0 || !sender.tab || !isSellerUrl(sender.url)) return;
  if (!Number.isSafeInteger(message.time) || Math.abs(Date.now() - message.time) > 5000) return;

  const click = {
    time: message.time,
    postingNumber: message.postingNumber,
    tabId: sender.tab.id,
    documentId: sender.documentId,
    windowId: sender.tab.windowId
  };
  handleDownloadEvents(async () => {
    const { enabled, mode, printer } = await getPrintSettings();
    if (!enabled) return;
    if (typeof click.postingNumber !== 'string' || !POSTING_NUMBER.test(click.postingNumber)) {
      await sendStatus(click, 'Не удалось однозначно определить номер отправления в строке. PDF можно открыть в загрузках Chrome.', true);
      return;
    }
    const { clicks = [] } = await chrome.storage.session.get('clicks');
    await chrome.storage.session.set({ clicks: [...clicks, { ...click, mode, printer }] });
    await reconcileDownloads();
  }).then(() => respond(), () => {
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
    void handleDownloadEvents(async () => {
      await chrome.storage.session.remove('clicks');
      await chrome.alarms.clear(EXPIRY_ALARM);
    });
  }
});

function attachSellerTab(tabId) {
  return chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return;
  try {
    const tabs = await chrome.tabs.query({ url: `${SELLER_ORIGIN}/*` });
    await Promise.allSettled(tabs.map(({ id }) => attachSellerTab(id)));
  } catch (error) {
    console.warn('Не удалось подключиться к открытым вкладкам Ozon Seller.', error.message);
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void chrome.tabs.get(tabId).then((tab) => {
    if (isSellerUrl(tab.url)) return attachSellerTab(tabId);
  }).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === EXPIRY_ALARM) void handleDownloadEvents(reconcileDownloads);
});
