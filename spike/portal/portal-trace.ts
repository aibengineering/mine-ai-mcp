import { loadRunCatalog } from './mine-labs/src/scenario/catalog.ts';
import { runScenarioTrial } from './mine-labs/src/trial/run.ts';
import { MinecraftServer,prepareWorldDir } from './mine-labs/src/server/server.ts';
import { PumpkinConsole,pumpkinCommand } from './mine-labs/src/server/pumpkin-console.ts';
import { pumpkinRuntime,configurePumpkin } from './mine-labs/src/server/pumpkin.ts';
import { writeDatapack } from './mine-labs/src/scenario/compile.ts';
import {offlinePlayerUuid} from './mine-labs/src/server/operator-policy.ts';
import { mkdir,rename,copyFile,readFile } from 'node:fs/promises';
import { createWriteStream,openSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
const [mode,id,portString,extra]=process.argv.slice(2);
const base=resolve('..'),root=join(base,'portal-lab',id),port=Number(portString);
const isPumpkin=mode==='native'||mode==='wasm', proxy=mode==='native'||mode==='vanilla26';
const realVersion=mode==='vanilla21'?'1.21.4':'26.4';
const {scenarios}=await loadRunCatalog(['tests/minecraft/scenarios/portal/end-portal-course.yaml']);
const scenario=scenarios[0].scenario;
if(extra?.includes('ticks'))scenario.client.args.unshift('--preload',join(base,'portal-ticks.cjs'));
await mkdir(root,{recursive:true});
const file=createWriteStream(join(root,'trace.log'));
const log=(s:string)=>{file.write(new Date().toISOString()+' '+s+'\n');if (/^PROBE |^RESULT |^run error|^server ready|^CHECK |^TRACE |reported (failed|succeeded)|activate_portal succeeded/.test(s)) console.log(s.slice(0,215))};
const cfg={host:'127.0.0.1',worldDir:join(root,'world'),version:realVersion,worldType:'flat',seed:8675309,gamePort:port,operators:[],maxPlayers:10,structures:false};
let srv,via,pump;
try{
 await prepareWorldDir(cfg.worldDir);
 if(mode==='vanilla26') await Bun.write(join(root,'whitelist.json'),JSON.stringify([{name:'EndVisitor',uuid:offlinePlayerUuid('EndVisitor')}]));
 if(isPumpkin)await writeDatapack(scenario,cfg.worldDir);
 if(mode==='native'){
   const runtime=await pumpkinRuntime(log);
   await configurePumpkin(root,cfg,runtime.wasm);
   await rename(join(root,'plugins','pumpkinvia.wasm'),join(root,'disabled.wasm'));
   pump=spawn(runtime.executable,[],{cwd:root,windowsHide:true,env:{...process.env,TOKIO_WORKER_THREADS:'2',RAYON_NUM_THREADS:'2'}});
   const channel=new PumpkinConsole(pump.stdin,pump.stdout,log);
   pump.stderr.on('data',d=>log(String(d)));
   await channel.command('list');
   srv={...cfg,rcon:channel,operatorNames:[],backend:'pumpkin'};
 }else{
   srv=await MinecraftServer.create({backend:isPumpkin?'pumpkin':'vanilla',version:realVersion,root,preferPort:port,worldType:'flat',seed:cfg.seed,log});
   await srv.start();
 }
 const ch=srv.rcon;
 if(mode==='vanilla26'){
   log('PROBE permit '+await ch.command('whitelist list'));
   const checked=ch.executeChecked.bind(ch);
   ch.executeChecked=(command,opts)=>{
     const translated=pumpkinCommand(command);
     const rule=translated.match(/^gamerule minecraft:(\w+) (\w+)$/);
     return checked(translated,rule?{acceptedNoOp:new RegExp('^Game rule '+rule[1]+' is already set to '+rule[2]+'$')}:opts);
   };
 }
 const cmd=ch.command.bind(ch);
 const read=async(name,commands)=>{for(const c of commands) log('PROBE '+name+' '+c+' => '+await cmd(c))};
 const tests=['execute if loaded 0 -59 0','execute if block 0 -59 0 minecraft:end_portal','execute in minecraft:overworld if block 0 -59 0 minecraft:end_portal','execute if block 0 -59 0 minecraft:air','execute if block 0 -60 0 minecraft:lava','data get block 0 -59 0','forceload query 0 0'];
 if(extra==='unload'){
   const location='512 -59 512';
   const block=['execute if loaded '+location,'execute if block '+location+' minecraft:stone','execute if block '+location+' minecraft:air','data get block '+location];
   async function load() {
     await read('pin',['forceload add 512 512']);
     for(let i=0;i<150;i++){
       if((await cmd(block[0])).startsWith('Test passed'))return;
       await Bun.sleep(100);
     }
     throw Error('Chunk unavailable');
   }
   await load();
   await read('before',['setblock '+location+' minecraft:stone',...block]);
   await read('release',['forceload remove 512 512']);
   const start=Date.now();
   for(const at of [200,1000,3000,6000,12000,18000,30000,45000]){
     await Bun.sleep(Math.max(1,start+at-Date.now()));
     await read(String(at),block);
     if((await cmd(block[0])).startsWith('Test failed') && at>=3000)break;
   }
   await load();
   await read('reloaded',block);
 }else{
 if(proxy){
  const dir=join(root,'via');await mkdir(dir);
  await copyFile(join(base,'pumpkin-win','via.jar'),join(dir,'via.jar'));
  const out=join(root,'proxy.log'),fd=openSync(out,'w');
  via=spawn('java.exe',['-Xmx540M','-XX:ActiveProcessorCount=2','-jar','via.jar','cli','--bind-address','127.0.0.1:'+(port+2),'--backend-address','127.0.0.1:'+srv.gamePort],{windowsHide:true,cwd:dir,stdio:['pipe',fd,fd]});
  for(let i=0;i<160;i++){
    if(via.exitCode!==null)throw Error('proxy exited');
    if((await readFile(out,'utf8')).includes('Binding proxy server'))break;
    if(i===159)throw Error('proxy timeout');
    await Bun.sleep(200);
  }
 }
 const observer={rcon:ch,backend:srv.backend,operatorNames:[],gamePort:proxy?port+2:srv.gamePort,host:'127.0.0.1',worldDir:srv.worldDir};
 const match=ch.blockMatches.bind(ch);
 let prev='';
 ch.blockMatches=async(pos,block,dim)=>{
  const b=await match(pos,block,dim);
  if(pos[0]===0 &&pos[2]===0){
   const state=[b,await cmd('data get entity EndVisitor Dimension'),await cmd('execute if loaded 0 -59 0')].join(' | ');
   if(state!==prev){
    log('TRACE '+state);prev=state;
    await read('change',tests);
   }
  }
  return b;
 };
 const trial=await runScenarioTrial({server:observer,scenario,runDir:root,log,onStarted:async()=>{
  if(mode==='vanilla21')await read('spawn',['gamerule spawnChunkRadius',...(extra==='no-spawn'?['gamerule spawnChunkRadius 0']:[])]);
  if(extra?.includes('pin'))await read('pin',['forceload add -1 -1 1 1']);
 }});
 await Bun.write(join(root,'results.json'),JSON.stringify(trial,null,2));
 log('RESULT '+trial.outcome+' '+(trial.error??trial.goal.detail));
 await read('after',tests);
 await read('force',['forceload add -1 -1 1 1']);await Bun.sleep(1800);
 await read('loaded',tests);
 for(const x of [-1,0,1])for(const z of [-1,0,1])log('CHECK '+x+','+z+' '+await match([x,-59,z],'end_portal','overworld'));
 }
}finally{
 if(via&&via.exitCode===null)via.kill();
 if(pump&&pump.exitCode===null){
  pump.stdin.write('stop\n');await Promise.race([once(pump,'exit'),Bun.sleep(3000)]);if(pump.exitCode===null)pump.kill()
 }else if(srv?.stop)await srv.stop();
 file.end();
}
