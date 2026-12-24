const sandboxTokenPrefix='sandbox:';
const apiUrl=(path,sandbox=false)=>(sandbox?'/sandbox':'')+(path.startsWith('/')?path:'/'+path);

export async function api(path,{token,method='GET',body,headers={},signal,sandbox=false}={}){
  const isSandbox=sandbox||token?.startsWith(sandboxTokenPrefix);
  const bearerToken=token?.startsWith(sandboxTokenPrefix)?token.slice(sandboxTokenPrefix.length):token;
  const response=await fetch(apiUrl(path,isSandbox),{method,headers:{...(bearerToken?{Authorization:'Bearer '+bearerToken}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{}),signal});
  const data=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(data?.error?.message||'Request failed ('+response.status+')');
  return data;
}
export async function track(orderId,token,signal,onData,onConnection){
  const sandbox=token?.startsWith(sandboxTokenPrefix);
  const bearerToken=sandbox?token.slice(sandboxTokenPrefix.length):token;
  const path='/api/orders/'+encodeURIComponent(orderId)+'/track';
  while(!signal.aborted){
    try{
      const response=await fetch(apiUrl(path,sandbox),{headers:{Authorization:'Bearer '+bearerToken},signal});
      if(!response.ok)throw new Error('Tracking unavailable');
      onConnection(true);
      const reader=response.body.getReader(),decoder=new TextDecoder();
      let buffer='';
      while(!signal.aborted){
        const {value,done}=await reader.read();
        if(done)break;
        buffer+=decoder.decode(value,{stream:true});
        let index;
        while((index=buffer.indexOf('\n\n'))>=0){
          const frame=buffer.slice(0,index);buffer=buffer.slice(index+2);
          const payload=frame.split('\n').filter(s=>s.startsWith('data:')).map(s=>s.slice(5).trim()).join('\n');
          if(payload){try{onData(JSON.parse(payload));}catch{}}
        }
      }
    }catch(e){if(signal.aborted)return;}
    onConnection(false);
    if(!signal.aborted)await new Promise(r=>setTimeout(r,1500));
  }
}
