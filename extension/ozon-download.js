(() => {
  const anchor = HTMLAnchorElement.prototype;
  const click = anchor.click;
  const dispatch = anchor.dispatchEvent;

  function offerLabel(link) {
    if (!(link instanceof HTMLAnchorElement)) return false;
    const filename = link.download;
    const url = link.href;
    if (!filename?.startsWith('posting-label-') || !filename.endsWith('.pdf') ||
        !url.startsWith(`blob:${location.origin}/`)) return false;
    return !window.dispatchEvent(new CustomEvent('qr-autoprint:ozon-pdf', {
      cancelable: true, detail: JSON.stringify({ filename, url })
    }));
  }

  if (click.qrAutoPrintOzon) return;
  anchor.click = function (...args) {
    if (!offerLabel(this)) return Reflect.apply(click, this, args);
  };
  anchor.click.qrAutoPrintOzon = true;
  anchor.dispatchEvent = function (event) {
    if (event?.type === 'click' && offerLabel(this)) return true;
    return Reflect.apply(dispatch, this, [event]);
  };
})();
