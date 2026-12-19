import{gt,ct}from"./opencode-companion-ccdqdjyv.mjs";import{Sy}from"./opencode-companion-r3z6x0c5.mjs";import{g}from"./opencode-companion-ykfs2jb1.mjs";import{m}from"./opencode-companion-dwf9jf6n.mjs";import{Pt,lt}from"./opencode-companion-g0cda8fs.mjs";import{c}from"./opencode-companion-2p1n3mgp.mjs";import{f,e,P}from"./opencode-companion-90cferj2.mjs";import{n}from"./opencode-companion-5fwxndeb.mjs";var il=(a,o)=>P(Pt,(r)=>r.healable(a,o)),al=(a,o,r)=>P(Pt,(t)=>t.healEach(a,o,{dryRun:r})),u=({workspaceRoot:a,dryRun:o,scanned:r,actions:t})=>{let s=[`## Auto-Heal ${o?"(dry-run)":""}
`,`- Workspace: ${a}`,`- Scanned stuck jobs: ${r}`];if(t.length===0)return[...s,"- No actions needed."].join(`
`);s.push(`- Actions: ${t.length}
`);for(let l of t){let i=l.details?` — ${JSON.stringify(l.details)}`:"";s.push(`- **${l.id}**: ${l.action}${i}`)}return s.join(`
`)},Hx=(a)=>e(function*(){let{options:o,workspace:r}=yield*g(a,Sy),{claudeSessionId:t}=yield*gt,s=o["dry-run"]===!0,l=o.all!==!0&&t?(p)=>!p.sessionId||p.sessionId===t:()=>!0,i=yield*il(r,l),y=yield*al(r,i,s),d={workspaceRoot:r,dryRun:s,scanned:i.length,actions:y};return yield*c(o.json?JSON.stringify(d,null,2):u(d)),n.OK}),Kx=f(ct,lt,m);
export{il,al,Hx,Kx};

//# debugId=4AA5B790CB1C184A64756E2164756E21
