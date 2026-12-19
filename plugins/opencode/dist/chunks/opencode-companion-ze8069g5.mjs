import{Fd}from"./opencode-companion-zmnbba35.mjs";import{Ve}from"./opencode-companion-4706y4me.mjs";import{Qs,_n,mS}from"./opencode-companion-mvzppfte.mjs";import{e}from"./opencode-companion-zs3kakp5.mjs";var Er=(l,{models:d=[],agent:n}={})=>e(function*(){let t=[...new Set(d.filter((o)=>!!o))];for(let o of t)yield*Qs(o);let i=yield*Fd({cwd:l}),r=Ve(i);for(let o of t)yield*_n((f)=>r.listModels({types:f}),o);if(n)yield*mS(r.listAgents,n);return i});
export{Er};

//# debugId=B349365A9B8412BA64756E2164756E21
