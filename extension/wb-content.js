(() => {
  const runtime = chrome.runtime;
  if (!runtime?.id || globalThis.wbLabelRuntime === runtime) return;
  globalThis.wbLabelRuntime = runtime;

  const orderAttr = '[data-assembly-order-id]';
  const orderPattern = /^[1-9]\d{0,18}$/;
  const wbRow = '[data-testid="Table-row-view"]';
  const wbIdCell = ':scope > :is([data-testid="Cell--id"], [class*="Table-cell--id__"])';
  const wbTrigger = '[data-testid="On-assembly-tasks-row-button"]';
  const wbDropdown = '[class^="Custom-dropdown-slot__"], [class*=" Custom-dropdown-slot__"]';
  const orderRow = `${wbRow}, tr, [role="row"], ${orderAttr}`;
  const previewWindowMs = 15_000;
  let directMode = false;
  let autoPrint = false;
  let printOnRowMenu = false;
  let openedMenu;
  let previewClick;
  let settingsVersion = 0;

  async function readSettings() {
    const request = ++settingsVersion;
    const settings = await chrome.storage.local.get({
      enabled: true, wbSource: 'preview', wbTokenAvailable: false, wbPrintOnRowMenu: false
    }).catch(() => ({}));
    if (request !== settingsVersion) return;
    autoPrint = settings.enabled === true;
    directMode = autoPrint && settings.wbSource === 'api' && settings.wbTokenAvailable;
    printOnRowMenu = settings.wbPrintOnRowMenu === true;
    if (!autoPrint) clearPendingClicks();
  }

  function clearPendingClicks() {
    openedMenu = undefined;
    previewClick = undefined;
  }

  function getStickerMenuItem(target) {
    const item = target.closest('[aria-labelledby]');
    if (!item || item.getAttribute('aria-disabled') === 'true') return null;
    const label = document.getElementById(item.getAttribute('aria-labelledby'));
    return item.contains(label) && /^Печать стикер(?:а|ов)$/.test(label.textContent.trim()) ? item : null;
  }

  function getOrderId(row) {
    if (!row) return null;
    const ids = new Set();
    // The FBS supply table renders the assembly order ID in the primary line of its id column.
    if (row.matches(wbRow)) {
      for (const line of row.querySelectorAll(`${wbIdCell} [class^="PrimaryTableLine__"]`)) {
        const value = line.textContent.trim();
        if (line.closest(wbRow) === row && orderPattern.test(value)) ids.add(value);
      }
    }
    for (const element of [row, ...row.querySelectorAll(orderAttr)]) {
      if (element !== row && element.parentElement.closest(orderRow) !== row) continue;
      const value = element.getAttribute('data-assembly-order-id');
      if (orderPattern.test(value || '')) ids.add(value);
    }
    for (const match of row.innerText.matchAll(/(?:ID\s+сборочного задания|номер\s+сборочного задания|сборочное задание(?=\s*[:№]))\s*[:№]?\s*([1-9]\d{0,18})(?!\d)/giu)) {
      ids.add(match[1]);
    }
    return ids.size === 1 ? ids.values().next().value : null;
  }

  function getWbStickerMenus() {
    return [...document.querySelectorAll(wbDropdown)].filter((menu) => (
      menu.getClientRects().length > 0
      && [...menu.querySelectorAll('[aria-labelledby]')].some((item) => getStickerMenuItem(item) === item)
    ));
  }

  function isMenuNearTrigger(menu, trigger) {
    const popup = menu.getBoundingClientRect();
    const button = trigger.getBoundingClientRect();
    const verticalGap = Math.max(0, popup.top - button.bottom, button.top - popup.bottom);
    return popup.left <= button.right + 24 && popup.right >= button.left - 24 && verticalGap <= 32;
  }

  function getMenuOrder(item) {
    const row = item.closest(orderRow);
    if (row) return getOrderId(row);
    if (!openedMenu?.trigger.isConnected || openedMenu.trigger.getAttribute('aria-expanded') === 'false') return null;
    if (openedMenu.trigger.closest(orderRow) !== openedMenu.row || getOrderId(openedMenu.row) !== openedMenu.id) return null;

    const popupIds = (openedMenu.trigger.getAttribute('aria-controls') || '').split(/\s+/);
    if (popupIds.some((id) => id && document.getElementById(id)?.contains(item))) return openedMenu.id;
    const menu = item.closest('[role="menu"]');
    const labels = (menu?.getAttribute('aria-labelledby') || '').split(/\s+/);
    if (openedMenu.trigger.id && labels.includes(openedMenu.trigger.id)) return openedMenu.id;

    // WB's FBS actions render their menu in a separate portal without an ARIA link to the button.
    const slot = item.closest(wbDropdown);
    if (!slot || !openedMenu.trigger.matches(wbTrigger) || openedMenu.previousMenus.includes(slot)) return null;
    const visibleMenus = getWbStickerMenus();
    if (visibleMenus.length === 1 && visibleMenus[0] === slot && isMenuNearTrigger(slot, openedMenu.trigger)) {
      return openedMenu.id;
    }
    return null;
  }

  function submitPreview(click, key) {
    if (previewClick !== click || click.submitted) return;
    click.submitted = true;
    void chrome.runtime.sendMessage({
      type: 'wb-label-click', time: click.time, apiFallback: click.apiFallback, previewKey: key
    }).catch(() => {});
  }

  async function onClick(event) {
    if (!autoPrint || !event.isTrusted || !(event.target instanceof Element)) return;
    if (!chrome.runtime?.id) {
      document.removeEventListener('click', onClick, true);
      return;
    }
    const time = Date.now();
    const item = getStickerMenuItem(event.target);
    if (item && event.detail > 1) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    const rowMenu = !item && directMode && printOnRowMenu ? event.target.closest(wbTrigger) : null;
    const fromRowMenu = !!rowMenu && !rowMenu.matches(':disabled, [aria-disabled="true"]');
    const rowOrder = fromRowMenu ? getOrderId(rowMenu.closest(wbRow)) : null;
    const menuOrder = item ? getMenuOrder(item) : null;
    const orderId = directMode ? rowOrder || menuOrder : null;
    if (orderId) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.detail > 1) return;
      const trigger = openedMenu?.id === orderId ? openedMenu.trigger : null;
      openedMenu = null;
      if (item?.isConnected && trigger?.matches(wbTrigger) && trigger.closest(wbRow)) trigger.click();
      try {
        const response = await chrome.runtime.sendMessage({
          type: 'wb-api-click', clickId: crypto.randomUUID(), time, orderId, fromRowMenu
        });
        if (!response?.ok) {
          globalThis.labelStatus.show('Настройки печати WB изменились. Повторите нажатие или откройте предпросмотр.', true);
        }
      } catch (error) {
        if (/context invalidated/i.test(error?.message || '')) {
          document.removeEventListener('click', onClick, true);
        }
        globalThis.labelStatus.show('Обновите страницу WB и повторите печать.', true);
      }
      return;
    }

    if (event.detail > 1) return;
    openedMenu = null;
    if (!item && !fromRowMenu) {
      const trigger = event.target.closest(`${wbTrigger}, [aria-controls], [aria-haspopup]`);
      const row = trigger?.closest(orderRow);
      const id = getOrderId(row);
      if (id) openedMenu = { trigger, row, id, previousMenus: trigger.matches(wbTrigger) ? getWbStickerMenus() : [] };
    }
    if (!item) return;
    const click = { time, timeStamp: event.timeStamp, clickId: crypto.randomUUID(), apiFallback: directMode, previews: [] };
    previewClick = click;
    window.dispatchEvent(new CustomEvent('qr-autoprint:wb-order-click', {
      detail: JSON.stringify({ clickId: click.clickId, orderId: menuOrder })
    }));
    setTimeout(() => {
      if (click.previews.length === 1) submitPreview(click, click.previews[0]);
    }, 0);
    setTimeout(() => {
      if (previewClick === click) previewClick = undefined;
    }, previewWindowMs);
  }

  window.addEventListener('qr-autoprint:wb-preview', (event) => {
    if (!previewClick || event.target !== window || !event.cancelable ||
        typeof event.detail !== 'string' || event.detail.length > 512) return;
    let data;
    try { data = JSON.parse(event.detail); } catch { return; }
    if (typeof data?.key !== 'string') return;
    if (data.timeStamp === previewClick.timeStamp) {
      event.preventDefault();
      previewClick.previews.push(data.key);
    } else if (data.clickId === previewClick.clickId && previewClick.previews.length === 0) {
      submitPreview(previewClick, data.key);
    }
  });

  void readSettings();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && ['enabled', 'wbSource', 'wbTokenAvailable', 'wbPrintOnRowMenu'].some((key) => key in changes)) {
      if (changes.enabled?.newValue === false) {
        autoPrint = false;
        clearPendingClicks();
      }
      void readSettings();
    }
  });
  document.addEventListener('click', onClick, { capture: true });
})();
