import{Ue,Ye}from"./opencode-companion-xj1t5xc0.mjs";import{w}from"./opencode-companion-hacj818n.mjs";import{C}from"./opencode-companion-v4fsgn7j.mjs";import{Il}from"./opencode-companion-9xavcq4t.mjs";import{Le,we}from"./opencode-companion-z1ksvra7.mjs";import{m}from"./opencode-companion-2txbnjdr.mjs";import{b,e,_}from"./opencode-companion-ddfac5p2.mjs";import{n}from"./opencode-companion-35va5448.mjs";var Ks=(a,o)=>_(Le,(r)=>r.healable(a,o)),Hs=(a,o,r)=>_(Le,(t)=>t.healEach(a,o,{dryRun:r})),y=({workspaceRoot:a,dryRun:o,scanned:r,actions:t})=>{let s=[`## Auto-Heal ${o?"(dry-run)":""}
`,`- Workspace: ${a}`,`- Scanned stuck jobs: ${r}`];if(t.length===0)return[...s,"- No actions needed."].join(`
`);s.push(`- Actions: ${t.length}
`);for(let l of t){let i=l.details?` — ${JSON.stringify(l.details)}`:"";s.push(`- **${l.id}**: ${l.action}${i}`)}return s.join(`
`)},xf=(a)=>e(function*(){let{options:o,workspace:r}=yield*w(a,Il),{claudeSessionId:t}=yield*Ue,s=o["dry-run"]===!0,l=o.all!==!0&&t?(d)=>!d.sessionId||d.sessionId===t:()=>!0,i=yield*Ks(r,l),p=yield*Hs(r,i,s),c={workspaceRoot:r,dryRun:s,scanned:i.length,actions:p};return yield*m(o.json?JSON.stringify(c,null,2):y(c)),n.OK}),Sf=b(Ye,we,C);
export{Ks,Hs,xf,Sf};

//# debugId=AFF73F364C51999864756E2164756E21
//# sourceMappingURL=opencode-companion-ft5xcqa3.mjs.map
