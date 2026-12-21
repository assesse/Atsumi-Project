package local.atsumi.library;

import android.app.Activity;
import android.app.AlertDialog;
import android.net.Uri;
import android.os.Bundle;
import android.view.WindowManager;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.BaseDataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.ui.PlayerView;
import java.io.IOException;
import java.io.InputStream;
import javax.net.ssl.HttpsURLConnection;

@UnstableApi
public final class Player extends Activity {
    static boolean validRoute(String route){return route!=null&&route.matches("/(media/[a-f0-9]{64}|hls/[a-f0-9]{64}/asset-[a-f0-9-]{36}\\.m3u8)");}
    private ExoPlayer player;
    private long position;
    @Override public void onCreate(Bundle state){
        super.onCreate(state);
        Peer peer=Peer.load(this);
        java.util.ArrayList<String> routes=getIntent().getStringArrayListExtra("routes");
        if(routes==null){routes=new java.util.ArrayList<>();routes.add(getIntent().getStringExtra("route"));}
        if(peer==null||routes.isEmpty()||routes.size()>1000){finish();return;}
        for(String route:routes)if(!validRoute(route)){finish();return;}
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if(state!=null)position=state.getLong("position");
        DefaultMediaSourceFactory sources=new DefaultMediaSourceFactory(()->new LibrarySource(peer,(LibraryApp)getApplication()));
        player=new ExoPlayer.Builder(this).setMediaSourceFactory(sources).build();
        PlayerView view=new PlayerView(this);view.setPlayer(player);view.setControllerShowTimeoutMs(2400);setContentView(view);
        player.addListener(new androidx.media3.common.Player.Listener(){
            @Override public void onRenderedFirstFrame(){android.util.Log.i("AtsumiPlayback","first video frame presented");}
            @Override public void onPositionDiscontinuity(androidx.media3.common.Player.PositionInfo old,androidx.media3.common.Player.PositionInfo next,int reason){
                if(reason==androidx.media3.common.Player.DISCONTINUITY_REASON_SEEK)android.util.Log.i("AtsumiPlayback","seek to ms="+next.positionMs);
            }
            @Override public void onPlayerError(PlaybackException e){
                android.util.Log.w("AtsumiPlayback",e.getErrorCodeName());
                if(!isFinishing())new AlertDialog.Builder(Player.this).setTitle("재생할 수 없습니다").setMessage("PC 연결과 영상 형식을 확인해 주세요.").setPositiveButton("닫기",(d,w)->finish()).show();
            }
        });
        java.util.ArrayList<MediaItem> playlist=new java.util.ArrayList<>();
        for(String route:routes){
            MediaItem.Builder item=new MediaItem.Builder().setUri("https://"+peer.address+":"+peer.port+route);
            if(route.endsWith(".m3u8"))item.setMimeType(MimeTypes.APPLICATION_M3U8);
            playlist.add(item.build());
        }
        int index=state==null?0:Math.min(playlist.size()-1,state.getInt("index"));
        player.setMediaItems(playlist,index,position);player.prepare();player.play();
    }
    @Override protected void onPause(){if(player!=null)player.pause();super.onPause();}
    @Override protected void onDestroy(){if(player!=null)player.release();super.onDestroy();}
    @Override public void onSaveInstanceState(Bundle state){if(player!=null){state.putLong("position",player.getCurrentPosition());state.putInt("index",player.getCurrentMediaItemIndex());}super.onSaveInstanceState(state);}

    static final class LibrarySource extends BaseDataSource {
        final Peer peer;
        HttpsURLConnection connection;
        InputStream stream; Uri uri; boolean started;
        final LibraryApp library;
        LibrarySource(Peer peer, LibraryApp library){super(true);this.peer=peer;this.library=library;}
        @Override public long open(DataSpec spec)throws IOException{
            transferInitializing(spec);
            Uri u=spec.uri;
            String route=u.getEncodedPath();
            if(!"https".equals(u.getScheme())||!peer.address.equals(u.getHost())||u.getPort()!=peer.port||u.getUserInfo()!=null||u.getQuery()!=null||route==null||
               !route.matches("/(media/[a-f0-9]{64}|hls/[a-f0-9]{64}/asset-[a-f0-9-]{36}\\.(m3u8|mp4|m4s|aac|ts))"))throw new IOException("허용되지 않은 보관함 주소");
            String range=null;
            if(spec.position!=0||spec.length!=C.LENGTH_UNSET){
                range="bytes="+spec.position+"-"+(spec.length==C.LENGTH_UNSET?"":Long.toString(spec.position+spec.length-1));
            }
            Peer live=library.peer;
            if(live==null||!peer.pin.equals(live.pin)||!peer.token.equals(live.token))throw new IOException("연결된 PC가 변경됐습니다.");
            connection=live.connect(route,"GET",range);
            try{
                int code=connection.getResponseCode();
                if(range==null?code!=200:code!=206)throw new IOException("HTTP "+code);
                if(range!=null){
                    String cr=connection.getHeaderField("Content-Range");
                    if(cr==null||!cr.startsWith("bytes "+spec.position+"-"))throw new IOException("잘못된 파일 범위");
                }
                long length=connection.getContentLengthLong();
                if(spec.length!=C.LENGTH_UNSET&&length!=spec.length)throw new IOException("파일 길이 변경");
                stream=connection.getInputStream();uri=u;started=true;transferStarted(spec);
                return length;
            }catch(IOException e){connection.disconnect();connection=null;throw e;}
        }
        @Override public int read(byte[] buf,int off,int size)throws IOException{
            if(size==0)return 0;
            int read=stream.read(buf,off,size);if(read>0)bytesTransferred(read);return read;
        }
        @Override public Uri getUri(){return uri;}
        @Override public void close()throws IOException{
            try{if(stream!=null)stream.close();}finally{
                if(connection!=null)connection.disconnect();connection=null;stream=null;uri=null;
                if(started){started=false;transferEnded();}
            }
        }
    }
}
