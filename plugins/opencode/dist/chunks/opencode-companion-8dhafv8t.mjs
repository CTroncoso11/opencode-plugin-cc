import{Gf,lr,zr,qf}from"./opencode-companion-kmekwf6b.mjs";import{Qf}from"./opencode-companion-dpxnjw9z.mjs";import{V,Ge,aE,dn,mi,$e,u,Q,b,ee,Do,wt}from"./opencode-companion-zs3kakp5.mjs";class mn extends V()("opencode/FileLock"){}var r=(e)=>$e(()=>{let o=lr(e);if(o.kind==="acquired")return Q;return b(o.kind==="held"?o.holder:null)}),c=dn("5 millis").pipe(aE,mi({duration:`${Gf} millis`})),ho=(e)=>wt(r(e),()=>u(()=>zr(e))).pipe(Do(c),ee((o)=>new Qf({message:qf(e,o),path:e}))),on=Ge(mn,{lock:ho});
export{mn,ho,on};

//# debugId=74C90DD8F7F4958564756E2164756E21
