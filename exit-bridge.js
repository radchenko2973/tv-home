/* Personal launch adapter. ES5, compatible with older TV web engines. */
(function (w, d) {
  'use strict';
  var leaving = false;
  function exit() {
    if (leaving) return true;
    leaving = true;
    try {
      if (w.LiftEmbeddedSession && w.LiftEmbeddedSession.close) w.LiftEmbeddedSession.close();
    } catch (ignorePlayer) {}
    // A closed film card can leave entries ahead of the current page. A new
    // same-document entry truncates those before calculating the root offset.
    try { w.history.pushState(w.history.state, '', w.location.href); } catch (ignoreHistory) {}
    var target = 0;
    try { target = Number(w.sessionStorage.getItem('personal.msx.returnIndex')) || 0; } catch (ignoreStorage) {}
    if (target < 0 || target >= w.history.length - 1) target = 0;
    var delta = target + 1 - w.history.length;
    if (delta < 0) w.history.go(delta);
    else w.location.replace('https://msx.benzac.de/exit.html');
    w.setTimeout(function () { leaving = false; }, 1500);
    return true;
  }
  w.LiftMSX = {active: w.top === w, requestExit: exit, exit: exit};
  if (w.LiftMSX.active) d.documentElement.setAttribute('data-lift-msx', '1');
})(window, document);
