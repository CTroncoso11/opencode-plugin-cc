import{Su,ds,Il}from"./opencode-companion-nc3qp5s6.mjs";function Ka({rules:r,workspace:e,root:l=e,scoped:o=!1}){return r.filter((n)=>!(o&&n.action==="allow")).flatMap((n)=>Il(ds(n.path,e),l).map((t)=>({action:"edit",resource:t,effect:n.action})))}var a=(r,e)=>r.action===e.action&&r.resource===e.resource&&r.effect===e.effect;function Gg(r,e,l){return[...r.filter((o)=>!e.some((n)=>a(o,n))),...l]}function qg(r,e){let l=r.replace(/\\/g,"/");return e.findLast((o)=>o.action==="edit"&&Su(o.resource,l))?.effect??null}
export{Ka,Gg,qg};

//# debugId=CE9536A6CC06ECBE64756E2164756E21
