import{wp,Ls,md}from"./opencode-companion-n8cxqa11.mjs";function Cc({rules:r,workspace:e,root:l=e,scoped:o=!1}){return r.filter((n)=>!(o&&n.action==="allow")).flatMap((n)=>md(Ls(n.path,e),l).map((t)=>({action:"edit",resource:t,effect:n.action})))}var a=(r,e)=>r.action===e.action&&r.resource===e.resource&&r.effect===e.effect;function vy(r,e,l){return[...r.filter((o)=>!e.some((n)=>a(o,n))),...l]}function Ay(r,e){let l=r.replace(/\\/g,"/");return e.findLast((o)=>o.action==="edit"&&wp(o.resource,l))?.effect??null}
export{Cc,vy,Ay};

//# debugId=7F209356C480D6D264756E2164756E21
