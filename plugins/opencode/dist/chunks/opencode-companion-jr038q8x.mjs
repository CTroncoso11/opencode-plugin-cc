import{Hn,Pf,Mt}from"./opencode-companion-2qzpna6a.mjs";async function Pn(r,e){return await Hn(r,["rev-parse","--verify","--quiet","--end-of-options",e])||null}async function Gh(r){return await Hn(r,["symbolic-ref","--short","-q","HEAD"])||null}async function qh(r){let e=await Hn(r,["status","--porcelain","--untracked-files=all"]);return e===null?null:e.length>0}function Gp(r){return Pf(r,(e)=>Hn(r,["write-tree"],{env:e}))}async function qp(r){let e=await Mt(r);if(!e)return null;let[n,t]=await Promise.all([Pn(r,"HEAD"),Pn(r,"HEAD^{tree}")]);return{tree:e,head:n,headTree:t}}function Vh(r,e,n){return Hn(r,["merge-base","--end-of-options",e,n])}
export{Pn,Gh,qh,Gp,qp,Vh};

//# debugId=67575C70C48177EE64756E2164756E21
