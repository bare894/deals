// Google Analytics 4 (gtag.js), loaded by index.html on every page.
// Not counted on /admin, /login, /account and /deals/<id>/edit (see INTERNAL below).
// Kept out of index.html because the CSP forbids inline scripts. Skipped on localhost so
// development traffic stays out of the reports (gtag() then just queues into dataLayer).
// The SPA sends page_view itself after each route renders (trackPageView in app.js), so the
// automatic page_view on load is turned off.
(() => {
  const MEASUREMENT_ID = 'G-BSMZRCKB6Y';
  window.dataLayer = window.dataLayer || [];
  // Our own admin, sign-in, account and edit pages stay out of the reports: no event (page views
  // included) is sent while the visitor is on one. The path is checked on every call because the SPA
  // changes routes without reloading this script.
  const INTERNAL = /^\/(admin|login|account)(\/|$)|^\/deals\/\d+\/edit\/?$/;
  window.gtag = function gtag() {
    if (arguments[0] === 'event' && INTERNAL.test(location.pathname)) return;
    window.dataLayer.push(arguments);
  };
  if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return;
  const s = document.createElement('script');
  s.async = true;
  s.src = `https://www.googletagmanager.com/gtag/js?id=${MEASUREMENT_ID}`;
  document.head.appendChild(s);
  window.gtag('js', new Date());
  window.gtag('config', MEASUREMENT_ID, { send_page_view: false });
})();
