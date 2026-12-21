package local.atsumi.library;

import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.*;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.widget.Toast;
import androidx.core.content.FileProvider;
import java.io.*;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** Fetch only from the paired peer. The WebView never supplies a file, URL or signer. */
final class AppUpdate {
    static final int ALLOW_INSTALL=4706;
    private final LibraryActivity host;
    private final ExecutorService io=Executors.newSingleThreadExecutor();
    private boolean checking,requested,loading;
    private long lastCheck;
    private String lastPin="",lastVersion="";
    private Offer pending;
    private static final String WAITING="install-request";
    private File ready;
    private AlertDialog progress;

    AppUpdate(LibraryActivity host){this.host=host;}
    void close(){io.shutdownNow();if(progress!=null)progress.dismiss();}
    private boolean visible(){return !host.isFinishing()&&!host.isDestroyed()&&host.hasWindowFocus();}
    private boolean same(Peer p){
        Peer current=host.app.peer;
        return current!=null&&p.pin.equals(current.pin)&&p.token.equals(current.token);
    }
    private void toast(String text){Toast.makeText(host,text,Toast.LENGTH_SHORT).show();}
    private void badge(String version){
        lastVersion=version;
        if(!host.isDestroyed())host.web.evaluateJavascript("window.updateBadge && window.updateBadge("+JSONObject.quote(version)+")",null);
    }

    static final class Offer {
        final Peer peer;
        final String version,hash;
        final long number,size;
        Offer(Peer peer,JSONObject data)throws Exception{
            this.peer=peer;version=data.getString("versionName");hash=data.getString("sha256");
            number=data.getLong("versionCode");size=data.getLong("size");
            if(!version.matches("[0-9]{1,5}[.][0-9]{1,5}[.][0-9]{1,5}")||!hash.matches("[0-9a-f]{64}")||
                    number<=0||size<1||size>128L*1024*1024)throw new IOException();
        }
    }
    private static long number(PackageInfo p){return Build.VERSION.SDK_INT>=28?p.getLongVersionCode():p.versionCode;}
    private static Signature[] certs(PackageInfo p){
        return Build.VERSION.SDK_INT>=28?p.signingInfo.getApkContentsSigners():p.signatures;
    }
    static boolean acceptable(PackageInfo current,PackageInfo next,Offer o){
        if(next==null||!current.packageName.equals(next.packageName)||!o.version.equals(next.versionName)
                ||number(next)!=o.number||o.number<=number(current))return false;
        if(Build.VERSION.SDK_INT>=28&&(current.signingInfo==null||next.signingInfo==null))return false;
        Signature[] from=certs(current),to=certs(next);
        return from!=null&&from.length>0&&Arrays.equals(from,to);
    }
    void check(boolean clicked){
        if(host.isDestroyed()||host.isFinishing()||loading||pending!=null)return;
        Peer peer=host.app.peer;
        if(peer==null){badge("");if(clicked)toast("먼저 PC에 연결해 주세요.");return;}
        if(checking){requested|=clicked;return;}
        long now=SystemClock.elapsedRealtime();
        if(!clicked&&peer.pin.equals(lastPin)&&now-lastCheck<15000){badge(lastVersion);return;}
        if(!peer.pin.equals(lastPin))badge("");
        lastCheck=now;lastPin=peer.pin;checking=true;requested=clicked;
        io.execute(()->{
            Offer offer=null;
            String note;
            HttpsURLConnection c=null;
            try{
                c=peer.connect("/app-update","GET",null);
                if(c.getResponseCode()!=200)throw new IOException();
                JSONObject data=new JSONObject(Peer.readText(c.getInputStream(),8192)).optJSONObject("update");
                PackageInfo app=host.getPackageManager().getPackageInfo(host.getPackageName(),0);
                if(data!=null&&data.getLong("versionCode")>number(app))offer=new Offer(peer,data);
                note=data==null?"PC에 준비된 업데이트가 없습니다.":"최신 버전입니다. ("+app.versionName+")";
            }catch(Exception e){note="PC에서 업데이트를 확인할 수 없습니다.";}
            finally{if(c!=null)c.disconnect();}
            Offer found=offer;String message=note;
            host.runOnUiThread(()->{
                checking=false;
                if(host.isDestroyed()||!same(peer))return;
                badge(found==null?"":found.version);
                if(!requested||!visible())return;
                if(found==null){toast(message);return;}
                new AlertDialog.Builder(host).setTitle("보관함 "+found.version+" 업데이트")
                    .setMessage("연결된 PC에서 "+String.format(java.util.Locale.ROOT,"%.1f",found.size/1048576.0)+" MB를 받아 설치합니다.")
                    .setNegativeButton("취소",null).setPositiveButton("업데이트",(d,w)->begin(found)).show();
            });
        });
    }
    private void begin(Offer offer){
        if(loading||!same(offer.peer))return;
        if(!host.getPackageManager().canRequestPackageInstalls()){
            // Android may kill our process as soon as REQUEST_INSTALL_PACKAGES changes.
            // Keep a short-lived receipt for this exact user-approved release, never the peer token.
            boolean persisted=host.getSharedPreferences(WAITING,0).edit().clear()
                .putString("pc",offer.peer.pin).putString("version",offer.version)
                .putLong("code",offer.number).putString("hash",offer.hash).putLong("size",offer.size)
                .putLong("when",System.currentTimeMillis()).commit();
            if(!persisted){toast("설치 요청을 저장할 수 없습니다.");return;}
            pending=offer;
            try{
                host.startActivityForResult(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:"+host.getPackageName())),ALLOW_INSTALL);
            }catch(RuntimeException e){pending=null;host.getSharedPreferences(WAITING,0).edit().clear().apply();toast("설정에서 보관함의 앱 설치를 허용해 주세요.");}
            return;
        }
        loading=true;
        progress=new AlertDialog.Builder(host).setMessage("PC에서 업데이트를 받는 중…").setCancelable(false).show();
        io.execute(()->{
            File result;
            try{result=verifiedDownload(offer);}catch(Exception e){result=null;}
            File file=result;
            host.runOnUiThread(()->{
                loading=false;if(host.isDestroyed())return;
                progress.dismiss();progress=null;
                if(file==null||!same(offer.peer)){toast("파일을 받거나 검증하지 못했습니다. PC 연결과 버전을 확인해 주세요.");return;}
                ready=file;
                // Wait for focus to return after dismissing the progress dialog.
                host.web.post(this::installIfReady);
            });
        });
    }
    void permissionResult(){
        if(loading||ready!=null)return;
        android.content.SharedPreferences waiting=host.getSharedPreferences(WAITING,0);
        if(!waiting.contains("when"))return;
        long elapsed=System.currentTimeMillis()-waiting.getLong("when",0);
        Peer peer=host.app.peer;
        pending=null;
        try{
            if(elapsed<0||elapsed>300000||peer==null||!peer.pin.equals(waiting.getString("pc","")))return;
            if(!host.getPackageManager().canRequestPackageInstalls()){
                toast("앱 설치를 허용하지 않아 업데이트를 중단했습니다.");return;
            }
            Offer offer=new Offer(peer,new JSONObject().put("versionName",waiting.getString("version",""))
                .put("versionCode",waiting.getLong("code",0)).put("size",waiting.getLong("size",0))
                .put("sha256",waiting.getString("hash","")));
            if(offer.number>number(host.getPackageManager().getPackageInfo(host.getPackageName(),0)))begin(offer);
        }catch(Exception e){toast("설정에서 업데이트를 다시 확인해 주세요.");}
        finally{waiting.edit().clear().commit();}
    }
    void installIfReady(){
        if(ready==null||!visible())return;
        File apk=ready;ready=null;
        try{
            Uri uri=FileProvider.getUriForFile(host,host.getPackageName()+".update",apk);
            Intent intent=new Intent(Intent.ACTION_VIEW).setDataAndType(uri,"application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            host.startActivity(intent);
        }catch(RuntimeException e){toast("Android 설치 화면을 열 수 없습니다.");}
    }
    File verifiedDownload(Offer offer)throws Exception{
        File dir=new File(host.getCacheDir(),"app-update");
        if(!dir.isDirectory()&&!dir.mkdirs())throw new IOException();
        File tmp=File.createTempFile("download-", ".apk",dir);
        HttpsURLConnection c=null;
        try{
            MessageDigest digest=MessageDigest.getInstance("SHA-256");
            c=offer.peer.connect("/app-update/"+offer.hash,"GET",null);c.setReadTimeout(30000);
            if(c.getResponseCode()!=200||c.getContentLengthLong()!=offer.size)throw new IOException();
            try(InputStream input=c.getInputStream();FileOutputStream output=new FileOutputStream(tmp)){
                byte[] bytes=new byte[65536];long total=0;int n;
                while((n=input.read(bytes))!=-1){
                    if(Thread.currentThread().isInterrupted()||(total+=n)>offer.size)throw new IOException();
                    digest.update(bytes,0,n);output.write(bytes,0,n);
                }
                if(total!=offer.size)throw new IOException();
            }
            StringBuilder hash=new StringBuilder();
            for(byte b:digest.digest())hash.append(Integer.toHexString((b&255)+256).substring(1));
            if(!offer.hash.contentEquals(hash))throw new IOException();
            PackageManager pm=host.getPackageManager();
            int flags=Build.VERSION.SDK_INT>=28?PackageManager.GET_SIGNING_CERTIFICATES:PackageManager.GET_SIGNATURES;
            if(!acceptable(pm.getPackageInfo(host.getPackageName(),flags),pm.getPackageArchiveInfo(tmp.getPath(),flags),offer))
                throw new IOException();
            File verified=new File(dir,"update.apk");
            if(!tmp.renameTo(verified))throw new IOException();
            return verified;
        }finally{if(c!=null)c.disconnect();tmp.delete();}
    }
}
