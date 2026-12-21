package local.atsumi.library;

import android.app.*;
import android.content.*;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.*;
import android.widget.Toast;
import org.json.JSONObject;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.HttpsURLConnection;

public final class LibraryActivity extends Activity {
    static final String ORIGIN="https://library.atsumi.invalid";
    final ExecutorService pairing=Executors.newSingleThreadExecutor();
    final ExecutorService actions=new ThreadPoolExecutor(2,2,0,TimeUnit.SECONDS,new ArrayBlockingQueue<>(16));
    WebView web; LinkDialog dialog; LibraryApp app;
    final AppUpdate updates=new AppUpdate(this);
    final CaptureDownloads captures=new CaptureDownloads(this);
    @Override public void onCreate(Bundle state){
        super.onCreate(state);app=(LibraryApp)getApplication();dialog=new LinkDialog(this,pairing);web=new WebView(this);
        web.setBackgroundColor(0xff18161d);setContentView(web);
        web.getSettings().setJavaScriptEnabled(true);web.getSettings().setDomStorageEnabled(true);web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);web.getSettings().setCacheMode(WebSettings.LOAD_NO_CACHE);
        web.addJavascriptInterface(new Actions(),"LibraryApp");
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient(){
            @Override public void onPageFinished(WebView view,String url){
                if(immersiveReader){immersiveReader=false;setReaderBars();}
                connectionChanged(app.state);
            }
            @Override public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest req){return true;}
            @Override public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest req){return response(req);}
        });
        web.loadUrl(ORIGIN+"/index.html");handle(getIntent());
    }
    @Override public void onNewIntent(Intent intent){super.onNewIntent(intent);setIntent(intent);handle(intent);}
    void handle(Intent intent){
        if(!"local.atsumi.library.USB_PAIR".equals(intent.getAction()))return;
        String raw=intent.getStringExtra("profile");intent.removeExtra("profile");
        if(raw==null||raw.length()>4096)return;
        dialog.parse(raw);
    }
    void connectionChanged(String state){
        if(dialog!=null)dialog.updateConnectionStatus();
        if("online".equals(state))updates.check(false);
        if(web!=null&&!isDestroyed())web.evaluateJavascript("window.linkState && window.linkState("+JSONObject.quote(state)+")",null);
    }
    final class Actions {
        @JavascriptInterface public void action(int id,String json){
            final Peer current=app.peer;
            if(current==null||json==null||json.length()>32768||id<1)return;
            try {
                actions.execute(()->{
                    String result;
                    HttpsURLConnection c=null;
                    try {
                        byte[] body=json.getBytes(StandardCharsets.UTF_8);
                        c=current.connect("/mobile/action","POST",null);
                        c.setReadTimeout(90000);c.setRequestProperty("Content-Type","application/json");
                        c.setFixedLengthStreamingMode(body.length);c.setDoOutput(true);
                        try(OutputStream out=c.getOutputStream()){out.write(body);}
                        boolean ok=c.getResponseCode()==200;
                        result=Peer.readText(ok?c.getInputStream():c.getErrorStream(),1048576);
                        result=new JSONObject(result).toString();
                    } catch(Exception e){app.failed();result="{\"error\":\"PC 연결을 확인해 주세요.\",\"retryable\":true}";}
                    finally {if(c!=null)c.disconnect();}
                    final String value=result;
                    runOnUiThread(()->{if(!isDestroyed())web.evaluateJavascript("window.finishAction("+id+","+JSONObject.quote(value)+")",null);});
                });
            } catch(RejectedExecutionException e){
                runOnUiThread(()->web.evaluateJavascript("window.finishAction("+id+",'{\"error\":\"잠시 후 다시 시도해 주세요.\"}')",null));
            }
        }
        @JavascriptInterface public void saveShots(String payload){
            if(payload!=null && payload.length()<=512000) runOnUiThread(()->captures.start(payload));
        }
        @JavascriptInterface public void online(String platform,String mode){
            if(Arrays.asList("x","danbooru","pixiv","pinterest").contains(platform)&&Arrays.asList("web","likes","xmarks","stars").contains(mode))
                runOnUiThread(()->startActivity(new Intent(LibraryActivity.this,PlatformActivity.class).putExtra("platform",platform).putExtra("mode",mode)));
        }
        @JavascriptInterface public void work(String source,String id){
            if(!Arrays.asList("x","pixiv","pinterest").contains(source)||id==null||!id.matches("[1-9][0-9]{0,24}"))return;
            runOnUiThread(()->startActivity(new Intent(LibraryActivity.this,PlatformActivity.class)
                .putExtra("platform",source).putExtra("mode","web").putExtra("workId",id)));
        }
        @JavascriptInterface public String requestId(){return UUID.randomUUID().toString();}
        @JavascriptInterface public boolean paired(){return app.peer!=null;}
        @JavascriptInterface public void reading(boolean enabled){
            runOnUiThread(()->{
                if(!isDestroyed()&&web!=null&&ORIGIN.concat("/index.html").equals(web.getUrl())){
                    immersiveReader=enabled;
                    setReaderBars();
                }
            });
        }
        @JavascriptInterface public void pickPage(int generation,int current,int total){
            if(total<2||total>100000||current<1||current>total)return;
            runOnUiThread(()->{if(!isDestroyed()&&immersiveReader&&ORIGIN.concat("/index.html").equals(web.getUrl()))
                showPagePicker(generation,current,total);});
        }
        @JavascriptInterface public void checkUpdate(boolean clicked){
            runOnUiThread(()->{
                if(!isDestroyed()&&ORIGIN.concat("/index.html").equals(web.getUrl()))updates.check(clicked);
            });
        }
        @JavascriptInterface public void choosePC(){runOnUiThread(()->dialog.show());}
        @JavascriptInterface public void retryPC(){runOnUiThread(()->app.restart());}
        @JavascriptInterface public void playList(String json){
            if(json==null||json.length()>150000)return;
            try{
                org.json.JSONArray array=new org.json.JSONArray(json);
                if(array.length()==0||array.length()>1000)return;
                ArrayList<String> routes=new ArrayList<>();
                for(int i=0;i<array.length();i++){String route=array.getString(i);if(!Player.validRoute(route))return;routes.add(route);}
                runOnUiThread(()->startActivity(new Intent(LibraryActivity.this,Player.class).putStringArrayListExtra("routes",routes)));
            }catch(org.json.JSONException ignored){}
        }
        @JavascriptInterface public void play(String route){
            if(route!=null&&route.matches("/(media/[a-f0-9]{64}|hls/[a-f0-9]{64}/asset-[a-f0-9-]{36}\\.m3u8)"))runOnUiThread(()->startActivity(new Intent(LibraryActivity.this,Player.class).putExtra("route",route)));
        }
    }
    @Override protected void onResume(){
        super.onResume();
        // Also covers a fresh process recreated by Settings with no activity result.
        updates.permissionResult();
    }
    @Override protected void onActivityResult(int request,int result,Intent data){
        super.onActivityResult(request,result,data);
        if(request==CaptureDownloads.PICK_FOLDER){captures.destination(result,data);return;}
        if(request==AppUpdate.ALLOW_INSTALL){updates.permissionResult();return;}
        com.google.zxing.integration.android.IntentResult qr=com.google.zxing.integration.android.IntentIntegrator.parseActivityResult(request,result,data);
        if(qr!=null){if(qr.getContents()!=null)dialog.parse(qr.getContents());return;}
        if(request!=7||result!=RESULT_OK||data==null||data.getData()==null)return;
        try{dialog.parse(Peer.readText(getContentResolver().openInputStream(data.getData()),4096));}
        catch(Exception e){Toast.makeText(this,"연결 파일을 읽을 수 없습니다.",Toast.LENGTH_LONG).show();}
    }
    WebResourceResponse error(int status,String message){
        return new WebResourceResponse("application/json","utf-8",status,"Unavailable",Collections.singletonMap("Cache-Control","no-store"),new ByteArrayInputStream(("{\"error\":"+JSONObject.quote(message)+"}").getBytes(StandardCharsets.UTF_8)));
    }
    WebResourceResponse response(WebResourceRequest req){
        Uri uri=req.getUrl();if(!ORIGIN.equals(uri.getScheme()+"://"+uri.getAuthority())||!"GET".equals(req.getMethod()))return error(403,"외부 주소");
        String route=uri.getEncodedPath();
        try{
            if(route.matches("/flags/(bundled/(kr|jp|us)[.]png|cn[.]svg)")){
                return new WebResourceResponse(route.endsWith("svg")?"image/svg+xml":"image/png",null,getAssets().open(route.substring(1)));
            }
            if("/index.html".equals(route)||"/app.js".equals(route)||"/style.css".equals(route)||"/icons.js".equals(route)||"/interactions.js".equals(route)||"/gallery.js".equals(route)||"/detail.js".equals(route)||"/settings.js".equals(route)||"/reader.js".equals(route)||"/video.js".equals(route)){
                String type=route.endsWith("html")?"text/html":route.endsWith("js")?"application/javascript":"text/css";
                return new WebResourceResponse(type,"utf-8",200,"OK",Collections.singletonMap("Content-Security-Policy","default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; base-uri 'none'; form-action 'none'"),getAssets().open(route.substring(1)));
            }
            Peer current=app.peer;
            if(current==null)return error(401,"PC와 연결해 주세요.");
            if(!(route.equals("/list")||route.matches("/mobile/[a-z]+(/[0-9]+){0,2}")||route.matches("/(page|album|media)/[a-zA-Z0-9/-]+")||route.matches("/thumbnail/[a-f0-9]{64}")))return error(404,"찾을 수 없습니다.");
            HttpsURLConnection c=current.connect(route+(uri.getEncodedQuery()==null?"":"?"+uri.getEncodedQuery()),"GET",null);
            try{
                if(route.startsWith("/mobile/"))c.setReadTimeout(95000);
                int status=c.getResponseCode();
                if(status!=200){
                    String msg="PC에서 요청을 처리하지 못했습니다.";
                    try{msg=new JSONObject(Peer.readText(c.getErrorStream(),8192)).optString("error",msg);}catch(Exception ignored){}
                    c.disconnect();return error(status,msg);
                }
                String type=c.getContentType().split(";")[0];
                if(!type.startsWith("image/")&&!type.equals("application/json")){c.disconnect();return error(415,"지원하지 않는 파일입니다.");}
                InputStream stream=new FilterInputStream(c.getInputStream()){
                    @Override public void close()throws IOException{try{super.close();}finally{c.disconnect();}}
                };
                return new WebResourceResponse(type,type.equals("application/json")?"utf-8":null,200,"OK",Collections.singletonMap("Cache-Control","no-store"),stream);
            }catch(Exception e){c.disconnect();throw e;}
        }catch(Exception e){app.failed();return error(503,"PC 연결을 확인하고 다시 시도해 주세요.");}
    }
    AlertDialog pagePicker;
    void showPagePicker(int generation,int current,int total){
        if(pagePicker!=null)return;
        android.widget.NumberPicker wheel=new android.widget.NumberPicker(this);
        wheel.setMinValue(1);wheel.setMaxValue(total);wheel.setWrapSelectorWheel(false);
        wheel.setValue(current);wheel.setContentDescription("페이지 번호");
        android.widget.FrameLayout frame=new android.widget.FrameLayout(this);
        frame.addView(wheel,new android.widget.FrameLayout.LayoutParams(-2,-2,android.view.Gravity.CENTER));
        pagePicker=new AlertDialog.Builder(this).setTitle("페이지 이동 · 총 "+total+"쪽").setView(frame)
            .setNegativeButton("취소",null).setPositiveButton("이동",(d,w)->{
                wheel.clearFocus();
                web.evaluateJavascript("pageJump("+generation+","+wheel.getValue()+")",null);
            }).create();
        pagePicker.setOnDismissListener(d->{pagePicker=null;if(immersiveReader)setReaderBars();});
        pagePicker.getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
            |android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
        pagePicker.show();
    }
    private boolean immersiveReader;
    // Keep the Android navigation gesture available while giving the page the entire display.
    private void setReaderBars(){
        android.view.View decor=getWindow().getDecorView();
        if(android.os.Build.VERSION.SDK_INT>=30){
            android.view.WindowInsetsController bars=decor.getWindowInsetsController();
            if(bars==null)return;
            if(immersiveReader){
                bars.setSystemBarsBehavior(android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                bars.hide(android.view.WindowInsets.Type.systemBars());
            }else bars.show(android.view.WindowInsets.Type.systemBars());
        }else{
            decor.setSystemUiVisibility(immersiveReader ?
                    android.view.View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY|android.view.View.SYSTEM_UI_FLAG_FULLSCREEN|
                    android.view.View.SYSTEM_UI_FLAG_HIDE_NAVIGATION : android.view.View.SYSTEM_UI_FLAG_VISIBLE);
        }
    }
    @Override public void onWindowFocusChanged(boolean focus){
        super.onWindowFocusChanged(focus);
        if(focus&&immersiveReader)setReaderBars();
        if(focus)updates.installIfReady();
    }
    @Override public void onBackPressed(){web.evaluateJavascript("window.goBack ? goBack() : false",v->{if(!"true".equals(v))super.onBackPressed();});}
    @Override protected void onDestroy(){if(pagePicker!=null)pagePicker.dismiss();updates.close();dialog.close();actions.shutdownNow();pairing.shutdownNow();web.destroy();super.onDestroy();}
}
