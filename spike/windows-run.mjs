import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync,openSync,closeSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const read=p=>readFileSync(p,'utf8');
const port='127.0.0.1:35565';
const launch=(cmd,args,out,cwd='.')=>{
 const fd=openSync(out,'w');
 try{return spawn(cmd,args,{windowsHide:true,cwd,stdio:['pipe',fd,fd],env:{...process.env,TOKIO_WORKER_THREADS:'2',RAYON_NUM_THREADS:'2',MINE_AI_TRACE_MOVEMENT:'1'}})}
 finally{closeSync(fd)}
}
let p,v,t;
const timer=setTimeout(()=>{t?.kill();v?.kill();p?.kill();process.exit(1)},175000);
try{
 if(!read('pumpkin.toml').includes(port))throw Error('Expected the loopback-only spike configuration');
 p=launch(resolve('pumpkin.exe'),[],'server.log');
 v=launch('java.exe',['-Xmx540m','-XX:ActiveProcessorCount=2','-jar','via.jar','cli','--bind-address','127.0.0.1:35567','--backend-address',port],'proxy.log');
 for(let i=0;i<70;++i){
  if(read('server.log').includes('input is not a TTY')&&read('proxy.log').includes('Binding proxy server'))break;
  await sleep(300);
 }
 if(!read('pumpkin.toml').includes(port)||!read('proxy.log').includes('Binding proxy server')||p.exitCode!==null||v.exitCode!==null)throw Error('Startup failed');
 p.stdin.write('forceload add -16 -16 16 16\n');
 await sleep(3100);
 const source=read('repo/spike/pumpkin-trial.ts');
 writeFileSync('repo/pumpkin-trial.ts',source);
 writeFileSync('input','');
 t=launch('bun.exe',['pumpkin-trial.ts','bridge',...process.argv.slice(2)],'trial.log','repo');
 let offset=0;
 while(t.exitCode===null){
  const body=read('input');
  if(body.length>offset){p.stdin.write(body.slice(offset));offset=body.length}
  await sleep(7)
 }
 console.log(read('trial.log').split('\n').filter(l=>l.startsWith('RESULT')).map(l=>l.slice(0,155)));
 console.log(read('trial.log').split('\n').slice(-9).map(l=>l.slice(0,165)));
 if(t.exitCode!==0 || read('trial.log').split('\n').filter(l=>l.startsWith('RESULT')).length!==process.argv.length-2)process.exitCode=1;
}finally{
 v?.kill();p?.stdin.write('stop\n');await sleep(1300);if(p?.exitCode===null)p.kill();clearTimeout(timer)
}
