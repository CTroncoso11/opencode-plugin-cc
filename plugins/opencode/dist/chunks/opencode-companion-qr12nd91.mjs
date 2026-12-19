import{Mi}from"./opencode-companion-4gtkg3rx.mjs";import{go}from"./opencode-companion-8y0qjje7.mjs";import{JS}from"./opencode-companion-xv28c1ht.mjs";import{En}from"./opencode-companion-kd63wp8e.mjs";import{o,ke}from"./opencode-companion-dpxnjw9z.mjs";import{e,j,ee}from"./opencode-companion-zs3kakp5.mjs";import{AsyncLocalStorage as c}from"node:async_hooks";var f=new c;function i(t,n){return f.run(t,n)}var x=(t)=>j({try:t,catch:ke}),Ed=(t)=>go((n)=>i(n,t),ke),q=Ed(Mi),bt=(t,n,a,p,{startsJob:s=!1}={})=>e(function*(){let r=yield*Ed(()=>JS(t,a,p,{startsJob:s}));return{options:yield*En(n.schema)(r.options).pipe(ee((m)=>new o({message:m.message}))),raw:r.options,positional:r.positional,workspace:r.workspace}});
export{x,Ed,q,bt};

//# debugId=06CCA14F34A0C5FA64756E2164756E21
