(() => {
  const open = window.open;
  if (open.qrAutoPrintWb) return;

  window.open = function (url, target) {
    const click = window.event;
    if (click?.type !== 'click' || !click.isTrusted) return Reflect.apply(open, this, arguments);

    const blob = typeof url === 'string' && url.startsWith('blob:' + location.origin + '/');
    const blank = (url == null || url === '' || url === 'about:blank') &&
      (!target || (typeof target === 'string' && target.toLowerCase() === '_blank'));
    if (!blob && !blank) return Reflect.apply(open, this, arguments);

    // Keep a blank tab opened by the click identifiable while WB prepares its PDF.
    const key = blank ? 'about:blank#qr-autoprint-wb-' + crypto.randomUUID() : url;
    const unclaimed = window.dispatchEvent(new CustomEvent('qr-autoprint:wb-preview', {
      cancelable: true, detail: JSON.stringify({ key, timeStamp: click.timeStamp })
    }));
    const args = [...arguments];
    if (blank && !unclaimed) args[0] = key;
    return Reflect.apply(open, this, args);
  };
  window.open.qrAutoPrintWb = true;
})();
