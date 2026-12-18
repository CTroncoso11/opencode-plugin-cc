import{An,qc,ct}from"./opencode-companion-9kct5rsq.mjs";async function It(r,e){return await An(r,["rev-parse","--verify","--quiet","--end-of-options",e])||null}async function pu(r){return await An(r,["symbolic-ref","--short","-q","HEAD"])||null}async function mu(r){let e=await An(r,["status","--porcelain","--untracked-files=all"]);return e===null?null:e.length>0}function Oa(r){return qc(r,(e)=>An(r,["write-tree"],{env:e}))}async function Pa(r){let e=await ct(r);if(!e)return null;let[n,t]=await Promise.all([It(r,"HEAD"),It(r,"HEAD^{tree}")]);return{tree:e,head:n,headTree:t}}function gu(r,e,n){return An(r,["merge-base","--end-of-options",e,n])}
export{It,pu,mu,Oa,Pa,gu};

//# debugId=8AA82703E7F89F9964756E2164756E21
//# sourceMappingURL=opencode-companion-25fg7zpr.mjs.map
