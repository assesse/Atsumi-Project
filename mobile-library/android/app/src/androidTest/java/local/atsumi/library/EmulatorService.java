package local.atsumi.library;

import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import java.io.*;
import java.net.*;
import java.util.concurrent.*;

/**
 * A disposable emulator's virtual Wi-Fi may not carry the host LAN's multicast.
 * Publish the QA companion on that Wi-Fi through Android's own NSD. Only this
 * emulator can connect. The TLS endpoints are the installed app and the original
 * verified PC server, so the fixture never handles an HTTP request or access key.
 */
final class EmulatorService implements AutoCloseable, NsdManager.RegistrationListener {
    private final NsdManager nsd;
    private final ServerSocket server;
    private final ExecutorService workers=Executors.newFixedThreadPool(6);
    private final CountDownLatch ready=new CountDownLatch(1);
    private volatile boolean registered;
    final int port;
    EmulatorService(LibraryApp app,Peer verified) throws Exception {
        nsd=app.getSystemService(NsdManager.class);
        server=new ServerSocket(0,4,InetAddress.getByName("0.0.0.0"));
        port=server.getLocalPort();
        workers.execute(()->{
            while(!server.isClosed()){
                try{
                    Socket inbound=server.accept();
                    if(!inbound.getInetAddress().equals(inbound.getLocalAddress())){
                        inbound.close();continue;
                    }
                    workers.execute(()->{
                        try(Socket source=inbound; Socket destination=new Socket()){
                            destination.connect(new InetSocketAddress(verified.address,verified.port),2000);
                            source.setSoTimeout(8000);destination.setSoTimeout(8000);
                            workers.execute(()->copy(destination,source));
                            copy(source,destination);
                        }catch(IOException ignored){}
                    });
                }catch(IOException ignored){break;}
            }
        });
    }
    void publish()throws Exception{
        NsdServiceInfo service=new NsdServiceInfo();
        service.setServiceName("Atsumi test");
        service.setServiceType("_atsumi._tcp.");
        service.setAttribute("pc","Atsumi test");service.setAttribute("v","1");service.setPort(port);
        nsd.registerService(service,NsdManager.PROTOCOL_DNS_SD,this);
        if(!ready.await(8,TimeUnit.SECONDS)||!registered)throw new Exception("nsd_publish");
    }
    static void copy(Socket a,Socket b){
        try{
            byte[] bytes=new byte[16384];int n;
            InputStream in=a.getInputStream();OutputStream out=b.getOutputStream();
            while((n=in.read(bytes))!=-1)out.write(bytes,0,n);
            b.shutdownOutput();
        }catch(IOException ignored){}
    }
    public void onServiceRegistered(NsdServiceInfo info){registered=true;ready.countDown();}
    public void onRegistrationFailed(NsdServiceInfo info,int code){ready.countDown();}
    public void onUnregistrationFailed(NsdServiceInfo info,int code){}
    public void onServiceUnregistered(NsdServiceInfo info){}
    public void close()throws Exception{
        try{if(registered)nsd.unregisterService(this);}
        finally{server.close();workers.shutdownNow();}
    }
}
