import{T}from"./opencode-companion-3x6q0czy.mjs";import{Se}from"./opencode-companion-jsrvgf7y.mjs";import{e}from"./opencode-companion-90cferj2.mjs";import{ma,co,es}from"./opencode-companion-ean6gvpc.mjs";var Xd=(s,t)=>e(function*(){let o=yield*T,i=co((yield*o.load(t)).jobs,s);if(i.job||i.ambiguous)return{...i,workspace:t};let b=(yield*o.listWorkspaces).filter((r)=>r.workspace!==t).flatMap((r)=>r.jobs.map((c)=>({job:c,owner:r.workspace}))),n=ma(b,s,(r)=>r.job);return{job:n.job?.job??null,ambiguous:n.ambiguous,workspace:n.job?.owner??t}}),xt=(s,t)=>e(function*(){let o=yield*Xd(s,t);if(o.ambiguous||!o.job)return yield*new Se({message:es(s,o.ambiguous)});return{job:o.job,workspace:o.workspace}});
export{Xd,xt};

//# debugId=AEF47C5CBC1F529564756E2164756E21
