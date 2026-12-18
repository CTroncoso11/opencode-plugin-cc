import{yi,hi,Hn}from"./opencode-companion-eg2wa8c3.mjs";import{Nn}from"./opencode-companion-gbjc8esn.mjs";import{se}from"./opencode-companion-a9nrrpkz.mjs";import{K,Me,J,h}from"./opencode-companion-ddfac5p2.mjs";import{j}from"./opencode-companion-49tp4b24.mjs";class Le extends K()("opencode/JobHealer"){}var a=(o,e)=>j(o).filter((r)=>e===void 0||e.includes(r.id)),we=Me(Le,{heal:(o,e)=>J({try:()=>Hn(o,a(o,e)),catch:se}),healable:(o,e)=>h(()=>yi(j(o).filter(e))),healEach:(o,e,{dryRun:r})=>J({try:async()=>{if(e.length>0)await Nn();return(await hi(o,e,{dryRun:r})).actions},catch:se})});
export{Le,we};

//# debugId=68A1E01246F70A4564756E2164756E21
//# sourceMappingURL=opencode-companion-z1ksvra7.mjs.map
