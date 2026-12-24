import { z } from 'zod';
import { coords,parse,fail } from './http.js';
const configSchema=z.object({
  riders:z.number().int().min(0).max(1000),restaurants:z.number().int().min(0).max(1000),
  customers:z.number().int().min(0).max(1000),near:coords,rider_capacity:z.number().int().min(1).max(10).default(2)
});
export function createEval(db,auth,config){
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
    return db.tx(async()=>({
      customer:await auth.addActor({role:'customer',name:'Demo Customer',location:{lat:13.0271,lng:80.2384}}),
      restaurant:await auth.addActor({role:'restaurant',name:'Tomato Kitchen',location:center}),
      rider:await auth.addActor({role:'rider',name:'Demo Rider',location:{lat:13.008,lng:80.221},capacity:2,online:true})
    }));
  }
  return {actors,demo};
}
