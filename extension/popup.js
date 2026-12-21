const toggle = document.querySelector('#enabled');
const themeToggle = document.querySelector('#theme-toggle');
const chromeDarkMode = matchMedia('(prefers-color-scheme: dark)');
const popupThemes = {
  auto: { label: 'Авто', icon: '◐', next: 'light' },
  light: { label: 'Светлая', icon: '☀', next: 'dark' },
  dark: { label: 'Тёмная', icon: '☾', next: 'auto' }
};
const modeSelect = document.querySelector('#mode');
const printerField = document.querySelector('#printer-field');
const printerSelect = document.querySelector('#printer');
const status = document.querySelector('#status');
const lastJob = document.querySelector('#last-job');
const refresh = document.querySelector('#refresh');
const fileSettings = document.querySelector('#file-settings');
const saveOzonLabel = document.querySelector('#save-ozon-label');
const saveWbLabel = document.querySelector('#save-wb-label');
const wbSettings = document.querySelector('#wb-settings');
const wbSource = document.querySelector('#wb-source');
const wbPrintOnRowMenu = document.querySelector('#wb-print-on-row-menu');
const wbSize = document.querySelector('#wb-size');
const wbSizeField = document.querySelector('#wb-size-field');
const wbStatus = document.querySelector('#wb-status');
const wbToken = document.querySelector('#wb-token');
let statusRequest = 0;
let popupTheme = 'auto';
let themeSaveRequest = 0;

function renderPopupTheme() {
  const { label, icon, next } = popupThemes[popupTheme];
  const description = `Тема «${label}». Выбрать «${popupThemes[next].label}».`;
  themeToggle.textContent = icon;
  themeToggle.title = description;
  themeToggle.setAttribute('aria-label', description);
  const dark = popupTheme === 'dark' || (popupTheme === 'auto' && chromeDarkMode.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

function selectPopupTheme(theme) {
  popupTheme = Object.hasOwn(popupThemes, theme) ? theme : 'auto';
  renderPopupTheme();
}

function showStatus(text, failed = false) {
  status.textContent = text;
  status.toggleAttribute('data-error', failed);
}

function showLastJob(job) {
  lastJob.hidden = !job;
  if (!job) return;
  const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' }).format(job.time);
  lastJob.textContent = `${time} · ${job.text}`;
  lastJob.toggleAttribute('data-error', job.failed);
}

function formatScale(scaling, percent) {
  const scales = { PrintableArea: 'по области печати', Paper: 'по размеру бумаги' };
  return scales[scaling] || `${percent}%`;
}

function showPrintChoices({ printers = [], chromeProfiles = [], requestedPrinter, requestedChromeProfile }) {
  printerSelect.replaceChildren(new Option('Как в Chrome (автоматически)', ''));
  if (chromeProfiles.length) {
    const profiles = document.createElement('optgroup');
    profiles.label = 'Сохранённые в Chrome';
    for (const profile of chromeProfiles) {
      const label = [profile.name, profile.printer, profile.paper, formatScale(profile.scaling, profile.scalePercent)]
        .filter(Boolean).join(' · ');
      const option = new Option(label, `chrome:${profile.id}`);
      option.title = label;
      option.disabled = !profile.available;
      profiles.append(option);
    }
    printerSelect.append(profiles);
  }
  const windowsPrinters = document.createElement('optgroup');
  windowsPrinters.label = 'Принтеры Windows';
  for (const printer of printers) {
    const option = new Option(printer.available ? printer.name : `${printer.name} — через Chrome`, `printer:${printer.name}`);
    option.disabled = !printer.available;
    windowsPrinters.append(option);
  }
  if (windowsPrinters.children.length) printerSelect.append(windowsPrinters);
  const selected = requestedPrinter ? `printer:${requestedPrinter}`
    : requestedChromeProfile ? `chrome:${requestedChromeProfile}` : '';
  if (selected && !Array.from(printerSelect.options).some((option) => option.value === selected)) {
    const missing = new Option(`${requestedPrinter || requestedChromeProfile} — недоступно`, selected);
    missing.disabled = true;
    printerSelect.add(missing);
  }
  printerSelect.value = selected;
  printerSelect.disabled = !selected && !printers.some((printer) => printer.available);
}

async function refreshStatus() {
  const request = ++statusRequest;
  const useChrome = modeSelect.value === 'chrome';
  printerField.hidden = useChrome;
  refresh.hidden = useChrome;
  refresh.disabled = true;
  fileSettings.hidden = true;

  try {
    if (useChrome) {
      const allowed = await chrome.extension.isAllowedFileSchemeAccess();
      if (request !== statusRequest) return;
      fileSettings.hidden = allowed;
      showStatus(allowed
        ? 'Ozon откроет скачанный PDF, WB покажет предпросмотр. Для печати нажмите Ctrl+P.'
        : 'Включите «Открывать файлы по ссылкам», чтобы Chrome мог открыть скачанный PDF Ozon. WB открывает предпросмотр сам.', !allowed);
      return;
    }

    printerSelect.disabled = true;
    showStatus('Получаем список принтеров Windows…');
    const response = await chrome.runtime.sendMessage({ type: 'host-status' });
    if (request !== statusRequest) return;
    if (!response?.ok || !Array.isArray(response.printers)) {
      showPrintChoices({});
      showStatus(response?.error || 'Не удалось получить список принтеров Windows.', true);
      return;
    }

    showPrintChoices(response);
    if (!response.printer) {
      showStatus(response.selectionError || 'Выберите принтер.', true);
    } else {
      const source = response.source === 'chrome' ? ['Из Chrome', response.chromeProfileName].filter(Boolean).join(' · ') :
        response.source === 'windows' ? 'Параметры Windows' : 'Выбранный принтер';
      const scale = formatScale(response.scaling, response.scalePercent);
      showStatus(`${source}: ${response.printer} · ${response.paper} · ${scale}.`);
    }
  } catch {
    if (request === statusRequest) showStatus('Не удалось проверить настройки печати.', true);
  } finally {
    if (request === statusRequest) refresh.disabled = false;
  }
}

renderPopupTheme();
chromeDarkMode.addEventListener('change', renderPopupTheme);
themeToggle.addEventListener('click', async () => {
  const request = ++themeSaveRequest;
  const next = popupThemes[popupTheme].next;
  selectPopupTheme(next);
  try {
    await chrome.storage.local.set({ popupTheme: next });
  } catch {
    const saved = await chrome.storage.local.get('popupTheme').catch(() => ({}));
    if (request === themeSaveRequest) selectPopupTheme(saved.popupTheme);
  }
});

chrome.storage.local.get({ enabled: true, mode: 'windows', saveOzonLabel: false, saveWbLabel: false, popupTheme: 'auto' }).then((settings) => {
  toggle.checked = settings.enabled;
  toggle.disabled = false;
  selectPopupTheme(settings.popupTheme);
  themeToggle.disabled = false;
  modeSelect.value = settings.mode;
  modeSelect.disabled = false;
  saveOzonLabel.checked = settings.saveOzonLabel;
  saveOzonLabel.disabled = false;
  saveWbLabel.checked = settings.saveWbLabel;
  saveWbLabel.disabled = false;
  return refreshStatus();
}).catch(() => showStatus('Не удалось прочитать настройки печати.', true));

toggle.addEventListener('change', () => chrome.storage.local.set({ enabled: toggle.checked }));
saveOzonLabel.addEventListener('change', () => chrome.storage.local.set({ saveOzonLabel: saveOzonLabel.checked }));
saveWbLabel.addEventListener('change', () => chrome.storage.local.set({ saveWbLabel: saveWbLabel.checked }));
modeSelect.addEventListener('change', async () => {
  await chrome.storage.local.set({ mode: modeSelect.value });
  await refreshStatus();
});
printerSelect.addEventListener('change', async () => {
  const choice = printerSelect.value;
  await chrome.storage.local.set({
    printer: choice.startsWith('printer:') ? choice.slice('printer:'.length) : '',
    chromeProfile: choice.startsWith('chrome:') ? choice.slice('chrome:'.length) : ''
  });
  await refreshStatus();
});
refresh.addEventListener('click', refreshStatus);
fileSettings.addEventListener('click', () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }));

async function refreshWbSettings() {
  const { wbSource: source = 'preview', wbStickerSize = '', wbTokenAvailable = false, wbPrintOnRowMenu: printOnRowMenu = false } =
    await chrome.storage.local.get(['wbSource', 'wbStickerSize', 'wbTokenAvailable', 'wbPrintOnRowMenu']);
  wbSource.value = source;
  wbSource.options[1].disabled = !wbTokenAvailable;
  wbSource.disabled = false;
  wbPrintOnRowMenu.checked = printOnRowMenu;
  wbPrintOnRowMenu.disabled = source !== 'api' || !wbTokenAvailable;
  wbSize.value = wbStickerSize;
  wbSizeField.hidden = source !== 'api';
  wbStatus.textContent = wbTokenAvailable
    ? 'Токен хранится в Windows.'
    : 'Для печати без окна укажите базовый токен «Маркетплейс», «Только чтение».';
}

wbSettings.addEventListener('toggle', async () => {
  if (!wbSettings.open) return;
  wbToken.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'wb-token-status' });
    await refreshWbSettings();
    wbToken.disabled = !response?.ok;
    if (!response?.ok) wbStatus.textContent = 'Для настроек WB API нужна обновлённая служба Windows.';
  } catch {
    wbStatus.textContent = 'Не удалось подключиться к службе Windows.';
  }
});
wbSource.addEventListener('change', async () => {
  await chrome.storage.local.set({ wbSource: wbSource.value });
  await refreshWbSettings();
});
wbPrintOnRowMenu.addEventListener('change', () => chrome.storage.local.set({ wbPrintOnRowMenu: wbPrintOnRowMenu.checked }));
wbSize.addEventListener('change', () => chrome.storage.local.set({ wbStickerSize: wbSize.value }));
wbToken.addEventListener('click', async () => {
  wbStatus.textContent = 'Окно токена откроется в Windows.';
  try {
    const response = await chrome.runtime.sendMessage({ type: 'wb-token-open' });
    if (!response?.ok) wbStatus.textContent = 'Не удалось открыть окно токена.';
  } catch {
    wbStatus.textContent = 'Не удалось открыть окно токена.';
  }
});

chrome.storage.session.get('lastJob').then(({ lastJob }) => showLastJob(lastJob));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.lastJob) showLastJob(changes.lastJob.newValue);
  if (area === 'local' && changes.wbTokenAvailable && wbSettings.open) void refreshWbSettings();
});
