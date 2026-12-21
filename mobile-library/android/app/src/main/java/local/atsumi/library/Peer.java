package local.atsumi.library;

import android.content.Context;
import android.util.Base64;
import android.os.Build;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.cert.*;
import javax.net.ssl.*;

final class Peer {
    private static final String STORE = "paired_pc";
    final String address, pin, token;
    final int port;
    final SSLSocketFactory sockets;

    Peer(JSONObject setup, String secret) throws Exception {
        address=setup.getString("address"); port=setup.getInt("port"); pin=setup.getString("pin"); token=secret;
        validate(address,port);
        if(!pin.matches("[a-f0-9]{64}")||!token.matches("[a-zA-Z0-9_-]{32,64}"))throw new IOException("연결 파일을 확인해 주세요.");
        byte[] expected=new byte[32];
        for(int i=0;i<32;i++)expected[i]=(byte)Integer.parseInt(pin.substring(i*2,i*2+2),16);
        X509TrustManager trust=new X509TrustManager(){
            public X509Certificate[] getAcceptedIssuers(){return new X509Certificate[0];}
            public void checkClientTrusted(X509Certificate[] chain,String type) throws CertificateException {throw new CertificateException();}
            public void checkServerTrusted(X509Certificate[] chain,String type)throws CertificateException{
                if(chain==null||chain.length==0)throw new CertificateException();
                chain[0].checkValidity();
                try{
                    if(!MessageDigest.isEqual(expected,MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded())))
                        throw new CertificateException("연결한 PC의 인증서와 다릅니다.");
                }catch(NoSuchAlgorithmException e){throw new CertificateException(e);}
            }
        };
        SSLContext ssl=SSLContext.getInstance("TLS");ssl.init(null,new TrustManager[]{trust},null);sockets=ssl.getSocketFactory();
    }
    HttpsURLConnection connect(String route,String method,String range)throws IOException{
        if(!route.startsWith("/")||route.startsWith("//")||route.indexOf('\\')>=0)throw new IOException();
        URL url=new URL("https",address,port,route);
        HttpsURLConnection c=(HttpsURLConnection)url.openConnection(Proxy.NO_PROXY);
        c.setSSLSocketFactory(sockets);c.setHostnameVerifier((name,session)->address.equals(name));
        c.setInstanceFollowRedirects(false);c.setConnectTimeout(5000);c.setReadTimeout(15000);
        c.setUseCaches(false);c.setRequestMethod(method);c.setRequestProperty("Authorization","Bearer "+token);
        c.setRequestProperty("Accept-Encoding","identity");if(range!=null)c.setRequestProperty("Range",range);
        return c;
    }
    static String readText(InputStream in,int limit)throws IOException{
        try(InputStream s=in;ByteArrayOutputStream out=new ByteArrayOutputStream()){
            byte[] buf=new byte[4096];int n;
            while((n=s.read(buf))!=-1){if(out.size()+n>limit)throw new IOException("응답이 너무 큽니다.");out.write(buf,0,n);}
            return out.toString("UTF-8");
        }
    }
    static Peer load(Context ctx){
        try{JSONObject s=new JSONObject(ctx.getSharedPreferences(STORE,0).getString("peer",""));return new Peer(s,s.getString("access"));}catch(Exception e){return null;}
    }
    static void validate(String address,int port)throws IOException{
        if (!address.matches("(10\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.).*") ||
            !address.matches("\\d{1,3}(\\.\\d{1,3}){3}") || port<1 || port>65535)throw new IOException("PC 주소를 확인해 주세요.");
        for(String part:address.split("\\.")) if(Integer.parseInt(part)>255)throw new IOException("잘못된 PC 주소");
    }
    // A person explicitly selected a new PC. Inspect only the public TLS
    // certificate. Deliberately abort this handshake before sending any data.
    // Registration then requires a pinned connection and matching numbers.
    static JSONObject identify(JSONObject endpoint)throws Exception{
        String address=endpoint.getString("address");int port=endpoint.getInt("port");
        validate(address,port);
        final X509Certificate[] leaf=new X509Certificate[1];
        SSLContext probe=SSLContext.getInstance("TLS");
        probe.init(null,new TrustManager[]{new X509TrustManager(){
            public X509Certificate[] getAcceptedIssuers(){return new X509Certificate[0];}
            public void checkClientTrusted(X509Certificate[] c,String t)throws CertificateException{throw new CertificateException();}
            public void checkServerTrusted(X509Certificate[] c,String t)throws CertificateException{
                if(c!=null&&c.length>0){c[0].checkValidity();leaf[0]=c[0];}
                throw new CertificateException("인증서 확인 전용");
            }
        }},null);
        try(SSLSocket socket=(SSLSocket)probe.getSocketFactory().createSocket()){
            socket.connect(new InetSocketAddress(address,port),3000);socket.setSoTimeout(3000);
            try{socket.startHandshake();}catch(SSLException expected){if(leaf[0]==null)throw expected;}
        }
        StringBuilder digest=new StringBuilder();
        for(byte b:MessageDigest.getInstance("SHA-256").digest(leaf[0].getEncoded()))
            digest.append(String.format(java.util.Locale.ROOT,"%02x",b&255));
        return new JSONObject(endpoint.toString()).put("pin",digest.toString());
    }
    JSONObject endpoint() throws Exception {
        return new JSONObject().put("v",1).put("address",address).put("port",port).put("pin",pin);
    }
    boolean sameEndpoint(Peer other) {
        return other!=null && pin.equals(other.pin) && address.equals(other.address) && port==other.port;
    }
    void save(Context ctx) throws Exception {
        String value=endpoint().put("access",token).toString();
        if(!ctx.getSharedPreferences(STORE,0).edit().putString("peer",value).commit())throw new IOException("연결을 저장할 수 없습니다.");
    }
    // Only health checks can trigger a move. No downloads or recording commands are replayed.
    int health() {
        HttpsURLConnection c=null;
        try{
            c=connect("/link/health","GET",null);
            c.setConnectTimeout(1500);c.setReadTimeout(2000);
            return c.getResponseCode();
        }catch(IOException e){return 0;}
        finally{if(c!=null)c.disconnect();}
    }
    static Peer request(JSONObject endpoint)throws Exception {
        byte[] nonce=new byte[32];new SecureRandom().nextBytes(nonce);
        return new Peer(endpoint,Base64.encodeToString(nonce,Base64.URL_SAFE|Base64.NO_WRAP|Base64.NO_PADDING));
    }
    String code()throws Exception{
        byte[] h=MessageDigest.getInstance("SHA-256").digest((pin+":"+token).getBytes(StandardCharsets.UTF_8));
        long n=java.nio.ByteBuffer.wrap(h).getInt()&0xffffffffL;
        return String.format(java.util.Locale.US,"%06d",n%1000000);
    }
    Peer exchange(String route)throws Exception {
        HttpsURLConnection c=connect(route,"POST",null);
        try {
            c.setRequestProperty("X-Atsumi-Device",android.net.Uri.encode(Build.MODEL));
            c.setDoOutput(true);c.setFixedLengthStreamingMode(0);
            c.getOutputStream().close();
            int status=c.getResponseCode();
            if(status==202)return null;
            if(status==409)throw new IOException("PC 설정에서 ‘휴대폰 추가’를 눌러 주세요.");
            if(status==410)throw new IOException("요청이 거절되었거나 만료됐습니다.");
            if(status==429)throw new IOException("요청이 많습니다. 잠시 후 다시 시도해 주세요.");
            if(status!=200)throw new IOException("PC의 연결 안내를 다시 확인해 주세요.");
            String access=new JSONObject(readText(c.getInputStream(),4096)).getString("access");
            return new Peer(endpoint(),access);
        }finally{c.disconnect();}
    }
}
