import { z } from 'zod';
import { coords,parse,fail } from './http.js';
const configSchema=z.object({
  riders:z.number().int().min(0).max(1000),restaurants:z.number().int().min(0).max(1000),
  customers:z.number().int().min(0).max(1000),near:coords,rider_capacity:z.number().int().min(1).max(10).default(2)
});
export function createEval(db,auth,config){
  async function demoActor({role,name,email,location,capacity=2,online=false}){
    let actor=await db.get('SELECT id,role,name,password_hash FROM actors WHERE email=$1',email);
    if(actor){
      if(actor.role!==role||actor.password_hash)fail(409,'DEMO_ACCOUNT_CONFLICT','Demo account conflicts with existing sandbox data');
      await db.run('UPDATE actors SET lat=$1,lng=$2 WHERE id=$3',location.lat,location.lng,actor.id);
      if(role==='rider'){
        const updated=await db.run(
          'UPDATE riders SET capacity=$1,lat=$2,lng=$3,last_seen=$4 WHERE id=$5',
          capacity,location.lat,location.lng,online?Date.now():null,actor.id
        );
        if(updated.changes===0)fail(500,'DEMO_DATA_INVALID','Demo rider data is incomplete');
      }
      return auth.actorResponse(actor);
    }
    return auth.addActor({role,name,email,location,capacity,online});
  }
  async function actors(body){
    if(!config.evalEnabled)fail(404,'NOT_FOUND','Evaluation hook disabled');
    const data=parse(configSchema,body);
    return db.tx(async()=>{
      const result={riders:[],restaurants:[],customers:[]};
      for(let i=0;i<data.riders;i++){
        // All initial positions near the requested point, with deterministic
        // small offsets to exercise nearest-rider selection.
        const location={lat:Math.max(-90,Math.min(90,data.near.lat+(i%10)*.00015)),lng:Math.max(-180,Math.min(180,data.near.lng+Math.floor(i/10)*.00015))};
        const a=await auth.addActor({role:'rider',name:'Rider '+(i+1),location,capacity:data.rider_capacity,online:true});
        result.riders.push({id:a.id,token:a.token,capacity:a.capacity});
      }
      for(let i=0;i<data.restaurants;i++){
        const a=await auth.addActor({role:'restaurant',name:'Tomato Kitchen '+(i+1),location:data.near});
        result.restaurants.push({id:a.id,token:a.token});
      }
      for(let i=0;i<data.customers;i++){
        const location={lat:Math.max(-90,Math.min(90,data.near.lat+.012)),lng:Math.max(-180,Math.min(180,data.near.lng+.009))};
        const a=await auth.addActor({role:'customer',name:'Customer '+(i+1),location});
        result.customers.push({id:a.id,token:a.token});
      }
      return result;
    });
  }
  async function demo(){
    if(!config.demoEnabled)fail(404,'NOT_FOUND','Demo mode disabled');
    const center={lat:13.0067,lng:80.2206};
    return db.tx(async()=>{
      await db.run("SELECT pg_advisory_xact_lock(hashtext('tomato-demo-actors')::bigint)");
      return {
        customer:await demoActor({
          role:'customer',name:'Demo Customer',email:'demo-customer@tomato.invalid',
          location:{lat:13.0271,lng:80.2384}
        }),
        restaurant:await demoActor({
          role:'restaurant',name:'Tomato Kitchen',email:'demo-restaurant@tomato.invalid',
          location:center
        }),
        rider:await demoActor({
          role:'rider',name:'Demo Rider',email:'demo-rider@tomato.invalid',
          location:{lat:13.008,lng:80.221},capacity:2,online:true
        })
      };
    });
  }
  return {actors,demo};
}
