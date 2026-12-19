import{zn,Uf,Mt}from"./opencode-companion-f61bwq8k.mjs";async function _n(r,e){return await zn(r,["rev-parse","--verify","--quiet","--end-of-options",e])||null}async function tS(r){return await zn(r,["symbolic-ref","--short","-q","HEAD"])||null}async function nS(r){let e=await zn(r,["status","--porcelain","--untracked-files=all"]);return e===null?null:e.length>0}function Xp(r){return Uf(r,(e)=>zn(r,["write-tree"],{env:e}))}async function Zp(r){let e=await Mt(r);if(!e)return null;let[n,t]=await Promise.all([_n(r,"HEAD"),_n(r,"HEAD^{tree}")]);return{tree:e,head:n,headTree:t}}function rS(r,e,n){return zn(r,["merge-base","--end-of-options",e,n])}
export{_n,tS,nS,Xp,Zp,rS};

//# debugId=C7C64B8CEA0A306664756E2164756E21
