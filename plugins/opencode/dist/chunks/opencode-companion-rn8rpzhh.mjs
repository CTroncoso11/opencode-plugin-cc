function n(){return globalThis.opencodeApiActivity??={pending:0,idle:[]},globalThis.opencodeApiActivity}function gb(i){let e=n();return e.pending+=1,i.finally(()=>{if(e.pending-=1,e.pending===0)for(let t of e.idle.splice(0))t()})}var o=()=>new Promise((i)=>setImmediate(i));async function yb(){let i=n();for(;;){if(i.pending>0)await new Promise((e)=>i.idle.push(e));if(await o(),i.pending===0)return}}
export{gb,yb};

//# debugId=75C5B1487E56FF6464756E2164756E21
