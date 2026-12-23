const apiBaseUrl=(import.meta.env?.VITE_API_BASE_URL||'').replace(/\/+$/,'');
const apiUrl=path=>apiBaseUrl+(path.startsWith('/')?path:'/'+path);

export async function api(path,{token,method='GET',body,headers={},signal}={}){
  const response=await fetch(apiUrl(path),{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{}),signal});
  const data=await response.json().catch(()=>null);
  if(!response.ok)throw new Error(data?.error?.message||'Request failed ('+response.status+')');
  return data;
}
export async function track(orderId,token,signal,onData,onConnection){
  while(!signal.aborted){
    try{
      const response=await fetch(apiUrl('/api/orders/'+encodeURIComponent(orderId)+'/track'),{headers:{Authorization:'Bearer '+token},signal});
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
