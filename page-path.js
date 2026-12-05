/* Preserve page names expected by the upstream application after host redirects. */
(function (w) {
  var path = w.location.pathname;
  if (/\/(index|reco|mine|search|profile|settings|history|person|login|universal)$/.test(path)) {
    try { w.history.replaceState(w.history.state, '', path + '.html' + w.location.search + w.location.hash); } catch (ignore) {}
  }
})(window);
