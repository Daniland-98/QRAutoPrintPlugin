const toggle = document.querySelector('#enabled');
const modeSelect = document.querySelector('#mode');
const printerField = document.querySelector('#printer-field');
const printerSelect = document.querySelector('#printer');
const status = document.querySelector('#status');
const lastJob = document.querySelector('#last-job');
const refresh = document.querySelector('#refresh');
const fileSettings = document.querySelector('#file-settings');
let statusRequest = 0;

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

function showPrinters(printers, selected) {
  printerSelect.replaceChildren(new Option('Как в Chrome (автоматически)', ''));
  for (const printer of printers) {
    const option = new Option(printer.available ? printer.name : `${printer.name} — через Chrome`, printer.name);
    option.disabled = !printer.available;
    printerSelect.add(option);
  }
  if (selected && !printers.some((printer) => printer.name === selected)) {
    const missing = new Option(`${selected} — недоступен`, selected);
    missing.disabled = true;
    printerSelect.add(missing);
  }
  printerSelect.value = selected || '';
  printerSelect.disabled = !printers.some((printer) => printer.available);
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
        ? 'После скачивания PDF откроется в Chrome. Нажмите Ctrl+P и выберите принтер.'
        : 'Разрешите «Открывать файлы по ссылкам» в настройках расширения, чтобы Chrome мог открыть скачанный PDF.', !allowed);
      return;
    }

    printerSelect.disabled = true;
    showStatus('Получаем список принтеров Windows…');
    const response = await chrome.runtime.sendMessage({ type: 'host-status' });
    if (request !== statusRequest) return;
    if (!response?.ok || !Array.isArray(response.printers)) {
      showPrinters([], null);
      showStatus(response?.error || 'Не удалось получить список принтеров Windows.', true);
      return;
    }

    showPrinters(response.printers, response.requestedPrinter);
    if (!response.printer) {
      showStatus(response.selectionError || 'Выберите принтер.', true);
    } else {
      const source = response.source === 'chrome' ? 'Из Chrome' :
        response.source === 'windows' ? 'Параметры Windows' : 'Выбранный принтер';
      const scales = { PrintableArea: 'по области печати', Paper: 'по размеру бумаги' };
      const scale = scales[response.scaling] || `${response.scalePercent}%`;
      showStatus(`${source}: ${response.printer} · ${response.paper} · ${scale}.`);
    }
  } catch {
    if (request === statusRequest) showStatus('Не удалось проверить настройки печати.', true);
  } finally {
    if (request === statusRequest) refresh.disabled = false;
  }
}

chrome.storage.local.get(['enabled', 'mode']).then(({ enabled = true, mode = 'windows' }) => {
  toggle.checked = enabled;
  toggle.disabled = false;
  modeSelect.value = mode;
  modeSelect.disabled = false;
  return refreshStatus();
}).catch(() => showStatus('Не удалось прочитать настройки печати.', true));

toggle.addEventListener('change', () => chrome.storage.local.set({ enabled: toggle.checked }));
modeSelect.addEventListener('change', async () => {
  await chrome.storage.local.set({ mode: modeSelect.value });
  await refreshStatus();
});
printerSelect.addEventListener('change', async () => {
  await chrome.storage.local.set({ printer: printerSelect.value });
  await refreshStatus();
});
refresh.addEventListener('click', refreshStatus);
fileSettings.addEventListener('click', () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` }));
chrome.storage.session.get('lastJob').then(({ lastJob }) => showLastJob(lastJob));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.lastJob) showLastJob(changes.lastJob.newValue);
});
