package local.atsumi.library;

import android.app.Instrumentation;
import android.content.Intent;
import android.graphics.*;
import android.os.Bundle;
import android.os.SystemClock;
import android.webkit.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Disposable emulator only. Same Activity, assets and gestures, no account or library content. */
final class LayoutCheck {
    private final Instrumentation run;
    private LibraryActivity home;
    private final byte[][] art=new byte[4][];
    LayoutCheck(Instrumentation run){this.run=run;}
    private static byte[] cover(int i){
        Bitmap b=Bitmap.createBitmap(360,450,Bitmap.Config.ARGB_8888);
        Canvas canvas=new Canvas(b);Paint p=new Paint(Paint.ANTI_ALIAS_FLAG);
        int[] sky={0xff9dbad2,0xffffb898,0xffa9d5cd,0xff868fc0};
        int[] deep={0xff294868,0xffa94e4c,0xff1f655d,0xff393960};
        canvas.drawColor(sky[i]);p.setColor(0xffffefd4);canvas.drawCircle(100+55*i,125,57,p);
        p.setColor(deep[i]);canvas.drawCircle(270,514-30*i,310,p);
        p.setColor(0x990e1830);canvas.drawCircle(20,540,286,p);
        ByteArrayOutputStream out=new ByteArrayOutputStream();b.compress(Bitmap.CompressFormat.PNG,100,out);b.recycle();return out.toByteArray();
    }
    private boolean favorites;
    private boolean compactStyle;
    private boolean readerChanges;
    private int tailRequests;
    private WebResourceResponse sample(String body){
        return new WebResourceResponse("application/json","utf-8",new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }
    private WebResourceResponse galleries(WebResourceRequest r,String path){
        if(path.equals("/album/entry-test")&&"1".equals(r.getUrl().getQueryParameter("info"))){
            return sample("{\"pages\":[{\"n\":1,\"url\":\"/page/entry-test/1\"},{\"n\":4,\"url\":\"/page/entry-test/4\"}],\"info\":{\"language\":\"english\",\"group\":\"그림숲\",\"artists\":[\"Sky_Blue\"],\"tags\":[\"forest\",\"summer\",\"spring\",\"cloud\",\"sky\",\"green\",\"a_very_very_long_tag_for_narrow_screen_testing\",\"day\"],\"pages\":4}}");
        }
        if(path.startsWith("/page/entry-test/"))return new WebResourceResponse("image/png",null,new ByteArrayInputStream(art[1]));
        if(path.startsWith("/mobile/preview/")){
            int n=Integer.parseInt(path.split("/")[4]);
            return new WebResourceResponse("image/png",null,new ByteArrayInputStream(art[(n-1)%4]));
        }
        if(path.startsWith("/mobile/related/")){
            if(!path.endsWith("/985000"))return sample("{\"items\":[]}");
            StringBuilder s=new StringBuilder("{\"items\":[");
            String[] lang={"japanese","english","chinese"};
            String[] titles={"오후의 산책","달빛 아래","해 질 무렵"};
            for(int i=0;i<3;i++){
                if(i>0)s.append(',');
                int id=985004+i*4;
                s.append("{\"kind\":\"online\",\"galleryId\":"+id+",\"cover\":\"/mobile/cover/"+id+"\",\"pages\":"+(i==0?1:12)+",\"language\":\""+lang[i]+"\",\"title\":\""+titles[i]+"\",\"artist\":\"소라\",\"group\":\"그림숲\",\"tags\":[\"summer\",\"forest\",\"sky\",\"day\",\"spring\"],\"processing\":{\"state\":"+(i==0?"\"completed\"":"null")+",\"duplicates\":"+i+",\"exclusion\":"+(i==2?"\"duplicate\"":"null")+"}}");
            }
            return sample(s.append("]}").toString());
        }
        if(path.startsWith("/mobile/image/")||path.startsWith("/mobile/cover/")){
            int n=Integer.parseInt(path.split("/")[3]);
            return new WebResourceResponse("image/png",null,new ByteArrayInputStream(art[(n/4)%4]));
        }
        if(readerChanges&&path.equals("/mobile/search")&&"2".equals(r.getUrl().getQueryParameter("page"))){
            tailRequests++;SystemClock.sleep(850);
            return sample("{\"items\":[{\"kind\":\"online\",\"galleryId\":987000,\"cover\":\"/mobile/cover/987000\",\"title\":\"마지막 장\",\"language\":\"korean\",\"pages\":1,\"tags\":[]}],\"more\":false}");
        }
        if(path.equals("/mobile/search")||path.startsWith("/mobile/detail/")){
            StringBuilder s=new StringBuilder("{\"items\":[");int count=0;
            String[] langs={"korean","japanese","english","chinese"};
            String[] titles={"여름의 끝","해 질 무렵","오후의 산책","달빛 아래"};
            for(int i=0;i<48;i++){
                int id=985000+i;
                String row="{\"kind\":\"online\",\"galleryId\":"+id+",\"cover\":\"/mobile/cover/"+id+"\",\"pages\":3,\"language\":\""+langs[i%4]+"\",\"title\":\""+titles[(i/4)%4]+" "+(i+1)+"\",\"series\":[\"산책길\"],\"characters\":[\"하늘\"],"+
                  (i==0?"\"artist\":\"소라\",\"artists\":[\"소라\",\"Sky_Blue\"],\"group\":\"그림숲\",\"tags\":[\"forest\",\"sunset\",\"sky\",\"spring\"]}":"\"artist\":\"작가 "+i+"\",\"tags\":[\"forest\",\"summer\"]}");
                if(i==0)row=row.replace("\"pages\":3","\"pages\":23");
                if(compactStyle&&(i==8||i==12||i==20)){
                    row=row.replace("[\"forest\",\"summer\"]","[]");
                    if(i==8)row=row.replace("\"artist\":\"작가 8\"","\"artist\":\"unknown_artist\",\"group\":\"그림숲\"");
                    if(i==20)row=row.replace("\"artist\":\"작가 20\"","\"artist\":\"작가 20\",\"group\":\"그림숲\"");
                    if(i==12||i==20)row=row.replace("작가 "+i,"테스트 "+i);
                }
                if(path.equals("/mobile/detail/"+id))return sample(row);
                if(r.getUrl().getQueryParameters("lang").contains(langs[i%4])){
                    if(count++>0)s.append(',');
                    s.append(row);
                }
            }
            return sample(s.append(readerChanges?"],\"more\":true,\"query\":\"reader-test\",\"next\":2}":"],\"more\":false}").toString());
        }
        // Candidate lists, marks, and all writes run against the real, paired QA service.
        return home.response(r);
    }
    private static android.widget.NumberPicker findNumberPicker(android.view.View v){
        if(v instanceof android.widget.NumberPicker)return (android.widget.NumberPicker)v;
        if(v instanceof android.view.ViewGroup){
            android.view.ViewGroup g=(android.view.ViewGroup)v;
            for(int i=0;i<g.getChildCount();i++){
                android.widget.NumberPicker p=findNumberPicker(g.getChildAt(i));if(p!=null)return p;
            }
        }
        return null;
    }
    private void checkNewReader(Bundle out)throws Exception{
        until("displayTitles({title:'English [Decensored] ｜ 한글 | 한글'}).primary==='한글'&&displayTitles({title:'English [Decensored] ｜ 한글 | 한글'}).secondary==='(decensored) English'","bilingual");
        js("cardItems.get(grid.children[0]).title='The End of Summer and a Very Long Journey through the Mountains and Valleys (decensored) | 여름의 끝, 산과 계곡을 따라 아주 길게 이어지는 여행 이야기와 그 이후의 이야기'");
        pressFirstCard(780);
        until("document.querySelector('.sheetHead [data-ns=album][aria-pressed=false]')&&document.querySelector('.previewGrid')","header_bookmark");
        until("(()=>{const h=document.querySelector('.sheetHead .albumTitle');return h.children.length===2&&h.lastChild.textContent.startsWith('(decensored)')&&h.offsetHeight<100&&document.querySelector('.detailFacts strong').textContent.startsWith('#985000')&&document.querySelector('.previewBar strong').textContent==='미리보기'})()","clamped");
        captureCardScreen("Title");
        press("document.querySelector('.detailCover')",80);
        until("!reader.hidden&&$('page').naturalWidth>0","open");
        SystemClock.sleep(2150);
        until("reader.classList.contains('quiet')","quiet");
        press("$('canvas')",85);
        until("idx===0&&!reader.classList.contains('quiet')","center_shows");
        press("$('canvas')",85);
        until("idx===0&&reader.classList.contains('quiet')","center_hides");
        js("window.rightZone={getBoundingClientRect:()=>({left:innerWidth*.85,width:1,top:innerHeight*.55,height:1})}");
        press("window.rightZone",75);
        until("idx===1&&reader.classList.contains('quiet')&&$('readingProgress').firstElementChild.style.transform.includes('scaleX')","edge_preserves");
        js("window.beforeWidths=[];const t=$('readerTools');window.testResize=new ResizeObserver(entries=>{if(t.offsetWidth)window.beforeWidths.push(t.offsetWidth)});testResize.observe(t)");
        press("$('readerMenu')",90);
        until("!$('readerTools').hidden&&$('readerTools').querySelector('[data-ns=album][aria-pressed]')&&$('readerTools').querySelector('[data-ns=page] svg')","menu");
        SystemClock.sleep(500);
        out.putString("menu_widths",js("window.beforeWidths"));
        until("new Set(beforeWidths).size===1&&[...$('readerTools').querySelectorAll('button')].every(b=>b.offsetTop===$('readerTools').firstElementChild.offsetTop)","one_row");
        captureCardScreen("Reader");
        press("$('readerMenu')",90);
        until("$('readerTools').hidden","dismiss");
        press("$('count')",95);
        SystemClock.sleep(300);
        final boolean[] found={false};
        run.runOnMainSync(()->{
            if(home.pagePicker==null)return;
            android.widget.NumberPicker wheel=findNumberPicker(home.pagePicker.getWindow().getDecorView());
            if(wheel==null||wheel.getMaxValue()!=23||wheel.getValue()!=2)return;
            found[0]=true;wheel.setValue(16);
        });
        if(!found[0])throw new Exception("native_picker");
        SystemClock.sleep(350);captureCardScreen("Picker");
        run.runOnMainSync(()->home.pagePicker.getButton(-1).performClick());
        until("idx===15&&$('page').src.endsWith('/16')","jump");
        // Exercise the platform's own wheel increment and typed entry (not a JS jump).
        press("$('count')",85);
        SystemClock.sleep(350);
        run.runOnMainSync(()->{
            android.widget.NumberPicker wheel=findNumberPicker(home.pagePicker.getWindow().getDecorView());
            wheel.dispatchKeyEvent(new android.view.KeyEvent(0,android.view.KeyEvent.KEYCODE_DPAD_DOWN));
            wheel.dispatchKeyEvent(new android.view.KeyEvent(1,android.view.KeyEvent.KEYCODE_DPAD_DOWN));
        });
        SystemClock.sleep(650);
        final boolean[] increment={false},direct={false};
        run.runOnMainSync(()->{
            android.widget.NumberPicker wheel=findNumberPicker(home.pagePicker.getWindow().getDecorView());
            increment[0]=wheel.getValue()==17;
            for(int i=0;i<wheel.getChildCount();i++){
                if(!(wheel.getChildAt(i) instanceof android.widget.EditText))continue;
                android.widget.EditText field=(android.widget.EditText)wheel.getChildAt(i);
                wheel.performClick();
                direct[0]=field.requestFocus();
                field.selectAll();
                field.getText().replace(0,field.getText().length(),"12");
            }
        });
        if(!increment[0])throw new Exception("wheel_scroll");
        if(!direct[0])throw new Exception("direct_focus");
        SystemClock.sleep(500);
        run.runOnMainSync(()->home.pagePicker.getButton(-1).performClick());
        until("idx===11&&$('page').src.endsWith('/12')","direct_number_entry");
        out.putBoolean("wheel_and_typed_entry",true);
        js("goBack()");
        until("reader.hidden&&document.querySelector('.albumSheet[open]')","return_detail");
        js("goBack();scrollTo(0,document.body.scrollHeight)");
        until("busy&&!$('loadSpinner').hidden&&$('more').hidden","spinner");
        until("!busy&&grid.children.length===13&&!more&&$('more').hidden&&$('loadSpinner').hidden","appended");
        if(tailRequests!=1)throw new Exception("duplicate_tail");
        out.putBoolean("settings_and_titles",true);out.putBoolean("reader_jump_and_center",true);out.putBoolean("tail_once",true);
    }
    private void pressFirstCard(long ms)throws Exception{press("grid.firstElementChild",ms);}
    private void press(String node,long ms)throws Exception{
        String rect=node+".getBoundingClientRect()";
        float x=Float.parseFloat(js("("+rect+".left+"+rect+".width/2)*devicePixelRatio"));
        float y=Float.parseFloat(js("("+rect+".top+"+rect+".height/2)*devicePixelRatio"));
        long start=SystemClock.uptimeMillis();
        for(int action:new int[]{android.view.MotionEvent.ACTION_DOWN,android.view.MotionEvent.ACTION_UP}){
            run.runOnMainSync(()->{
                android.view.MotionEvent event=android.view.MotionEvent.obtain(start,SystemClock.uptimeMillis(),action,x,y,0);
                event.setSource(android.view.InputDevice.SOURCE_TOUCHSCREEN);
                home.web.dispatchTouchEvent(event);event.recycle();
            });
            if(action==android.view.MotionEvent.ACTION_DOWN)SystemClock.sleep(ms);
        }
        SystemClock.sleep(350);
    }
    private void swipePreviews(int direction)throws Exception{
        String rect="sel('.previewGrid').getBoundingClientRect()";
        float x=Float.parseFloat(js("("+rect+".left+"+rect+".width/2)*devicePixelRatio"));
        float y=Float.parseFloat(js("("+rect+".top+"+rect+".height/2)*devicePixelRatio"));
        float step=home.getResources().getDisplayMetrics().density*direction*13;
        long start=SystemClock.uptimeMillis();
        for(int i=0;i<=10;i++){
            final int action=i==0?0:i==10?1:2;
            final float at=x+(i-5)*step;
            run.runOnMainSync(()->{
                android.view.MotionEvent e=android.view.MotionEvent.obtain(start,SystemClock.uptimeMillis(),action,at,y,0);
                e.setSource(android.view.InputDevice.SOURCE_TOUCHSCREEN);
                home.web.dispatchTouchEvent(e);e.recycle();
            });
            SystemClock.sleep(20);
        }
    }
    private void captureCardScreen(String name)throws Exception{
        if(!compactStyle||!"10.0.2.2".equals(home.app.peer.address)||home.app.peer.port!=47688)throw new Exception("isolated_peer_required");
        SystemClock.sleep(420);
        if(!home.hasWindowFocus()&&!("Picker".equals(name)&&home.pagePicker!=null&&home.pagePicker.getWindow().getDecorView().hasWindowFocus()))throw new Exception("fixture_not_focused");
        Bitmap screen=run.getUiAutomation().takeScreenshot();
        if(screen==null)throw new Exception("no_screen");
        try(FileOutputStream file=new FileOutputStream(new File(home.getCacheDir(),name+".png"))){
            if(!screen.compress(Bitmap.CompressFormat.PNG,100,file))throw new Exception("no_png");
        }finally{screen.recycle();}
    }
    private void checkCompact()throws Exception{
        until("(()=>{let c=grid.firstElementChild,a=c.querySelector('.artist.favorite'),g=c.querySelector('.group.favorite'),n=c.querySelector('.tagMark');return a&&g&&n&&[a,g,n.firstElementChild].every(e=>getComputedStyle(e).color==='rgb(230, 170, 88)')&&a.querySelector('.creatorName').textContent==='Sky Blue'&&g.textContent.includes('그림숲')&&n.textContent==='★2'&&!c.querySelector('.artistMark,.groupMark,.albumMark')})()","orange_byline_and_count");
        until("[...grid.firstElementChild.querySelectorAll('.creatorName')].every(n=>n.scrollWidth<=n.clientWidth+1)","short_names_clipped");
        until("[...grid.querySelectorAll('.artist+.group')].every(g=>{const a=g.previousElementSibling.getBoundingClientRect(),b=g.getBoundingClientRect();return b.top>=a.bottom-1||b.left>=a.right+6})","creator_spacing");
    }
    private void favoriteCheck(Bundle out,String mode)throws Exception{
        if("favoritesLivePC".equals(mode)){
            if(!"10.0.2.2".equals(home.app.peer.address)||home.app.peer.port!=47688)throw new Exception("isolated_peer_required");
            js("localStorage.removeItem('site.pixiv');switchTo('pixiv')");
            until("browsingPC()&&platform==='pixiv'&&view==='web'","pc_mode");
            long deadline=SystemClock.elapsedRealtime()+40000;
            while(SystemClock.elapsedRealtime()<deadline&&!"true".equals(js("!busy")))SystemClock.sleep(250);
            until("!busy&&grid.children.length>0&&$('activity').textContent.includes('PC 로그아웃 상태')","anonymous_home");
            out.putString("home_count",js("grid.children.length"));
            until("grid.querySelector('.art')?.naturalWidth>0","home_thumb");
            js("window.initialCount=grid.children.length;$('more').click()");
            until("!busy&&grid.children.length>window.initialCount","next_page");
            out.putString("home_page2_count",js("grid.children.length"));
            js("$('searchToggle').click();$('query').value='landscape';$('searchbox').requestSubmit()");
            until("!busy&&q==='landscape'&&grid.querySelector('.art')?.naturalWidth>0","search");
            out.putString("search_count",js("grid.children.length"));
            js("grid.firstElementChild.click()");
            until("!reader.hidden&&$('page').naturalWidth>0","pc_live_image");
            js("$('readerMenu').click()");
            until("$('readerTools').querySelector('.register[aria-pressed=false]')","pc_favorite_state");
            out.putBoolean("live_image",true);
            js("goBack();goBack();switchTo('hitomi')");
            return;
        }
        until("typeof selectedLanguages!=='undefined'","missing_languages");
        js("selectedLanguages.clear();selectedLanguages.add('korean');reset()");
        until("grid.children.length===12&&grid.children[0].dataset.marks==='2/1/true/false'","search_marks");
        until("matches({group:'QA_Group'},keyIndex([{namespace:'group',value:'QA Group'}]),false).group","group_alias");
        out.putString("card_size",js("[grid.children[0].offsetWidth,grid.children[0].offsetHeight]"));
        until("grid.children[0].offsetHeight===grid.children[1].offsetHeight&&!grid.children[0].textContent.includes('forest')","size_and_count");
        if("favoritesUpgrade".equals(mode)){
            if(!"10.0.2.2".equals(home.app.peer.address)||home.app.peer.port!=47688)throw new Exception("isolated_peer_required");
            javax.net.ssl.HttpsURLConnection pc=home.app.peer.connect("/app-update","GET",null);
            try{
                out.putInt("update_http",pc.getResponseCode());
                org.json.JSONObject info=new org.json.JSONObject(Peer.readText(pc.getInputStream(),8192)).getJSONObject("update");
                out.putLong("offer_code",new AppUpdate.Offer(home.app.peer,info).number);
            }finally{pc.disconnect();}
            press("$('settings')",90);
            out.putString("update_state",js("[previousLink,newerVersion,$('appUpdate')?.textContent]"));
            until("$('appUpdate').textContent.includes('0.4.6')","promote_version");
            captureCardScreen("Update");
            press("$('appUpdate')",90);
            Bundle ready=new Bundle();ready.putString("upgrade","prompt");run.sendStatus(2,ready);
            SystemClock.sleep(240000);
            return;
        }
        if(readerChanges){
            checkNewReader(out);return;
        }
        if("favoritesDetail".equals(mode)){
            pressFirstCard(780);
            until("document.querySelector('.detailCover .detailFlag')?.naturalWidth>0&&document.querySelectorAll('.previewPage').length===9&&document.querySelectorAll('.relatedCard').length===3","detail_open");
            js("window.sel=s=>document.querySelector('.albumSheet[open] '+s);window.scrollToPart=s=>sel(s).scrollIntoView({block:'center'})");
            until("sel('.detailFacts').getBoundingClientRect().left>sel('.detailCover').getBoundingClientRect().right&&sel('.detailTags').closest('.detailFacts')&&sel('.detailCover .detailFlag').alt==='한국어'&&sel('.detailCover .detailFlag').src.endsWith('/kr.png')&&sel('.detailFavorites [aria-pressed=true]')","layout");
            until("sel('.previewPage').textContent==='2'&&sel('.previewPage:last-child').textContent==='10'&&sel('.previewBar button').disabled","first_set");
            until("['.detailCover','.previewPage','.relatedCover'].every(s=>{const b=sel(s).getBoundingClientRect(),i=sel(s+' img').getBoundingClientRect();return b.height>b.width&&Math.abs(b.top-i.top)<1&&Math.abs(b.height-i.height)<1})","image_geometry");
            captureCardScreen("Detail");
            press("sel('.detailCover')",82);
            until("!reader.hidden&&idx===0&&$('page').naturalWidth>0","cover_open");
            js("goBack()");
            until("sel('.previewBar')&&reader.hidden","return_cover");
            js("scrollToPart('.previewBar')");
            SystemClock.sleep(300);
            press("sel('.previewBar button:last-child')",87);
            until("sel('.previewPage').textContent==='11'&&sel('.previewPage:last-child').textContent==='19'","next_set");
            js("scrollToPart('.previewGrid')");
            until("[...document.querySelectorAll('.previewPage img')].every(i=>i.naturalWidth>0)","nine_loaded");
            captureCardScreen("Pages");
            press("sel('.previewPage:nth-child(5)')",90);
            until("!reader.hidden&&idx===14&&$('page').naturalWidth>0&&$('page').src.endsWith('/985000/15')","source_15");
            js("goBack()");
            until("reader.hidden&&sel('.previewPage').textContent==='11'&&sel('.albumDetail').scrollTop>0","return_set");
            js("sel('.previewBar button:last-child').click()");
            until("sel('.previewPage').textContent==='20'&&sel('.previewPage:last-child').textContent==='23'&&sel('.previewBar button:last-child').disabled","last_set");
            js("sel('.previewBar button').click()");
            until("sel('.previewPage').textContent==='11'","previous_set");
            js("scrollToPart('.previewGrid')");
            swipePreviews(1);
            until("reader.hidden&&sel('.previewPage').textContent==='2'","swipe_previous");
            swipePreviews(-1);
            until("reader.hidden&&sel('.previewPage').textContent==='11'","swipe_next");
            out.putBoolean("swipe_both",true);
            js("scrollToPart('.detailRelated')");
            until("[...document.querySelectorAll('.relatedCard .detailFlag')].every(i=>i.naturalWidth>0)&&sel('.relatedCard .relatedTags .favorite')&&sel('.relatedState').textContent.includes('다운로드 완료')","related_metadata");
            captureCardScreen("Related");
            js("window.savedDetailTop=sel('.albumDetail').scrollTop;sel('.relatedCard .detailArrow').click()");
            until("sel('.detailCover .detailFlag').alt==='일본어'&&!sel('.previewGrid')&&sel('.sheetHead .detailArrow')","nested_one_page");
            js("goBack()");
            SystemClock.sleep(500);
            out.putString("restore_position",js("[window.savedDetailTop,sel('.albumDetail')?.scrollTop,sel('.albumDetail')?.scrollHeight,sel('.albumDetail')?.clientHeight]"));
            until("sel('.detailCover .detailFlag').alt==='한국어'&&Math.abs(sel('.albumDetail').scrollTop-window.savedDetailTop)<3","restore_scroll");
            js("sel('.relatedRead').click()");
            until("!reader.hidden&&opened.galleryId===985004","related_read");
            js("goBack()");
            until("reader.hidden&&sel('.relatedRead')","related_return");
            js("goBack();showSettings()");
            out.putString("settings_rect",js("['left','top','width','height'].map(k=>document.querySelector('.settingsSheet[open]').getBoundingClientRect()[k])"));
            until("document.querySelector('.settingsSheet').getBoundingClientRect().height<=275&&document.querySelector('.settingsSheet').getBoundingClientRect().width<innerWidth*.8&&$('manage-favorites').getBoundingClientRect().right<$('completeRefresh').getBoundingClientRect().left","compact_settings");
            captureCardScreen("Settings");
            js("goBack();openCardActions(grid.children[2])");
            until("sel('.previewPage:last-child').textContent==='3'&&sel('.previewBar button:last-child').disabled&&sel('.detailRelated p').textContent.includes('없습니다')","short_and_empty");
            js("goBack();showAlbumDetails(albumDetail({kind:'album',galleryId:985000,id:'entry-test',title:'소장 앨범'},grid.children[0]))");
            until("sel('.previewPage').textContent==='4'&&sel('.detailCover .detailFlag').alt==='영어'&&sel('.detailFacts strong').textContent.includes('2/4쪽')&&sel('.detailRelated .loadRelated')","owned_gaps");
            until("(()=>{const i=sel('.detailCover.downloaded img');if(!i)return false;const s=getComputedStyle(i);return s.filter.includes('saturate')&&s.filter.includes('brightness')&&Number(s.opacity)<1&&Number(s.opacity)>0})()","download_effect");
            out.putBoolean("download_effect",true);
            js("sel('.moreTags').click()");
            run.runOnMainSync(()->{
                android.view.ViewGroup.LayoutParams lp=home.web.getLayoutParams();
                lp.width=Math.round(320*home.getResources().getDisplayMetrics().density);
                home.web.setLayoutParams(lp);
            });
            until("innerWidth<=321&&sel('.moreTags').getAttribute('aria-expanded')==='true'&&sel('.albumDetail').scrollWidth<=sel('.albumDetail').clientWidth+1&&sel('.albumActions').getBoundingClientRect().bottom<=innerHeight","narrow_and_tags");
            js("sel('.detailRelated .loadRelated').click()");
            until("sel('.relatedCard')&&sel('.albumDetail').scrollWidth<=sel('.albumDetail').clientWidth+1","owned_related");
            js("sel('.previewPage').click()");
            until("!reader.hidden&&idx===1&&$('page').src.endsWith('/entry-test/4')&&$('page').naturalWidth>0","open_preserved_source");
            out.putBoolean("local_gaps_narrow",true);
            out.putBoolean("direct_page_15",true);out.putBoolean("groups_and_return",true);out.putBoolean("related_details",true);
            return;
        }
        if("favoritesSettings".equals(mode)){
            until("$('tabs').children.length===3&&!$('tabs').textContent.includes('즐겨찾기')&&!document.querySelector('#receipts,#connect')&&!!$('settings')","compact_tabs");
            captureCardScreen("Online-cards");
            press("$('settings')",95);
            until("document.querySelector('.settingsSheet[open]')&&$('manage-favorites')&&$('receipts')&&$('connect')&&$('completeRefresh')&&!$('tools').textContent.includes('전수 갱신')","settings_menu");
            captureCardScreen("Settings");
            press("$('manage-favorites')",95);
            until("view==='favorites'&&!busy&&grid.children.length>0&&!$('parent').hidden","private_list");
            press("$('parent')",90);
            until("view==='search'&&!returnView&&grid.children.length===12&&$('parent').hidden","return_after_private");
            press("$('tabs').children[1]",90);
            until("view==='candidates'&&grid.children.length===9&&candidateRevision&&!busy","rule_start");
            captureCardScreen("Auto-find");
            out.putBoolean("settings_and_back",true);
            if("true".equals(js("sitePlatforms.every(p=>!menus[p].some(m=>['likes','xmarks','stars'].includes(m[0])))")))out.putBoolean("private_menus_hidden",true);
            return;
        }
        if("favoritesSites".equals(mode)){
            if(!"10.0.2.2".equals(home.app.peer.address)||home.app.peer.port!=47688)throw new Exception("isolated_peer_required");
            for(String name:new String[]{"pixiv","pinterest","x"}){
                js("localStorage.removeItem('site."+name+"');switchTo('"+name+"')");
                until("platform==='"+name+"'&&view==='web'&&browsingPC()&&!busy&&grid.children.length===1&&$('activity').textContent.includes('PC 로그인 사용 중')","pc_"+name);
                until("grid.querySelector('.art')?.naturalWidth>0","thumb_"+name);
                pressFirstCard(90);
                until("!reader.hidden&&$('page').naturalWidth>0&&items.length===2","reader_"+name);
                js("step(1);$('readerMenu').click()");
                until("idx===1&&$('page').naturalWidth>0&&!$('readerTools').hidden&&$('readerTools').textContent.includes('휴대폰 웹')","next_"+name);
                if(!"x".equals(name))until("$('readerTools').querySelector('[aria-pressed=true]')&&$('readerTools').textContent.includes('PC 다운로드')","star_"+name);
                js("goBack();goBack();showSettings()");
                until("$('siteMode').getAttribute('aria-checked')==='true'&&$('openPhone')","mode_"+name);
                String menu="x".equals(name)?"xmarks":"stars";
                press("$('manage-"+menu+"')",90);
                until("view==='"+menu+"'&&!busy&&grid.children.length===1&&!$('parent').hidden","menu_"+name);
                if(!"x".equals(name)){
                    pressFirstCard(90);
                    until("!reader.hidden&&idx===1&&$('page').naturalWidth>0","saved_page_"+name);
                    js("goBack()");
                }
                js("goBack()");
                until("view==='web'&&!returnView&&!busy&&grid.children.length===1","dismiss_"+name);
                if("x".equals(name)){
                    js("showSettings();$('manage-likes').click()");
                    until("view==='likes'&&!busy&&grid.children.length===1","likes");
                    js("switchTo('hitomi');switchTo('x')");
                    until("view==='web'&&!returnView&&!busy","reset_private");
                }
                out.putBoolean("paired_"+name,true);
            }
            return;
        }
        if("favoritesUpdate".equals(mode)){
            js("$('tabs').children[1].click()");
            until("grid.children.length===9&&candidateRevision&&!busy","initial_projection");
            Bundle ready=new Bundle(); ready.putString("verify","initial");run.sendStatus(2,ready);
            for(int phase=0;phase<2;phase++){
                String check=phase==0?"!busy&&grid.children.length===0&&!!candidateRevision":"!busy&&grid.children.length===9";
                long stop=SystemClock.elapsedRealtime()+27000;
                while(SystemClock.elapsedRealtime()<stop&&!"true".equals(js(check)))SystemClock.sleep(250);
                until(check,"candidate_sync_"+phase);
                if(phase==0){ready.putString("verify","excluded");run.sendStatus(2,ready);}
            }
            out.putBoolean("open_tab_sync",true);return;
        }
        if(compactStyle){
            checkCompact();
            until("grid.children[1].querySelector('.albumMark+.tagMark')&&grid.children[2].querySelector('.group.favorite')&&!grid.children[2].querySelector('.artist,.marks')&&!grid.children[3].querySelector('.marks,.favorite')","mixed_marks");
            until("grid.children[5].querySelector('.group.favorite')&&grid.children[5].querySelector('.artist:not(.favorite)')","separate_group");
            captureCardScreen("Online-cards");
            // Changing one favorite to another preserves counts but must replace the highlighted author.
            until("(()=>{const c=grid.firstElementChild.cloneNode(true),it=cardItems.get(grid.firstElementChild);for(const name of ['Sky Blue','소라']){paintBadge(c,it,keyIndex([{namespace:'artist',value:name}]),false);if(c.querySelector('.artist.favorite .creatorName').textContent!==name||c.querySelector('.marks,.group.favorite'))return false;}return true})()","same_count_different_artist");
        }
        js("$('tune').click();$('tools').querySelectorAll('.options button')[1].click()");
        until("!$('tools').hidden&&!busy&&grid.children.length===24&&selectedLanguages.size===2","language_add");
        js("$('tools').querySelectorAll('.options button')[0].click()");
        until("!busy&&grid.children.length===12&&selectedLanguages.has('japanese')&&!selectedLanguages.has('korean')","language_remove");
        js("$('tools').querySelectorAll('.options button')[1].click()");
        until("grid.children.length===0&&$('more').hidden&&!selectedLanguages.size","all_off");
        js("$('tools').querySelectorAll('.options button')[0].click();tools(false);$('tabs').children[1].click()");
        until("view==='candidates'&&grid.children.length===9&&grid.children[0].dataset.marks==='2/1/true/false'","pc_candidates");
        if(compactStyle){
            checkCompact();
            captureCardScreen("Auto-find");
        }
        js("$('tune').click();$('tools').querySelectorAll('.options button')[2].click()");
        until("grid.children.length===18&&[...cardItems.values()].every(it=>['korean','english'].includes(it.language))","pc_mixed");
        js("$('tools').querySelectorAll('.options button')[2].click();tools(false)");
        until("!busy&&grid.children.length===9&&$('more').hidden","korean_only");
        out.putBoolean("multi_languages",true);
        if(compactStyle){
            js("$('tabs').children[0].click()");
            until("view==='search'&&grid.children.length===12&&grid.children[1].querySelector('.albumMark+.tagMark')","cards_return");
            js("$('choose').click();grid.children[1].click()");
            run.runOnMainSync(()->{
                android.view.ViewGroup.LayoutParams lp=home.web.getLayoutParams();
                lp.width=Math.round(320*home.getResources().getDisplayMetrics().density);
                home.web.setLayoutParams(lp);
            });
            until("innerWidth<=321&&document.body.scrollWidth<=innerWidth&&selectedCards.size===1","compact_narrow");
            until("[...grid.querySelectorAll('.marks')].every(m=>{const c=m.parentNode.getBoundingClientRect(),r=m.getBoundingClientRect();return r.top>=c.top&&r.right<=c.right-34&&r.left>=c.left&&r.bottom<c.bottom-45})","compact_selection_overlap");
            checkCompact();
            captureCardScreen("Narrow-selection");
            out.putBoolean("pc_compact_style",true);
            return;
        }
        if("favoritesTouch".equals(mode)){
            pressFirstCard(90);
            until("!reader.hidden&&$('page').naturalWidth>0","tap");
            js("goBack()");
            until("reader.hidden&&grid.firstElementChild.offsetHeight>0","back");
            pressFirstCard(775);
            until("document.querySelector('.albumSheet[open]')&&reader.hidden&&document.querySelectorAll('.detailTags [aria-pressed=true]').length===2","real_hold");
            until("document.body.scrollWidth<=innerWidth&&document.querySelector('.albumSheet').scrollWidth<=document.querySelector('.albumSheet').clientWidth+1","overflow");
            until("document.querySelectorAll('.albumActions>button').length===4&&document.querySelector('.albumActions').getBoundingClientRect().bottom<innerHeight","actions_visible");
            out.putString("action_row_bottom_vs_height",js("[document.querySelector('.albumActions').getBoundingClientRect().bottom,innerHeight]"));
            out.putBoolean("touch_and_hold",true);
            // Related albums are a test search response. No third-party request is made.
            js("document.querySelector('.detailOther .loadRelated').click()");
            until("document.querySelectorAll('.detailOther .relatedRead').length>0","more_albums");
            js("document.querySelector('.detailOther .relatedRead').click()");
            until("!reader.hidden&&opened.galleryId!==985000","other_album_open");
            out.putBoolean("read_other_album",true);return;
        }
        if("favoritesPreview".equals(mode)){
            js("$('tabs').children[0].click()");SystemClock.sleep(125000);return;
        }
        if("favoritesWatch".equals(mode)){
            Bundle ready=new Bundle();ready.putString("watch","ready");run.sendStatus(2,ready);
            long end=SystemClock.elapsedRealtime()+60000;
            while(SystemClock.elapsedRealtime()<end&&!"true".equals(js("grid.children[0].dataset.marks==='1/0/false/true'")))SystemClock.sleep(250);
            until("grid.children[0].dataset.marks==='1/0/false/true'","pc_external_change");
            out.putBoolean("pc_to_android_while_open",true);return;
        }
        js("openCardActions(grid.children[0])");
        until("document.querySelector('.albumSheet[open]')&&reader.hidden&&document.querySelectorAll('.detailTags button').length===8&&document.querySelectorAll('.register[data-ns=artist]').length===2","details");
        until("document.querySelectorAll('.detailTags [aria-pressed=true]').length===2","detail_tag_count");
        js("goBack();$('choose').click();grid.children[0].click();openCardActions(grid.children[3])");
        until("selectedCards.size===4&&!document.querySelector('dialog[open]')","range_selection");
        js("goBack();grid.children[0].click()");
        until("!reader.hidden&&$('page').naturalWidth>0","direct_read");
        js("toggleReaderTools()");
        until("document.querySelector('#readerTools [data-ns=page]').dataset.saved==='1'&&document.querySelector('#readerTools [data-ns=album]').dataset.saved==='0'","separate_marks");
        js("step(1)");
        until("document.querySelector('#readerTools [data-ns=page]').dataset.saved==='0'","separate_page");
        // Never mutate without checking both the isolated endpoint and its synthetic run.
        js("api('/mobile/run').then(r=>window.syntheticRun=r.run?.id)");
        until("window.syntheticRun==='mobile-qa-dec21'","wrong_profile");
        if(!"10.0.2.2".equals(home.app.peer.address)||home.app.peer.port!=47688)throw new Exception("isolated_peer_required");
        js("window.confirm=()=>true;document.querySelector('#readerTools [data-ns=album]').click()");
        until("!writingMark&&document.querySelector('#readerTools [data-ns=album]').dataset.saved==='1'","set_album");
        js("document.querySelectorAll('#readerTools [data-ns=artist]')[1].click()");
        until("!writingMark&&document.querySelectorAll('#readerTools [data-ns=artist]')[1].dataset.saved==='0'","clear_alias_artist");
        js("document.querySelector('#readerTools [data-ns=group]').click()");
        until("!writingMark&&document.querySelector('#readerTools [data-ns=group]').dataset.saved==='0'","clear_group");
        js("goBack();goBack()");
        until("grid.children[0].dataset.marks==='2/0/false/true'","return_card");
        js("openCardActions(grid.children[0])");
        until("document.querySelectorAll('.detailTags button')[1].dataset.saved==='1'","open_tag");
        js("document.querySelectorAll('.detailTags button')[1].click()");
        until("!writingMark&&document.querySelectorAll('.detailTags button')[1].dataset.saved==='0'","clear_tag");
        js("goBack();$('tabs').children[0].click()");
        until("grid.children[0].dataset.marks==='1/0/false/true'","back_to_search");
        out.putBoolean("details_reader_favorites",true);
    }
    private WebResourceResponse mock(WebResourceRequest r){
        String path=r.getUrl().getPath();
        if(path==null)return null;
        if(favorites)return galleries(r,path);
        if(path.startsWith("/page/sample")){
            int n=path.charAt(path.length()-1)-'0';
            return new WebResourceResponse("image/png",null,new ByteArrayInputStream(art[n%4]));
        }
        if(path.equals("/mobile/search")||path.equals("/list")||path.startsWith("/mobile/")){
            StringBuilder s=new StringBuilder("{\"items\":[");
            String[] names={"여름의 끝","해 질 무렵","오후의 산책","달빛 아래"};
            for(int i=0;i<12;i++){
                if(i!=0)s.append(',');
                s.append("{\"kind\":\"image\",\"url\":\"/page/sample").append(i%4)
                    .append("\",\"title\":\"").append(names[i%4]).append("\",\"info\":\"풍경 ").append(i+1).append("\"}");
            }
            s.append("],\"more\":false,\"receivers\":[],\"channels\":[]}");
            return new WebResourceResponse("application/json","utf-8",new ByteArrayInputStream(s.toString().getBytes(StandardCharsets.UTF_8)));
        }
        return home.response(r);
    }
    private String js(String code)throws Exception{
        CountDownLatch latch=new CountDownLatch(1);String[] value=new String[1];
        run.runOnMainSync(()->home.web.evaluateJavascript(code,v->{value[0]=v;latch.countDown();}));
        if(!latch.await(5,TimeUnit.SECONDS))throw new Exception("web_timeout");
        return value[0];
    }
    private void until(String code,String error)throws Exception{
        long end=SystemClock.elapsedRealtime()+6000;
        do{if("true".equals(js("!!("+code+")")))return;SystemClock.sleep(120);}while(SystemClock.elapsedRealtime()<end);
        if(error.startsWith("photo_overlay_")){
            captureCardScreen("RecordFailure");
            throw new Exception(error+" "+js("JSON.stringify(['.shotCard','.shotCard img','.shotCard .filmFacts'].map(q=>{const r=document.querySelector(q).getBoundingClientRect();return [r.x,r.y,r.width,r.height]}).concat(innerWidth,document.body.scrollWidth))"));
        }
        if(error.startsWith("receiver_label_")) {
            captureCardScreen("RecordFailure");
            throw new Exception(error+" "+js("JSON.stringify([view,grid.children.length,grid.querySelectorAll('.liveStar').length,grid.querySelectorAll('.liveStar[aria-pressed=true]').length,grid.querySelectorAll('.episodeAction').length,grid.querySelector('.isRecording strong')?.textContent==='고다요',grid.textContent.includes('이번 방송 건너뜀'),grid.querySelectorAll('.recordIcon:not(.liveStar)[aria-pressed=true]').length,grid.textContent.includes('54cf'),typeof recordingRow])"));
        }
        throw new Exception(error);
    }
    private int photoCount() throws Exception {
        try(android.database.Cursor c=home.getContentResolver().query(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            new String[]{"_id"},"relative_path=? AND is_pending=0 AND _size>0",new String[]{"Pictures/Atsumi/"},null)){
            if(c==null)throw new Exception("photo_query");
            return c.getCount();
        }
    }
    private void waitForPhotos(int total,String platform)throws Exception{
        for(int i=0;i<80;i++){
            if(photoCount()==total)return;
            SystemClock.sleep(200);
        }
        throw new Exception("device_export_"+platform);
    }
    private void verifyVideoLibrary(Bundle out, boolean inspect)throws Exception{
        if(home.app.peer==null||!"10.0.2.2".equals(home.app.peer.address)||home.app.peer.port!=47688)throw new Exception("isolated_peer_required");
        compactStyle=true;
        run.runOnMainSync(()->{
            home.web.setWebViewClient(new WebViewClient(){
                @Override public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest r){
                    String route=r.getUrl().getPath();
                    if("/mobile/search".equals(route))return sample("{\"items\":[],\"more\":false}");
                    if("/mobile/portrait".equals(route))return sample("{}");
                    if("/mobile/recordings".equals(route)){
                        String key="54cf8e05daaaa9577ad0f211d495dc95";
                        String fail="chzzk".equals(r.getUrl().getQueryParameter("platform"))?"retry":"failed";
                        return sample("{\"channels\":[{\"channelId\":\""+key+"\",\"channelName\":\"고다요\",\"favorite\":true,\"enabled\":true,\"status\":\"recording\"},{\"channelName\":\"여름\",\"channelId\":\"other\",\"enabled\":true,\"status\":\""+fail+"\"},{\"channelName\":\"저장한 방송\",\"channelId\":\"stopped\",\"enabled\":true,\"status\":\"skipped\"}],\"receivers\":[{\"channel\":\""+key+"\",\"title\":\""+key+"\",\"job\":\"test\",\"state\":\"recording\"}]}");
                    }
                    return home.response(r);
                }
            });
            home.web.reload();
        });
        SystemClock.sleep(900);
        for(String p:new String[]{"youtube","soop","chzzk"}){
            js("switchTo('"+p+"')");
            until("grid.children.length===3&&grid.querySelector('.isRecording strong')?.textContent==='고다요'&&grid.textContent.includes(platform==='chzzk'?'연결 재시도 대기':'확인 필요')&&grid.querySelectorAll('.recordAvatar').length===3&&grid.querySelectorAll('.recordIcon:not(.liveStar)[aria-pressed=true]').length===3&&grid.querySelectorAll('.liveStar').length===3&&grid.querySelectorAll('.liveStar[aria-pressed=true]').length===1&&!!grid.querySelector('[aria-label$=재개]')&&!grid.querySelector('[data-start]')&&grid.textContent.includes('이번 방송 건너뜀')&&!grid.textContent.includes('54cf')","receiver_label_"+p);
            if("chzzk".equals(p))captureCardScreen("Recording");
            press("$('tabs').children[1]",80);
            until("view==='video'&&!busy&&grid.querySelectorAll('.filmCard').length===3","list_"+p);
            until("grid.querySelectorAll('.filmFrame img').length===3&&[...grid.querySelectorAll('.filmFrame img')].every(n=>n.naturalWidth>0)","frames_"+p);
            until("grid.firstChild.textContent.includes('2026-12-20 21:13')&&grid.firstChild.textContent.includes('KB')&&grid.querySelector('.runtime').textContent==='00:03'&&document.body.scrollWidth<=innerWidth","media_facts_"+p);
            until("(()=>{const b=grid.firstChild,r=s=>b.querySelector(s).getBoundingClientRect(),a=r('.filmFacts span'),z=r('.filmFacts span+span');return r('.filmText').left-r('.filmFrame').right>=8&&(z.top>=a.bottom-1||z.left-a.right>=7)})()","label_spacing_"+p);
            if("chzzk".equals(p))captureCardScreen("Films");
            press("$('tabs').children[2]",80);
            until("view==='shots'&&!busy&&grid.querySelectorAll('.shotCard').length===3&&grid.querySelector('.shotCard img')?.naturalWidth>0","images_"+p);
            until("grid.firstChild.textContent.includes('2026-12-20 21:13:40')&&!grid.textContent.includes('.png')&&!grid.textContent.includes('11111111')","shot_metadata_"+p);
            until("(()=>{const tile=grid.querySelector('.shotCard'),pic=tile.querySelector('img').getBoundingClientRect(),text=tile.querySelector('.filmFacts').getBoundingClientRect();return pic.width>Math.min(270,innerWidth*.75)&&text.top>pic.top&&text.bottom<=pic.bottom&&text.right<=pic.right+1&&document.body.scrollWidth<=innerWidth})()","photo_overlay_"+p);
            if("chzzk".equals(p))captureCardScreen("Shots");
            press("grid.children[0]",85);
            until("!reader.hidden&&$('page').naturalWidth===640&&$('albumName').textContent.includes('21:13:40')","open_photo_"+p);
            until("!$('saveShot').hidden","photo_button_"+p);
            int before=photoCount();
            press("$('saveShot')",80);
            waitForPhotos(before+1,p);
            js("goBack()");
            press("grid.querySelector('.shotMore')",75);
            until("document.querySelector('dialog[open]')?.textContent.includes('PC 원본 삭제')","single_delete_"+p);
            js("goBack()");
            press("$('choose')",75);
            press("grid.querySelectorAll('.shotCard')[0]",80);
            press("grid.querySelectorAll('.shotCard')[1]",80);
            until("selectedCards.size===2","multi_"+p);
            press("$('selectionActions')",70);
            until("document.querySelector('dialog[open]')?.textContent.includes('휴대폰에 다운로드')&&document.querySelector('dialog[open]')?.textContent.includes('PC 원본 삭제')","multi_actions_"+p);
            press("document.querySelector('dialog[open]>button')",75);
            waitForPhotos(before+3,p);
            js("clearSelection()");
            for(int i=1;i<=2;i++){
                press("$('shotSort').children["+i+"]",75);
                until("!busy&&!!grid.querySelector('.shotFolder')&&$('choose').hidden","folders_"+p);
                press("grid.querySelector('.shotFolder')",75);
                until("!busy&&!!grid.querySelector('.shotCard')&&stack.length===1","folder_open_"+p);
                js("goBack()");
                until("!busy&&!!grid.querySelector('.shotFolder')&&!stack.length","folder_back_"+p);
            }
            press("$('shotSort').children[0]",80);
            until("!busy&&grid.querySelectorAll('.shotCard').length===3","latest_"+p);
            out.putBoolean("download_multi_group_"+p,true);
            out.putBoolean("catalog_"+p,true);
        }
        if(inspect){
            press("$('tabs').children[1]",80);
            SystemClock.sleep(130000);
        }else{
            run.runOnMainSync(()->{
                android.view.ViewGroup.LayoutParams lp=home.web.getLayoutParams();
                lp.width=Math.round(320*home.getResources().getDisplayMetrics().density);
                home.web.setLayoutParams(lp);
            });
            until("innerWidth<=321&&document.body.scrollWidth<=innerWidth&&[...document.querySelectorAll('.filmFacts')].every(f=>f.scrollWidth<=f.clientWidth+1)","small_photos");
            press("$('tabs').children[1]",80);
            until("view==='video'&&!busy&&grid.querySelectorAll('.filmCard').length===3&&document.body.scrollWidth<=innerWidth&&[...document.querySelectorAll('.filmFacts')].every(f=>f.scrollWidth<=f.clientWidth+1)","small_films");
            out.putBoolean("small_320",true);
        }
    }
    void verify(Bundle out,String mode)throws Exception{
        favorites=mode.startsWith("favorites");
        readerChanges="favoritesReader".equals(mode);
        compactStyle=readerChanges||"favoritesUpgrade".equals(mode)||"favoritesDetail".equals(mode)||"favoritesStyle".equals(mode)||"favoritesSettings".equals(mode);
        for(int n=0;n<4;n++)art[n]=cover(n);
        Intent intent=new Intent(run.getTargetContext(),LibraryActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        home=(LibraryActivity)run.startActivitySync(intent);
        if(mode.startsWith("videoLibrary")){
            verifyVideoLibrary(out,"videoLibraryInspect".equals(mode));return;
        }
        run.runOnMainSync(()->{
            home.web.setWebViewClient(new WebViewClient(){
                public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest req){return mock(req);}
            });
            home.web.reload();
        });
        SystemClock.sleep(900);
        if(favorites){favoriteCheck(out,mode);return;}
        until("document.querySelectorAll('.card').length===12","no_sample");
        out.putString("first_card_css_px",js("Math.round(document.querySelector('.card').getBoundingClientRect().top)"));
        out.putString("size",js("[innerWidth,innerHeight,document.body.scrollWidth]"));
        if("baseline".equals(mode))return;
        if("preview".equals(mode)){SystemClock.sleep(95000);return;}
        until("$('searchbox').hidden&&$('tools').hidden&&!$('choose').hidden","collapsed");
        js("$('searchToggle').click(); $('query').value='여름'; $('searchbox').requestSubmit()");
        until("q==='여름'&&grid.children.length===12","search");
        js("$('endSearch').click();$('tune').click()");
        until("!q&&!$('tools').hidden&&!$('searchbox').offsetHeight","filters");
        js("goBack()");
        until("!busy&&!$('choose').hidden&&grid.children.length===12","results_after_clear");
        js("$('choose').click();grid.children[0].click();selectCard(grid.children[3],true)");
        until("selectedCards.size===4&&!$('selection').hidden","range");
        js("goBack();grid.children[0].click()");
        until("!reader.hidden&&$('page').naturalWidth>0","reader");
        SystemClock.sleep(2500);
        until("reader.classList.contains('quiet')&&$('canvas').clientHeight===innerHeight","immersive");
        js("step(1)");
        until("idx===1&&reader.classList.contains('quiet')","turn_preserves_quiet");
        js("goBack();$('banner').click()");
        until("!$('switcher').hidden&&reader.hidden","switch");
        js("goBack();$('tabs').children[2].click()");
        until("view==='owned'&&grid.children.length===12&&$('tune').hidden","owned");
        until("document.body.scrollWidth<=innerWidth","overflow");
        // Exercise real WebView CSS at narrow width and across an Activity rotation.
        run.runOnMainSync(()->{
            android.view.ViewGroup.LayoutParams lp=home.web.getLayoutParams();
            lp.width=Math.round(320*home.getResources().getDisplayMetrics().density);
            home.web.setLayoutParams(lp);
        });
        until("innerWidth<=321&&document.body.scrollWidth<=innerWidth","narrow");
        js("$('tabs').children[0].click()");
        until("!$('choose').hidden&&$('banner').getBoundingClientRect().right<=document.querySelector('.headerActions').getBoundingClientRect().left","narrow_toolbar");
        out.putString("narrow_width",js("innerWidth"));
        run.runOnMainSync(()->{
            android.view.ViewGroup.LayoutParams lp=home.web.getLayoutParams();
            lp.width=android.view.ViewGroup.LayoutParams.MATCH_PARENT;
            home.web.setLayoutParams(lp);
        });
        js("$('choose').click();grid.children[1].click();");
        run.runOnMainSync(()->home.setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE));
        until("innerWidth>innerHeight&&selectedCards.size===1","landscape_preserves_selection");
        SystemClock.sleep(800);
        out.putString("landscape_size",js("[innerWidth,innerHeight,document.body.scrollWidth]"));
        out.putString("landscape_card_css_px",js("Math.round(document.querySelector('.card').getBoundingClientRect().top)"));
        until("document.body.scrollWidth<=innerWidth&&document.querySelector('.card').getBoundingClientRect().top<65","landscape_toolbar");
        js("goBack();grid.children[2].click()");
        until("!reader.hidden&&idx===2","landscape_reader");
        run.runOnMainSync(()->home.setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT));
        until("innerHeight>innerWidth&&!reader.hidden&&idx===2","portrait_preserves_page");
        js("goBack()");
        out.putBoolean("interactions",true);
    }
}
