package local.atsumi.library;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONObject;
import java.net.Inet4Address;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.function.BiConsumer;

/** Only private IPv4 endpoints offered by the companion. A DNS record never authorizes a PC. */
final class PcScan implements NsdManager.DiscoveryListener {
    private final NsdManager manager;
    private final android.net.wifi.WifiManager wifi;
    private android.net.wifi.WifiManager.MulticastLock listening;
    private final Runnable release=()->{
        if(listening!=null&&listening.isHeld())listening.release();
        listening=null;
    };
    private final Handler main=new Handler(Looper.getMainLooper());
    private final BiConsumer<String,JSONObject> found;
    private final ArrayDeque<NsdServiceInfo> queued=new ArrayDeque<>();
    private boolean active,resolving,started;
    PcScan(Context context,BiConsumer<String,JSONObject> found) {
        manager=context.getSystemService(NsdManager.class);
        wifi=context.getApplicationContext().getSystemService(android.net.wifi.WifiManager.class);
        this.found=found;
    }
    void start(){
        if(active)return;
        active=true;
        // Only request Wi-Fi multicast while looking for the companion. Avoid
        // keeping the radio awake indefinitely if the PC is powered off.
        try{
            if(wifi!=null){
                listening=wifi.createMulticastLock("Atsumi:PC");
                listening.setReferenceCounted(false);listening.acquire();
                main.postDelayed(release,9000);
            }
        }catch(RuntimeException ignored){}
        try{manager.discoverServices("_atsumi._tcp.",NsdManager.PROTOCOL_DNS_SD,this);}
        catch(RuntimeException e){stop();}
    }
    void stop(){
        active=false;queued.clear();main.removeCallbacks(release);release.run();
        if(started){started=false;try{manager.stopServiceDiscovery(this);}catch(RuntimeException ignored){}}
    }
    public void onDiscoveryStarted(String type){main.post(()->{started=true;if(!active)stop();});}
    public void onDiscoveryStopped(String type){}
    public void onStopDiscoveryFailed(String type,int code){}
    public void onStartDiscoveryFailed(String type,int code){main.post(this::stop);}
    public void onServiceLost(NsdServiceInfo info){}
    public void onServiceFound(NsdServiceInfo info){
        main.post(()->{if(active&&queued.size()<16){queued.offer(info);resolveNext();}});
    }
    // Older Android versions allow a single outstanding resolution per NSD client.
    private void resolveNext(){
        if(!active||resolving||queued.isEmpty())return;
        resolving=true;
        try{manager.resolveService(queued.remove(),new NsdManager.ResolveListener(){
            public void onResolveFailed(NsdServiceInfo i,int code){main.post(()->finish(null));}
            public void onServiceResolved(NsdServiceInfo i){main.post(()->finish(i));}
        });}catch(RuntimeException e){finish(null);}
    }
    private void finish(NsdServiceInfo i){
        resolving=false;
        if(!active)return;
        try{
            if(i==null||!(i.getHost() instanceof Inet4Address))return;
            String address=i.getHost().getHostAddress();
            Peer.validate(address,i.getPort());
            byte[] title=i.getAttributes().get("pc");
            String name=title==null?"PC":new String(title,StandardCharsets.UTF_8);
            if(!name.matches("[\\p{L}\\p{M}\\p{N} _-]{1,32}"))name="PC";
            JSONObject endpoint=new JSONObject().put("address",address).put("port",i.getPort());
            found.accept(name,endpoint);
        }catch(Exception ignored){}finally{resolveNext();}
    }
}
