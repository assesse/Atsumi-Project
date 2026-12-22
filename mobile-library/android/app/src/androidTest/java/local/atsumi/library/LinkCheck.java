package local.atsumi.library;

import android.app.Instrumentation;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import org.json.JSONObject;

/**
 * Opt-in QA on a disposable emulator that already holds a real registration.
 * The normal path waits for production NSD. If that network blocks multicast,
 * the optional second phase provides just the resolved endpoint (never credentials).
 * Keep TLS, access checks, persistence, lifecycle and WebView on the production path.
 */
public final class LinkCheck extends Instrumentation {
    private Bundle args;
    private LibraryActivity home;
    private volatile String page;
    @Override public void onCreate(Bundle args){this.args=args;start();}
    private void check(boolean ok,String reason) throws Exception {
        if(!ok)throw new Exception(reason);
    }
    private String getState(LibraryApp app){
        String[] value=new String[1];
        runOnMainSync(()->value[0]=app.state);
        return value[0];
    }
    @Override public void onStart(){
        Bundle result=new Bundle();
        int code=0;
        try {
            check(android.os.Build.FINGERPRINT.contains("generic")||android.os.Build.MODEL.contains("sdk"),"emulator_required");
            check("isolated".equals(args.getString("profile")),"disposable_profile_required");
            if(args.containsKey("layout")){
                new LayoutCheck(this).verify(result,args.getString("layout"));
                finish(-1,result);
                return;
            }
            LibraryApp app=(LibraryApp)getTargetContext().getApplicationContext();
            Peer prior=Peer.load(app);
            check(prior!=null,"missing_registration");
            String ip=args.getString("address");
            int port=Integer.parseInt(args.getString("port"));
            Peer.validate(ip,port);
            boolean moved=!ip.equals(prior.address);
            result.putBoolean("address_changed",moved);
            result.putBoolean("port_changed",port!=prior.port);
            JSONObject endpoint=new JSONObject().put("address",ip).put("port",port);
            Peer target=new Peer(new JSONObject(endpoint.toString()).put("pin",prior.pin),prior.token);
            if("yes".equals(args.getString("enrollDisposable"))){
                JSONObject identified=Peer.identify(endpoint);
                check(!prior.pin.equals(identified.getString("pin")),"must_use_disposable_server");
                check(target.health()==0,"wrong_pc_accepted");
                Peer pending=Peer.request(identified);
                check(pending.exchange("/link/request")==null,"unapproved");
                Bundle challenge=new Bundle();challenge.putString("pairingNumber",pending.code());
                sendStatus(2,challenge);
                Peer temp=null;
                for(int count=0;count<25&&temp==null;count++){
                    SystemClock.sleep(900);temp=pending.exchange("/link/claim");
                }
                check(temp!=null&&temp.health()==200,"no_approval");
                check(Peer.load(app).token.equals(prior.token),"overwrote_prior_phone");
                result.putBoolean("mismatched_certificate_rejected",true);
                result.putBoolean("existing_phone_preferences_preserved",true);
                result.putString("result","approved_and_verified");
                finish(-1,result);
                return;
            }
            check(target.health()==200,"target_not_reachable");
            check(prior.pin.equals(Peer.identify(endpoint).getString("pin")),"identity_probe");
            Intent i=new Intent(app,LibraryActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            home=(LibraryActivity)startActivitySync(i);
            long end=SystemClock.elapsedRealtime()+20000;
            while(SystemClock.elapsedRealtime()<end){
                if("online".equals(getState(app))&&target.sameEndpoint(app.peer))break;
                SystemClock.sleep(250);
            }
            if(!target.sameEndpoint(app.peer)&&"yes".equals(args.getString("virtualWifi"))){
                check("searching".equals(getState(app)),"not_searching_wifi");
                try(EmulatorService service=new EmulatorService(app,target)){
                    service.publish();
                    end=SystemClock.elapsedRealtime()+26000;
                    while(app.peer.port!=service.port&&SystemClock.elapsedRealtime()<end)SystemClock.sleep(250);
                    Peer wifi=Peer.load(app);
                    boolean ok=wifi.port==service.port&&!wifi.address.equals(prior.address)
                        &&prior.token.equals(wifi.token)&&prior.pin.equals(wifi.pin)
                        &&"online".equals(getState(app))&&wifi.health()==200;
                    result.putBoolean("android_nsd_reconnected_over_virtual_wifi",ok);
                }
                runOnMainSync(app::restart);
                end=SystemClock.elapsedRealtime()+10000;
                while(!"searching".equals(getState(app))&&SystemClock.elapsedRealtime()<end)SystemClock.sleep(250);
            }
            boolean resolved=target.sameEndpoint(app.peer);
            result.putBoolean("automatic_without_injection",resolved&&"online".equals(getState(app)));
            if(!resolved&&"yes".equals(args.getString("supplyResolved"))){
                check("searching".equals(getState(app)),"not_searching");
                runOnMainSync(()->app.found("QA",endpoint));
                end=SystemClock.elapsedRealtime()+18000;
                while(!target.sameEndpoint(app.peer)&&SystemClock.elapsedRealtime()<end)SystemClock.sleep(200);
            }
            check(target.sameEndpoint(app.peer)&&"online".equals(getState(app)),"not_reconnected");
            Peer stored=Peer.load(app);
            check(target.sameEndpoint(stored)&&prior.token.equals(stored.token),"saved_registration_changed");
            check(stored.health()==200,"auth_health");
            result.putBoolean("credentials_unchanged",true);
            end=SystemClock.elapsedRealtime()+11000;
            while(SystemClock.elapsedRealtime()<end){
                runOnMainSync(()->home.web.evaluateJavascript(
                    "!!(document.getElementById('connect')?.textContent==='PC 연결됨'&&!document.body.innerText.includes('PC 연결을 확인하고 다시 시도해 주세요.'))",
                    v->page=v));
                SystemClock.sleep(400);
                if("true".equals(page))break;
            }
            check("true".equals(page),"stale_ui");
            result.putString("result","passed");code=-1;
        }catch(Throwable e){
            result.putString("result",e.getClass()==Exception.class?e.getMessage():e.getClass().getSimpleName());
        }
        finish(code,result);
    }
}
