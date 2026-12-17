import {expect,it} from 'vitest';
import rawScript from '../../../src-tauri/src/x_identity.js?raw';
import frame from '../../../src-tauri/src/x_web_dom.js?raw';
const script = rawScript.replace('__ATSUMI_X_WEB_FRAME__', () => frame.trim());
function identity(html:string,path='/home',hostname='x.com'){
  const doc=new DOMParser().parseFromString(html,'text/html'),win={top:null as unknown};win.top=win;
  return new Function('window','document','location','URL',`return (${script.replace('__ATSUMI_X_NONCE__','"fixture"')});`)(win,doc,{protocol:'https:',hostname,origin:'https://'+hostname,pathname:path},URL);
}
const signed='<a data-testid="AppTabBar_Profile_Link" href="/my_account"></a><button data-testid="SideNav_AccountSwitcher_Button"></button>';
it('requires both rendered account controls and never accepts login or challenge pages',()=>{
  expect(identity(signed)).toEqual({nonce:'fixture',handle:'my_account'});
  expect(identity(signed,'/i/flow/login')).toEqual({nonce:'fixture'});
  expect(identity(signed,'/i/flow/challenge')).toEqual({nonce:'fixture'});
  expect(identity(signed.replace('<button data-testid="SideNav_AccountSwitcher_Button"></button>',''))).toEqual({nonce:'fixture'});
  expect(identity(signed.replace('href="/my_account"','href="https://evil.test/my_account"'))).toEqual({nonce:'fixture'});
  expect(identity(signed,'/home','evil.test')).toEqual({nonce:'fixture'});
});
it('confirms only a current x-web profile link corroborated by the account menu',()=>{
  const nav='<a href="/home"></a><a href="/Alice"><svg data-icon="icon-person"></svg></a><button aria-haspopup="menu" data-slot="xds-menu-trigger"><img><span>@alice</span></button>';
  const html='<div data-app-frame><div><div data-app-frame-nav>'+nav+'</div><div><main></main></div></div></div>';
  expect(identity(html)).toEqual({nonce:'fixture',handle:'alice'});
  for(const invalid of [html.replace('@alice','@other'),html.replace('/Alice','/home'),html.replace('/Alice','//evil.test/Alice'),html.replace('/Alice','/Alice?other'),html.replace(nav,''),html.replace(nav,nav+nav),html+'<input autocomplete="one-time-code">',html.replace('<main></main>','')]) {
    expect(identity(invalid)).toEqual({nonce:'fixture'});
  }
  expect(identity(html,'/i/flow/login')).toEqual({nonce:'fixture'});
  expect(identity(html,'/home','not-x.test')).toEqual({nonce:'fixture'});
});
it('does not automate sign-in or access credentials',()=>{expect(script).not.toMatch(/\.click\(|\.value|cookie|localStorage|sessionStorage|fetch\(|XMLHttpRequest|__INITIAL_STATE__|graphql/);});
