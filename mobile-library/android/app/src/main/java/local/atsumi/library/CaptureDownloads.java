package local.atsumi.library;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.*;
import java.util.*;
import java.util.concurrent.RejectedExecutionException;
import javax.net.ssl.HttpsURLConnection;

/** Export only selected PC captures over the existing paired connection. */
final class CaptureDownloads {
    static final int PICK_FOLDER = 870;
    private final LibraryActivity activity;
    private boolean busy;
    private JSONArray rows;
    private Peer owner;

    CaptureDownloads(LibraryActivity host) { activity = host; }

    void start(String payload) {
        if (activity.isDestroyed() || !LibraryActivity.ORIGIN.concat("/index.html").equals(activity.web.getUrl())) return;
        if (busy) { tell("스크린샷 다운로드 중입니다."); return; }
        try {
            JSONArray chosen = new JSONArray(payload);
            if (chosen.length() < 1 || chosen.length() > 500) throw new IOException();
            Set<String> ids = new HashSet<>();
            for (int i=0; i<chosen.length(); i++) {
                JSONObject item=chosen.getJSONObject(i);
                String id=item.getString("id");
                if (!id.matches("[0-9a-f]{64}") || !ids.add(id)
                    || !item.getString("shot").matches("chzzk|youtube|soop")) throw new IOException();
            }
            owner=activity.app.peer;
            if (owner==null) throw new IOException();
            rows=chosen;
            busy=true;
            if (Build.VERSION.SDK_INT>=29) run(null);
            else activity.startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE),PICK_FOLDER);
        } catch (Exception e) { finish("선택한 사진을 확인해 주세요."); }
    }

    void destination(int result, Intent intent) {
        if (rows==null || result!=Activity.RESULT_OK || intent==null || intent.getData()==null) {
            finish("다운로드를 취소했습니다."); return;
        }
        run(intent.getData());
    }

    private void tell(String message) {
        Toast.makeText(activity.getApplicationContext(),message,Toast.LENGTH_SHORT).show();
    }
    private void finish(String message) {
        busy=false; rows=null; owner=null;
        tell(message);
    }

    private void run(Uri folder) {
        final JSONArray chosen=rows;
        final Peer pc=owner;
        try {
            activity.actions.execute(()->{
                int count=0;
                for(int i=0;i<chosen.length();i++) {
                    if(Thread.currentThread().isInterrupted() || activity.app.peer!=pc) break;
                    try { save(activity.getContentResolver(),pc,chosen.getJSONObject(i),folder); count++; }
                    catch(Exception ignored) { /* Report the exact success count, never credentials or paths. */ }
                }
                final int done=count;
                activity.runOnUiThread(()->finish(done==chosen.length()
                    ? "스크린샷 "+done+"장 저장 완료"+(folder==null?" · Pictures/Atsumi":"")
                    : done+"장 저장 · "+(chosen.length()-done)+"장 실패"));
            });
            tell("스크린샷 "+chosen.length()+"장 다운로드 중");
        } catch(RejectedExecutionException e) { finish("잠시 후 다시 시도해 주세요."); }
    }

    static void save(ContentResolver resolver, Peer pc, JSONObject item, Uri folder) throws Exception {
        String platform=item.getString("shot"), id=item.getString("id");
        HttpsURLConnection http=pc.connect("/mobile/capture?platform="+platform+"&id="+id,"GET",null);
        try {
            http.setReadTimeout(45000);
            if(http.getResponseCode()!=200)throw new IOException();
            long length=http.getContentLengthLong();
            String type=http.getContentType();
            if(length<=0||length>64L*1024*1024||type==null||!type.matches("image/(png|jpeg|webp|gif|avif)"))throw new IOException();
            String label=(item.optString("channel")+"_"+item.optString("when")).replaceAll("[^\\p{L}\\p{N}_.-]+","_");
            String name=platform+"_"+label.substring(0,Math.min(80,label.length()))+"_"+id.substring(0,10)+"."+type.substring(6).replace("jpeg","jpg");
            try(InputStream in=http.getInputStream()){
                write(resolver,folder,name,type,in,length,item.optLong("date",0));
            }
        } finally { http.disconnect(); }
    }

    static void write(ContentResolver resolver, Uri tree, String name, String type, InputStream in, long length, long date) throws IOException {
        Uri dest;
        if(Build.VERSION.SDK_INT>=29){
            ContentValues values=new ContentValues();
            values.put(MediaStore.Images.Media.DISPLAY_NAME,name);
            values.put(MediaStore.Images.Media.MIME_TYPE,type);
            values.put(MediaStore.Images.Media.RELATIVE_PATH,Environment.DIRECTORY_PICTURES+"/Atsumi");
            if(date>0)values.put(MediaStore.Images.Media.DATE_TAKEN,date);
            values.put(MediaStore.Images.Media.IS_PENDING,1);
            dest=resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI,values);
        }else{
            Uri parent=DocumentsContract.buildDocumentUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));
            dest=DocumentsContract.createDocument(resolver,parent,type,name);
        }
        if(dest==null)throw new IOException();
        boolean saved=false;
        try{
            try(OutputStream out=resolver.openOutputStream(dest,"w")){
                if(out==null)throw new IOException();
                byte[] buffer=new byte[65536];
                long remaining=length;
                for(int n;(n=in.read(buffer))!=-1;){
                    if(Thread.currentThread().isInterrupted()||(remaining-=n)<0)throw new IOException();
                    out.write(buffer,0,n);
                }
                if(remaining!=0)throw new EOFException();
            }
            if(Build.VERSION.SDK_INT>=29){
                ContentValues ready=new ContentValues();
                ready.put(MediaStore.Images.Media.IS_PENDING,0);
                if(resolver.update(dest,ready,null,null)!=1)throw new IOException();
            }
            saved=true;
        }finally{
            if(!saved){
                if(Build.VERSION.SDK_INT>=29)resolver.delete(dest,null,null);
                else DocumentsContract.deleteDocument(resolver,dest);
            }
        }
    }
}
