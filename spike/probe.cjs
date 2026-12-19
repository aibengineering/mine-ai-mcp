const mf=require("mineflayer");
async function test(port){
 return new Promise(resolve=>{
 const b=mf.createBot({host:'127.0.0.1',port,username:'TrialProbe',version:'1.21.4',auth:'offline',physicsEnabled:false});
 const done=setTimeout(()=>{console.log(port,"timed out");b.end(); resolve()},12000);
 b.on("error",e=>console.log(port,"error",e.message.slice(0,300)));
 b.on("kicked",e=>console.log(port,"kicked",JSON.stringify(e).slice(0,300)));
 b.on("login",()=>console.log(port,"login"));
 b.on("spawn",()=>{console.log(port,"spawn",b.entity.position,b.health);setTimeout(()=>b.quit(),1200)});
 b.on("end",reason=>{console.log(port,"end",reason);clearTimeout(done);resolve()});
 })
}
(async()=>{await test(35565);await test(35567);process.exit()})()
