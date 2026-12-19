import{Rt}from"./opencode-companion-km5cmchz.mjs";import{N}from"./opencode-companion-597k35jh.mjs";import{G}from"./opencode-companion-dpxnjw9z.mjs";import{e}from"./opencode-companion-zs3kakp5.mjs";var kg=(r)=>`opencode://session/${encodeURIComponent(r)}`;function t(r,n){if(r==="win32")return{command:"rundll32",args:["url.dll,FileProtocolHandler",n]};if(r==="darwin")return{command:"open",args:[n]};return{command:"xdg-open",args:[n]}}var $u=(r,n,o)=>e(function*(){let i=yield*(yield*N).run(r,n);if(i.exitCode!==0)return yield*new G({message:`${o}${i.stderr.trim()?`: ${i.stderr.trim()}`:""}`})}),za=(r)=>e(function*(){let{command:n,args:o}=t((yield*Rt).platform,r);yield*$u(n,o,`Could not open ${r}`)});
export{kg,$u,za};

//# debugId=09773D4471E12A3264756E2164756E21
