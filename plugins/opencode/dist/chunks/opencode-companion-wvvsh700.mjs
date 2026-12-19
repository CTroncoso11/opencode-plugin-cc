import{Vt}from"./opencode-companion-hq7v82nd.mjs";import{o,re}from"./opencode-companion-x2764h36.mjs";import{dr}from"./opencode-companion-4ccr6rv3.mjs";import{cn}from"./opencode-companion-aptdxyb8.mjs";import{e,J,Ee}from"./opencode-companion-ccgcw4eg.mjs";var g=(p,t)=>e(function*(){let r=yield*J({try:()=>dr(p,t),catch:re}),n=yield*cn(t.schema)(r.options).pipe(Ee((a)=>new o({message:a.message}))),i=yield*(yield*Vt).resolve(n.cwd??n.workspace);return{options:n,positional:r.positional,workspace:i}});
export{g};

//# debugId=47CF5FBF5378B9B164756E2164756E21
