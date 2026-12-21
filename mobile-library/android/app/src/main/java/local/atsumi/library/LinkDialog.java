package local.atsumi.library;

import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.*;
import com.google.zxing.integration.android.IntentIntegrator;
import org.json.JSONObject;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;

final class LinkDialog {
    final LibraryActivity ui;
    final LibraryApp app;
    final ExecutorService worker;
    final Handler timer=new Handler(Looper.getMainLooper());
    AlertDialog active;
    PcScan scan;
    int attempt;
    private TextView connectionStatus;
    void updateConnectionStatus(){
        if(connectionStatus==null)return;
        String message;
        if(app.peer==null)message="PC 설정 → 모바일 연결 → 휴대폰 추가";
        else switch(app.state){
            case "online":message="연결됨";break;
            case "revoked":message="등록 해제됨 · PC에서 다시 승인하세요.";break;
            case "saveFailed":message="연결 정보를 저장하지 못했습니다.";break;
            default:message="다시 연결 중…";
        }
        connectionStatus.setText(message);
    }
    LinkDialog(LibraryActivity ui,ExecutorService worker){
        this.ui=ui;this.worker=worker;this.app=(LibraryApp)ui.getApplication();
    }
    void close(){
        attempt++;connectionStatus=null;timer.removeCallbacksAndMessages(null);
        if(scan!=null){scan.stop();scan=null;}
        if(active!=null){active.dismiss();active=null;}
    }
    void show(){
        close();
        final LinearLayout rows=new LinearLayout(ui);
        rows.setOrientation(LinearLayout.VERTICAL);
        int space=(int)(16*ui.getResources().getDisplayMetrics().density);
        rows.setPadding(space,space,space,space);
        TextView status=new TextView(ui);
        final boolean registered=app.peer!=null;
        connectionStatus=status;
        updateConnectionStatus();
        status.setTextSize(15);
        status.setPadding(0,0,0,space/2);
        rows.addView(status);
        ScrollView list=new ScrollView(ui);list.addView(rows);
        final AlertDialog panel=new AlertDialog.Builder(ui).setTitle("PC 연결").setView(list)
            .setPositiveButton("QR 코드 스캔",(d,w)->new IntentIntegrator(ui)
                .setDesiredBarcodeFormats(IntentIntegrator.QR_CODE).setPrompt("PC에 표시된 연결 QR 코드를 스캔하세요.")
                .setOrientationLocked(false).setBeepEnabled(false).initiateScan())
            .setNeutralButton("파일 선택",(d,w)->ui.startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .setType("*/*").addCategory(Intent.CATEGORY_OPENABLE),7))
            .setNegativeButton("닫기",null).create();
        final Set<String> found=new HashSet<>();
        scan=new PcScan(ui,(name,endpoint)->{
            if(!panel.isShowing()||!found.add(endpoint.toString()))return;
            Button b=new Button(ui);b.setAllCaps(false);
            b.setText(name);b.setContentDescription(name+" 연결");
            b.setOnClickListener(v->{
                close();int id=attempt;
                worker.execute(()->{
                    try{
                        JSONObject identified=Peer.identify(endpoint);
                        timer.post(()->{if(id==attempt&&!ui.isDestroyed())choose(identified,false);});
                    }catch(Exception e){fail(id,e);}
                });
            });
            rows.addView(b);
            if(!registered)status.setText("연결할 PC를 선택하세요.");
        });
        panel.setOnDismissListener(d->{if(active==panel){connectionStatus=null;scan.stop();scan=null;active=null;app.restart();}});
        active=panel;panel.show();scan.start();
    }
    void parse(String raw){
        if(raw!=null&&raw.length()<=4096){
            try{
                JSONObject endpoint=new JSONObject(raw);
                new Peer(endpoint,endpoint.getString("invite"));
                new AlertDialog.Builder(ui).setTitle("PC 연결").setMessage("지금 확인한 PC의 보관함에 연결할까요?")
                    .setPositiveButton("연결",(d,w)->choose(endpoint,true)).setNegativeButton("취소",null).show();
                return;
            }catch(Exception ignored){}
        }
        message("아츠미의 연결 QR 코드 또는 파일을 확인해 주세요.");
    }
    void message(String text){
        if(!ui.isDestroyed())Toast.makeText(ui,text,Toast.LENGTH_LONG).show();
    }
    void choose(JSONObject endpoint,boolean invite){
        close();
        final int id=attempt;
        Peer saved=app.peer;
        if(saved!=null&&saved.pin.equals(endpoint.optString("pin"))){
            worker.execute(()->{
                try{
                    Peer candidate=new Peer(endpoint,saved.token);
                    int status=candidate.health();
                    timer.post(()->{
                        if(id!=attempt)return;
                        if(status==200||status==404)complete(candidate,id);
                        else if(status==401)begin(endpoint,invite);
                        else message("기존 등록은 유지됩니다. PC의 공유 상태를 확인해 주세요.");
                    });
                }catch(Exception e){timer.post(()->message("PC 정보를 확인해 주세요."));}
            });
        }else begin(endpoint,invite);
    }
    void begin(JSONObject endpoint,boolean invite){
        final int id=attempt;
        worker.execute(()->{
            try{
                if(invite){
                    Peer result=new Peer(endpoint,endpoint.getString("invite")).exchange("/pair");
                    timer.post(()->complete(result,id));
                }else{
                    Peer pending=Peer.request(endpoint);
                    pending.exchange("/link/request");
                    String code=pending.code();
                    timer.post(()->waitForPc(pending,code,id));
                }
            }catch(Exception e){fail(id,e);}
        });
    }
    void waitForPc(Peer pending,String code,int id){
        if(id!=attempt||ui.isDestroyed())return;
        TextView number=new TextView(ui);
        number.setText(code.substring(0,3)+"  "+code.substring(3));
        number.setTextSize(34);number.setTypeface(Typeface.MONOSPACE,Typeface.BOLD);
        number.setTextAlignment(View.TEXT_ALIGNMENT_CENTER);number.setPadding(0,32,0,32);
        active=new AlertDialog.Builder(ui).setTitle("연결 번호 확인")
            .setMessage("PC에 같은 번호가 표시되면 PC에서 승인하세요.").setView(number)
            .setNegativeButton("취소",(d,w)->close()).setOnCancelListener(d->close()).show();
        poll(pending,id,130);
    }
    void poll(Peer pending,int id,int left){
        timer.postDelayed(()->{
            if(id!=attempt||ui.isDestroyed())return;
            if(left==0){close();message("요청 시간이 지났습니다.");return;}
            worker.execute(()->{
                try{
                    Peer result=pending.exchange("/link/claim");
                    timer.post(()->{
                        if(id!=attempt)return;
                        if(result==null)poll(pending,id,left-1);else complete(result,id);
                    });
                }catch(Exception e){fail(id,e);}
            });
        },1300);
    }
    void fail(int id,Exception e){
        timer.post(()->{
            if(id!=attempt||ui.isDestroyed())return;
            close();
            String text=e.getMessage();
            message(text!=null&&text.matches("^(PC|요청|연결).*")?text:"같은 네트워크와 PC의 공유 상태를 확인해 주세요.");
        });
    }
    void complete(Peer result,int id){
        if(id!=attempt||ui.isDestroyed())return;
        try{
            if(result==null)throw new IllegalStateException();
            result.save(ui);
            close();app.connected(result);ui.web.reload();message("PC에 연결됐습니다.");
        }catch(Exception e){message("연결 정보를 저장하지 못했습니다.");}
    }
}
