import {loadScenario} from './node_modules/mine-labs/src/scenario/loader.ts';
import {runScenarioTrial} from './node_modules/mine-labs/src/trial/run.ts';
import {Rcon} from './node_modules/mine-labs/src/server/rcon.ts';
import {appendFileSync,statSync,openSync,readSync,closeSync} from 'node:fs';
import {resolve} from 'node:path';
const root=resolve('..');
const log=(s:string)=>console.log(new Date().toISOString(),s);
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const rules:Record<string,string>={commandModificationBlockLimit:'max_block_modifications',sendCommandFeedback:'send_command_feedback',doDaylightCycle:'advance_time',doMobSpawning:'spawn_mobs',keepInventory:'keep_inventory',naturalRegeneration:'natural_health_regeneration',randomTickSpeed:'random_tick_speed'};
async function send(cmd:string){
 if(/[\r\n]/.test(cmd))throw Error('multiline command');
 const file=root+'/server.log', offset=statSync(file).size;
 appendFileSync(root+'/input',cmd+'\nlist\n');
 const fd=openSync(file,'r');
 const buf=Buffer.alloc(65536);
 try{
 for(let i=0;i<500;i++){
  await delay(8);
  const n=readSync(fd,buf,0,buf.length,offset);
  const lines=buf.toString('utf8',0,n).replace(/\x1b\[[0-9;]*m/g,'').replace(/\r/g,'').split('\n').slice(0,-1).filter(l=>!/^\d\d:\d\d:\d\d\s/.test(l));
  const ends=lines.filter(l=>/^There are \d+ of a max of \d+ players online/.test(l));
  if(ends.length>=(cmd==='list'?2:1)){
    const out=lines.slice(0,-1).join('\n').trim();
    log('CMD '+cmd+' => '+out.replace(/\n/g,' | ').slice(0,230));
    return out
  }
 }
 throw Error('Console timed out on '+cmd)
 }finally{closeSync(fd)}
}
class Console extends Rcon {
 constructor(){super('127.0.0.1',35566,'unused')}
 protected async rawCommand(cmd:string){
   return send(cmd)
 }
}
class Bridge extends Console{
 async executeChecked(cmd:string,opts:{acceptedNoOp?:RegExp}={}){
  const c=cmd.replace(/^gamerule (\w+)/,(_,name)=>'gamerule minecraft:'+(rules[name]??name));
  const out=await this.command(c);
  if(/^(Successfully filled|Changed the block at|Game rule .* is now set to|Set minecraft:overworld to \d+ tick|Set the time to|The difficulty has been set to|Set the world spawn point to|Set the difficulty to|Successfully set the time to)/i.test(out)||opts.acceptedNoOp?.test(out))return out;
  throw Error('Unverified setup: '+c+' -> '+out);
 }
 async test(c:string){
  const output=await this.command(c);
  if(/^Test passed\b/.test(output))return true;
  if(/^Test failed\b/.test(output))return false;
  throw Error('Unverified predicate '+c+' '+output)
 }
 playerOnline(name:string){return this.test('execute if entity @a[name='+name+']')}
 blockMatches(pos:number[],block:string){return this.test('execute if block '+pos.join(' ')+' '+block)}
 async playerWithin(name:string,pos:number[],radius:number){
  const out=await this.command('data get entity '+name+' Pos');
  const raw=out.match(/\[([^\]]+)\]$/)?.[1];
  const xyz=raw?.split(',').map(x=>Number(x.trim().replace(/[dD]$/,'')));
  if(!xyz || xyz.length!==3 || !xyz.every(Number.isFinite))throw Error('No coordinates: '+out);
  return Math.hypot(...xyz.map((v,i)=>v-pos[i]!))<=radius
 }
 async playerHealth(name:string){
  const out=await this.command('data get entity '+name+' Health');
  const m=out.match(/:\s*(\d+(?:\.\d+)?)[fF]?$/);
  if(!m)throw Error('No health: '+out);return Number(m[1])
 }
 async playerDeaths(name:string){
   const out=await this.command('scoreboard players get '+name+' ml_deaths');
   const m=out.match(/has (\d+)/);
   if(!m)throw Error('No death score: '+out);return Number(m[1])
 }
}
const mode=process.argv[2];
for(const file of process.argv.slice(3)){
 const folder=file==='input-coast'?'known-failing':'scenarios';
 const scenario=await loadScenario(resolve('tests/minecraft/'+folder+'/pathfinder/vine-'+file+'.yaml'));
 const rcon=mode==='strict'?new Console():new Bridge();
 const server={host:'127.0.0.1',gamePort:35567,operatorNames:[],worldDir:root+'/world',rcon};
 const result=await runScenarioTrial({server:server as any,scenario,runDir:root+'/trials/'+file,log,signal:AbortSignal.timeout(70000)});
 console.log('RESULT',file,JSON.stringify(result));
 if(result.outcome==='error')break;
}
