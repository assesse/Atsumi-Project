// The x-web desktop player also renders X's own mobile "View media" action.
// Its native MediaViewer owns the cards, recommendations, links and playback.
(() => {
  'use strict';
  if (window !== window.top || location.protocol !== 'https:' || location.port ||
      !['x.com','www.x.com'].includes(location.hostname) || window.__atsumiXWebVideo) return;
  const api = () => window.__atsumiXSurface;
  const selector = '[data-atsumi-x-web-video][data-press-control]';
  const excluded = '[hidden],[aria-hidden="true"],[inert],[role="dialog"],[role="link"]:not(a),[data-atsumi-media-rail]';
  const allowed = event => event.isTrusted && !event.defaultPrevented && !event.altKey &&
    !event.metaKey && !event.ctrlKey && !event.shiftKey && api()?.videoInteractionReady?.();
  const route = () => /^(\/[\w]{1,15}\/status\/[1-9]\d{4,24})\/mediaviewer\/?$/i.exec(location.pathname)?.[1] || '';
  const scope = 'body > main > [data-immersive-viewer="true"]';
  const only = list => list.length === 1 ? list[0] : null;
  const shell = () => only(document.querySelectorAll(scope));
  const match = (a,b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  let session = null;

  function identify(root, column) {
    if (!root?.isConnected || !column?.contains(root) || root.closest(excluded) ||
        window.__atsumiXAds?.blocked(root) || root.querySelectorAll('video').length !== 1) return null;
    const article = root.closest('article');
    if (!article?.hasAttribute('data-atsumi-x-web-post')) return null;
    const post = api().webPost(article), video = root.querySelector('video');
    if (!post || post.path !== api().videoPostPath(root) || video.closest(selector) !== root ||
        !api().webVideoResource(video) || video.closest(excluded)) return null;
    return {root, video, path:post.path};
  }

  // Only an explicit, verified entry may bridge the interval where X removes
  // its whole account nav. A fresh deep link is never proof of an account.
  function boundary() {
    if (!session) return '';
    const path = route();
    if (path) {
      const root = shell();
      if (!session.shell) {
        if (!match(path,session.path) || performance.now() > session.until) return '';
        if (root) session.shell = root;
      }
      return session.shell && session.shell !== root ? '' : 'viewer';
    }
    if (session.shell && location.href === session.href && !session.shell.isConnected) return 'return';
    return '';
  }

  // Match the mobile X breakpoints only during the same-document viewer
  // transition. No user-agent, other webview, viewport or account changes.
  function mobileQueries(state) {
    if (typeof window.matchMedia !== 'function') return;
    const native = window.matchMedia;
    const descriptor = Object.getOwnPropertyDescriptor(window,'matchMedia');
    const mobile = function(query) {
      if (session === state && (state.opening || route())) {
        const width = /^\(width\s*(>=|<)\s*(512|768|1024|1280|1536)px\)$/.exec(query);
        if (width) return native.call(window,width[1] === '<' ? 'all' : 'not all');
        if (query === '(pointer: coarse)') return native.call(window,'all');
      }
      return native.call(window,query);
    };
    window.matchMedia = mobile;
    state.restore = () => {
      if (window.matchMedia !== mobile) return;
      if (descriptor) Object.defineProperty(window,'matchMedia',descriptor);
      else delete window.matchMedia;
    };
  }

  // CSS @media still sees the physical PC width. Keep X's base (phone)
  // utilities on the viewer alone, including newly mounted native cards.
  function phoneLayout(node) {
    if (!(node instanceof Element)) return;
    const candidates = [node,...node.querySelectorAll('[class*="lg:"]')];
    for (const item of candidates) {
      const large = [...item.classList].filter(t => t.startsWith('lg:'));
      if (large.length) item.classList.remove(...large);
    }
  }

  function scroller(root) {
    const list = only(root.querySelectorAll('section [data-suspense-reveal] > [data-input-modality]'));
    return list && list.clientHeight > 0 && getComputedStyle(list).scrollSnapType.startsWith('y') ? list : null;
  }

  function selection() {
    const root = session?.shell;
    if (!root?.isConnected || !route()) return null;
    const list = scroller(root);
    if (!list) return null;
    const index = Math.round(list.scrollTop / list.clientHeight);
    const cell = list.children[index];
    if (!cell || cell.closest(excluded) || window.__atsumiXAds?.blocked(cell)) return null;
    const video = only(cell.querySelectorAll('video'));
    if (!video || !api()?.webVideoResource?.(video) || video.closest(excluded)) return null;
    return {root:cell,video,index,list,path:route()};
  }

  function active() {
    if (boundary() !== 'viewer' || !api()?.videoInteractionReady?.()) return null;
    return selection();
  }

  function release() {
    const old = session;
    if (!old) return;
    session = null;
    clearTimeout(old.expire);
    old.observer?.disconnect();
    old.list?.removeEventListener('scroll',schedule);
    old.restore?.();
    old.style?.remove();
    window.__atsumiXActions?.videoLayerChanged?.();
  }

  const overlay = root => only([...root.querySelectorAll('button[aria-label]:empty')].filter(button =>
    /^(?:컨트롤 (?:표시|숨기기)|(?:show|hide)(?: video)? controls|コントロールを(?:表示|非表示))$/i.test(button.getAttribute('aria-label'))));
  function hud(video,show) {
    const row = active();
    if (row?.video !== video) return false;
    const button = overlay(row.root);
    if (!button || button.disabled) return false;
    const hidden = /^(?:컨트롤 표시|show|コントロールを表示)/i.test(button.getAttribute('aria-label'));
    if (hidden === show && (session.hudButton !== button || performance.now() - session.hudAt > 150)) {
      session.hudButton = button;
      session.hudAt = performance.now();
      button.click();
    }
    return true;
  }

  // The previous inline video's temporary hover mute must never carry over
  // to a new video. Keep the user's input choice across X's own remounts.
  function syncSound(row) {
    if (session.manualVideo === row.video && session.manualUntil > performance.now() ||
        row.video.paused || row.video.ended) return;
    if (row.video.muted !== session.muted) row.video.muted = session.muted;
  }
  function preferMute(video,muted) {
    if (active()?.video !== video) return;
    session.muted = muted;
    session.manualVideo = video;
    session.manualUntil = performance.now() + 350;
  }

  function refresh() {
    const row = active();
    if (!row) return;
    syncSound(row);
    if (session.video !== row.video) {
      session.video = row.video;
      window.__atsumiXActions?.videoLayerChanged?.();
      window.__atsumiXVideo?.update(true);
    }
  }
  function schedule() {
    if (!session || session.queued) return;
    const state = session;
    state.queued = true;
    requestAnimationFrame(() => {
      state.queued = false;
      if (session === state) refresh();
    });
  }

  function connect() {
    const state = session, root = state.shell;
    if (!root) return;
    if (!state.observer) {
      clearTimeout(state.expire);
      state.style = document.createElement('style');
      state.style.textContent = scope + ' [class~="max-lg:hidden"]{display:none!important}';
      document.head.append(state.style);
      phoneLayout(root);
      state.observer = new MutationObserver(records => {
        for (const record of records) {
          if (record.type === 'attributes') {
            if (record.target.getAttribute('class')?.includes('lg:')) phoneLayout(record.target);
          } else for (const node of record.addedNodes) phoneLayout(node);
        }
        schedule();
      });
      state.observer.observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:['class']});
    }
    const list = scroller(root);
    if (list && state.list !== list) {
      state.list?.removeEventListener('scroll',schedule);
      state.list = list;
      list.addEventListener('scroll',schedule,{passive:true});
    }
    refresh();
  }

  function close() {
    if (boundary() !== 'viewer' || !api()?.videoInteractionReady?.()) return false;
    const root = session.shell;
    if (!root) return false;
    const back = only([...root.querySelectorAll('button[aria-label]')].filter(n =>
      /^(?:닫기|close|閉じる)$/i.test(n.getAttribute('aria-label')) &&
      n.querySelector('svg[data-icon="icon-close-md"]') && !n.closest('[role="dialog"],article')));
    if (!back || back.disabled) return false;
    back.click();
    return true;
  }

  function previewPath(target) {
    if (!session || !target || target.closest('button,[role="button"],[role="menu"],[role="dialog"],[role="slider"],input,textarea,select,[contenteditable="true"],article,[hidden],[inert]')) return null;
    // The visible text and the stretched, pointer-transparent permalink
    // are siblings in the mobile caption. Inner links retain their own href.
    const anchor = target.closest('a[href]');
    const caption = !anchor && target.closest('[role="link"][data-navigation-stop][data-href]');
    const link = anchor || (caption && only(caption.querySelectorAll(':scope > a[aria-hidden="true"][href]')));
    if (!link) return null;
    const row = active();
    if (!row?.root.contains(link)) return null;
    let url;
    try { url = new URL(link.getAttribute('href'),location.href); } catch { return null; }
    if (url.origin !== location.origin || url.username || url.password) return null;
    if (caption && (!match(url.pathname,row.path) ||
        ![url.pathname,url.href,link.getAttribute('href')].includes(caption.dataset.href))) return null;
    return /^\/[a-z0-9_]{1,15}(?:\/status\/[1-9]\d{4,24})?$/i.test(url.pathname) ? url.pathname : null;
  }

  function inline(target) {
    const root = target?.closest(selector);
    return root && !session && api()?.videoInteractionReady?.() ? identify(root,api().webColumn()) : null;
  }
  document.addEventListener('click', event => {
    if (!(event.target instanceof Element) || event.button !== 0) return;
    const button = event.target.closest('button[aria-label]');
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true' || !allowed(event)) return;
    if (session) {
      const row = active();
      if (row?.root.contains(button) && button.querySelector('svg[data-icon^="icon-sound-"]') &&
          /^(?:mute|unmute|뮤트|언뮤트|음소거|음소거 해제|ミュート|ミュート解除)$/i.test(button.getAttribute('aria-label'))) {
        preferMute(row.video,!row.video.muted);
      }
      return;
    }
    if (!button.querySelector('svg[data-icon="icon-expand"]') || document.fullscreenElement ||
        api().sourceMediaViewerAvailable?.()) return;
    const row = inline(button);
    if (!row) return;
    const entry = only([...row.root.querySelectorAll('button[aria-label]:empty')].filter(n =>
      /^(?:미디어 보기|view media|メディアを表示)$/i.test(n.getAttribute('aria-label')) &&
      !n.disabled && n.getAttribute('aria-disabled') !== 'true' && n.closest(selector) === row.root &&
      !n.closest('[inert],[role="menu"],[data-atsumi-media-rail]')));
    if (!entry || !api().videoInput(event,row.video)) return;
    const state = session = {href:location.href,path:row.path,opening:true,until:performance.now()+2500,
      muted:row.video.muted,manualUntil:0,dir:0,last:-Infinity};
    try {
      mobileQueries(state);
      entry.click();
    } catch { release(); return; }
    finally { state.opening = false; }
    // React may commit the original route after this event has returned.
    event.preventDefault();
    event.stopImmediatePropagation();
    state.expire = setTimeout(() => { if (session === state && !state.observer) release(); },2600);
    api().refresh?.();
  },true);

  // A short mouse-wheel notch is below X's touch snap threshold. Move exactly
  // one slot in the original X scroller, including not-yet-mounted native rows.
  window.addEventListener('wheel', event => {
    if (!session || !allowed(event) || !(event.target instanceof Element) ||
        !Number.isFinite(event.deltaY) || Math.abs(event.deltaY) <= Math.abs(event.deltaX || 0) ||
        event.target.closest('input,textarea,select,[contenteditable="true"],[role="slider"],[role="menu"],[role="listbox"],[role="dialog"],[aria-haspopup],.atsumi-x-download-menu,.atsumi-x-save-notice')) return;
    const row = active();
    if (!row || !row.list.contains(event.target) || session.shell.querySelector('[role="dialog"]')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const dir = Math.sign(event.deltaY), now = performance.now();
    if (session.dir === dir && now - session.last < 220) return;
    if (!row.list.children[row.index + dir] || !api().videoInput(event,row.video)) return;
    session.dir = dir;
    session.last = now;
    row.list.scrollTo({top:(row.index + dir)*row.list.clientHeight,behavior:'instant'});
    schedule();
  },{capture:true,passive:false});

  for (const type of ['playing','volumechange']) document.addEventListener(type,event => {
    if (session && event.isTrusted && event.target instanceof HTMLVideoElement &&
        (type === 'playing' || event.target === session.video)) schedule();
  },true);
  window.addEventListener('pagehide',release);
  window.__atsumiXWebVideo = Object.freeze({
    active, inline, close, boundary, previewPath, hud, preferMute,
    update(ready) {
      if (!session) return;
      const phase = boundary();
      if (phase === 'viewer' && ready) connect();
      else if (phase === 'return' || !phase && (!ready || location.href !== session.href ||
          performance.now() > session.until)) release();
    },
  });
})();
