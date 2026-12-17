// This expression is embedded privately in both the login probe and the
// official surface. Only X's own top-level navigation proves who is signed in.
// A present but incomplete frame is not a reason to reuse an earlier identity.
(() => {
  const reserved = new Set(['home','explore','notifications','messages','search','i','login','logout','settings','compose','jobs','communities','premium','grok','account','accounts','signup','intent','help','download','about','tos','privacy','hashtag']);
  const only = (root, selector) => {
    const nodes = root.querySelectorAll(selector);
    return nodes.length === 1 ? nodes[0] : null;
  };
  function read() {
    const frames = document.querySelectorAll('body > [data-app-frame]');
    if (!frames.length) return null;
    const frame = frames.length === 1 ? frames[0] : null;
    const nav = frame && only(frame, ':scope > div > [data-app-frame-nav]');
    if (!nav) return {};
    const primary = only(nav.parentElement, ':scope > div:not([data-app-frame-nav]) > main');
    // The compact layout empties the desktop nav after the native resize.
    // This shape is never an identity. Only a previously verified surface
    // in this same document may continue to use its exact frame and nav.
    if (!nav.childElementCount && innerWidth < 700) {
      return {frame, nav, primary, compact:true};
    }
    if (!nav.querySelector('a[href="/home"]')) return {};
    const profile = only(nav, 'a[href]:has(svg[data-icon="icon-person"])');
    const account = only(nav, 'button[data-slot="xds-menu-trigger"][aria-haspopup="menu"]:has(img)');
    if (!profile || !account || profile.closest('article,main,aside,[role="dialog"]') ||
        account.closest('article,main,aside,[role="dialog"]')) return {};
    // X renders a relative link, including when its site language changes.
    const handle = /^\/([A-Za-z0-9_]{1,15})\/?$/.exec(profile.getAttribute('href'))?.[1].toLowerCase();
    if (!handle || reserved.has(handle)) return {};
    const labels = [...account.querySelectorAll('span')].filter(n => !n.childElementCount);
    const handles = new Set(labels.map(n => /^@([A-Za-z0-9_]{1,15})$/.exec(n.textContent.trim())?.[1].toLowerCase()).filter(Boolean));
    if (!handles.size) return {};
    if (handles.size !== 1 || !handles.has(handle)) return {conflict:true};
    return {frame, nav, primary, profile, account, handle};
  }
  // x-web uses a post wrapper and a matching overlay permalink in place of
  // the classic timestamp link. Both must agree even while X recycles a row.
  function post(article) {
    const wrapper = article?.parentElement;
    if (!wrapper || wrapper.parentElement?.closest('article,[role="article"],[role="link"]')) return null;
    // The expanded post has no overlay. Its own current-page link appears
    // below the text. Neither a reply's timestamp nor a quoted link qualifies.
    if (article.matches('article:not([role])') && wrapper.matches('[data-navigation-stop]:not([data-href])')) {
      const path = location.pathname;
      if (!/^\/[A-Za-z0-9_]{1,15}\/status\/[1-9]\d{4,24}$/.test(path)) return null;
      const links = [...article.querySelectorAll('a[href][aria-current="page"][data-base-ui-tooltip-trigger]')]
        .filter(a => a.getAttribute('href') === path && a.closest('article') === article &&
          !a.closest('[role="link"],[role="article"],[hidden],[aria-hidden="true"],[inert]'));
      const profile = '/' + path.split('/')[1].toLowerCase();
      const author = [...article.querySelectorAll('[data-anchor-to-hovered-child] a[href]')].some(a =>
        a.closest('article') === article && !a.closest('[role="link"],[role="article"]') &&
        a.getAttribute('href').toLowerCase() === profile);
      return author && links.length === 1 ? {path, anchor:links[0], expanded:true} : null;
    }
    if (!article.matches('article[role="none"]') || !wrapper.matches('[role="article"][data-href]')) return null;
    const path = wrapper.getAttribute('data-href');
    const anchor = only(wrapper, ':scope > a[href][aria-hidden="true"]');
    if (!/^\/[A-Za-z0-9_]{1,15}\/status\/[1-9]\d{4,24}$/.test(path) || anchor?.getAttribute('href') !== path) return null;
    return {path, anchor};
  }
  // Keep Atsumi's selectors separate from the website's own test IDs.
  // Reconcile recycled nodes, including a formerly valid row that temporarily
  // lost one of its permalinks. No native links or content are rewritten.
  let marked = new Map();
  function annotate(primary) {
    const next = new Map();
    const mark = (node, kind) => {
      if (!node) return;
      const attr = 'data-atsumi-x-web-' + kind;
      if (!node.hasAttribute(attr)) node.setAttribute(attr, '');
      next.set(node,attr);
    };
    if (primary) {
      const articles = primary.querySelectorAll('[role="article"][data-href] > article[role="none"],[data-navigation-stop]:not([data-href]) > article:not([role])');
      for (const article of [...articles].slice(0,160)) {
        const info = post(article);
        if (!info) continue;
        mark(article,'post');
        const own = node => node.closest('article') === article &&
          !node.closest('[role="link"]:not(a),[role="dialog"],[data-atsumi-media-rail]');
        const author = '/' + info.path.split('/')[1].toLowerCase();
        const header = [...article.querySelectorAll('[data-anchor-to-hovered-child]')].find(node =>
          own(node) && [...node.querySelectorAll('a[href]')].some(a => a.getAttribute('href').toLowerCase() === author));
        if (header) {
          mark(header,'author');
          const body = info.expanded
            ? [...article.querySelectorAll('div[dir="auto"]')].filter(n => own(n) && !header.contains(n)
              && !n.closest('a,button,[role="group"],[data-post-avatar]') && n.querySelector(':scope > span'))[0]
            : header.parentElement?.parentElement?.nextElementSibling;
          if (body?.matches('[dir="auto"]') && own(body) && !body.querySelector('article,[role="group"],button,video')) mark(body,'text');
        }
        for (const link of [...article.querySelectorAll('a[href*="/photo/"]')].slice(0,16)) {
          const path = link.getAttribute('href');
          if (own(link) && path.startsWith(info.path + '/photo/') && /\/photo\/[1-4]$/.test(path)
              && link.querySelector('img') && !link.querySelector('video')) mark(link,'photo');
        }
        for (const video of [...article.querySelectorAll('video')].slice(0,8)) {
          const player = video.closest('[data-press-control]');
          if (player && own(player) && player.querySelectorAll('video').length === 1) mark(player,'video');
        }
      }
    }
    for (const [node, attr] of marked) if (next.get(node) !== attr) node.removeAttribute(attr);
    marked = next;
  }
  return {read, post, annotate};
})()
