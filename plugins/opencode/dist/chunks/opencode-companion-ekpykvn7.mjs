function n(){return globalThis.opencodeApiActivity??={pending:0,idle:[]},globalThis.opencodeApiActivity}function ZS(i){let e=n();return e.pending+=1,i.finally(()=>{if(e.pending-=1,e.pending===0)for(let t of e.idle.splice(0))t()})}var o=()=>new Promise((i)=>setImmediate(i));async function ex(){let i=n();for(;;){if(i.pending>0)await new Promise((e)=>i.idle.push(e));if(await o(),i.pending===0)return}}
export{ZS,ex};

//# debugId=440E3EC40C5FB67464756E2164756E21
