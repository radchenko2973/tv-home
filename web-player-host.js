/* Embedded same-origin player. Keeps catalog DOM, scroll and focus intact. */
(function (w) {
  'use strict';

  var adapter = w.LiftWebPlayerAdapter || {};
  function remoteProgress(id) {
    if (adapter.readRemote) return adapter.readRemote(id);
    return typeof w.readRemoteProgressItem === 'function' ? w.readRemoteProgressItem(id) : Promise.resolve(null);
  }
  var overlay,
    frame,
    embeddedClient = null,
    label,
    exitButton,
    previousFocus,
    previousBookmark,
    previousOverflow,
    active = false,
    generation = 0,
    request,
    entries = [],
    index = 0,
    playbackRevision = 0,
    playlist, seriesFinished = false,
    accountIdentity, startupProgress = null, startupSource = 'local', startupCurrent = null, startupAutoplay = true;
  function flatten(p) {
    var out = [];
    if (p.streams) {
      out.push({
        season: 0,
        episode: '',
        media: p
      });
    } else {
      (p.seasons || []).slice().sort(function (a, b) {
        return a.season - b.season;
      }).forEach(function (s) {
        (s.episodes || []).slice().sort(function (a, b) {
          return parseFloat(a.episode) - parseFloat(b.episode);
        }).forEach(function (e) {
          out.push({
            season: Number(s.season),
            episode: String(e.episode),
            seasonEpisodeCount: s.episodes.length,
            blocked: s.blocked === true,
            media: e
          });
        });
      });
    }
    return out;
  }
  function playable(item) {return !!(item && !item.blocked && !item.media.blocked && item.media.streams && Object.keys(item.media.streams).length);}
  function adjacent(from, direction) {for(var i=from+direction;i>=0&&i<entries.length;i+=direction)if(playable(entries[i]))return i;return -1;}
  function serialStatus(raw) {
    raw=raw||{};var item=raw.item||raw,info=item.info||{};
    return String(item.serial_status||info.serial_status||'').trim().toLowerCase().replace(/\s+/g,' ');
  }
  function finishedStatus(status) {
    // "Все серии" alone may refer only to the current season, not the whole show.
    return /^заверш[её]н(?:\s*[,·—-]\s*все\s+серии)?[.!]?$/.test(status);
  }
  function lastSeriesEpisode(item) {
    if(!seriesFinished||!item.season)return false;
    var seasons=playlist.seasons||[],lastSeason=0,lastEpisode=-1,valid=true;
    seasons.forEach(function(s){var n=Number(s.season);if(!isFinite(n)||n<0||n%1)valid=false;else lastSeason=Math.max(lastSeason,n);});
    seasons.forEach(function(s){if(Number(s.season)!==lastSeason)return;
      (s.episodes||[]).forEach(function(e){var text=String(e.episode||'').trim();if(!/^\d+(?:\.\d+)?$/.test(text)){valid=false;return;}lastEpisode=Math.max(lastEpisode,Number(text));});
    });
    // Include blocked/unavailable episodes and empty later seasons. "Last playable"
    // would incorrectly finish a show whose actual final episode cannot be opened.
    return valid&&lastEpisode>0&&item.season===lastSeason&&Number(item.episode)===lastEpisode;
  }
  function readSeriesCompletion(ticket) {
    var status=serialStatus(playlist);seriesFinished=finishedStatus(status);
    if(status||!entries.some(function(e){return e.season>0;}))return;
    var id=request.id;
    Promise.resolve().then(function(){
      if(!active||ticket!==generation||identity()!==accountIdentity)return null;
      return w.API.getInfo?w.API.getInfo(id):w.API.request('/info/'+encodeURIComponent(id));
    }).then(function(raw){
      if(active&&ticket===generation&&identity()===accountIdentity)seriesFinished=finishedStatus(serialStatus(raw));
    }).catch(function(){/* Unknown status preserves all progress. */});
  }
  function identity() {
    try {
      if (adapter.identity) return adapter.identity();
      return typeof w.readAuthSession === 'function' ? w.getAuthSessionToken(w.readAuthSession()) || '' : '';
    } catch (ignore) {
      return '';
    }
  }
  function saved() {
    if (identity() !== accountIdentity) {
      return null;
    }
    try {
      return (adapter.saved ? adapter.saved(request.id) : w.getPlaybackProgress(request.id)) || null;
    } catch (e) {
      return null;
    }
  }
  function savedEpisode(season,episode) {
    if(identity()!==accountIdentity)return null;
    if(typeof w.getEpisodePlaybackProgress==='function'&&season)return w.getEpisodePlaybackProgress(request.id,season,episode);
    var p=saved();return p&&Number(p.season||0)===Number(season||0)&&String(p.episode||'')===String(episode||'')?p:null;
  }
  function dispatch(target, doc, type) {
    // Event exists but is not constructible in some TV WebKit builds.
    var event;
    try {event=new target.Event(type);}
    catch(ignore){event=doc.createEvent('Event');event.initEvent(type,false,false);}
    target.dispatchEvent(event);
  }
  function build() {
    if (overlay) {
      return;
    }
    overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', 'Видеоплеер');
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:#000;z-index:2147483000;';
    label = document.createElement('div');
    label.style.cssText = 'position:absolute;left:10%;top:30%;color:white;font:24px Arial;';
    exitButton = document.createElement('button');
    exitButton.textContent = 'Назад';
    exitButton.style.cssText = 'position:absolute;top:24px;left:24px;padding:18px;font:24px Arial;';
    exitButton.onclick = close;
    overlay.appendChild(label);
    overlay.appendChild(exitButton);
    document.body.appendChild(overlay);
  }
  var _fullscreenState = 'windowed', ownedFullscreen = false, intentionalFullscreenExit = false;
  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement;
  }
  // A nested iOS document can keep its old percentage-height containing block
  // after rotation. Size the mobile overlay from the current viewport instead.
  var viewportTimers = [];
  function cancelViewportMeasurements() {
    viewportTimers.forEach(function(id){w.clearTimeout(id);});viewportTimers=[];
  }
  function syncMobileViewport() {
    if(adapter.ui!=='mobile'||!active||!overlay)return;
    var v=w.visualViewport;
    if(v&&typeof v.scale==='number'&&Math.abs(v.scale-1)>0.01)return;
    if(fullscreenElement()){
      overlay.style.top=overlay.style.left='0px';
      overlay.style.width=overlay.style.height='100%';return;
    }
    function size(value,fallback){return typeof value==='number'&&isFinite(value)&&value>0?value:fallback;}
    // The embedded frame already occupies its host viewport. Applying the
    // visual viewport's offsets here a second time moves/crops the player.
    var width=size(w.innerWidth,v&&v.width),height=size(w.innerHeight,v&&v.height);
    if(!(width>0&&height>0&&isFinite(width)&&isFinite(height)))return;
    overlay.style.width=width+'px';overlay.style.height=height+'px';
    overlay.style.top=overlay.style.left='0px';
  }
  function mobileViewportChanged() {
    cancelViewportMeasurements();
    if(adapter.ui!=='mobile'||!active)return;
    syncMobileViewport();
    // iOS may publish the final portrait size after orientationchange/resize.
    [200,800].forEach(function(delay){viewportTimers.push(w.setTimeout(syncMobileViewport,delay));});
  }
  function leaveFullscreen() {
    var fn = document.exitFullscreen || document.webkitExitFullscreen || document.webkitCancelFullScreen || document.mozCancelFullScreen || document.msExitFullscreen;
    if (fn) {
      try {
        var result = fn.call(document);
        if (result && result.catch) {
          result.catch(function () {});
        }
      } catch (ignore) {}
    }
  }
  function requestFullscreen() {
    if (fullscreenElement()) {
      return;
    }
    var fn = overlay.requestFullscreen || overlay.webkitRequestFullscreen || overlay.webkitRequestFullScreen || overlay.mozRequestFullScreen || overlay.msRequestFullscreen;
    if (!fn) {
      _fullscreenState = 'unsupported';
      return false;
    }
    _fullscreenState = 'requesting';
    try {
      var result = fn.call(overlay);
      if (result && result.then) {
        result.then(function () {
          _fullscreenState = 'fullscreen';
          if (!active && fullscreenElement() === overlay) {
            leaveFullscreen();
          }
        }, function () {
          _fullscreenState = 'blocked';
        });
      } else {
        _fullscreenState = 'requested';
      }
      return true;
    } catch (ignore) {
      _fullscreenState = 'blocked';
      return false;
    }
  }
  function toggleFullscreen() {
    if (fullscreenElement()) {
      intentionalFullscreenExit=true;
      leaveFullscreen();
      return true;
    }
    return requestFullscreen();
  }
  function stopFrame() {
    embeddedClient = null;
    if (frame) {
      try {
        dispatch(frame.contentWindow,frame.contentWindow.document,'pagehide');
      } catch (ignore) {}
      frame.src = 'about:blank';
      frame.parentNode.removeChild(frame);
      frame = null;
    }
  }
  function close(returnToDetails) {
    if (!active) {
      return;
    }
    active = false;
    cancelViewportMeasurements();
    stopFrame();
    playbackRevision++;
    generation++;
    if (fullscreenElement() === overlay) {
      leaveFullscreen();
    }
    overlay.style.display = 'none';
    document.body.style.overflow = previousOverflow;
    w.LiftEmbeddedSession = null;
    if (adapter.onClose) adapter.onClose();
    var showingDetails = false;
    if(returnToDetails!==false&&adapter.ui!=='mobile'&&typeof w.showDetailsAfterPlayback==='function'){
      try { showingDetails=w.showDetailsAfterPlayback(request.id,previousFocus)===true; }
      catch(error){if(w.console&&w.console.warn)w.console.warn('Player return to details:',error);}
    }
    if(!showingDetails&&previousBookmark&&w.LiftTV&&w.LiftTV.restoreFocus){var dialogs=document.querySelectorAll('.tv-native-modal');w.LiftTV.restoreFocus(previousBookmark,dialogs[dialogs.length-1]||document);}
    else if (!showingDetails && previousFocus && document.documentElement.contains(previousFocus)) {
      try{previousFocus.focus(adapter.ui==='mobile'?{preventScroll:true}:undefined);}catch(ignore){previousFocus.focus();}
    }
    if(w.__tvScheduleInitialFocus)w.__tvScheduleInitialFocus();
    dispatch(w,document,'focus');
    dispatch(w,document,'lift-web-player-closed');
    if (typeof w.dispatchAppEvent === 'function' && typeof w.EV_PROGRESS_CHANGE !== 'undefined') {
      w.dispatchAppEvent(w.EV_PROGRESS_CHANGE);
    }
  }
  function render() {
    // The outgoing recorder must save while its session revision is still valid.
    if (embeddedClient && embeddedClient.flushProgress) embeddedClient.flushProgress();
    var revision = ++playbackRevision;
    var item = entries[index];
    if (!item) {
      return;
    }
    var metadata = {},
      key;
    for (key in item.media) {
      if (Object.prototype.hasOwnProperty.call(item.media, key)) {
        metadata[key] = item.media[key];
      }
    }
    metadata.season = item.season;
    metadata.episode = item.episode;
    metadata.title = playlist.title || item.media.title || 'Lift';
    if (item.season) {
      metadata.title += ' · Сезон ' + item.season + ' · ';
      metadata.title += adapter.ui === 'mobile' ? item.episode : 'Серия ' + item.episode + '/' + item.seasonEpisodeCount;
    }
    metadata.p2p = item.media.p2p || playlist.p2p;
    // The API supplies wr beside video_domains, usually once for the series.
    // An explicit empty/null episode value disables WS for that episode.
    metadata.wr = item.media.wr !== undefined ? item.media.wr : playlist.wr;
    metadata.stats = item.media.stats !== undefined ? item.media.stats : playlist.stats;
    metadata.audio = item.media.audio || playlist.audio;
    var completed=false,started=false,lastProgressSync=0,openingProgress=startupProgress,confirmServer=startupSource==='server',currentResume=startupCurrent,autoplay=startupAutoplay,remoteCheck=0,checkingRemote=false;
    startupAutoplay=true;
    startupCurrent=null;
    startupProgress=null;startupSource='local';
    function valid(){return active&&revision===playbackRevision&&identity()===accountIdentity;}
    function selectAt(next){if(!valid()||next<0||!playable(entries[next]))return false;if(next===index)return true;index=next;render();return true;}
    w.LiftEmbeddedSession = {
      id: String(request.id),
      connectPlayer: function(client){if(valid())embeddedClient=client;},
      getApiBase: function(){return w.API && typeof w.API.base === 'function' ? w.API.base() : '';},
      started: function(){
        if(!valid()||started)return;started=true;
        if(adapter.started){adapter.started(request.id);return;}
        if(typeof w.addIdLocal==='function')w.addIdLocal(w.WATCH_KEY,request.id,w.WATCHED_STORAGE_LIMIT);
        if(typeof w.enqueueUserListSync==='function')w.enqueueUserListSync({type:'watched',action:'add',id:String(request.id),updatedAt:Date.now()});
        if(typeof w.dispatchAppEvent==='function')w.dispatchAppEvent(w.EV_WATCHED_CHANGE);
      },
      getPreferences: adapter.getPreferences || null,
      setPreference: adapter.setPreference || null,
      data: metadata,
      getProgress: function(){return valid()?(openingProgress||savedEpisode(item.season,item.episode)):null;},
      getProgressSource: function(){return valid()&&confirmServer?'server':'local';},
      confirmProgress: function(){if(valid())confirmServer=false;},
      shouldAutoplay: function(){return autoplay;},
      cancelRemoteProgressCheck: function(){remoteCheck++;checkingRemote=false;},
      checkRemoteAfterInactive: function(snapshot,readCurrent){
        if(!valid()||confirmServer||checkingRemote||!snapshot||(!adapter.readRemote&&typeof w.readRemoteProgressItem!=='function'))return Promise.resolve(false);
        var check=++remoteCheck;checkingRemote=true;
        return Promise.resolve(remoteProgress(request.id)).then(function(remote){
          if(!valid()||check!==remoteCheck||!remote||String(remote.id||remote.franchiseId)!==String(request.id))return false;
          if(typeof readCurrent==='function'){try{snapshot=readCurrent()||snapshot;}catch(ignore){return false;}}
          if(!(remote.position>0&&remote.position<remote.duration-15)||Number(remote.updatedAt||0)<=Number(snapshot.updatedAt||0))return false;
          var same=Number(remote.season||0)===item.season&&String(remote.episode||'')===item.episode;
          if(same&&Math.abs(Number(remote.position)-Number(snapshot.position))<=60)return false;
          var target=-1;entries.some(function(e,i){if(e.season===Number(remote.season||0)&&e.episode===String(remote.episode||'')&&playable(e)){target=i;return true;}return false;});
          if(target<0)return false;
          startupCurrent={index:index,progress:snapshot,autoplay:!snapshot.paused};
          startupProgress=remote;startupSource='server';index=target;render();return true;
        }).catch(function(){return false;}).then(function(result){if(check===remoteCheck)checkingRemote=false;return result;});
      },
      getLocalProgress: function(){return valid()&&currentResume?currentResume.progress:null;},
      keepCurrentProgress: function(){
        if(!valid()||!confirmServer||!currentResume||!playable(entries[currentResume.index]))return false;
        // The remote snapshot may point at another episode. Restore both the
        // original episode and its local position, never seek the remote episode.
        startupProgress=currentResume.progress;
        startupSource='local';startupAutoplay=currentResume.autoplay!==false;index=currentResume.index;
        render();return true;
      },
      save: function save(p, force) {
        if (identity() !== accountIdentity||revision!==playbackRevision) {
          return false;
        }
        openingProgress=null;
        var pref=adapter.getPreferences?adapter.getPreferences():(w.LiftTV?w.LiftTV.read():{});
        var done=!checkingRemote&&p.duration>0&&100*p.position/p.duration>=(pref.watchedPercent||94)&&(!item.season||lastSeriesEpisode(item));
        // Keep the final local checkpoint even if a remote read is still pending.
        // Do not publish it until that read/confirmation has finished.
        var syncNow=!checkingRemote&&(force||Date.now()-lastProgressSync>=30000);
        if(syncNow)lastProgressSync=Date.now();
        if(!done)completed=false;
        if(done){
          var first=!completed;completed=true;
          // The final episode keeps its own checkpoint, including progress after
          // the threshold, even when the title-level resume point is removed.
          if(item.season&&typeof w.rememberEpisodeProgress==='function')w.rememberEpisodeProgress(p);
          if(adapter.complete)return adapter.complete(p,{first:first,skipSync:!syncNow,force:!!force});
          if(!adapter.save&&w.LiftTV){
            if(pref.removeProgress){if(first)w.LiftTV.clearProgress(p.id,{keepEpisodes:!!item.season});}
            else w.savePlaybackProgressItem(p,{skipSync:!syncNow});
            if(first&&pref.removeHistory)w.LiftTV.removeHistory(p.id);
            if(first&&pref.removeFavorite)w.removeFavoriteItem(p.id);
            return true;
          }
        }
        return adapter.save ? adapter.save(p,{skipSync:!syncNow,force:!!force}) : w.savePlaybackProgressItem(p,{skipSync:!syncNow});
      },
      close: close,
      toggleFullscreen: toggleFullscreen,
      fullscreenState: function fullscreenState() {
        return fullscreenElement() ? 'fullscreen' : _fullscreenState;
      },
      isSeries: function isSeries() {
        return !!item.season;
      },
      hasNext: function(){return valid()&&adjacent(index,1)>=0;},
      hasPrevious: function(){return valid()&&adjacent(index,-1)>=0;},
      episodes: function(){if(!valid())return [];return entries.filter(function(e){return e.season>0;}).map(function(e){return {season:e.season,episode:e.episode,title:String(e.media.title||e.media.name||''),available:playable(e),selected:e===item};});},
      selectEpisode: function(season,episode){var target=-1;entries.some(function(e,i){if(e.season===Number(season)&&e.episode===String(episode)){target=i;return true;}return false;});return selectAt(target);},
      next: function next() {return selectAt(adjacent(index,1));},
      previous: function previous() {return selectAt(adjacent(index,-1));}
    };
    if (frame) {
      // During initial navigation the iframe will read the latest session on boot.
      if (embeddedClient) embeddedClient.setSession(w.LiftEmbeddedSession);
      return;
    }
    if(w.LiftCoordinateRemote&&w.LiftCoordinateRemote.releaseLock)w.LiftCoordinateRemote.releaseLock();
    frame = document.createElement('iframe');
    frame.title = 'Lift Player';
    frame.className = 'lift-player-frame';
    frame.setAttribute('data-lift-player', '1');
    frame.setAttribute('allow', 'autoplay; fullscreen; screen-wake-lock; picture-in-picture');
    frame.setAttribute('allowfullscreen', '');
    frame.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;border:0;background:black;';
    frame.onload = function () {
      if (frame) {
        mobileViewportChanged();
        // Touch playback needs no focus transfer; iOS can scroll a nested
        // document into view when focusing its iframe after a rotation.
        if(adapter.ui==='mobile')return;
        frame.focus();
        try {
          var doc = frame.contentWindow.document;
          var menu = doc.getElementById('menu');
          var control = menu && menu.className !== 'hidden' ? (menu.contains(doc.activeElement) ? doc.activeElement : menu.querySelector('button')) : doc.getElementById('toggle');
          if (control) {
            control.focus();
          }
        } catch (ignore) {}
      }
    };
    frame.src = 'universal.html?id=' + encodeURIComponent(request.id) + '&ui=' + (adapter.ui === 'mobile' ? 'mobile' : 'tv') + '&v=episodeswitch1' + (w.LiftCore && w.LiftCore.p2pDebugEnabled && w.LiftCore.p2pDebugEnabled() ? '&p2p=debug' : '');
    overlay.appendChild(frame);
    mobileViewportChanged();
  }
  function open(data) {
    if (active) {
      close(false);
    }
    previousFocus = document.activeElement;
    previousBookmark=null;
    // Focus bookkeeping is optional; an unsupported DOM method must not make
    // the Watch action silently abort before even showing the loading overlay.
    try {previousBookmark=w.LiftTV&&w.LiftTV.captureFocus?w.LiftTV.captureFocus(previousFocus):null;}
    catch(error){if(w.console&&w.console.warn)w.console.warn('Player focus bookmark:',error);}
    previousOverflow = document.body.style.overflow;
    request = data;
    seriesFinished=false;
    accountIdentity = identity();
    active = true;
    ownedFullscreen=false;intentionalFullscreenExit=false;
    var ticket = ++generation;
    build();
    overlay.style.display = 'block';
    if (adapter.onOpen) adapter.onOpen(data);
    mobileViewportChanged();
    label.textContent = 'Загрузка плейлиста…';
    document.body.style.overflow = 'hidden';
    if(adapter.ui!=='mobile')exitButton.focus();
    requestFullscreen();
    var localProgress=data.explicitEpisode?savedEpisode(Number(data.season),String(data.episode)):saved();
    startupAutoplay=true;
    startupCurrent=null;
    startupProgress=null;startupSource='local';
    var progress = Promise.resolve().then(function(){return remoteProgress(data.id);}).catch(function(){return null;});
    var loadPlaylist = Promise.resolve().then(function(){return w.API.request('/playlist?id=' + encodeURIComponent(data.id));});
    Promise.all([loadPlaylist, progress]).then(function (results) {
      if (!active || ticket !== generation) {
        return;
      }
      if (identity() !== accountIdentity) {
        throw new Error('Аккаунт изменился. Откройте плеер заново.');
      }
      playlist = results[0];
      entries = flatten(playlist);
      if (!entries.length) {
        throw new Error('Нет доступных видео');
      }
      readSeriesCompletion(ticket);
      function resumable(p){return p&&Number(p.position)>0&&Number(p.position)<Number(p.duration)-15;}
      function matchesRequest(p){return !data.explicitEpisode||Number(p.season||0)===Number(data.season||0)&&String(p.episode||'')===String(data.episode||'');}
      var currentProgress=resumable(localProgress)&&matchesRequest(localProgress)?localProgress:null;
      var currentSeason=data.season,currentEpisode=data.episode,currentIndex=-1;
      if(!data.explicitEpisode&&currentProgress&&currentProgress.season){currentSeason=currentProgress.season;currentEpisode=currentProgress.episode;}
      entries.forEach(function(item,i){if(item.season===Number(currentSeason||0)&&item.episode===String(currentEpisode||''))currentIndex=i;});
      if(currentIndex<0||!playable(entries[currentIndex]))currentIndex=adjacent(-1,1);
      if(currentProgress&&currentIndex>=0&&(Number(currentProgress.season||0)!==entries[currentIndex].season||String(currentProgress.episode||'')!==entries[currentIndex].episode))currentProgress=null;
      startupCurrent={index:currentIndex,progress:currentProgress};
      var remote=results[1];
      // Nearby positions for the same episode are normal sync lag. Keep the
      // local resume point without asking the viewer to confirm it again.
      var nearby=resumable(localProgress)&&resumable(remote)&&matchesRequest(localProgress)&&matchesRequest(remote)&&
        Number(localProgress.season||0)===Number(remote.season||0)&&
        String(localProgress.episode||'')===String(remote.episode||'')&&
        Math.abs(Number(localProgress.position)-Number(remote.position))<=60;
      var p=!nearby&&resumable(remote)&&matchesRequest(remote)?remote:localProgress;
      startupSource=!nearby&&p===remote?'server':'local';
      startupProgress=resumable(p)&&matchesRequest(p)?p:null;
      p=startupProgress;
      var
        season = data.season,
        episode = data.episode;
      index = -1;
      if (!data.explicitEpisode && p && p.season) {
        season = p.season;
        episode = p.episode;
      }
      entries.forEach(function (item, i) {
        if (item.season === Number(season || 0) && item.episode === String(episode || '')) {
          index = i;
        }
      });
      if (data.explicitEpisode && (index < 0 || !playable(entries[index]))) {
        throw new Error('Выбранная серия недоступна');
      }
      if (index < 0 || !playable(entries[index])) index = adjacent(-1,1);
      if(index<0)throw new Error('Нет доступных видео');
      if(startupProgress&&(Number(startupProgress.season||0)!==entries[index].season||String(startupProgress.episode||'')!==entries[index].episode)){
        startupProgress=null;startupSource='local';
      }
      render();
    }).catch(function (error) {
      if (active && ticket === generation) {
        label.textContent = 'Не удалось открыть видео: ' + (error.message || error);
        exitButton.focus();
      }
    });
  }
  function handleBack() {
    if(!active)return false;
    if(!frame){close();return true;}
    try{
      if(frame.contentWindow.LiftPlayerBack){frame.contentWindow.LiftPlayerBack();return true;}
      if(frame.contentWindow.LiftRemoteKey){frame.contentWindow.LiftRemoteKey({keyCode:461,preventDefault:function(){},stopPropagation:function(){}});return true;}
    }catch(ignore){}
    // A still-loading or failed iframe must not trap the Back button.
    close();
    return true;
  }
  document.addEventListener('keyup', function(e){
    if(!active||!frame||!w.LiftRemoteInput.code(e))return;
    try{if(frame.contentWindow.LiftRemoteKeyUp)frame.contentWindow.LiftRemoteKeyUp(e);}catch(ignore){}
    e.preventDefault();e.stopImmediatePropagation();
  },true);
  document.addEventListener('keydown', function (e) {
    if (!active) {
      return;
    }
    var k = w.LiftRemoteInput.code(e);
    if (!k) {
      return;
    }
    e.stopImmediatePropagation();
    if (frame) {
      e.preventDefault();
      try {
        frame.focus();
        if (frame.contentWindow.LiftRemoteKey) {
          frame.contentWindow.LiftRemoteKey(e);
        }
      } catch (ignore) {}
    } else if ([27, 8, 4, 461, 10009, 13].indexOf(k) >= 0) {
      e.preventDefault();
      close();
    }
  }, true);
  function fullscreenChanged() {
    mobileViewportChanged();
    var current=fullscreenElement();
    if(current===overlay){ownedFullscreen=true;intentionalFullscreenExit=false;if(!active)leaveFullscreen();return;}
    if(ownedFullscreen&&!current){
      ownedFullscreen=false;
      var intentional=intentionalFullscreenExit;intentionalFullscreenExit=false;
      // Some TV browsers consume Escape before JS. Do not leave a running windowed player.
      if(active&&!intentional)close();
    }
  }
  document.addEventListener('fullscreenchange', fullscreenChanged);
  document.addEventListener('webkitfullscreenchange', fullscreenChanged);
  w.addEventListener('resize',mobileViewportChanged);
  w.addEventListener('orientationchange',mobileViewportChanged);
  w.addEventListener('pageshow',mobileViewportChanged);
  if(w.visualViewport&&w.visualViewport.addEventListener){
    w.visualViewport.addEventListener('resize',mobileViewportChanged);
    w.visualViewport.addEventListener('scroll',mobileViewportChanged);
  }
  w.addEventListener('pagehide', function(){close(false);});
  w.LiftWebPlayer = {
    open: open,
    close: close,
    handleBack: handleBack,
    isOpen: function(){return active;}
  };
})(window);
