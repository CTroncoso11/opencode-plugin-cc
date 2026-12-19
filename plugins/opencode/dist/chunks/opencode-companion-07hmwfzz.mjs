import{h}from"./opencode-companion-4475zxe1.mjs";import{Rt,xt}from"./opencode-companion-km5cmchz.mjs";import{Kg}from"./opencode-companion-jy3fjwdg.mjs";import{S}from"./opencode-companion-ekek036r.mjs";import{ze,Le}from"./opencode-companion-72jf47dv.mjs";import{l}from"./opencode-companion-6y1jer5v.mjs";import{d,e,k}from"./opencode-companion-zs3kakp5.mjs";import{n}from"./opencode-companion-8c9sqygb.mjs";var Gl=(a,o)=>k(ze,(r)=>r.healable(a,o)),ql=(a,o,r)=>k(ze,(t)=>t.healEach(a,o,{dryRun:r})),m=({workspaceRoot:a,dryRun:o,scanned:r,actions:t})=>{let s=[`## Auto-Heal ${o?"(dry-run)":""}
`,`- Workspace: ${a}`,`- Scanned stuck jobs: ${r}`];if(t.length===0)return[...s,"- No actions needed."].join(`
`);s.push(`- Actions: ${t.length}
`);for(let i of t){let c=i.details?` — ${JSON.stringify(i.details)}`:"";s.push(`- **${i.id}**: ${i.action}${c}`)}return s.join(`
`)},vE=(a)=>e(function*(){let{options:o,workspace:r}=yield*S(a,Kg),{claudeSessionId:t}=yield*Rt,s=o["dry-run"]===!0,i=o.all!==!0&&t?(y)=>!y.sessionId||y.sessionId===t:()=>!0,c=yield*Gl(r,i),u=yield*ql(r,c,s),p={workspaceRoot:r,dryRun:s,scanned:c.length,actions:u};return yield*l(o.json?JSON.stringify(p,null,2):m(p)),n.OK}),AE=d(xt,Le,h);
export{Gl,ql,vE,AE};

//# debugId=097F34534614452A64756E2164756E21
