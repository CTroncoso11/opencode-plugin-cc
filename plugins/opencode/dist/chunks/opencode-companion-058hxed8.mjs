import{T}from"./opencode-companion-ysd7kjp4.mjs";import{Se}from"./opencode-companion-x2764h36.mjs";import{e}from"./opencode-companion-ccgcw4eg.mjs";import{la,ro,Qo}from"./opencode-companion-1kaenzgt.mjs";var qd=(s,t)=>e(function*(){let o=yield*T,i=ro((yield*o.load(t)).jobs,s);if(i.job||i.ambiguous)return{...i,workspace:t};let b=(yield*o.listWorkspaces).filter((r)=>r.workspace!==t).flatMap((r)=>r.jobs.map((c)=>({job:c,owner:r.workspace}))),n=la(b,s,(r)=>r.job);return{job:n.job?.job??null,ambiguous:n.ambiguous,workspace:n.job?.owner??t}}),xt=(s,t)=>e(function*(){let o=yield*qd(s,t);if(o.ambiguous||!o.job)return yield*new Se({message:Qo(s,o.ambiguous)});return{job:o.job,workspace:o.workspace}});
export{qd,xt};

//# debugId=EF0D9443DC7A70FB64756E2164756E21
