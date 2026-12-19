import{pe}from"./opencode-companion-jsrvgf7y.mjs";import{J,Re,Z,k}from"./opencode-companion-90cferj2.mjs";import{de,Lf,Fr}from"./opencode-companion-1y598749.mjs";class Pt extends J()("opencode/JobHealer"){}var t=(o,e)=>de(o).filter((r)=>e===void 0||e.includes(r.id)),lt=Re(Pt,{heal:(o,e)=>Z({try:()=>Fr(o,t(o,e)),catch:pe}),healable:(o,e)=>k(()=>Lf(de(o).filter(e))),healEach:(o,e,{dryRun:r})=>Z({try:async()=>{if(e.length>0)await(await import("./extensions-kx11cq05.mjs")).loadExtensions();let{autoHealJobs:a}=await import("./auto-heal-69d92pc2.mjs");return(await a(o,e,{dryRun:r})).actions},catch:pe})});
export{Pt,lt};

//# debugId=842E0B91E4B2F9EB64756E2164756E21
