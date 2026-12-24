import { configFromEnv } from './config.js';
import { createSystem } from './app.js';
const config=configFromEnv();
const system=await createSystem(config);
const server=system.app.listen(config.port,'0.0.0.0',()=>console.log('Tomato API + dispatch worker listening on port '+config.port+' | /docs'));
let stopping=false;
function shutdown(){
  if(stopping)return;stopping=true;
  system.dispatch.stop();system.tracking.close();
  server.close(async()=>{await system.close();process.exit(0);});
  setTimeout(()=>process.exit(1),10000).unref();
}
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
