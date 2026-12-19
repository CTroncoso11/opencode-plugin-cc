import{gt,ct}from"./opencode-companion-2pp370xc.mjs";import{gy}from"./opencode-companion-r75rav5c.mjs";import{g}from"./opencode-companion-wvvsh700.mjs";import{m}from"./opencode-companion-hq7v82nd.mjs";import{Pt,lt}from"./opencode-companion-k4mb349s.mjs";import{c}from"./opencode-companion-earyahtb.mjs";import{f,e,P}from"./opencode-companion-ccgcw4eg.mjs";import{n}from"./opencode-companion-g7tn7jdg.mjs";var nl=(a,o)=>P(Pt,(r)=>r.healable(a,o)),rl=(a,o,r)=>P(Pt,(t)=>t.healEach(a,o,{dryRun:r})),u=({workspaceRoot:a,dryRun:o,scanned:r,actions:t})=>{let s=[`## Auto-Heal ${o?"(dry-run)":""}
`,`- Workspace: ${a}`,`- Scanned stuck jobs: ${r}`];if(t.length===0)return[...s,"- No actions needed."].join(`
`);s.push(`- Actions: ${t.length}
`);for(let l of t){let i=l.details?` — ${JSON.stringify(l.details)}`:"";s.push(`- **${l.id}**: ${l.action}${i}`)}return s.join(`
`)},Mx=(a)=>e(function*(){let{options:o,workspace:r}=yield*g(a,gy),{claudeSessionId:t}=yield*gt,s=o["dry-run"]===!0,l=o.all!==!0&&t?(p)=>!p.sessionId||p.sessionId===t:()=>!0,i=yield*nl(r,l),y=yield*rl(r,i,s),d={workspaceRoot:r,dryRun:s,scanned:i.length,actions:y};return yield*c(o.json?JSON.stringify(d,null,2):u(d)),n.OK}),Dx=f(ct,lt,m);
export{nl,rl,Mx,Dx};

//# debugId=BEC6FD44EB6B443D64756E2164756E21
