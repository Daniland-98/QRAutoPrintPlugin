import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const tempRoot = await realpath(tmpdir());
const temp = await mkdtemp(join(tempRoot, 'qr-autoprint-audit-'));
let chrome;
try {
  const extension = join(temp, 'extension');
  await cp(join(import.meta.dirname, '..', 'extension'), extension, { recursive: true });
  const worker = join(extension, 'background.js');
  const original = await readFile(worker, 'utf8');
  const nativeCall = 'return await chrome.runtime.sendNativeMessage(HOST_NAME, message);';
  assert(original.includes(nativeCall));
  await writeFile(worker, original.replace(nativeCall,
    'globalThis.jobs ??= []; globalThis.jobs.push({ command: message.command, orderId: message.orderId }); if (globalThis.printHold) await globalThis.printHold; return { ok: true, printer: "Mock" };'));
  const chromePath = process.env.QR_AUTOPRINT_CHROME ||
    join(process.env.ProgramFiles || 'C:/Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
  chrome = spawn(chromePath, [
    '--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--user-data-dir=' + join(temp, 'profile')
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map(), pages = new Map(), rules = new Map();
  chrome.on('error', (error) => console.error('Could not launch the test browser:', error.message));
  let wire = '', id = 0;
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const request = ++id;
    const timer = setTimeout(() => reject(new Error('CDP timeout ' + method)), 8000);
    pending.set(request, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(method + ': ' + message.error.message));
      else resolve(message.result);
    });
    chrome.stdio[3].write(JSON.stringify({ id: request, method, params, sessionId }) + '\0');
  });
  chrome.stdio[4].setEncoding('utf8');
  chrome.stdio[4].on('data', (data) => {
    wire += data;
    let end;
    while ((end = wire.indexOf('\0')) !== -1) {
      const message = JSON.parse(wire.slice(0, end));
      wire = wire.slice(end + 1);
      if (message.id) {
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      } else if (message.method === 'Fetch.requestPaused') {
        const html = rules.get(message.sessionId);
        void send('Fetch.fulfillRequest', {
          requestId: message.params.requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(html).toString('base64')
        }, message.sessionId);
      }
    }
  });
  const { id: extensionId } = await send('Extensions.loadUnpacked', { path: extension });
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: temp });
  async function poll(fn, description, ms = 5000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await fn()) return;
      await pause(75);
    }
    throw new Error(description);
  }
  async function evaluate(sessionId, expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true }, sessionId);
    assert(!exceptionDetails, result.description);
    return result.value;
  }
  async function createPage(url, html) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    rules.set(sessionId, html);
    pages.set(sessionId, targetId);
    await send('Fetch.enable', { patterns: [{ urlPattern: 'https://seller.*' }] }, sessionId);
    await send('Page.navigate', { url }, sessionId);
    await poll(() => evaluate(sessionId, 'document.readyState === "complete" && Boolean(document.body?.id)'), 'fixture unavailable');
    await pause(250);
    return sessionId;
  }
  async function click(session, id, count = 1) {
    await send('Target.activateTarget', { targetId: pages.get(session) });
    const [x, y] = await evaluate(session, '(() => { const r = document.getElementById(' + JSON.stringify(id) + ').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: count }, session);
    }
  }
  const wbHtml = '<meta charset="utf-8"><body id="wb">'
    + '<div data-testid="Table-row-view"><div data-testid="Cell--id"><span class="PrimaryTableLine__x">123456</span></div>'
    + '<button id="options" data-testid="On-assembly-tasks-row-button">...</button>'
    + '<button id="label" aria-labelledby="text"><span id="text">Печать стикеров</span></button></div>'
    + '<button id="unrelated">Other</button><script>'
    + 'const pdf = () => URL.createObjectURL(new Blob(["%PDF-1.4 fixture"], { type: "application/pdf" }));'
    + 'label.onclick = () => { if (window.delayed) { const tab = open(""); setTimeout(() => tab.location = pdf(), 150); }'
    + 'else if (window.unbound) setTimeout(() => open(pdf()), 150); else open(pdf()); };'
    + 'unrelated.onclick = () => open(pdf());</script>';
  const ozonHtml = '<meta charset="utf-8"><body id="ozon"><table><tr><td>12345-12-34</td>'
    + '<td data-widget="fbs-table-column-actions-actions"><button title="Формат 58 x 40" id="label">Этикетка</button>'
    + '</td></tr></table><script>'
    + 'window.download = function () {'
    + ' const url = URL.createObjectURL(new Blob(["%PDF-1.4 fixture"], { type: window.invalid ? "text/plain" : "application/pdf" }));'
    + ' const link = document.createElement("a"); link.href = url; link.download = "posting-label-12345-12-34.pdf";'
    + ' link.click(); if (window.twice) link.dispatchEvent(new MouseEvent("click")); setTimeout(() => URL.revokeObjectURL(url), 50);'
    + '}; label.onclick = () => setTimeout(download, window.delay || 0);</script>';
  const wb = await createPage('https://seller.wildberries.ru/fixture', wbHtml);
  let service;
  await poll(async () => {
    service = (await send('Target.getTargets')).targetInfos.find(({ type, url }) => type === 'service_worker' && url.startsWith('chrome-extension://' + extensionId));
    return service;
  }, 'service worker unavailable');
  const { sessionId: sw } = await send('Target.attachToTarget', { targetId: service.targetId, flatten: true });
  const jobs = () => evaluate(sw, 'globalThis.jobs || []');
  const expectJobs = async (count, label) => {
    await poll(async () => (await jobs()).length >= count, label);
    assert.equal((await jobs()).length, count, label);
    console.log('OK ' + label);
  };
  const expectPrintStatus = async (text) => {
    await poll(async () => {
      const { lastJob } = await evaluate(sw, 'chrome.storage.session.get("lastJob")');
      return lastJob?.text === text && lastJob.failed === false;
    }, 'Expected success status: ' + text);
  };
  await click(wb, 'label');
  await expectJobs(1, 'WB direct preview');
  await expectPrintStatus('Этикетка WB (предпросмотр) отправлена на принтер Mock.');
  await evaluate(wb, 'window.delayed = true');
  await click(wb, 'label');
  await expectJobs(2, 'WB blank window then PDF');
  await evaluate(wb, 'window.delayed = false; window.unbound = true');
  await click(wb, 'label');
  await click(wb, 'unrelated');
  await pause(900);
  assert.equal((await jobs()).length, 2);
  console.log('OK WB unbound and unrelated previews stay manual');
  await evaluate(sw, 'chrome.storage.local.set({wbSource: "api", wbTokenAvailable: true, wbPrintOnRowMenu: true})');
  await pause(200);
  await click(wb, 'options');
  await click(wb, 'options', 2);
  await expectJobs(3, 'WB API row and double click');
  await expectPrintStatus('Этикетка WB (API) отправлена на принтер Mock.');
  assert.deepEqual((await jobs()).at(-1), { command: 'print-wb-order', orderId: '123456' });
  await evaluate(wb, 'document.querySelector("[data-testid=Table-row-view]").setAttribute("data-assembly-order-id", "987654")');
  await click(wb, 'options');
  await pause(400);
  assert.equal((await jobs()).length, 3);
  console.log('OK WB ambiguous order ID rejected');
  const ozon = await createPage('https://seller.ozon.ru/fixture', ozonHtml);
  await evaluate(ozon, 'window.twice = true');
  await click(ozon, 'label');
  await click(ozon, 'label', 2);
  await expectJobs(4, 'Ozon one PDF and one print on duplicate offers');
  await expectPrintStatus('Этикетка Ozon отправлена на принтер Mock.');
  const other = await createPage('https://seller.ozon.ru/other', ozonHtml);
  await evaluate(ozon, 'window.invalid = true; window.twice = false');
  await click(ozon, 'label');
  await poll(() => evaluate(ozon, '[...document.body.children].some(el => el.shadowRoot?.textContent.includes("Не удалось передать PDF напрямую"))'), 'Ozon retry status');
  await evaluate(ozon, 'window.invalid = false; window.delay = 900');
  await click(ozon, 'label');
  await evaluate(other, 'download()');
  await pause(500);
  assert.equal((await jobs()).length, 4);
  await expectJobs(5, 'Ozon retry accepts only exact download from the clicked tab');
  assert.equal((await jobs()).at(-1).command, 'print-configured');
  await evaluate(ozon, 'window.delay = 0');
  await evaluate(sw, 'globalThis.printHold = new Promise(resolve => { globalThis.releasePrint = resolve }); true');
  await click(ozon, 'label');
  await expectJobs(6, 'held mock job started');
  await click(ozon, 'label');
  await pause(350);
  await evaluate(sw, 'chrome.storage.local.set({enabled: false})');
  await pause(200);
  await evaluate(sw, 'chrome.storage.local.set({enabled: true})');
  await pause(200);
  await evaluate(sw, 'globalThis.releasePrint(); globalThis.printHold = null');
  await pause(400);
  assert.equal((await jobs()).length, 6);
  console.log('OK disabling and re-enabling invalidates work queued earlier');
  await send('Browser.close').catch(() => {});
} finally {
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    chrome.kill();
    await new Promise((resolve) => chrome.once('exit', resolve));
  }
  const resolved = await realpath(temp);
  assert(dirname(resolved) === tempRoot && basename(resolved).startsWith('qr-autoprint-audit-'));
  await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
