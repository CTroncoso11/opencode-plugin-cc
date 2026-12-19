import{gt}from"./opencode-companion-2pp370xc.mjs";import{K}from"./opencode-companion-ja8m0m4x.mjs";import{L}from"./opencode-companion-x2764h36.mjs";import{e}from"./opencode-companion-ccgcw4eg.mjs";var Fm=(r)=>`opencode://session/${encodeURIComponent(r)}`;function t(r,n){if(r==="win32")return{command:"rundll32",args:["url.dll,FileProtocolHandler",n]};if(r==="darwin")return{command:"open",args:[n]};return{command:"xdg-open",args:[n]}}var Dd=(r,n,o)=>e(function*(){let i=yield*(yield*K).run(r,n);if(i.exitCode!==0)return yield*new L({message:`${o}${i.stderr.trim()?`: ${i.stderr.trim()}`:""}`})}),ha=(r)=>e(function*(){let{command:n,args:o}=t((yield*gt).platform,r);yield*Dd(n,o,`Could not open ${r}`)});
export{Fm,Dd,ha};

//# debugId=C124DAF12DA190E164756E2164756E21
