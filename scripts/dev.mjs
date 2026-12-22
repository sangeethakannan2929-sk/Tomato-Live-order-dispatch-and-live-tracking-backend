import { spawn } from 'node:child_process';
const children=[
  spawn(process.execPath,['--env-file-if-exists=.env','--watch','server/index.js'],{stdio:'inherit'}),
  spawn(process.execPath,['node_modules/vite/bin/vite.js','--config','frontend/vite.config.js'],{stdio:'inherit'})
];
let closing=false;
function stop(code=0){if(closing)return;closing=true;for(const c of children)c.kill();setTimeout(()=>process.exit(code),400);}
for(const c of children)c.on('exit',code=>stop(code??0));
process.on('SIGINT',()=>stop());process.on('SIGTERM',()=>stop());
