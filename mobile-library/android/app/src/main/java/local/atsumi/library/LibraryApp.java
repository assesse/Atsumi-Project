package local.atsumi.library;

import android.app.Activity;
import android.app.Application;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONObject;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** A single foreground monitor is shared by the library, site and playback activities. */
public final class LibraryApp extends Application implements Application.ActivityLifecycleCallbacks {
    private final Handler main=new Handler(Looper.getMainLooper());
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private int visible,generation,misses;
    private boolean checking;
    private final java.util.ArrayDeque<JSONObject> candidates=new java.util.ArrayDeque<>();
    private PcScan scan;
    private LibraryActivity home;
    private ConnectivityManager network;
    private final Runnable probe=()->check(null);
    private final ConnectivityManager.NetworkCallback changed=new ConnectivityManager.NetworkCallback(){
        @Override public void onAvailable(Network n){main.post(()->restart());}
        @Override public void onLost(Network n){main.post(()->restart());}
    };
    volatile Peer peer;
    String state="idle";
    @Override public void onCreate(){
        super.onCreate();peer=Peer.load(this);registerActivityLifecycleCallbacks(this);
        network=getSystemService(ConnectivityManager.class);
    }
    public void onActivityStarted(Activity a){
        if(a instanceof LibraryActivity)home=(LibraryActivity)a;
        if(++visible==1){
            try{network.registerDefaultNetworkCallback(changed);}catch(RuntimeException ignored){}
            restart();
        }
        if(home!=null)home.connectionChanged(state);
    }
    public void onActivityStopped(Activity a){
        if(home==a)home=null;
        if(--visible==0){
            try{network.unregisterNetworkCallback(changed);}catch(RuntimeException ignored){}
            stop();
        }
    }
    public void onActivityCreated(Activity a,Bundle b){}
    public void onActivityResumed(Activity a){}
    public void onActivityPaused(Activity a){}
    public void onActivityDestroyed(Activity a){}
    public void onActivitySaveInstanceState(Activity a,Bundle b){}
    void connected(Peer next){
        peer=next;misses=0;update("online");restart();
    }
    private void update(String next){
        state=next;if(home!=null)home.connectionChanged(next);
    }
    private void stopScan(){if(scan!=null){scan.stop();scan=null;}}
    private void stop(){
        main.removeCallbacks(probe);generation++;checking=false;candidates.clear();stopScan();
    }
    void restart(){
        stop();misses=0;
        if(visible>0&&peer!=null)main.postDelayed(probe,160);
    }
    void failed(){
        main.post(()->{if(!checking&&visible>0&&peer!=null){main.removeCallbacks(probe);main.post(probe);}});
    }
    private void discover(){
        stopScan();
        scan=new PcScan(this,this::found);
        scan.start();
    }
    void found(String name,JSONObject endpoint){
        if(peer!=null&&"searching".equals(state))check(endpoint);
    }
    private void check(JSONObject endpoint){
        final Peer saved=peer;
        if(visible<=0||saved==null)return;
        if(checking){if(endpoint!=null&&candidates.size()<12)candidates.add(endpoint);return;}
        final int revision=generation;
        checking=true;main.removeCallbacks(probe);
        worker.execute(()->{
            Peer target=saved;
            int checked=0;
            try{
                if(endpoint!=null)target=new Peer(endpoint.put("pin",saved.pin),saved.token);
                checked=target.health();
                // Some access points filter multicast. Check the two known
                // service ports at the last address, using the stored pin only.
                if(endpoint==null&&checked==0){
                    for(int port:new int[]{47631,47632}){
                        if(port==saved.port)continue;
                        Peer alternate=new Peer(saved.endpoint().put("port",port),saved.token);
                        if(alternate.health()==200){target=alternate;checked=200;break;}
                    }
                }
            }catch(Exception ignored){}
            final Peer candidate=target;
            final int status=checked;
            main.post(()->{
                if(generation!=revision||saved!=peer)return;
                checking=false;
                if(status==200||status==404&&candidate.sameEndpoint(saved)){
                    // Old services answer 404 after authentication. Never migrate on 404.
                    if(!candidate.sameEndpoint(saved)){
                        if(!"searching".equals(state))update("searching");
                        try{candidate.save(this);peer=candidate;}
                        catch(Exception e){update("saveFailed");main.postDelayed(probe,5000);return;}
                    }
                    misses=0;stopScan();update("online");main.postDelayed(probe,15000);
                }else if(status==401){
                    stopScan();update("revoked");main.postDelayed(probe,30000);
                }else{
                    update("searching");
                    if(!candidates.isEmpty()){check(candidates.remove());return;}
                    if(scan==null||(endpoint==null&&++misses%3==0))discover();
                    main.postDelayed(probe,misses<4?3000:9000);
                }
                candidates.clear();
            });
        });
    }
}
