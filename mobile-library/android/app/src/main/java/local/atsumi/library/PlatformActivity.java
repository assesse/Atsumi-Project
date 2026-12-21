package local.atsumi.library;

import android.app.*;
import android.content.*;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.*;
import android.widget.*;
import org.json.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.HttpsURLConnection;

/** An official-site WebView isolated from the privileged library WebView. */
public final class PlatformActivity extends Activity {
    private String platform,mode;
    private WebView site; private Button save,star; private TextView heading;
    private final ExecutorService io=Executors.newSingleThreadExecutor();
    private final Set<String> videos=Collections.synchronizedSet(new LinkedHashSet<>());
    private boolean saving;
    private final LinkedHashMap<String,String> picked=new LinkedHashMap<>();
    private final Map<String,String> requestIds=new HashMap<>();
    private Button selection;
    private JSONObject saveRequest(String id,String title) throws JSONException {
        String key=requestIds.get(id);
        if(key==null){key=UUID.randomUUID().toString();requestIds.put(id,key);}
        return new JSONObject().put("op","platformSave").put("platform",platform).put("id",id).put("title",title).put("requestId",key);
    }
    private final Map<String,String> home=new HashMap<>();
    {home.put("x","https://x.com/home");home.put("danbooru","https://danbooru.donmai.us/posts");home.put("pixiv","https://www.pixiv.net/");home.put("pinterest","https://www.pinterest.com/");}
    @Override public void onCreate(Bundle state){
        super.onCreate(state);platform=getIntent().getStringExtra("platform");mode=getIntent().getStringExtra("mode");
        if(!home.containsKey(platform)){finish();return;}
        LinearLayout root=new LinearLayout(this);root.setOrientation(1);root.setBackgroundColor(Color.rgb(30,27,35));
        LinearLayout bar=new LinearLayout(this);bar.setGravity(16);
        Button back=toolbarButton("‹");back.setTextSize(27);back.setContentDescription("보관함으로");back.setOnClickListener(v->finish());bar.addView(back,width(44));
        heading=new TextView(this);heading.setSingleLine(true);heading.setEllipsize(android.text.TextUtils.TruncateAt.END);
        heading.setTextColor(Color.rgb(249,245,248));heading.setTextSize(16);heading.setTypeface(null,1);heading.setText(brand());bar.addView(heading,new LinearLayout.LayoutParams(0,-2,1));
        star=toolbarButton("☆");star.setTextSize(22);star.setContentDescription("앱 즐겨찾기");bar.addView(star,width(48));
        selection=toolbarButton("");selection.setVisibility(8);selection.setContentDescription("선택한 작품");bar.addView(selection);selection.setOnClickListener(v->showPicked());
        save=toolbarButton("PC 저장");bar.addView(save);
        star.setVisibility(("pixiv".equals(platform)||"pinterest".equals(platform))?0:8);star.setOnClickListener(v->toggleStar());save.setOnClickListener(v->confirmSave());
        root.addView(bar);site=new WebView(this);root.addView(site,new LinearLayout.LayoutParams(-1,0,1));setContentView(root);
        site.getSettings().setJavaScriptEnabled(true);site.getSettings().setDomStorageEnabled(true);
        site.getSettings().setAllowFileAccess(false);site.getSettings().setAllowContentAccess(false);
        site.getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        site.setWebViewClient(new WebViewClient(){
            public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest req){return req.isForMainFrame()&&!allowed(req.getUrl());}
            public void onPageStarted(WebView v,String url,android.graphics.Bitmap icon){refreshBar();}
            public void onPageFinished(WebView v,String url){refreshBar();}
            public void doUpdateVisitedHistory(WebView v,String url,boolean reload){refreshBar();}
            public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest req){
                Uri u=req.getUrl();String s=u.toString();
                if("x".equals(platform)&&"https".equals(u.getScheme())&&"video.twimg.com".equals(u.getHost())&&s.length()<1800){
                    synchronized(videos){if(videos.size()>=96)videos.remove(videos.iterator().next());videos.add(s);}
                }return null;
            }
        });
        site.setOnLongClickListener(v->{
            WebView.HitTestResult hit=site.getHitTestResult();
            if(hit==null)return false;
            int type=hit.getType();
            if(type!=WebView.HitTestResult.SRC_ANCHOR_TYPE&&type!=WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE&&type!=WebView.HitTestResult.IMAGE_TYPE)return false;
            if(showWorkActions(hit.getExtra()))return true;
            if(type==WebView.HitTestResult.IMAGE_TYPE)return showWorkActions(site.getUrl());
            if(type!=WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE)return false;
            // WebView can report the thumbnail source instead of its surrounding work link.
            String page=site.getUrl();
            android.os.Handler reply=new android.os.Handler(android.os.Looper.getMainLooper(),message->{
                if(!isFinishing()&&!isDestroyed()&&Objects.equals(page,site.getUrl()))
                    showWorkActions(message.getData().getString("url"));
                return true;
            });
            site.requestFocusNodeHref(reply.obtainMessage());
            return true;
        });
        String work=getIntent().getStringExtra("workId");
        if(work!=null&&work.matches("[1-9][0-9]{0,24}")){
            if("x".equals(platform)){site.loadUrl("https://x.com/i/status/"+work);return;}
            if("pixiv".equals(platform)){site.loadUrl("https://www.pixiv.net/artworks/"+work);return;}
            if("pinterest".equals(platform)){site.loadUrl("https://www.pinterest.com/pin/"+work+"/");return;}
        }
        if("stars".equals(mode)){showStars();return;}
        if("likes".equals(mode)){chooseHandle();return;}
        site.loadUrl("xmarks".equals(mode)?"https://x.com/i/bookmarks":home.get(platform));
    }
    private String brand(){
        switch(platform){
            case "x":return "X";
            case "pinterest":return "Pinterest";
            case "danbooru":return "Danbooru";
            default:return platform;
        }
    }
    private Button toolbarButton(String label){
        Button b=new Button(this,null,android.R.attr.borderlessButtonStyle);
        int unit=Math.round(44*getResources().getDisplayMetrics().density);
        b.setSingleLine(true);b.setAllCaps(false);b.setText(label);b.setTextSize(14);
        b.setMinWidth(unit);b.setMinimumWidth(unit);b.setMinHeight(unit);b.setMinimumHeight(unit);
        b.setPadding(unit/5,0,unit/5,0);
        b.setTextColor(Color.rgb(245,176,200));
        return b;
    }
    LinearLayout.LayoutParams width(int dp){return new LinearLayout.LayoutParams(Math.round(dp*getResources().getDisplayMetrics().density),-2);}
    private boolean allowed(Uri u){
        String h=u.getHost();if(!"https".equals(u.getScheme())||h==null||u.getUserInfo()!=null||u.getPort()!=-1)return false;
        switch(platform){
            case "x":return h.equals("x.com")||h.equals("twitter.com");
            case "danbooru":return h.equals("danbooru.donmai.us")||h.equals("cdn.donmai.us");
            case "pixiv":return h.equals("pixiv.net")||h.endsWith(".pixiv.net");
            case "pinterest":return h.equals("pinterest.com")||h.endsWith(".pinterest.com")||h.equals("pinterest.co.kr")||h.endsWith(".pinterest.co.kr");
            default:return false;
        }
    }
    private String workId(String raw){
        if(raw==null)return null;Uri u=Uri.parse(raw);if(!allowed(u)||u.getPath()==null)return null;
        String p=u.getPath();String pattern;
        switch(platform){
            case "x":pattern="^/[A-Za-z0-9_]{1,15}/status/([0-9]{1,20})/?$";break;
            case "danbooru":pattern="^/posts/([1-9][0-9]{0,18})/?$";break;
            case "pixiv":pattern="^/(?:[a-z]{2}/)?artworks/([1-9][0-9]{0,18})/?$";break;
            default:pattern="^/pin/(?:[^/]*--)?([1-9][0-9]{0,24})/?$";
        }
        java.util.regex.Matcher m=java.util.regex.Pattern.compile(pattern).matcher(p);return m.matches()?m.group(1):null;
    }
    private boolean showWorkActions(String url){
        String id=workId(url);
        if(id==null)return false;
        boolean canQueue=!"x".equals(platform);
        List<String> options=new ArrayList<>();
        options.add("작품 열기");
        if(canQueue){
            options.add(picked.containsKey(id)?"선택 해제":"선택에 추가");
            options.add("PC 다운로드");
        }else if(id.equals(workId(site.getUrl())))options.add("게시물 PC 저장");
        new AlertDialog.Builder(this).setTitle("#"+id).setItems(options.toArray(new String[0]),(dialog,index)->{
            if(index==0){site.loadUrl(url);return;}
            if(!canQueue){if(id.equals(workId(site.getUrl())))confirmSave();return;}
            if(index==1){
                if(picked.containsKey(id))picked.remove(id);else picked.put(id,url);
                updatePicked();return;
            }
            try{send(saveRequest(id,"#"+id));}catch(JSONException e){toast("요청을 준비하지 못했습니다.");}
        }).show();
        return true;
    }
    private void updatePicked(){selection.setText("선택 "+picked.size());selection.setVisibility(picked.isEmpty()?8:0);}
    private void showPicked(){
        final ArrayList<String> ids=new ArrayList<>(picked.keySet());
        new AlertDialog.Builder(this).setTitle("선택한 작품 "+ids.size()+"개")
            .setItems(ids.toArray(new String[0]),(d,i)->site.loadUrl(picked.get(ids.get(i))))
            .setNeutralButton("선택 해제",(d,w)->{picked.clear();updatePicked();})
            .setNegativeButton("닫기",null).setPositiveButton("PC 다운로드",(d,w)->{
                final ArrayList<JSONObject> requests=new ArrayList<>();
                try{for(String id:ids)requests.add(saveRequest(id,"#"+id));}catch(JSONException e){toast("요청을 준비하지 못했습니다.");return;}
                selection.setEnabled(false);
                io.execute(()->{
                    List<String> accepted=new ArrayList<>(),rejected=new ArrayList<>();
                    String error="";
                    for(JSONObject item:requests){
                        String id=item.optString("id");
                        try{requestDownload(item);accepted.add(id);}
                        catch(ReceiptFailure e){rejected.add(id);if(error.isEmpty())error=e.getMessage();}
                        catch(Exception e){if(error.isEmpty())error=e.getMessage()==null?"PC 응답을 확인해 주세요.":e.getMessage();break;}
                    }
                    final String report=accepted.size()+" / "+ids.size()+"개 접수"+(error.isEmpty()?"":" · "+error);
                    runOnUiThread(()->{if(isDestroyed())return;
                        for(String id:accepted){picked.remove(id);requestIds.remove(id);}
                        for(String id:rejected)requestIds.remove(id);
                        selection.setEnabled(true);updatePicked();toast(report);});
                });
            }).show();
    }
    private void chooseHandle(){
        String prior=getPreferences(0).getString("xHandle","");
        EditText e=new EditText(this);e.setSingleLine();e.setHint("X 사용자 아이디");e.setText(prior);
        new AlertDialog.Builder(this).setTitle("내 마음함").setView(e).setNegativeButton("닫기",(d,w)->finish()).setPositiveButton("열기",(d,w)->{
            String h=e.getText().toString().trim().replaceFirst("^@","");if(!h.matches("[A-Za-z0-9_]{1,15}")){toast("아이디를 확인해 주세요.");chooseHandle();return;}
            getPreferences(0).edit().putString("xHandle",h).apply();site.loadUrl("https://x.com/"+h+"/likes");
        }).setOnCancelListener(d->finish()).show();
    }
    private String checkedId;
    private Boolean albumSaved;
    private int starRevision;
    private final android.os.Handler timer=new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable pollStar=new Runnable(){
        @Override public void run(){
            if(sharedStars() && checkedId!=null && albumSaved!=null) readStar(checkedId);
            timer.postDelayed(this,10000);
        }
    };
    private boolean sharedStars(){return "pixiv".equals(platform)||"pinterest".equals(platform);}
    private JSONObject starRequest(String operation,String id,Boolean enabled,int offset) throws JSONException {
        JSONObject r=new JSONObject().put("op","siteStars").put("platform",platform).put("operation",operation);
        if(id!=null)r.put("id",id);
        if(enabled!=null)r.put("enabled",enabled);
        if("list".equals(operation))r.put("offset",offset);
        return r;
    }
    private void showStars(){showStars(0);}
    private void showStars(int offset){
        heading.setText("PC 즐겨찾기 불러오는 중");
        io.execute(()->{
            try{
                JSONObject result=request(starRequest("list",null,null,offset));
                JSONArray rows=result.getJSONArray("items");int total=result.getInt("total");
                String[] labels=new String[rows.length()],urls=new String[rows.length()];
                for(int i=0;i<rows.length();i++){
                    JSONObject row=rows.getJSONObject(i);String id=row.getString("id");
                    String url="pixiv".equals(platform)?"https://www.pixiv.net/artworks/"+id:"https://www.pinterest.com/pin/"+id+"/";
                    if(!id.equals(workId(url)))throw new IOException("작품 주소를 확인하지 못했습니다.");
                    urls[i]=url;labels[i]=row.optString("title");
                    if(labels[i].trim().isEmpty())labels[i]="#"+id;
                    if(!row.isNull("page"))labels[i]+=" · "+(row.getInt("page")+1)+"쪽";
                }
                runOnUiThread(()->{
                    if(isFinishing()||isDestroyed())return;
                    heading.setText(brand());AlertDialog.Builder b=new AlertDialog.Builder(this).setTitle("PC 즐겨찾기 · "+total);
                    if(total==0)b.setMessage("저장한 즐겨찾기가 없습니다.").setPositiveButton("탐색",(a,w)->site.loadUrl(home.get(platform)));
                    else b.setItems(labels,(a,i)->site.loadUrl(urls[i]));
                    if(offset>0)b.setNeutralButton("이전",(a,w)->showStars(Math.max(0,offset-40)));
                    if(!result.isNull("next"))b.setPositiveButton("다음",(a,w)->showStars(result.optInt("next")));
                    b.setNegativeButton("닫기",(a,w)->finish()).setOnCancelListener(d->finish()).show();
                });
            }catch(Exception e){runOnUiThread(()->{
                if(isFinishing()||isDestroyed())return;
                new AlertDialog.Builder(this).setTitle("PC 즐겨찾기").setMessage(e.getMessage()).setPositiveButton("다시 시도",(d,w)->showStars(offset))
                    .setNegativeButton("닫기",(d,w)->finish()).setOnCancelListener(d->finish()).show();
            });}
        });
    }
    private void readStar(String id){updateStar(id,null);}
    private void toggleStar(){
        String id=workId(site.getUrl());if(id==null)return;
        updateStar(id,albumSaved==null?null:!albumSaved);
    }
    private void updateStar(String id,Boolean enabled){
        final int version=++starRevision;
        checkedId=id;albumSaved=null;
        star.setEnabled(false);
        io.execute(()->{
            Boolean value=null;String error=null;
            try{value=request(starRequest(enabled==null?"state":"set",id,enabled,0)).getBoolean("saved");}
            catch(Exception e){error=e.getMessage();}
            final Boolean result=value;final String detail=error;
            runOnUiThread(()->{
                if(isFinishing()||isDestroyed()||version!=starRevision||!id.equals(workId(site.getUrl())))return;
                albumSaved=result;
                star.setEnabled(true);star.setText(result==null?"↻":result?"★":"☆");
                star.setContentDescription(result==null?"PC 즐겨찾기 다시 확인":result?"PC 작품 즐겨찾기 해제":"PC 작품 즐겨찾기 추가");
                if(result==null&&enabled!=null)toast(detail);
            });
        });
    }
    private void refreshBar(){
        String id=workId(site.getUrl());
        save.setVisibility(saving||id!=null?0:8);save.setEnabled(!saving&&id!=null);
        star.setVisibility(sharedStars()&&id!=null?0:8);
        if(!sharedStars()||id==null){starRevision++;checkedId=null;albumSaved=null;star.setText("☆");star.setEnabled(false);return;}
        if(!id.equals(checkedId)){star.setText("☆");readStar(id);}
    }
    @Override protected void onResume(){super.onResume();timer.removeCallbacks(pollStar);if(site!=null){checkedId=null;refreshBar();}timer.postDelayed(pollStar,10000);}
    @Override protected void onPause(){timer.removeCallbacks(pollStar);super.onPause();}
    private void toast(String msg){Toast.makeText(this,msg,Toast.LENGTH_LONG).show();}
    private void confirmSave(){
        String url=site.getUrl(),id=workId(url);if(id==null||saving)return;
        new AlertDialog.Builder(this).setTitle("PC에 저장").setMessage((site.getTitle()==null?platform:site.getTitle())+"\n#"+id)
            .setNegativeButton("취소",null).setPositiveButton("저장",(d,w)->{if(!url.equals(site.getUrl()))return;
            try{if(!"x".equals(platform)){send(saveRequest(id,site.getTitle()));return;}
                String raw=Peer.readText(getAssets().open("x_capture.js"),250000);
                site.evaluateJavascript(raw,v->{
                    try{
                        if(!url.equals(site.getUrl()))throw new Exception();
                        JSONObject doc=new JSONObject(v);String clean="https://x.com"+Uri.parse(url).getPath();if(!clean.equals(doc.optString("sourceUrl")))throw new Exception();
                        JSONArray kept=new JSONArray(),rows=doc.getJSONArray("records");
                        for(int i=0;i<rows.length();i++)if(id.equals(rows.getJSONObject(i).optString("id")))kept.put(rows.getJSONObject(i));
                        if(kept.length()!=1){toast("게시물 본문이 표시된 뒤 다시 저장해 주세요.");return;}
                        if(doc.optString("owner").isEmpty()){
                            String h=getPreferences(0).getString("xHandle","");
                            if(h.isEmpty()){toast("마음함에서 내 계정 아이디를 지정한 뒤 다시 저장해 주세요.");return;}doc.put("owner",h);
                        }
                        doc.put("records",kept);JSONArray observed;synchronized(videos){observed=new JSONArray(videos);}
                        send(new JSONObject().put("op","xsave").put("url",clean).put("post",id).put("document",doc).put("observed",observed));
                    }catch(Exception e){toast("선택한 게시물을 확인하지 못했습니다.");}
                });
            }catch(Exception e){toast("저장 요청을 준비하지 못했습니다.");}
        }).show();
    }
    private JSONObject request(JSONObject action) throws Exception {
        Peer pc=Peer.load(this);if(pc==null)throw new IOException("먼저 PC에 연결해 주세요.");
        byte[] bytes=action.toString().getBytes(StandardCharsets.UTF_8);if(bytes.length>500000)throw new IOException("요청 크기를 초과했습니다.");
        HttpsURLConnection c=pc.connect("/mobile/action","POST",null);
        try {
            c.setReadTimeout(150000);c.setDoOutput(true);c.setFixedLengthStreamingMode(bytes.length);c.setRequestProperty("Content-Type","application/json");
            try(OutputStream out=c.getOutputStream()){out.write(bytes);}
            int status=c.getResponseCode();
            JSONObject reply=new JSONObject(Peer.readText(status==200?c.getInputStream():c.getErrorStream(),180000));
            if(status!=200||reply.has("error"))throw new IOException(reply.optString("error","PC에 연결하지 못했습니다."));
            return reply;
        }finally{c.disconnect();}
    }
    private static final class ReceiptFailure extends IOException {
        ReceiptFailure(String message){super(message);}
    }
    private JSONObject requestDownload(JSONObject action) throws Exception {
        JSONObject receipt;
        try{receipt=request(action);}
        catch(java.net.SocketException|java.net.SocketTimeoutException|EOFException interrupted){
            receipt=request(action);
        }
        if("failed".equals(receipt.optString("state")))
            throw new ReceiptFailure(receipt.optString("note","PC에서 처리하지 못했습니다."));
        if(!receipt.optBoolean("saved")&&!(receipt.has("requestId")&&
            ("waiting".equals(receipt.optString("state"))||"saved".equals(receipt.optString("state")))))
            throw new IOException("PC 접수를 확인하지 못했습니다.");
        return receipt;
    }
    private void send(JSONObject a){
        saving=true;save.setText("저장 중");refreshBar();
        io.execute(()->{
            String message;
            boolean releaseKey=false;
            try{JSONObject result="platformSave".equals(a.optString("op"))?requestDownload(a):request(a);releaseKey=true;message=result.has("requestId")?"PC 다운로드 요청을 접수했습니다.":result.optInt("issues")>0?"일부 미디어를 제외하고 PC에 저장했습니다.":"PC에 저장했습니다.";}
            catch(ReceiptFailure e){releaseKey=true;message=e.getMessage();}
            catch(Exception e){message=e.getMessage()==null?"PC 저장 결과를 확인하지 못했습니다.":e.getMessage();}
            String result=message;final boolean clearKey=releaseKey;runOnUiThread(()->{if(isDestroyed())return;if(clearKey)requestIds.remove(a.optString("id"));saving=false;save.setText("PC 저장");refreshBar();toast(result);});
        });
    }
    @Override public void onBackPressed(){if(site.canGoBack())site.goBack();else super.onBackPressed();}
    @Override protected void onDestroy(){io.shutdown();site.destroy();super.onDestroy();}
}
