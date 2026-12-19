import{Si}from"./opencode-companion-7b0ssada.mjs";import{ih}from"./opencode-companion-ft2207xe.mjs";import{en}from"./opencode-companion-8kpayz73.mjs";import{o,re}from"./opencode-companion-x2764h36.mjs";import{Nh}from"./opencode-companion-vndrhjyj.mjs";import{cn}from"./opencode-companion-aptdxyb8.mjs";import{e,J,Ee}from"./opencode-companion-ccgcw4eg.mjs";var x=(t)=>J({try:t,catch:re}),se=(t)=>en((r)=>ih(r,t),re),D=se(Si),dt=(t,r,i,a,{startsJob:p=!1}={})=>e(function*(){let n=yield*se(()=>Nh(t,i,a,{startsJob:p}));return{options:yield*cn(r.schema)(n.options).pipe(Ee((s)=>new o({message:s.message}))),raw:n.options,positional:n.positional,workspace:n.workspace}});
export{x,se,D,dt};

//# debugId=E910D9B501BC266964756E2164756E21
