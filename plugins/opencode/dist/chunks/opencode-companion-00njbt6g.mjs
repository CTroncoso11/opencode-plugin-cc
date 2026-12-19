import{Ru,ms,Fl}from"./opencode-companion-n41rcgmk.mjs";function Za({rules:r,workspace:e,root:l=e,scoped:o=!1}){return r.filter((n)=>!(o&&n.action==="allow")).flatMap((n)=>Fl(ms(n.path,e),l).map((t)=>({action:"edit",resource:t,effect:n.action})))}var a=(r,e)=>r.action===e.action&&r.resource===e.resource&&r.effect===e.effect;function Hg(r,e,l){return[...r.filter((o)=>!e.some((n)=>a(o,n))),...l]}function Kg(r,e){let l=r.replace(/\\/g,"/");return e.findLast((o)=>o.action==="edit"&&Ru(o.resource,l))?.effect??null}
export{Za,Hg,Kg};

//# debugId=394751811A20452364756E2164756E21
