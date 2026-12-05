/* Browser TV/mobile adapter. No privileged Samsung/LG/VIDAA APIs. ES5. */
(function (root) {
  'use strict';
  if(root.__liftAuthBlocked)return;

  var doc = root.document,
    client = root.LiftPlayerClient,
    providers = root.LiftPlayerProviders || {},
    video = el('video');
  var tv = /SMART-TV|Tizen|Web0S|webOS|NetCast|VIDAA|Hisense/i.test(navigator.userAgent),
    ui = client.param('ui');
  if (ui === 'tv') {
    tv = true;
  }
  if (ui === 'mobile') {
    tv = false;
  }
  var cursorMode=false;try{cursorMode=localStorage.getItem('lift.tv.remote.mode.v1')==='cursor';}catch(ignore){}
  doc.body.className = tv ? 'tv'+(cursorMode?'':' player-remote') : '';
  var player,
    recorder = null,
    cancel = null,
    disposed = false,
    generation = 0,
    menuOwner = null,
    menuFrame = null,
    menuParents = [],
    menuAction = null,
    lastControl = null,
    pendingResume = false,
    hidden = false,
    hideTimer = null,
    scrubbing = false,
    features = null,
    mobileControls = null,
    mobileGestures = null,
    mobileLayout = null;
  var p2pPanel = root.LiftP2PDebug && root.LiftP2PDebug.enabled() ? new root.LiftP2PDebug.Panel(el('screen')) : null;
  if(p2pPanel)root.LiftP2PDebug.snapshot=function(){return p2pPanel.snapshot();};
  var bufferIndicator = el('buffer-indicator'), sampledPosition = null, sampledFrames = null, lastProgressAt = 0;
  var seekRetry = false;
  var errorReport = '', debugOpen = false, readingStats = false;
  function debugText(value) {
    return String(value==null?'—':value).replace(/https?:\/\/[^\s"'<>]+/gi,function(url){var host=url.match(/^https?:\/\/([^/?#]+)/i);return host?host[1].replace(/^.*@/,'')+'/…':'[URL]';})
      .replace(/((?:token|authorization|cookie|signature|_ap_sig)\s*[:=]\s*)[^\s,;]+/gi,'$1[скрыто]').slice(0,500);
  }
  function resetErrorDebug() {
    debugOpen=false;errorReport='';el('error-debug').className='hidden';
    el('error-details').textContent='Диагностика';el('error-details').setAttribute('aria-expanded','false');
  }
  function closeErrorDebug() {
    debugOpen=false;el('error-debug').className='hidden';el('playback-error').className='';
    el('error-details').textContent='Диагностика';el('error-details').setAttribute('aria-expanded','false');focus(el('error-details'));
  }
  function videoHealthText(d){
    var h=d.videoHealth;
    if (!h) return '';
    return 'Видеокадры: '+(h.method||'нет API')+' / '+(h.frames==null?'—':h.frames)+
      '\nВосстановления после фона: '+(h.backgroundRestarts||0);
  }
  function hybridFallbackText(d) {
    if (d.source !== 'hls') return '';
    var attempts = d.attempts || [];
    for (var i = attempts.length - 1; i >= 0; i--) {
      if (!attempts[i].hybridAudio || !attempts[i].reason) continue;
      var reason=attempts[i].reason, messages={
        hls_ac3_ac3_requires_aac_worker:'В HLS звук AC‑3. Для его преобразования нужны AAC, WebAssembly и Worker.',
        hls_ac3_audio_wasm_unsupported:'Браузер не смог запустить преобразование AC‑3 в AAC.',
        hls_ac3_audio_worker_timeout:'Преобразование звука не успело вовремя.',
        hls_ac3_no_hls_audio_group:'В плейлисте HLS нет отдельных звуковых дорожек.',
        hls_audio_play_timeout:'Браузер подготовил поток, но воспроизведение не началось.',
        hls_audio_stalled:'Время воспроизведения перестало двигаться.',
        hls_audio_resume_timeout:'Не удалось начать с сохранённой позиции.'
      };
      return '\nVP9 + звук из HLS: переход на HLS · ' + (messages[reason] || reason);
    }
    return '';
  }
  var attemptReasons = {
    hls_ac3_source_http: 'сбой загрузки файла',
    dash_error_25: 'ошибка загрузки MPD-манифеста', dash_error_26: 'ошибка загрузки индекса сегментов',
    dash_error_27: 'ошибка загрузки медиасегмента', dash_error_28: 'ошибка загрузки начального сегмента',
    hls_mediaError_manifestIncompatibleCodecsError: 'в плейлисте HLS нет совместимого набора кодеков',
    hls_networkError_manifestLoadError: 'не удалось загрузить плейлист HLS',
    hls_networkError_manifestLoadTimeOut: 'истекло время загрузки плейлиста HLS',
    hls_networkError_fragLoadError: 'не удалось загрузить сегмент HLS',
    hls_networkError_fragLoadTimeOut: 'истекло время загрузки сегмента HLS',
    media_error_1: 'загрузка прервана', media_error_2: 'сетевая ошибка', media_error_3: 'ошибка декодирования',
    media_error_4: 'формат или источник не поддерживается', dash_mse_unsupported: 'MSE недоступен',
    hls_mse_unsupported: 'HLS.js не подтвердил поддержку', policy_no_video: 'после проверок dash.js и настроек плеера нет доступных видеодорожек',
    dash_policy_unavailable: 'dash.js не поддерживает фильтр дорожек', startup_timeout: 'истекло время запуска',
    buffering_timeout: 'истекло время буферизации', hls_ac3_no_dash_audio: 'в DASH нет дорожки для подстановки звука из HLS',
    library_load_failed: 'не удалось загрузить библиотеку', library_timeout: 'истекло время загрузки библиотеки',
    play_failed: 'браузер отклонил запуск воспроизведения'
  };
  function requestDebugLines(attempt) {
    var info = attempt.requestDebug;
    if (!info) return [];
    var parts = [info.stage, info.file, info.outcome];
    if (info.outcome) parts.push(info.httpStatus > 0 ? 'HTTP ' + info.httpStatus : 'HTTP-код недоступен');
    if (info.wsError) parts.push('резерв WS · ' + info.wsError);
    if (info.elapsedMs != null) parts.push((info.elapsedMs / 1000).toFixed(1) + ' с');
    if (info.bufferSeconds != null) parts.push('буфер ' + info.bufferSeconds.toFixed(1) + ' с');
    var rows = [parts.filter(Boolean).map(debugText).join(' · ')];
    if (info.lastError) rows.push('Последнее предупреждение HLS.js · ' + debugText(info.lastError));
    return rows;
  }
  function streamDecisionLines(d, includeAttempts) {
    var lines = (d.streamDecisions || []).map(function (line) { return debugText(line); });
    if (includeAttempts) (d.attempts || []).forEach(function (a) {
      var label = {dash_av1:'DASH AV1', dash_vp9:'DASH VP9', hls:a.engine === 'native' ? 'системный HLS' : 'HLS.js'}[a.source] || a.engine;
      var parts = [label + (a.hybridAudio ? ' + звук из HLS' : '') + (a.viaApi ? ' через API' : ''),
        attemptReasons[a.reason] || 'ошибка попытки', a.reason];
      if (a.httpStatus > 0) parts.push('HTTP ' + a.httpStatus);
      if (a.mediaCode) parts.push('media ' + a.mediaCode);
      if (a.detail && a.detail !== a.reason) parts.push(a.detail);
      if (a.message) parts.push(a.message);
      lines.push(parts.filter(Boolean).map(debugText).join(' · '));
      lines = lines.concat(requestDebugLines(a));
    });
    return lines.length ? ['Выбор потока'].concat(lines) : [];
  }
  function mediaTransportText(d){
    var m=d.mediaTransport;if(!m)return 'WS: '+(d.engine==='native'?'системный плеер · недоступен':'резерв API');
    return 'WS: '+(m.enabled?'готов':'недоступен')+' · запросов '+m.attempts+' · загружено '+m.completed+' / '+((m.bytes||0)/1048576).toFixed(1)+' МБ'+(m.lastError?' · '+m.lastError:'');
  }
  function mediaSource() { return root.ManagedMediaSource || root.MediaSource || root.WebKitMediaSource; }
  function playbackErrorReport(reason, sourceFailure) {
    var d={},ms=mediaSource();
    try{if(!sourceFailure&&player&&player.getVideoDiagnostics)d=player.getVideoDiagnostics()||{};}catch(ignore){}
    function supports(type){try{return ms&&ms.isTypeSupported?String(ms.isTypeSupported(type)):'нет API';}catch(ignore){return 'ошибка проверки';}}
    var nativeHls='нет API';try{if(video.canPlayType)nativeHls=video.canPlayType('application/vnd.apple.mpegurl')||'нет';}catch(ignore){}
    var lines=['Lift · dashp2p1','Ошибка: '+debugText(reason||d.failure),
      'Браузер: '+debugText(navigator.userAgent),'Сеть online: '+debugText(navigator.onLine),
      'Режим: '+debugText(d.mode||mode)+' · Native HLS: '+nativeHls,
      'MSE: '+!!root.MediaSource+' · MMS: '+!!root.ManagedMediaSource+' · WebKitMediaSource: '+!!root.WebKitMediaSource,
      'MSE H.264: '+supports('video/mp4; codecs="avc1.42E01E"')+' · VP9: '+supports('video/webm; codecs="vp9"')+' · vp09: '+supports('video/webm; codecs="vp09.00.10.08"')+' · AV1 WebM: '+supports('video/webm; codecs="av01.0.08M.08"'),
      'MSE аудио: WebM Opus '+supports('audio/webm; codecs="opus"')+' · AC‑3 '+supports('audio/mp4; codecs="ac-3"')+' · AAC '+supports('audio/mp4; codecs="mp4a.40.2"')+' · WebAssembly '+!!root.WebAssembly+' · Worker '+!!root.Worker,
      'Hls.js: '+debugText(root.Hls&&root.Hls.version)+' · dash.js: '+debugText(root.dashjs&&root.dashjs.Version),
      'Потоки: '+(d.availableStreams||[]).join(', '),
      'Кандидаты: '+(d.candidates||[]).map(function(s){return s.engine+'/'+s.source+' @ '+s.host+(s.viaApi?' [через API]':'');}).join(', ')];
    lines = lines.concat(streamDecisionLines(d, false));
    lines.push(mediaTransportText(d));
    if(d.policy)lines.push('4K: '+debugText(d.policy.allow4k)+' · HDR: '+debugText(d.policy.hdr));
    if(d.playback)lines.push('Позиция: '+debugText(player.getPosition())+' · seek: '+debugText(d.playback.seekTarget)+' · ready: '+debugText(d.playback.readyState));
    if(d.videoHealth)lines.push(videoHealthText(d));
    var rows=d.attempts||[];
    lines.push('Попытки: '+rows.length);
    rows.forEach(function(a,i){
      var stages={dash_error_25:'Загрузка MPD-манифеста',dash_error_26:'Загрузка индекса сегментов',dash_error_27:'Загрузка медиасегмента',dash_error_28:'Загрузка начального сегмента'};
      lines.push((i+1)+'. '+debugText(a.engine)+' / '+debugText(a.source)+' @ '+debugText(a.host)+' · '+Math.round((a.elapsedMs||0)/100)/10+' с',
        '   '+debugText(a.reason)+' · HTTP: '+debugText(a.requestDebug && a.requestDebug.httpStatus != null ? a.requestDebug.httpStatus : a.httpStatus)+' · media: '+debugText(a.mediaCode)+' · ready/network: '+debugText(a.readyState)+'/'+debugText(a.networkState));
      lines = lines.concat(requestDebugLines(a));
      if(stages[a.reason]||a.requestType)lines.push('   Этап: '+debugText(stages[a.reason]||a.requestType));
      if(a.requestHost)lines.push('   Запрос: '+debugText(a.requestHost));
      if(a.viaApi)lines.push('   Манифест и сегменты через API');
      if(a.mediaTransport)lines.push('   '+mediaTransportText(a));
      if(a.name||a.detail||a.message)lines.push('   '+[a.name,a.detail,a.message].filter(Boolean).map(debugText).join(' · '));
    });
    if(!rows.length)lines.push('Движок ещё не сообщил подробности ошибки.');
    lines.push('HTTP 0 / —: код ответа недоступен браузеру.','Вверх / вниз — прокрутка. Назад — закрыть диагностику.');
    errorReport=lines.join('\n');
  }
  var seekKey=0,seekHeldAt=0,seekLastAt=0,seekLastPaint=0,seekCommitTimer=null,seekDelta=0;
  function resetSeekKeys(){root.clearTimeout(seekCommitTimer);seekCommitTimer=null;seekKey=0;seekHeldAt=seekLastAt=seekLastPaint=0;seekDelta=0;}
  function cancelSeekPreview(){resetSeekKeys();scrubbing=false;if(player){el('seek').value=player.getPosition();paintSeekPreview(player.getDuration());}}
  function commitSeekPreview(){var target=Number(el('seek').value),pending=scrubbing;resetSeekKeys();scrubbing=false;
    if(pending&&!disposed&&!pendingResume&&!player.isAdPlaying())player.setPosition(target, {approximate:true});
    paintSeekPreview(player.getDuration());if(pending)show();
  }
  function scheduleSeekCommit(){root.clearTimeout(seekCommitTimer);seekCommitTimer=root.setTimeout(function(){seekCommitTimer=null;if(disposed)return;if(scrubbing)commitSeekPreview();else resetSeekKeys();},750);}
  function directionalSeek(k,e){if(pendingResume||player.isAdPlaying()||!(player.getDuration()>0))return;
    var now=Date.now(),continued=seekKey===k&&now-seekLastAt<750;
    if(!continued){seekKey=k;seekHeldAt=now;seekLastPaint=now-75;}
    seekLastAt=now;scheduleSeekCommit();
    if(now-seekLastPaint<75)return;
    seekLastPaint=now;var held=now-seekHeldAt,multiple=held>=7000?16:held>=5000?8:held>=3000?4:held>=1500?2:1;
    var delta=Math.min(160,Math.max(1,step(k===37))*multiple)*(k===37?-1:1);
    if(hidden&&!continued&&!e.repeat){player.setPosition(Math.max(0,Math.min(player.getDuration(),player.getPosition()+delta)), {approximate:true});return;}
    seekDelta=delta;previewSeek(delta);
  }
  function releaseSeek(e){var k=root.LiftRemoteInput.code(e);if((k!==37&&k!==39)||seekKey!==k)return;
    e.preventDefault();if(e.stopPropagation)e.stopPropagation();if(scrubbing)commitSeekPreview();else resetSeekKeys();
  }
  function prefs(){try{if(root.LiftHost&&root.LiftHost.getPreferences)return root.LiftHost.getPreferences();return JSON.parse(localStorage.getItem('lift.tv.preferences.v2'))||{};}catch(e){return {};}}
  function step(back){try{return Number(localStorage.getItem(back?'tvSeekBackStepSeconds':'tvSeekForwardStepSeconds'))||10;}catch(e){return 10;}}
  function preferredMode() {
    try {
      var preferred = localStorage.getItem('preferred_tv_max_codec');
      if (preferred === 'vp9' || preferred === 'av1') return preferred;
      if (preferred === 'h264') return 'hls';
    } catch (ignore) {}
    return 'auto';
  }
  var mode = preferredMode(),
    data = null,
    events = {},
    p2p = {},
    id = client.param('id'),
    episode = client.param('episode'),
    localPosition = 0;
  var modeLabels = {
    auto: 'Авто · совместимость',
    av1: 'DASH AV1',
    vp9: 'DASH VP9',
    vp9_ac3: 'VP9 + звук из HLS (AC‑3 / AAC, тест)',
    hls: 'HLS · H.264',
    hlsjs: 'HLS JavaScript',
    native: 'HLS встроенный'
  };
  function el(id) {
    return doc.getElementById(id);
  }
  function text(id, s) {
    el(id).textContent = s;
  }
  function mobileScreenInfo(diag) {
    if(tv)return '';
    function n(value){return typeof value==='number'&&isFinite(value)?Math.round(value*10)/10:'—';}
    function rect(node){if(!node||!node.getBoundingClientRect)return '—';var r=node.getBoundingClientRect();return [n(r.left),n(r.top),n(r.width),n(r.height)].join('/');}
    var lines=['Экран · dashp2p1 (X/Y/W/H)'],win=root;
    for(var i=0;i<3&&win;i++){
      try{
        var v=win.visualViewport,f=win.frameElement;
        lines.push(['Плеер','Страница','MSX'][i]+': '+n(win.innerWidth)+'×'+n(win.innerHeight)+
          ' VV '+(v?[n(v.width),n(v.height),n(v.offsetLeft),n(v.offsetTop)].join('/'):'—')+
          ' scroll '+n(win.pageYOffset));
        if(f)lines.push('Рамка '+i+': '+rect(f));
        if(win.parent===win)break;win=win.parent;
      }catch(ignore){lines.push('Внешнее окно недоступно');break;}
    }
    lines.push('Canvas: '+rect(el('screen'))+' · Video: '+rect(video));
    try{var css=root.getComputedStyle(video);lines.push('Fit: '+css.objectFit+' · padding: '+[css.paddingTop,css.paddingRight,css.paddingBottom,css.paddingLeft].join('/'));}catch(ignore){}
    var p=diag.playback||{};
    lines.push('Play: paused='+video.paused+' intentPause='+p.wantedPause+' pending='+p.playPending+' ready='+video.readyState);
    lines.push('Причина: '+(p.pauseReason||'—')+' · ошибка: '+(p.lastPlayError||'—'));
    lines.push('Нажмите статистику, чтобы скрыть');
    return '\n'+lines.join('\n');
  }
  function status(s) {
    client.text(el('status'), s);
  }
  function renderBufferIndicator(visible) {
    var className = visible ? '' : 'hidden';
    if (bufferIndicator && bufferIndicator.className !== className) bufferIndicator.className = className;
  }
  function resetBufferIndicator() {
    sampledPosition = null;
    sampledFrames = null;
    renderBufferIndicator(false);
  }
  function updateBufferIndicator(position, diag) {
    var playback = diag.playback;
    if (!playback || !playback.sourcePlayed || playback.wantedPause || video.paused || video.ended ||
        video.playbackRate === 0 || playback.seekTimedOut || diag.failure || pendingResume ||
        player.isAdPlaying() || doc.hidden || doc.webkitHidden) {
      resetBufferIndicator();
      return;
    }
    var now = Date.now(), health = diag.videoHealth || {};
    var framesMoved = sampledFrames !== null && health.progress > sampledFrames;
    if (position !== sampledPosition || framesMoved) lastProgressAt = now;
    sampledPosition = position;
    sampledFrames = health.progress;
    // A waiting event may arrive while buffered frames are still being played.
    var delay = playback.buffering ? 750 : 1500;
    renderBufferIndicator(now - lastProgressAt >= delay);
  }
  function focus(node) {
    if (node && !node.disabled) {
      try{node.focus({preventScroll:true});}catch(ignore){node.focus();}
      updateControlHelp(node);
      if(node.scrollIntoView)try{node.scrollIntoView({block:'nearest',inline:'nearest'});}catch(ignore){}
    }
  }
  function isMenu() {
    return el('menu').className !== 'hidden';
  }
  function show() {
    if(mobileControls&&mobileControls.locked())return;
    hidden = false;
    el('top').className = el('controls').className = '';
    root.clearTimeout(hideTimer);
    hideTimer = root.setTimeout(function () {
      if (!video.paused && !isMenu() && !scrubbing && !player.isAdPlaying()) {
        hidden = true;
        el('top').className = el('controls').className = 'hidden';
      }
    }, 7000);
  }
  function closeMenu() {
    menuFrame = null;
    menuParents = [];
    el('menu').className = 'hidden';
    focus(menuOwner || el('toggle'));
    show();
  }
  function backMenu() {
    clearExitHint();
    var parent = menuParents.pop(), panel = el('menu');
    if (!parent) { closeMenu(); return; }
    panel.innerHTML = '';
    parent.nodes.forEach(function(node){panel.appendChild(node);});
    menuFrame = parent.frame;
    menuOwner = parent.owner;
    panel.className = '';
    focus(parent.focus);
    panel.scrollTop = parent.scroll;
    show();
  }
  function button(label, fn) {
    var b = doc.createElement('button');
    b.textContent = label;
    b.onclick = fn;
    el('menu').appendChild(b);
    return b;
  }
  function menu(owner, items) {
    backKeyHeld=false;
    var panel = el('menu');
    var title=(owner===el(owner.id)?{quality:'Качество',audio:'Озвучка',subtitle:'Субтитры',series:'Серии',settings:'Настройки'}[owner.id]:null)||owner.getAttribute('aria-label')||owner.textContent;
    if (menuAction && menuFrame === menuAction.frame && menuFrame.title !== title) {
      menuParents.push({frame:menuFrame,owner:menuOwner,focus:menuAction.button,
        nodes:Array.prototype.slice.call(panel.children),scroll:panel.scrollTop});
    } else if(!menuAction || menuFrame !== menuAction.frame) menuParents = [];
    // Refreshing a multi-select menu is not another navigation level.
    menuFrame = {title:title};
    menuOwner = /^(format|info)$/.test(owner.id) ? el('settings') : owner;
    el('menu').innerHTML = '';
    el('menu').className = '';el('menu').setAttribute('aria-modal','false');
    var heading = doc.createElement('div');
    heading.className = 'menu-title';
    heading.textContent = title;
    el('menu').appendChild(heading);
    if(!tv){
      var header=doc.createElement('div');header.className='mobile-menu-header';panel.insertBefore(header,heading);header.appendChild(heading);
      var menuBack=button('Назад',backMenu);menuBack.className='mobile-menu-back';root.LiftPlayerUI.icon(menuBack,'back','Назад');header.insertBefore(menuBack,heading);
      var menuClose=button('Закрыть',closeMenu);menuClose.className='mobile-menu-dismiss';menuClose.setAttribute('aria-label','Закрыть меню');menuClose.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6L18 18M18 6L6 18" stroke="currentColor" stroke-width="2"/></svg>';header.appendChild(menuClose);
      heading.textContent=(owner===el(owner.id)?{quality:'Качество',audio:'Озвучка',subtitle:'Субтитры',series:'Серии',settings:'Настройки'}[owner.id]:null)||heading.textContent;
      panel.setAttribute('aria-modal','true');
    }else button('← Назад', backMenu).className = 'menu-close';
    var selectedButton=null,firstButton=null;
    items.forEach(function (item) {
      var b = button((item.selected?'✓ ':'')+item.label, function () {
        var frame = menuFrame, previousAction = menuAction;
        menuAction = {frame:frame,button:b};
        try { item.run(); }
        finally {
          menuAction = previousAction;
          // Opening a child keeps its parent. A final selection still closes the menu.
          if (menuFrame === frame && !disposed) closeMenu();
        }
      });
      b.className='menu-option';
      b.disabled = !!item.disabled;
      if(!b.disabled){if(!firstButton)firstButton=b;if(item.selected||/^✓ /.test(item.label))selectedButton=b;}
      if(item.selected)b.setAttribute('aria-current','true');
    });
    focus(selectedButton||firstButton||el('menu').getElementsByTagName('button')[0]);
    show();
  }
  function toggle() {
    if(pendingResume)return;
    if (video.paused) {
      player.play();
    } else {
      player.pause();
    }
    show();
  }
  function seek(delta) {
    if(pendingResume)return;
    if (!player.isAdPlaying()) {
      player.setPosition(Math.max(0, player.getPosition() + delta), {approximate:true});
    }
    show();
  }
  var backArmedAt = null, backHintTimer = null;
  function clearExitHint(){backArmedAt=null;root.clearTimeout(backHintTimer);backHintTimer=null;el('exit-hint').className='hidden';}
  function closePlayback(){
    if(disposed)return;
    clearExitHint();pendingResume=false;scrubbing=false;
    dispose();
    if(root.LiftHost){root.LiftHost.close();return;}
    // Standalone entry also leaves the player page, including a direct link with no history.
    var detailsId=String(client.param('id')||'').trim();
    root.location.replace('../index.html'+(tv&&detailsId?'#details='+encodeURIComponent(detailsId):''));
  }
  var backKeyHeld=false;
  function resetBackKey(){backKeyHeld=false;}
  function releaseBack(e){if(!e||[27,8,4,461,10009].indexOf(root.LiftRemoteInput.code(e))>=0)resetBackKey();}
  function exit(e){
    if(disposed)return;
    // MSX can deliver the first Back with repeat=true after focus/capture changes.
    // Accept it once, but never pop several levels while the button stays held.
    if(e&&e.repeat&&backKeyHeld)return;
    backKeyHeld=!!e;
    if(debugOpen){closeErrorDebug();return;}
    if(tv && pendingResume){
      var resumeClose=el('menu').querySelector('.resume-close');
      if(resumeClose){if(doc.activeElement!==resumeClose)focus(resumeClose);else closePlayback();return;}
    }
    if(isMenu()&&!pendingResume){backMenu();return;}
    if(readingStats && !pendingResume && el('playback-error').className === 'hidden'){el('info').onclick();return;}
    var now=Date.now();
    if(backArmedAt!==null&&now-backArmedAt>=0&&now-backArmedAt<=2000){closePlayback();return;}
    cancelSeekPreview();
    hidden=true;el('top').className=el('controls').className='hidden';
    backArmedAt=now;
    el('exit-hint').textContent='Нажмите «Назад» ещё раз, чтобы выйти из плеера';
    el('exit-hint').className='';
    root.clearTimeout(backHintTimer);backHintTimer=root.setTimeout(clearExitHint,2000);
  }
  function savedPosition(meta) {
    try {
      var rows = root.LiftProgress.read(root.LiftProgress.context()),
        i,
        p;
      for (i = 0; i < rows.length; i += 1) {
        p = rows[i];
        if (String(p.id) === id && String(p.season || 0) === String(meta.season || 0) && String(p.episode || '') === String(meta.episode || '') && p.position < p.duration - 15) {
          return Number(p.position) || 0;
        }
      }
    } catch (ignore) {}
    return 0;
  }
  function stopRecorder() {
    if (recorder) {
      recorder.stop();
      recorder = null;
    }
  }
  function start(meta, position, autoplay) {
    if(mobileGestures)mobileGestures.cancel();
    p2p = {};
    if(p2pPanel)p2pPanel.reset();
    cancelSeekPreview();
    stopRecorder();
    if(root.LiftHost&&root.LiftHost.confirmProgress)root.LiftHost.confirmProgress();
    data = meta;
    if(features)features.start(meta);
    text('title', data.title || 'Lift');
    if(mobileLayout)mobileLayout.update(data,{},position,0);
    try {
      recorder = new root.LiftProgress.Recorder(player, id, data, status);
    } catch (ignore) {}
    player.load(data.streams, {
      mode: mode,
      videoApiBase: root.LiftHost && root.LiftHost.getApiBase ? root.LiftHost.getApiBase() : root.LIFT_WEB && root.LIFT_WEB.apiBase,
      mediaWebSocket: data.wr,
      videoPolicy: root.LiftVideoPolicy?root.LiftVideoPolicy.read():undefined,
      position: position || 0,
      autoplay: autoplay !== false,
      p2p: data.p2p,
      stats: data.stats,
      cc: data.cc,
      audio: data.audio,
      metadata: {
        franchiseId: id,
        episodeId: data.episode_id || episode,
        videoKey: data.video_key,
        season: data.season || 0,
        episode: data.episode || '',
        surface: tv ? 'web-tv' : 'web-mobile'
      }
    });
    show();
  }
  function load() {
    if(mobileGestures)mobileGestures.cancel();
    cancelSeekPreview();
    var token = ++generation;
    if (cancel) {
      cancel();
    }
    stopRecorder();
    player.stop();
    resetErrorDebug();el('playback-error').className='hidden';
    status('Загрузка…');
    cancel = client.sources('../sources.json', id, episode, function (error, meta) {
      if (disposed || token !== generation) {
        return;
      }
      if (error) {
        playbackErrorReport(error,true);
        status('Не удалось загрузить видео: ' + error);
        el('playback-error').className='';show();focus(el('error-retry'));
        return;
      }
      var resume=savedPosition(meta);
      if(resume>0 && root.LiftHost && root.LiftHost.getProgressSource && root.LiftHost.getProgressSource()==='server'&&!prefs().autoResume){
        text('title',meta.title||'Lift');
        status('');
        pendingResume=true;
        resumeDialog(meta,resume);
      }else start(meta,resume,root.LiftHost&&root.LiftHost.shouldAutoplay?root.LiftHost.shouldAutoplay():true);
    });
  }
  function resumeDialog(meta,position){
    var token=generation;
    menuFrame=null;menuParents=[];
    var box=el('menu');box.innerHTML='';box.className='resume-dialog';box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');box.setAttribute('aria-label','Найден прогресс');menuOwner=el('toggle');
    var heading=doc.createElement('div');heading.className='resume-title';heading.textContent='Найден прогресс';box.appendChild(heading);
    var message=doc.createElement('p');message.className='resume-message';message.textContent='На другом устройстве есть прогресс.\n\n'+(meta.season&&meta.episode?'Сезон '+meta.season+', серия '+meta.episode:'Видео')+' · '+time(position)+'\n\nПродолжить с него?';box.appendChild(message);
    var close=button('×',closePlayback);close.className='resume-close';close.setAttribute('aria-label','Закрыть плеер');
    var restart=button('Остаться здесь',function(){
      if(disposed||generation!==token||!pendingResume)return;
      if(root.LiftHost&&root.LiftHost.keepCurrentProgress){
        if(!root.LiftHost.keepCurrentProgress())status('Не удалось продолжить текущий просмотр');
        return;
      }
      var local=root.LiftHost&&root.LiftHost.getLocalProgress?root.LiftHost.getLocalProgress():null;
      var localPosition=local&&Number(local.season||0)===Number(meta.season||0)&&String(local.episode||'')===String(meta.episode||'')&&Number(local.position)>0&&Number(local.position)<Number(local.duration)-15?Number(local.position):0;
      pendingResume=false;closeMenu();start(meta,localPosition);
    });restart.className='resume-action';
    var resume=button('Применить',function(){if(disposed||generation!==token||!pendingResume)return;pendingResume=false;closeMenu();start(meta,position);});resume.className='resume-action resume-apply';
    show();focus(restart);
  }
  player = new root.LiftPlayer(video, {
    libraryBase: 'https://t.lftv.ws/player/vendor/',
    canAdvanceEpisode: function () {
      return !!(root.LiftHost && root.LiftHost.hasNext && root.LiftHost.hasNext() && prefs().autoNext !== false);
    },
    monitorVideoFrames: tv,
    onP2PDebug: p2pPanel ? function(snapshot){p2pPanel.receive(snapshot);} : null,
    stats: providers.stats,
    ads: providers.ads,
    p2p: root.RTCPeerConnection || root.webkitRTCPeerConnection || root.mozRTCPeerConnection ? providers.p2p : null,
    adContainer: el('advertisement'),
    onEvent: function onEvent(e) {
      if (disposed) {
        return;
      }
      if (e.type === 'buffering_end' || e.type === 'playing' || e.type === 'pause' ||
          e.type === 'ended' || e.type === 'unload' || e.type === 'source' || e.type === 'error') {
        resetBufferIndicator();
      }
      if(features)features.event(e);
      if(e.type==='source'||e.type==='seek'||e.type==='seek_complete'){
        resetErrorDebug();
        seekRetry=false;el('playback-error').className='hidden';el('error-retry').textContent='Повторить';
        el('playback-error').querySelector('span').textContent='Не удалось воспроизвести видео';
      }
      if(e.type==='ready'&&!seekRetry){resetErrorDebug();el('playback-error').className='hidden';}
      if(e.type==='seek_timeout'){
        resetErrorDebug();playbackErrorReport('seek_timeout');
        seekRetry=true;el('playback-error').className='';el('error-retry').textContent='Повторить перемотку';
        el('playback-error').querySelector('span').textContent='Не удалось перейти к выбранной позиции';
        show();focus(el('error-retry'));
      }
      events[e.type] = (events[e.type] || 0) + 1;
      if (recorder) {
        recorder.event(e);
      }
      if (e.type === 'p2p') {
        p2p = e.data;
      }
      if (e.type === 'status') {
        status(e.data.text);
      }
      if (e.type === 'ad_start') {
        status('Реклама');
      }
      if (e.type === 'ad_end') {
        status('');
      }
      if (e.type === 'error') {
        resetErrorDebug();playbackErrorReport(e.data.code);
        seekRetry=false;el('error-retry').textContent='Повторить';
        el('playback-error').querySelector('span').textContent='Не удалось воспроизвести видео';
        status('Ошибка воспроизведения: ' + e.data.code);
        el('playback-error').className='';
        show();focus(el('error-retry'));
      }
      if (e.type === 'autoplay_blocked') {
        show();
        focus(el('toggle'));
      }
      if (e.type === 'pause' || e.type === 'ended') {
        show();
      }
      if (e.type === 'ended' && e.phase !== 'ad' && root.LiftHost && prefs().autoNext !== false &&
          (!root.LiftHost.isSeries || root.LiftHost.isSeries())) {
        if (root.LiftHost.hasNext && !root.LiftHost.hasNext()) status('Следующей доступной серии нет');
        else if (root.LiftHost.next() === false) status('Не удалось перейти к следующей серии');
      }
    }
  });
  function titledMenu(title,items){var owner=doc.createElement('button');owner.textContent=title;owner.id='settings';menu(owner,items);menuOwner=el('settings');}
  if(root.LiftPlayerFeatures){features=new root.LiftPlayerFeatures(video,player,{id:id,status:status,show:show,scrubbing:function(){return scrubbing;},menu:titledMenu});if(features.read().stats)el('stats').className='';}
  function updatePreference(key,value){if(root.LiftHost&&root.LiftHost.setPreference){if(root.LiftHost.setPreference(key,value)===false)status('Настройка не сохранена');return;}var p=prefs();p[key]=value;try{localStorage.setItem('lift.tv.preferences.v2',JSON.stringify(p));}catch(ignore){status('Настройка не сохранена');}}
  function chooseStep(back){titledMenu(back?'Шаг назад':'Шаг вперёд',[5,10,15,20,30,60].map(function(n){return {label:n+' секунд',selected:step(back)===n,run:function(){try{localStorage.setItem(back?'tvSeekBackStepSeconds':'tvSeekForwardStepSeconds',String(n));}catch(ignore){}if(root.LiftPlayerUI.seekSteps)root.LiftPlayerUI.seekSteps(step(true),step(false));}};}));}
  function seriesMenu(){if(player.isAdPlaying())return;if(!root.LiftHost||!root.LiftHost.episodes)return;var rows=root.LiftHost.episodes(),seasons=[];rows.forEach(function(e){if(seasons.indexOf(e.season)<0)seasons.push(e.season);});
   function episodes(season){titledMenu('Сезон '+season,rows.filter(function(e){return e.season===season;}).map(function(e){return {label:'Серия '+e.episode+(e.title?' · '+e.title:'')+(!e.available?' · Недоступна':''),selected:e.selected,run:function(){if(!e.available){status('Эта серия пока недоступна');return;}if(root.LiftHost.selectEpisode(e.season,e.episode)===false)status('Не удалось открыть серию');}};}));}
   if(seasons.length===1)episodes(seasons[0]);else titledMenu('Сезоны',seasons.map(function(n){return {label:'Сезон '+n,selected:data&&Number(data.season)===n,run:function(){episodes(n);}};}));
  }
  function previewSeek(delta){var duration=player.getDuration();if(player.isAdPlaying()||!isFinite(duration)||duration<=0)return;
   if(!scrubbing){el('seek').max=duration;el('seek').value=player.getPosition();}scrubbing=true;
   el('seek').value=Math.max(0,Math.min(duration,Number(el('seek').value)+delta));show();focus(el('seek'));paintSeekPreview(duration);
  }
  function paintSeekPreview(duration){var preview=el('seek-preview');preview.className=scrubbing?'':'hidden';if(!scrubbing)return;
    preview.textContent=time(Number(el('seek').value)||0)+(seekDelta?' · '+(seekDelta>0?'+':'−')+Math.abs(seekDelta)+' с':'');
    var target=Number(el('seek').value)||0,width=el('seek').getBoundingClientRect().width,half=Math.min(width/2,(preview.offsetWidth||120)/2+4),ratio=duration>0?target/duration:0;
    preview.style.left=Math.max(half,Math.min(width-half,width*ratio))+'px';
  }
  el('error-retry').onclick=function(){if(seekRetry){player.retrySeek();return;}load();};
  el('error-details').onclick=function(){
    if(debugOpen){closeErrorDebug();return;}
    if(!errorReport)playbackErrorReport(el('status').textContent);
    debugOpen=true;el('error-debug').textContent=errorReport;el('error-debug').className='';el('error-debug').scrollTop=0;
    el('playback-error').className='debug-open';el('error-details').textContent='Скрыть диагностику';el('error-details').setAttribute('aria-expanded','true');show();focus(el('error-debug'));
  };
  el('rewind').setAttribute('aria-label','Назад на '+step(true)+' секунд');
  el('rewind').title='Назад на '+step(true)+' секунд';
  el('forward').setAttribute('aria-label','Вперёд на '+step(false)+' секунд');
  el('forward').title='Вперёд на '+step(false)+' секунд';
  if(root.LiftPlayerUI.seekSteps)root.LiftPlayerUI.seekSteps(step(true),step(false));
  el('toggle').onclick = toggle;
  el('rewind').onclick = function () {
    seek(-step(true));
  };
  el('forward').onclick = function () {
    seek(step(false));
  };
  el('back').onclick = closePlayback;
  el('back').setAttribute('aria-label','Выйти из плеера');
  el('back').title='Выйти из плеера';
  ['audio', 'subtitle', 'quality'].forEach(function (group) {
    el(group).onclick = function () {
      var tracks = player.getTracks()[group];
      if (!tracks.available) {
        status(tracks.reason || 'Недоступно');
        return;
      }
      menu(el(group), tracks.items.map(function (t) {
        return {
          label: t.label,selected:!!t.selected,
          disabled: t.disabled,
          run: function run() {
            if (!(features?features.select(group,t):player.selectTrack(group,t.id))) {
              status('Не удалось переключить дорожку');
            }
          }
        };
      }));
    };
  });
  el('settings').onclick = function () {
    if(player.isAdPlaying()){status('Настройки доступны после рекламы');return;}
    var items=features?features.settings():[];
    items=items.concat([
      {label:'Шаг перемотки назад · '+step(true)+' с',run:function(){chooseStep(true);}},
      {label:'Шаг перемотки вперёд · '+step(false)+' с',run:function(){chooseStep(false);}},
      {label:'Автопереход серии · '+(prefs().autoNext!==false?'Включён':'Выключен'),run:function(){updatePreference('autoNext',prefs().autoNext===false);}},
      {label:'Затемнение на паузе · '+(prefs().pauseDim!==false?'Включено':'Выключено'),run:function(){updatePreference('pauseDim',prefs().pauseDim===false);}},
      {label:'Видеокодек / формат',run:function(){el('format').onclick();}},
      {label:'Статистика · '+(!el('stats').className?'Включена':'Выключена'),run:function(){el('info').onclick();}}
    ]);
    if(tv)items.push({label:'OK при скрытой панели · '+(prefs().okPause!==false?'Пауза':'Показать панель'),run:function(){updatePreference('okPause',prefs().okPause===false);}});
    else items.splice(0,0,
      {label:'Управление жестами · '+(prefs().gestures!==false?'Включено':'Выключено'),run:function(){updatePreference('gestures',prefs().gestures===false);}}
    );
    if(root.LiftVideoPolicy)items.splice(Math.max(0,items.length-1),0,{label:'HDR · '+{auto:'Авто',on:'Включён',off:'Выключен'}[root.LiftVideoPolicy.read().hdr],run:function(){titledMenu('HDR',[['auto','Авто'],['on','Включён'],['off','Выключен']].map(function(x){return {label:x[1],selected:root.LiftVideoPolicy.read().hdr===x[0],run:function(){var policy=root.LiftVideoPolicy.read();policy.hdr=x[0];root.LiftVideoPolicy.write(policy);player.setVideoPolicy(policy);}};}));}});
    menu(el('settings'),items);
  };
  el('format').onclick = function () {
    if (player.isAdPlaying()) {
      return;
    }
    var items = [];
    Object.keys(modeLabels).forEach(function (k) {
      if(k==='vp9_ac3'&&(!data||!data.streams||!data.streams.dash_vp9||!data.streams.hls))return;
      if(k!=='auto'&&(!data||!data.streams||!data.streams[k==='vp9'?'dash_vp9':k==='av1'?'dash_av1':'hls']))return;
      items.push({
        label: (mode === k ? '✓ ' : '') + modeLabels[k],
        run: function run() {
          if(k==='vp9_ac3'){
            var mse=mediaSource();
            if(!mse){
              status('Для VP9 из DASH этому браузеру нужен MediaSource. Выбери HLS в меню форматов.');return;
            }
          }
          localPosition = player.getPosition();
          mode = k;
          if(/^(auto|hls|vp9|av1)$/.test(k))try{localStorage.setItem('preferred_tv_max_codec',k==='hls'?'h264':k);}catch(ignore){}
          if (data) {
            start(data, localPosition, !video.paused);
          }
        }
      });
    });
    menu(el('format'), items);
  };
  el('info').onclick = function () {
    el('stats').className = el('stats').className ? '' : 'hidden';
    readingStats = tv && !el('stats').className;
    el('stats').scrollTop = 0;
    if(features)features.stats(!el('stats').className);
    show();
  };
  if(!tv)el('stats').onclick=function(e){
    if(e&&e.stopPropagation)e.stopPropagation();
    el('stats').className='hidden';if(features)features.stats(false);show();
  };
  el('seek').oninput = function () {
    resetSeekKeys();
    scrubbing = true;
    show();
    paintSeekPreview(player.getDuration());
  };
  el('seek').onchange = function () {
    commitSeekPreview();
  };
  el('seek').onfocus = function () {
    if(tv)el('seek').parentNode.classList.add('seek-focused');
  };
  el('seek').onblur = function () {
    el('seek').parentNode.classList.remove('seek-focused');
    cancelSeekPreview();
  };
  function videoClick() {
    if (hidden) {
      show();
    } else {
      toggle();
    }
  }
  var tapTimer=null,lastTap=0,lastTapX=0,touchShowOnly=false;
  video.onclick = function (e) {
    if(tv||prefs().gestures===false||pendingResume||isMenu()||player.isAdPlaying()){videoClick();return;}
    var now=Date.now(),rect=video.getBoundingClientRect(),x=Number(e&&e.clientX)-rect.left;
    if(tapTimer&&now-lastTap<320&&Math.abs(x-lastTapX)<80){
      root.clearTimeout(tapTimer);tapTimer=null;lastTap=0;
      var back=x<rect.width/2,delta=step(back)*(back?-1:1);
      player.setPosition(Math.max(0,Math.min(player.getDuration(),player.getPosition()+delta)), {approximate:true});
      show();status((back?'−':'+')+step(back)+' с');return;
    }
    if(tapTimer)root.clearTimeout(tapTimer);
    var showOnly=touchShowOnly;touchShowOnly=false;
    lastTap=now;lastTapX=x;tapTimer=root.setTimeout(function(){tapTimer=null;if(!disposed){if(showOnly)show();else videoClick();}},320);
  };
  function visibleControl(node) {
    if(!node||node.disabled)return false;
    for(var p=node;p;p=p.parentElement||p.parentNode){if(p.hidden||/(^|\s)hidden(\s|$)/.test(p.className||'')||p.style&&p.style.display==='none')return false;}
    var r=node.getBoundingClientRect();return !!(r.width&&r.height);
  }
  function bottomControls() {
    var out=[];
    ['transport','preferences'].forEach(function(id){var box=el(id),nodes=box.querySelectorAll('button');for(var i=0;i<nodes.length;i++)if(visibleControl(nodes[i]))out.push(nodes[i]);});
    return out;
  }
  function controls() {
    if(!isMenu()&&visibleControl(el('error-retry')))return (debugOpen?[el('error-retry'),el('error-details'),el('error-debug')]:[el('back'),el('error-retry'),el('error-details')]).filter(visibleControl);
    var scope=isMenu()?el('menu'):el('screen');
    return Array.prototype.filter.call(scope.querySelectorAll('button,input'),visibleControl);
  }
  function updateControlHelp(node) {if(bottomControls().indexOf(node)>=0)lastControl=node;}

  function move(code) {
    if([37,38,39,40].indexOf(code)<0)return;
    var nodes=controls(),current=doc.activeElement,bottom=bottomControls(),index=nodes.indexOf(current),target;
    if(isMenu()){
      if(index<0){focus(nodes[0]);return;}
      if(pendingResume){
        var choices=nodes.filter(function(n){return /(^| )resume-action( |$)/.test(n.className||'');}),choice=choices.indexOf(current);
        if(code===38){focus(el('menu').querySelector('.resume-close'));return;}
        if(code===40){focus(choices[Math.max(0,choice)]);return;}
        if(code===37||code===39){focus(choices[Math.max(0,Math.min(choices.length-1,choice+(code===37?-1:1)))]);return;}
      }
      if(code===37&&!pendingResume){backMenu();return;}
      if(code===38||code===40)focus(nodes[Math.max(0,Math.min(nodes.length-1,index+(code===38?-1:1)))]);
      return;
    }
    if(visibleControl(el('error-retry'))){
      if(current===el('error-debug')){
        if(code===38&&current.scrollTop<=0)focus(el('error-details'));
        else if(code===38||code===40)current.scrollTop=Math.max(0,current.scrollTop+(code===38?-100:100));
        else focus(el('error-details'));
      }else if(code===38)focus(el(debugOpen?'error-retry':'back'));
      else if(code===40&&debugOpen&&current!==el('back'))focus(el('error-debug'));
      else if(code===39&&current===el('error-retry'))focus(el('error-details'));
      else if(code===37||code===40||nodes.indexOf(current)<0)focus(el('error-retry'));
      return;
    }
    var skip=el('skip-section'),hasSkip=visibleControl(skip);
    if(current===el('back')){if(code===40)focus(hasSkip?skip:visibleControl(el('seek'))?el('seek'):el('toggle'));return;}
    if(hasSkip&&current===skip){if(code===38)focus(el('back'));else if(code===40)focus(el('seek'));return;}
    if(current===el('seek')){
      if(code===38)focus(hasSkip?skip:el('back'));
      else if(code===40)focus(bottom.indexOf(lastControl)>=0?lastControl:el('toggle'));
      return;
    }
    index=bottom.indexOf(current);
    if(index<0){focus(el('toggle'));return;}
    if(code===38)target=visibleControl(el('seek'))?el('seek'):el('back');
    else if(code===37||code===39)target=bottom[Math.max(0,Math.min(bottom.length-1,index+(code===37?-1:1)))];
    if(target)focus(target);
  }
  var lastKey = 'нет событий',
    inputMode = 'ожидание';
  function key(e) {
    if(mobileControls&&mobileControls.locked()){var unlock=el('mobile-screen-unlock');if(unlock&&(e.target===unlock||unlock.contains(e.target)))return;e.preventDefault();if(e.stopPropagation)e.stopPropagation();return;}
    if(root.LiftHost&&root.LiftHost.cancelRemoteProgressCheck)root.LiftHost.cancelRemoteProgressCheck();
    if(disposed)return;
    var k = root.LiftRemoteInput.code(e);
    lastKey = String(e.key || e.code || 'key') + ' / ' + String(e.keyCode || e.which || 0);
    inputMode = 'клавиши';
    if (!k) {
      return;
    }
    if(k!==37&&k!==39&&k!==13&&(scrubbing||seekKey))cancelSeekPreview();
    e.preventDefault();
    if (e.stopPropagation) {
      e.stopPropagation();
    }
    if([27,8,4,461,10009].indexOf(k)<0){clearExitHint();releaseBack();}
    if (k === 9) {
      show();
      var tabItems = controls(),
        tabIndex = tabItems.indexOf(doc.activeElement);
      focus(tabItems[(tabIndex + (e.shiftKey ? -1 : 1) + tabItems.length) % tabItems.length]);
      return;
    }
    if (k === 27 || k === 8 || k === 4 || k === 461 || k === 10009) {
      exit(e);
      return;
    }
    if(visibleControl(el('error-retry'))&&!isMenu()){
      if(k===13&&!e.repeat){var errorControl=doc.activeElement;if(errorControl===el('error-debug'))focus(el('error-details'));else if(errorControl&&typeof errorControl.click==='function')window.LiftRemoteInput.click(errorControl);else focus(el('error-retry'));}
      else if(k>=37&&k<=40)move(k);
      return;
    }
    if (readingStats && !isMenu() && !pendingResume) {
      if (k === 38 || k === 40) {
        var panel = el('stats');
        panel.scrollTop += (k === 40 ? 1 : -1) * Math.max(80, Math.round(panel.clientHeight / 2));
        return;
      }
      if (k === 13 || k === 37 || k === 39) readingStats = false;
    }
    if(pendingResume&&[415,19,413,412,417,32,10252].indexOf(k)>=0)return;
    if (k === 415) {
      player.play();
      show();
      return;
    }
    if (k === 19) {
      player.pause();
      show();
      return;
    }
    if (k === 413) {
      player.pause();
      show();
      return;
    }
    if (k === 412 || k === 417) {
      seek(k === 412 ? -step(true) : step(false));
      return;
    }
    if (k === 32 || k === 10252) {
      toggle();
      return;
    }
    if (hidden && !pendingResume) {
      if(k===37||k===39){directionalSeek(k,e);return;}
      if(k===38){show();focus(el('seek'));return;}
      if(k===13 && prefs().okPause!==false)toggle();
      show();
      focus(el('toggle'));
      return;
    }
    if (k === 13) {
      if(!visibleControl(doc.activeElement)){focus(isMenu()?controls()[0]:el('toggle'));return;}
      if (doc.activeElement === el('seek')) {
        if(e.repeat)return;
        if(scrubbing){
          commitSeekPreview();
        }else toggle();
        updateControlHelp(el('seek'));
      } else if (doc.activeElement && doc.activeElement.tagName === 'BUTTON') {
        window.LiftRemoteInput.click(doc.activeElement);
      } else {
        toggle();
      }
      return;
    }
    if (doc.activeElement === el('seek') && (k === 37 || k === 39)) {
      directionalSeek(k,e);
      return;
    }
    move(k);
    show();
  }
  // Coordinates move the logical selection; the cursor's hit target is irrelevant.
  if(root.LiftCoordinateRemote){
    root.LiftCoordinateRemote.bind({
      repeatAtEdge:function(horizontal,direction){
        if(disposed||pendingResume||isMenu()||player.isAdPlaying()||!horizontal||(!hidden&&doc.activeElement!==el('seek')))return false;
        var position=scrubbing?Number(el('seek').value):player.getPosition();
        return direction<0?position>0:position<player.getDuration();
      },
      move:function(horizontal,direction){
        key({keyCode:horizontal?(direction<0?37:39):(direction<0?38:40),liftCoordinate:true,preventDefault:function(){},stopPropagation:function(){}});
      },
      activate:function(){key({keyCode:13,liftCoordinate:true,preventDefault:function(){},stopPropagation:function(){}});}
    });
  }
  root.LiftRemoteKey = key;
  root.LiftPlayerBack = function(){if(!(mobileControls&&mobileControls.locked()))exit();};
  root.LiftRemoteKeyUp = function(e){releaseSeek(e);releaseBack(e);};
  doc.addEventListener('keydown', key, true);
  doc.addEventListener('keyup',root.LiftRemoteKeyUp,true);
  root.addEventListener('blur',cancelSeekPreview);
  root.addEventListener('blur',resetBackKey);
  function controlFocus(e){if(visibleControl(e.target))updateControlHelp(e.target);}
  doc.addEventListener('focusin',controlFocus);
  function pointerMove(e) {
    inputMode = 'курсор';
    show();
    var node = e.target;
    while (node && node !== el('screen')) {
      if ((node.tagName === 'BUTTON' || node.tagName === 'INPUT') && !node.disabled) {
        if (!isMenu() || el('menu').contains(node)) {
          focus(node);
        }
        break;
      }
      node = node.parentNode;
    }
  }
  el('screen').addEventListener('mousemove', pointerMove);
  el('screen').addEventListener('touchstart', function(e){if(!tv&&e.target===video&&!tapTimer)touchShowOnly=hidden;show();});
  el('screen').addEventListener('click', clearExitHint);
  function time(n) {
    n = Math.floor(n || 0);
    return Math.floor(n / 3600) + ':' + ('0' + Math.floor(n / 60) % 60).slice(-2) + ':' + ('0' + n % 60).slice(-2);
  }
  var timer = root.setInterval(function () {
    var pos = player.getPosition(),
      dur = player.getDuration(),
      diag = player.getVideoDiagnostics(),
      buffer = 0,
      i;
    updateBufferIndicator(pos, diag);
    if(features)features.tick(!hidden);
    if(mobileControls)mobileControls.refresh();
    if(mobileLayout)mobileLayout.update(data,player.getTracks(),pos,dur);
    if(tv&&root.LiftPlayerUI&&root.LiftPlayerUI.quality)root.LiftPlayerUI.quality(player.getTracks(),video);
    paintSeekPreview(dur);
    video.style.filter=video.paused&&prefs().pauseDim!==false&&dur?'brightness(.6)':'';
    el('seek').disabled = player.isAdPlaying() || !dur;
    if (!scrubbing) {
      el('seek').max = dur;
      el('seek').value = pos;
    }
    text('time', time(pos) + ' / ' + time(dur));
    if (root.LiftPlayerUI) {
      root.LiftPlayerUI.play(video.paused);
      if(!hidden)updateControlHelp(doc.activeElement);
    }
    for (i = 0; i < video.buffered.length; i += 1) {
      if (pos >= video.buffered.start(i) && pos <= video.buffered.end(i)) {
        buffer = video.buffered.end(i) - pos;
      }
    }
    if (root.LiftPlayerUI) {
      root.LiftPlayerUI.progress(scrubbing ? Number(el('seek').value) : pos, dur, buffer, pos);
    }
    if(p2pPanel)p2pPanel.update({engine:diag.engine,source:diag.source,buffer:buffer,mediaTransport:diag.mediaTransport,configured:!!(data&&root.LiftP2P&&root.LiftP2P.configuration(data.p2p)),supported:!!((root.RTCPeerConnection||root.webkitRTCPeerConnection||root.mozRTCPeerConnection)&&root.WebSocket&&root.Promise&&root.URL&&root.ArrayBuffer&&root.Uint8Array),disabled:!!(diag.p2p&&diag.p2p.disabled)});
    if (!el('stats').className) {
      var apiStats=player.getStatsDiagnostics?player.getStatsDiagnostics():{enabled:false};
      var statsPanel = el('stats'), scroll = statsPanel.scrollTop;
      var decisionLines = streamDecisionLines(diag, true);
      var endLabels = {video_track_ended:'достигнут конец видеодорожки', media_ended:'событие браузера', dash_ended:'конец последнего периода DASH',
        terminal_buffer_error:'ошибка после последнего загруженного кадра', buffered_tail:'остановка на загруженном конце серии'};
      if (diag.trackEnds && (diag.trackEnds.video || diag.trackEnds.audio)) {
        var ends = diag.trackEnds;
        decisionLines.push('Конец дорожек · видео ' + (ends.video ? ends.video.toFixed(2) + ' с' : '—') +
          ' · аудио ' + (ends.audio ? ends.audio.toFixed(2) + ' с' : '—') +
          ' · длительность плеера ' + dur.toFixed(2) + ' с');
      }
      if (diag.playback && endLabels[diag.playback.endReason]) decisionLines.push('Конец воспроизведения · ' + endLabels[diag.playback.endReason]);
      if (data && data.season && dur > 0 && Math.abs(dur - pos) <= 12 && root.LiftHost && !(diag.playback && diag.playback.endReason)) {
        var nextAvailable = root.LiftHost.hasNext && root.LiftHost.hasNext();
        decisionLines.push('Конец серии · ' + pos.toFixed(1) + ' / ' + dur.toFixed(1) + ' с · ' +
          (diag.playback && diag.playback.checkingEnd ? 'проверяем остановку' : 'ожидаем завершения') +
          ' · автопереход ' + (prefs().autoNext === false ? 'выключен' : 'включён') +
          (root.LiftHost.hasNext ? ' · следующая серия ' + (nextAvailable ? 'доступна' : 'недоступна') : ''));
      }
      if (readingStats) decisionLines.unshift('↑/↓ — прокрутка · Назад — закрыть');
      var selection = decisionLines.length ? '\n' + decisionLines.join('\n') : '';
      text('stats', (tv ? 'TV' : 'Mobile / Web') + ' · ' + diag.engine + ' / ' + diag.source + (diag.hybridAudio?' + '+(diag.hybridAudioMode || 'подбор звука')+' (HLS)':'') + selection + '\n' + video.videoWidth + '×' + video.videoHeight + ' · буфер ' + buffer.toFixed(1) + ' с' + (diag.bufferTargetSeconds ? ' / цель ' + diag.bufferTargetSeconds + ' с' : '') + '\nP2P: ' + (diag.engine === 'native' ? 'системный плеер · HTTP' : !data || !data.p2p ? 'нет конфигурации API' : !(root.RTCPeerConnection || root.webkitRTCPeerConnection) ? 'WebRTC недоступен' : 'пиры ' + (p2p.peers || 0) + ' · трекеры ' + (p2p.trackerConnected || 0)) + '\nПолучено: P2P ' + ((p2p.bytesFromPeers || 0) / 1048576).toFixed(1) + ' МБ / HTTP ' + (Math.max(0,(p2p.bytesFromHttp||0)-(p2p.bytesFromWs||0)) / 1048576).toFixed(1) + ' МБ · отдано ' + ((p2p.bytesUploaded || 0) / 1048576).toFixed(1) + ' МБ' + hybridFallbackText(diag) + '\n'+mediaTransportText(diag)+'\nКеш P2P: ' + ((p2p.cacheBytes || 0) / 1048576).toFixed(1) + ' МБ · ошибки хеша ' + (p2p.hashFailures || 0) + '\nБуферизации: ' + (events.buffering_start || 0) + ' · переключения: ' + (events.fallback || 0) + '\nСтатистика API: ' + (!apiStats.enabled?'не настроена / отключена':'GET /stats') + ' · отправлено ' + (apiStats.sent||0) + ' · очередь ' + (apiStats.queued||0) + '\nВвод: ' + inputMode + ' · последняя клавиша: ' + lastKey + '\nFullscreen: ' + (root.LiftHost && root.LiftHost.fullscreenState ? root.LiftHost.fullscreenState() : 'local') + (tv?'\n'+videoHealthText(diag):'') + mobileScreenInfo(diag));
      if (scroll) statsPanel.scrollTop = scroll;
    }
  }, 500);
  var inactiveAt=null,inactiveSnapshot=null,inactiveGeneration=0;
  function checkAfterVisibility(){
    var pageHidden=!!(doc.hidden||doc.webkitHidden);
    if(player.setPageHidden)player.setPageHidden(pageHidden);
    if(pageHidden){
      resetBufferIndicator();
      if(inactiveAt!==null)return;
      inactiveAt=Date.now();
      inactiveGeneration=generation;
      inactiveSnapshot=data?{id:id,season:data.season||0,episode:String(data.episode||''),position:player.getPosition(),duration:player.getDuration(),updatedAt:inactiveAt,paused:!!video.paused}:null;
      return;
    }
    var elapsed=inactiveAt!==null?Date.now()-inactiveAt:0,snapshot=inactiveSnapshot;inactiveAt=null;inactiveSnapshot=null;
    if(disposed||pendingResume||scrubbing||player.isAdPlaying()||elapsed<60000||!snapshot||inactiveGeneration!==generation)return;
    function refreshSnapshot(){
      if(!(player.isRestoringPosition&&player.isRestoringPosition())){
        var position=player.getPosition(),duration=player.getDuration();
        if(position>0||snapshot.position===0)snapshot.position=position;
        if(duration>0)snapshot.duration=duration;
        snapshot.paused=!!video.paused;
      }
      return snapshot;
    }
    refreshSnapshot();
    if(tv&&player.recoverAfterInactive)player.recoverAfterInactive(elapsed);
    if(root.LiftHost&&root.LiftHost.checkRemoteAfterInactive)root.LiftHost.checkRemoteAfterInactive(snapshot,refreshSnapshot);
  }
  doc.addEventListener('visibilitychange',checkAfterVisibility);
  doc.addEventListener('webkitvisibilitychange',checkAfterVisibility);
  function cancelProgressCheck(){if(root.LiftHost&&root.LiftHost.cancelRemoteProgressCheck)root.LiftHost.cancelRemoteProgressCheck();}
  doc.addEventListener('pointerdown',cancelProgressCheck,true);
  doc.addEventListener('mousedown',cancelProgressCheck,true);
  doc.addEventListener('click',cancelProgressCheck,true);
  function dispose() {
    if (disposed) {
      return;
    }
    stopRecorder();
    disposed = true;
    resetBufferIndicator();
    root.clearTimeout(tapTimer);tapTimer=null;video.onclick=null;
    menuFrame=null;menuParents=[];menuAction=null;
    cancelSeekPreview();
    clearExitHint();
    generation += 1;
    if (cancel) {
      cancel();
    }
    root.clearInterval(timer);
    root.clearTimeout(hideTimer);
    doc.removeEventListener('visibilitychange',checkAfterVisibility);
    doc.removeEventListener('webkitvisibilitychange',checkAfterVisibility);
    doc.removeEventListener('pointerdown',cancelProgressCheck,true);
    doc.removeEventListener('mousedown',cancelProgressCheck,true);
    doc.removeEventListener('click',cancelProgressCheck,true);
    doc.removeEventListener('keydown', key, true);
    doc.removeEventListener('keyup',root.LiftRemoteKeyUp,true);
    root.removeEventListener('blur',cancelSeekPreview);
    root.removeEventListener('blur',resetBackKey);
    doc.removeEventListener('focusin',controlFocus);
    root.LiftRemoteKey = null;
    root.LiftRemoteKeyUp = root.LiftPlayerBack = null;
    if(mobileGestures)mobileGestures.dispose();
    if(mobileControls)mobileControls.dispose();
    if(features)features.dispose();
    if(p2pPanel)p2pPanel.dispose();
    player.dispose();
  }
  root.addEventListener('pagehide', dispose);
  root.addEventListener('pageshow', function () {
    if (disposed) {
      root.location.reload();
    }
  });
  function refreshEpisodeButtons() {
    if(root.LiftHost.hasNext)next.disabled=!root.LiftHost.hasNext();
    if(root.LiftHost.hasPrevious)prev.disabled=!root.LiftHost.hasPrevious();
  }
  if (root.LiftHost) {
    var next = doc.createElement('button');
    next.textContent = 'След. серия';
    next.onclick = function () {
      if(!player.isAdPlaying())root.LiftHost.next();
    };
    next.className = 'icon-button';
    next.id = 'next-episode';
    root.LiftPlayerUI.icon(next, 'next', 'Следующая серия');
    el('transport').appendChild(next);
    var prev = doc.createElement('button');
    prev.textContent = 'Пред. серия';
    prev.onclick = function () {
      if(!player.isAdPlaying())root.LiftHost.previous();
    };
    prev.className = 'icon-button';
    prev.id = 'previous-episode';
    root.LiftPlayerUI.icon(prev, 'previous', 'Предыдущая серия');
    el('transport').insertBefore(prev, el('transport').firstChild);
    refreshEpisodeButtons();
    if(root.LiftHost.isSeries()&&root.LiftHost.episodes){var series=doc.createElement('button');series.className='label-button';series.id='series';series.onclick=seriesMenu;root.LiftPlayerUI.icon(series,'series','Серии',true);el('preferences').insertBefore(series,el('audio'));}
    if (!root.LiftHost.isSeries()) {
      next.style.display = prev.style.display = 'none';
    }
    client.flushProgress = stopRecorder;
    client.reloadEpisode = function () {
      if (disposed) return;
      var hadMenu = isMenu();
      pendingResume=false;seekRetry=false;inactiveSnapshot=null;
      root.clearTimeout(tapTimer);tapTimer=null;lastTap=0;touchShowOnly=false;
      clearExitHint();resetBackKey();
      menuOwner=menuFrame=menuAction=null;menuParents=[];
      var panel=el('menu');
      panel.innerHTML='';panel.className='hidden';panel.setAttribute('aria-modal','false');
      refreshEpisodeButtons();
      data=null;events={};p2p={};mode=preferredMode();
      text('title',root.LiftHost.data.title||'Lift');
      if(tv&&(hadMenu||doc.activeElement===doc.body||!visibleControl(doc.activeElement)))focus(el('toggle'));
      load();
    };
  }
  if(!tv&&root.LiftMobileControls)mobileControls=new root.LiftMobileControls(video,{
    allowed:function(){return !pendingResume&&!player.isAdPlaying();},status:status,
    lock:function(){if(mobileGestures)mobileGestures.cancel();root.clearTimeout(tapTimer);tapTimer=null;lastTap=0;cancelSeekPreview();if(isMenu())closeMenu();root.clearTimeout(hideTimer);hidden=true;el('top').className=el('controls').className='hidden';},
    unlock:show
  });
  if(!tv&&root.LiftMobileGestures)mobileGestures=new root.LiftMobileGestures(video,{
    allowed:function(){return !disposed&&prefs().gestures!==false&&!pendingResume&&!isMenu()&&!player.isAdPlaying()&&!(mobileControls&&mobileControls.locked());},
    position:function(){return player.getPosition();},duration:function(){return player.getDuration();},
    begin:function(){root.clearTimeout(tapTimer);tapTimer=null;lastTap=0;touchShowOnly=false;cancelSeekPreview();show();},
    preview:function(target,delta){scrubbing=true;seekDelta=Math.round(delta);el('seek').max=player.getDuration();el('seek').value=target;paintSeekPreview(player.getDuration());},
    commit:function(){commitSeekPreview();},cancel:cancelSeekPreview
  });
  if(!tv&&root.LiftMobilePlayerLayout){mobileLayout=new root.LiftMobilePlayerLayout(video);root.LiftPlayerUI.seekSteps(step(true),step(false));root.LiftPlayerUI.play(video.paused);}
  focus(el('toggle'));
  load();
})(window);
