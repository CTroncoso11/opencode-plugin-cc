import{g}from"./opencode-companion-dp9tqcj3.mjs";import{Je}from"./opencode-companion-a9nrrpkz.mjs";import{e}from"./opencode-companion-ddfac5p2.mjs";import{un,Us}from"./opencode-companion-49tp4b24.mjs";var na=(s,r)=>e(function*(){let o=yield*g,i=un((yield*o.load(r)).jobs,s);if(i.job||i.ambiguous)return{...i,workspace:r};let b=(yield*o.listWorkspaces).filter((t)=>t.workspace!==r).flatMap((t)=>t.jobs.map((a)=>({job:a,owner:t.workspace}))),n=un(b.map((t)=>({...t,id:t.job.id})),s);return{job:n.job?.job??null,ambiguous:n.ambiguous,workspace:n.job?.owner??r}}),xl=(s,r)=>e(function*(){let o=yield*na(s,r);if(o.ambiguous||!o.job)return yield*new Je({message:Us(s,o.ambiguous)});return{job:o.job,workspace:o.workspace}});
export{na,xl};

//# debugId=2990B5B1D30EB02D64756E2164756E21
//# sourceMappingURL=opencode-companion-zs0vvqgw.mjs.map
