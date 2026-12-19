import{w}from"./opencode-companion-4kx3m06z.mjs";import{Sa,To,xs}from"./opencode-companion-kmekwf6b.mjs";import{Ie}from"./opencode-companion-dpxnjw9z.mjs";import{e}from"./opencode-companion-zs3kakp5.mjs";var Xu=(s,t)=>e(function*(){let o=yield*w,i=To((yield*o.load(t)).jobs,s);if(i.job||i.ambiguous)return{...i,workspace:t};let b=(yield*o.listWorkspaces).filter((r)=>r.workspace!==t).flatMap((r)=>r.jobs.map((c)=>({job:c,owner:r.workspace}))),n=Sa(b,s,(r)=>r.job);return{job:n.job?.job??null,ambiguous:n.ambiguous,workspace:n.job?.owner??t}}),At=(s,t)=>e(function*(){let o=yield*Xu(s,t);if(o.ambiguous||!o.job)return yield*new Ie({message:xs(s,o.ambiguous)});return{job:o.job,workspace:o.workspace}});
export{Xu,At};

//# debugId=4F7AA3D7745C11CC64756E2164756E21
