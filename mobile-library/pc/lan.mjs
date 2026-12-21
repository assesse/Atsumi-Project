import os from 'node:os';
import net from 'node:net';
import mdns from 'multicast-dns';

const ipNumber=s=>s.split('.').reduce((a,b)=>(a<<8)|Number(b),0);
const local=ip=>net.isIPv4(ip)&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
export function onLan(lan,ip){
  if(!lan||!net.isIPv4(ip)||!lan.netmask||ipNumber(lan.netmask)===0)return false;
  return (ip.startsWith('127.')?lan.address.startsWith('127.'):local(ip))
    && ((ipNumber(ip)^ipNumber(lan.address))&ipNumber(lan.netmask))===0;
}

// Automatic mode stays on private, non-tunnel adapters. Explicit local binding is useful for tests.
export function chooseLan(requested='auto',interfaces=os.networkInterfaces()){
  const list=Object.entries(interfaces).flatMap(([name,rows])=>
    rows.filter(row=>row.family==='IPv4'&&ipNumber(row.netmask)!==0)
      .map(row=>({...row,name})));
  if(requested!=='auto')return list.find(row=>row.address===requested&&(local(requested)||requested==='127.0.0.1'));
  const candidates=list.filter(row=>!row.internal&&local(row.address)&&
    !/vpn|wsl|tailscale|virtual|vEthernet|vmware|docker|loopback|bluetooth|wireguard|tunnel|zerotier|hamachi|hyper-v/i.test(row.name));
  return candidates.find(row=>/ethernet|이더넷|wi-?fi|무선|wlan/i.test(row.name))||candidates[0];
}

export const type='_atsumi._tcp.local';
export function announce(lan,port,name=os.hostname()){
  if(lan.internal)return {close(){}};
  const suffix=lan.address.replaceAll('.','-'),host='atsumi-'+suffix+'.local';
  const label=name.replace(/[^\p{L}\p{N}_ -]/gu,'').slice(0,15)||'PC';
  const service=label+'-'+suffix+'.'+type;
  const answers=[
    {name:type,type:'PTR',data:service},
    {name:service,type:'SRV',flush:true,data:{priority:0,weight:0,port,target:host}},
    {name:service,type:'TXT',flush:true,data:['v=1','pc='+label]},
    {name:host,type:'A',flush:true,data:lan.address},
  ];
  const names=new Set(answers.map(a=>a.name.toLowerCase()));
  const socket=mdns({interface:lan.address,bind:'0.0.0.0',ttl:255});
  let closed=false,ready=false,last=0,second;
  function send(ttl=30,cb){
    const payload=answers.map(a=>({...a,ttl}));
    socket.respond({answers:payload},cb);
  }
  socket.on('error',()=>{ready=false;});
  socket.on('ready',()=>{
    if(closed)return;
    ready=true;send();second=setTimeout(()=>{if(!closed)send();},1000);
  });
  socket.on('query',(q,remote)=>{
    if(closed||!onLan(lan,remote.address)||Date.now()-last<100)return;
    if(q.questions?.some(item=>names.has(item.name.toLowerCase()))){last=Date.now();send();}
  });
  return {
    get available(){return ready;},
    close(){
      if(closed)return;
      closed=true;clearTimeout(second);
      const end=()=>{try{socket.destroy();}catch{}};
      if(ready)send(0,end);else end();
    }
  };
}

function listen(server,address,port){
  return new Promise((resolve,reject)=>{
    const fail=e=>{server.off('listening',done);reject(e);};
    const done=()=>{server.off('error',fail);resolve();};
    server.once('error',fail).once('listening',done);
    server.listen({port,host:address,exclusive:true});
  });
}

export function createListener(server,{requested,port,reset,pick=chooseLan,publish=announce}){
  let lan,ad,running,stopped=false;
  async function unbind(){
    ad?.close();ad=undefined;lan=undefined;reset();
    if(server.listening){
      const closed=new Promise(resolve=>server.close(resolve));
      server.closeAllConnections();await closed;
    }
  }
  async function update(){
    const next=pick(requested);
    if(next?.address===lan?.address&&next?.netmask===lan?.netmask&&server.listening)return;
    if(lan)await unbind();
    if(!next||stopped)return;
    try{await listen(server,next.address,port);}
    catch(e){
      if(requested!=='auto'||!['EADDRINUSE','EACCES'].includes(e.code))throw e;
      try{await listen(server,next.address,47632);}
      catch(second){
        if(!['EADDRINUSE','EACCES'].includes(second.code))throw second;
        await listen(server,next.address,0);
      }
    }
    lan=next;ad=publish(lan,server.address().port);
  }
  return {
    get lan(){return lan;},
    status(){return {address:lan?.address??null,port:server.address()?.port??null,discoverable:ad?.available===true};},
    refresh(){return running??=update().finally(()=>{running=undefined;});},
    async close(){stopped=true;await running?.catch(()=>{});await unbind();}
  };
}
