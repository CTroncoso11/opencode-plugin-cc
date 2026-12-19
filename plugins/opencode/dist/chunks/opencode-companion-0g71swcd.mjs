import{gt,ka}from"./opencode-companion-dpxnjw9z.mjs";import{Ba}from"./opencode-companion-zs3kakp5.mjs";var a=["SIGINT","SIGTERM"];function Es(i,t){let s=Ba(gt(i)),r,n=a.map((e)=>[e,()=>{r=e,s.interruptUnsafe()}]);for(let[e,o]of n)process.once(e,o);return new Promise((e)=>{s.addObserver((o)=>{for(let[f,c]of n)process.off(f,c);if(r!==void 0){process.kill(process.pid,r);return}if(o._tag==="Failure")t(ka(o.cause).message);e()})})}
export{Es};

//# debugId=15B1D7FD42CB575864756E2164756E21
