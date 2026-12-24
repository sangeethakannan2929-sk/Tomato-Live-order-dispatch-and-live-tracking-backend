export function createPglitePool(database,{closeOnEnd=true}={}){
  let tail=Promise.resolve();
  async function acquire(){
    const previous=tail;
    let release;
    tail=new Promise(resolve=>{release=resolve;});
    await previous;
    return release;
  }
  return {
    async query(sql,params){
      const release=await acquire();
      try{return await database.query(sql,params);}
      finally{release();}
    },
    async connect(){
      const release=await acquire();
      let released=false;
      return {
        query:(sql,params)=>database.query(sql,params),
        release(){
          if(released)return;
          released=true;
          release();
        }
      };
    },
    end:()=>closeOnEnd?database.close():Promise.resolve()
  };
}
