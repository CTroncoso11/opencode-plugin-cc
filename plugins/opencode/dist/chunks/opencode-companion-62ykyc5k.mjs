import{gt}from"./opencode-companion-ccdqdjyv.mjs";import{K}from"./opencode-companion-7thxawc0.mjs";import{U}from"./opencode-companion-jsrvgf7y.mjs";import{e}from"./opencode-companion-90cferj2.mjs";var Bm=(r)=>`opencode://session/${encodeURIComponent(r)}`;function t(r,n){if(r==="win32")return{command:"rundll32",args:["url.dll,FileProtocolHandler",n]};if(r==="darwin")return{command:"open",args:[n]};return{command:"xdg-open",args:[n]}}var jd=(r,n,o)=>e(function*(){let i=yield*(yield*K).run(r,n);if(i.exitCode!==0)return yield*new U({message:`${o}${i.stderr.trim()?`: ${i.stderr.trim()}`:""}`})}),ka=(r)=>e(function*(){let{command:n,args:o}=t((yield*gt).platform,r);yield*jd(n,o,`Could not open ${r}`)});
export{Bm,jd,ka};

//# debugId=2FEB0EA36F564F1864756E2164756E21
