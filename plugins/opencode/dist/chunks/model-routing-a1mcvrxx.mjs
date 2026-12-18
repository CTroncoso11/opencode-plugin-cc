import{W}from"./opencode-companion-s9xer1qm.mjs";function n(r){let o=r.routing;if(!o)return[];let t=[];if(o.profile)t.push(`- **Profile**: ${o.profile} (${o.source})`);if(o.from)t.push(`- **Escalated From**: ${o.from}`);let e=o.escalation;if(e?.to)t.push(`- **Escalated To**: ${e.to} (${e.profile?`profile ${e.profile}, `:""}${e.model})`);else if(e?.reason)t.push(`- **Not Escalated**: ${e.reason}`);let s=o.chain;if(s){let i=s.usage?`, $${+s.usage.costUSD.toFixed(4)}, ${s.usage.steps} steps`:"";t.push(`- **Chain**: ${s.attempts} attempts${i}`)}return t}W({id:"model-routing",order:160,render:(r)=>{let o=n(r);return o.length>0?["### Model Routing","",...o].join(`
`):null},summary:(r)=>n(r).join(`
`)||null});

//# debugId=D5D4B202742E888B64756E2164756E21
//# sourceMappingURL=model-routing-a1mcvrxx.mjs.map
