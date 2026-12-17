// Read only the author and first line belonging to the current preview route.
(() => {
  const config = __ATSUMI_X_PRESENTATION__;
  if (window !== window.top || location.protocol !== 'https:' || !['x.com','www.x.com'].includes(location.hostname)) return;
  let last = '', lastProbe = '';
  const probe = phase => {
    if(config.diagnostics!==true || phase===lastProbe)return;
    lastProbe=phase;
    window.chrome?.webview?.postMessage('ATSUMI_X_SURFACE_V1:https://x.com/__atsumi_surface__/'+config.nonce+'?kind=presentationProbe&value='+phase);
  };
  const pathOf = raw => { try {const u=new URL(raw,location.origin);return u.origin===location.origin&&!u.search&&!u.hash?u.pathname:null;}catch{return null;} };
  const shown = node => node && !node.closest('[hidden],[aria-hidden="true"],[inert]');
  const text = (node,limit) => [...(node?.innerText || node?.textContent || '').split(/\r?\n/).map(s=>s.trim()).filter(Boolean)][0]?.replace(/[\u0000-\u001f\u007f]/g,'').slice(0,limit) || '';
  const displayName = node => {
    if(!shown(node))return '';
    const copy=node.cloneNode(true);
    for(const hidden of copy.querySelectorAll('svg,[hidden],[aria-hidden="true"],[inert]'))hidden.remove();
    for(const image of copy.querySelectorAll('img[alt]'))image.replaceWith(document.createTextNode(image.getAttribute('alt')||''));
    return text(copy,120);
  };
  const portrait = image => {
    const src=image?.currentSrc||image?.getAttribute('src')||'';
    return /^https:\/\/pbs\.twimg\.com\/profile_images\/[0-9]+\/[A-Za-z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/.test(src)?src:null;
  };
  // Use the same evidence for the player and the right-side preview tab.
  // Never read an author or caption from a quote, another row or our own HUD.
  function webDetails(article,path) {
    const api=window.__atsumiXSurface;
    if(!shown(article)||!api?.webColumn?.()?.contains(article)||api.webPost(article)?.path!==path)return null;
    const profile='/'+path.split('/')[1].toLowerCase();
    const own=n=>n.closest('article')===article&&!n.closest('[role="link"]:not(a),[role="dialog"],[hidden],[inert],[data-atsumi-x-web-video]');
    const header=article.querySelector('[data-atsumi-x-web-author]');
    if(!header||!shown(header)||!own(header))return null;
    const links=[...header.querySelectorAll('a[href]')].filter(n=>own(n)&&pathOf(n.getAttribute('href'))?.toLowerCase()===profile);
    const name=links.map(displayName).find(t=>t&&!t.startsWith('@'));
    if(!name)return null;
    const image=[...article.querySelectorAll('a[href] img')].find(n=>own(n)&&
      [profile,profile+'/photo'].includes(pathOf(n.closest('a').getAttribute('href'))?.toLowerCase())&&portrait(n));
    const body=[...article.querySelectorAll('[data-atsumi-x-web-text]')].find(n=>own(n)&&shown(n));
    return {path,name,avatar:portrait(image),firstLine:text(body,200)};
  }
  function webProfile(path) {
    const main=window.__atsumiXSurface?.webColumn?.();
    if(!main)return null;
    const own=n=>shown(n)&&!n.closest('article,aside,[role="article"],[role="dialog"]');
    const handles=[...main.querySelectorAll('span[dir="ltr"]')].filter(n=>own(n)&&
      n.textContent.trim().toLowerCase()==='@'+path.slice(1).toLowerCase());
    if(handles.length!==1)return null;
    const handle=handles[0],title=handle.parentElement?.previousElementSibling;
    if(!title?.matches('span')||!own(title))return null;
    const section=title.parentElement?.parentElement?.parentElement;
    if(!section||section===main||!main.contains(section))return null;
    const images=[...section.querySelectorAll('a[href] img')].filter(n=>own(n)&&
      pathOf(n.closest('a').getAttribute('href'))?.toLowerCase()===path.toLowerCase()+'/photo');
    const name=displayName(title.querySelector('h1')||title);
    return images.length===1&&name?{path,name,avatar:portrait(images[0]),firstLine:'프로필'}:null;
  }
  function publish(details) {
    const value=JSON.stringify(details);
    const packet='https://x.com/__atsumi_surface__/'+config.nonce+'?kind=previewPresentation&value='+encodeURIComponent(value);
    if(packet.length>4096){probe("envelope");return;}if(value===last)return;
    probe('send');
    last=value;
    window.chrome?.webview?.postMessage('ATSUMI_X_SURFACE_V1:'+packet);
  }
  window.__atsumiXPresentation = Object.freeze({
    webDetails,
    update(ready) {
      if(config.feed!=='preview')return;
      if (!ready) {last='';return;}
      const path=location.pathname,post=/^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/([1-9]\d{4,24})(?:\/(?:photo|video)\/[1-4])?$/.exec(path);
      let user=null,article=null,handle='',body=null,avatar=null;
      if (post) {
        const articles=[...document.querySelectorAll('article[data-testid="tweet"],article[data-atsumi-x-web-post]')];
        if (articles.length>160) {probe("limit");return;}
        for (const candidate of articles) {
          if (!shown(candidate)||candidate.parentElement?.closest('article'))continue;
          if (candidate.hasAttribute('data-atsumi-x-web-post')) {
            const bound=window.__atsumiXSurface?.webPost?.(candidate);
            if (!bound || bound.path!==path || !window.__atsumiXSurface.webColumn()?.contains(candidate)) continue;
            const own=candidate.querySelector('[data-atsumi-x-web-author]');
            if (!own || !shown(own) || own.closest('article')!==candidate) continue;
            if (article) {probe("ambiguous");return;}
            article=candidate;user=own;continue;
          }
          const users=[...candidate.querySelectorAll('[data-testid="User-Name"]')].filter(n=>n.closest('article')===candidate&&!n.closest('[data-testid="quoteTweet"]'));
          // Expanded posts put their timestamp below the body, not in User-Name.
          const permalink=[...candidate.querySelectorAll('a[href]')].find(a=>a.closest('article')===candidate&&!a.closest('[data-testid="quoteTweet"],[role="link"]:not(a)')&&(a.querySelector('time')||/\/history$/.test(pathOf(a.getAttribute('href'))||''))&&pathOf(a.getAttribute('href'))?.match(/\/status\/([1-9]\d{4,24})(?:\/history)?$/)?.[1]===post[1]);
          const own=users.find(n=>!n.closest('[data-testid="quoteTweet"],[role="link"]:not(a)'));
          if(permalink&&own){if(article){probe("ambiguous");return;}article=candidate;user=own;}
        }
        if(!article||!user){probe(articles.length?"unmatched":"empty");return;}
        if(article.hasAttribute('data-atsumi-x-web-post')){
          const details=webDetails(article,path);
          if(details)publish(details);else probe('author');
          return;
        }
        const author=[...user.querySelectorAll('a[href]')].find(a=>/^\/[A-Za-z0-9_]{1,15}$/.test(pathOf(a.getAttribute('href'))||''));
        handle=author&&pathOf(author.getAttribute('href'))?.slice(1)||'';
        if(!handle){probe("author");return;}
        body=[...article.querySelectorAll('[data-testid="tweetText"],[data-atsumi-x-web-text]')].find(n=>n.closest('article')===article&&!n.closest('[data-testid="quoteTweet"],[role="link"]'));
        const ownPortrait=node=>node.closest('article')===article&&!node.closest('[data-testid="quoteTweet"],[hidden],[inert]');
        const avatarContainer=[...article.querySelectorAll('[data-testid^="UserAvatar-Container-"]')].find(node=>ownPortrait(node)&&node.getAttribute('data-testid').toLowerCase()==='useravatar-container-'+handle.toLowerCase());
        // A decorative aria-hidden portrait is still the exact displayed avatar.
        avatar=avatarContainer?.querySelector('img')||[...article.querySelectorAll('a[href] img')].find(img=>ownPortrait(img)&&
          ['/'+handle.toLowerCase(),'/'+handle.toLowerCase()+'/photo'].includes(pathOf(img.closest('a').getAttribute('href'))?.toLowerCase()));
      } else {
        const match=/^\/([A-Za-z0-9_]{1,15})$/.exec(path);if(!match)return;handle=match[1];
        const details=webProfile(path);
        if(details){publish(details);return;}
        user=document.querySelector('[data-testid="primaryColumn"] [data-testid="UserName"]');
        if(!shown(user)){probe("profile");return;}
        body=document.querySelector('[data-testid="UserDescription"]');
        avatar=document.querySelector('[data-testid="primaryColumn"] a[href="/'+handle+'/photo"] img');
      }
      // X's author link has no stable dir attribute. Anchor the name to the
      // exact author's public profile, excluding quote/reply and badge text.
      const nameNodes=post?[...user.querySelectorAll('a[href]')].filter(n=>pathOf(n.getAttribute('href'))?.toLowerCase()==='/'+handle.toLowerCase()):
        [...user.querySelectorAll('[dir="auto"],span')].filter(n=>!n.querySelector('span,[dir="auto"]'));
      const name=nameNodes.map(displayName).find(t=>t&&!t.startsWith('@'))||'';
      if(!name){probe("name");return;}
      publish({path,name,firstLine:text(body,200)||(post?'':'프로필'),avatar:portrait(avatar)});
    }
  });
})();
