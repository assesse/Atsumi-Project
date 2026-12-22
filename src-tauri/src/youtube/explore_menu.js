// Official YouTube Explore only. No general web-to-app command surface.
(() => {
  if (window.top !== window || location.protocol !== 'https:' ||
      !['www.youtube.com', 'm.youtube.com', 'youtube.com'].includes(location.host)) return;
  const bridge = window.chrome?.webview;
  if (!bridge?.postMessage) return;
  const send = bridge.postMessage.bind(bridge);
  const prefix = 'ATSUMI_YT_MENU:__ATSUMI_MENU_NONCE__:';
  const cards = [
    'yt-lockup-view-model', 'ytd-rich-item-renderer', 'ytd-video-renderer',
    'ytd-grid-video-renderer', 'ytd-compact-video-renderer', 'ytd-playlist-video-renderer',
    'ytd-playlist-panel-video-renderer', 'ytd-reel-item-renderer', 'ytm-shorts-lockup-view-model',
    'ytm-video-with-context-renderer', 'ytm-compact-video-renderer', 'ytd-video-preview'
  ].join(',');
  function resolve(href) {
    let url;
    try { url = new URL(href, location.href); } catch { return; }
    if (url.protocol !== 'https:' || url.username || url.password ||
        !['www.youtube.com', 'm.youtube.com', 'youtube.com', 'youtu.be'].includes(url.host)) return;
    const id = url.host === 'youtu.be' ? url.pathname.slice(1)
      : url.pathname === '/watch' && url.searchParams.getAll('v').length === 1 ? url.searchParams.get('v')
      : /^\/(?:shorts|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) return id;
  }
  function video(element) {
    if (!element || element.closest('input,textarea,select,[contenteditable]:not([contenteditable=false]),button,[role=button],ytd-ad-slot-renderer,ytd-promoted-sparkles-web-renderer,.ytp-ad-module,.ytp-chrome-bottom')) return;
    const link = element.closest('a[href]');
    const card = element.closest(cards);
    // Do not reuse a neighbouring thumbnail for an avatar, channel or unrelated anchor.
    let id = link && resolve(link.href);
    if (link && !id) return;
    if (!id && card) {
      for (const a of card.querySelectorAll('a[href]')) {
        id = resolve(a.href);
        if (id) break;
      }
    }
    const player = element.closest('#movie_player, ytd-reel-video-renderer[is-active], #shorts-player');
    if (!id && player && !card && !player.matches('.ad-showing,.ad-interrupting')) id = resolve(location.href);
    if (!id) return;
    const live = !!card?.querySelector('[overlay-style="LIVE"],.badge-style-type-live-now,.yt-badge-shape--live,[aria-label="실시간"],[aria-label="LIVE"]') ||
      (!card && !!player?.matches('.ytp-live:not(.ytp-clip)'));
    return { id, live };
  }

  let panel;
  function close() {
    panel?.remove();
    panel = undefined;
  }
  function show(event, { id, live }) {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    host.style.cssText = 'all:initial!important;position:fixed!important;z-index:2147483647!important;inset:auto!important;display:block!important;';
    const dark = document.documentElement.hasAttribute('dark') || document.documentElement.getAttribute('theme') === 'dark';
    const style = document.createElement('style');
    style.textContent = 'div{box-sizing:border-box;width:min(216px,calc(100vw - 16px));padding:6px 0;max-height:calc(100vh - 16px);overflow:auto;border-radius:12px;box-shadow:0 4px 30px #0003;color:' +
      (dark ? '#f1f1f1;background:#282828' : '#0f0f0f;background:white') +
      '}button{width:100%;display:flex;align-items:center;gap:14px;cursor:pointer;border:none;background:transparent;color:inherit;padding:0 16px;height:40px;font:14px "Segoe UI","Malgun Gothic",sans-serif;text-align:left}button:hover,button:focus-visible{outline:0;background:' +
      (dark ? '#ffffff1a' : '#0000000d') + '}svg{flex:none}';
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '영상 메뉴');
    const add = (label, path, action) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      for (const [key, value] of Object.entries({ width: '22', height: '22', viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', 'stroke-width': '1.65', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(key, value);
      const glyph = document.createElementNS(svg.namespaceURI, 'path');
      glyph.setAttribute('d', path);
      svg.append(glyph);
      button.append(svg, label);
      button.addEventListener('click', e => {
        e.stopPropagation();
        if (!e.isTrusted || panel !== host) return;
        if (action === 'copy') {
          const done = ok => {
            button.lastChild.textContent = ok ? '링크를 복사했습니다' : '복사하지 못했습니다';
            setTimeout(() => { if (panel === host) close(); }, 1000);
          };
          if (!navigator.clipboard) return done(false);
          navigator.clipboard.writeText('https://www.youtube.com/watch?v=' + id).then(() => done(true), () => done(false));
          return;
        }
        close();
        send(prefix + action + ':' + id);
      });
      menu.append(button);
    };
    add('새 탭에서 열기', 'M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M14 3h7v7M21 3 10 14', 'tab');
    if (live) add('라이브에서 보기', 'M10 8l6 4-6 4zM6 6a9 9 0 0 0 0 12M18 6a9 9 0 0 1 0 12', 'live');
    else add('다운로드', 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4', 'download');
    add('영상 링크 복사', 'M9 15l6-6m-5-2 2-2a5 5 0 1 1 7 7l-2 2m-3 3-2 2a5 5 0 0 1-7-7l2-2', 'copy');
    root.append(style, menu);
    panel = host;
    (document.fullscreenElement || document.body).append(host);
    const place = (name, point, limit) => host.style.setProperty(name, Math.max(8, Math.min(point, limit - 8)) + 'px', 'important');
    place('left', event.clientX, innerWidth - menu.offsetWidth);
    place('top', event.clientY, innerHeight - menu.offsetHeight);
    menu.firstChild.focus({ preventScroll: true });
    menu.addEventListener('keydown', e => {
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        e.preventDefault(); e.stopPropagation();
        const next = e.key === 'Home' ? menu.firstChild : e.key === 'End' ? menu.lastChild
          : e.key === 'ArrowUp' ? e.target.previousSibling || menu.lastChild : e.target.nextSibling || menu.firstChild;
        next.focus({ preventScroll: true });
      }
    });
  }
  window.addEventListener('contextmenu', event => {
    if (!event.isTrusted || event.shiftKey) return;
    close();
    if (!window.getSelection()?.isCollapsed) return;
    const target = video(event.target instanceof Element ? event.target : null);
    if (!target) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    show(event, target);
  }, true);
  window.addEventListener('pointerdown', e => { if (panel && e.target !== panel) close(); }, true);
  window.addEventListener('keydown', e => {
    if (!panel) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
    else if (e.key === 'Tab') close();
  }, true);
  for (const name of ['blur', 'resize', 'pagehide', 'yt-navigate-start']) window.addEventListener(name, close);
  window.addEventListener('scroll', e => { if (panel && e.target !== panel) close(); }, true);
})();
