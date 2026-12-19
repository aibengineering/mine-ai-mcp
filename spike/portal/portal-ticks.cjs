// Diagnostic only. Supply the 1.21.4 end-of-tick signal missing from this
// Mineflayer version, after movement and on stationary simulation ticks.
const mf=require('./pumpkin-suite/node_modules/mineflayer')
const create=mf.createBot
mf.createBot = function(...args){
 const bot=create.apply(this,args);
 console.error('Portal test enabled client tick markers');
 let moved=false;
 bot.on('move',()=>{if(bot._client.state==='play'){moved=true;bot._client.write('tick_end',{})}})
 bot.on('physicsTick',()=>{moved=false;queueMicrotask(()=>{if(!moved&&bot._client.state==='play')bot._client.write('tick_end',{})})})
 return bot
}
