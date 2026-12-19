import{ue}from"./opencode-companion-x2764h36.mjs";import{U,Re,X,k}from"./opencode-companion-ccgcw4eg.mjs";import{de,If,_r}from"./opencode-companion-mydps8w4.mjs";class Pt extends U()("opencode/JobHealer"){}var t=(o,e)=>de(o).filter((r)=>e===void 0||e.includes(r.id)),lt=Re(Pt,{heal:(o,e)=>X({try:()=>_r(o,t(o,e)),catch:ue}),healable:(o,e)=>k(()=>If(de(o).filter(e))),healEach:(o,e,{dryRun:r})=>X({try:async()=>{if(e.length>0)await(await import("./extensions-1gt1xybw.mjs")).loadExtensions();let{autoHealJobs:a}=await import("./auto-heal-t5jcq16c.mjs");return(await a(o,e,{dryRun:r})).actions},catch:ue})});
export{Pt,lt};

//# debugId=C8B9A61077D7318864756E2164756E21
