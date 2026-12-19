import{le}from"./opencode-companion-05vsytez.mjs";import{P,Bt}from"./opencode-companion-kmekwf6b.mjs";function o(e){return e?`opencode://session/${encodeURIComponent(e)}`:null}function t(e){let n=Bt(e),i=o(e.opencodeSessionId);return[n&&`- **Title**: ${n}`,e.recipe&&`- **Recipe**: ${e.recipe}`,e.parentJobId&&`- **Follow-up of**: ${e.parentJobId}`,e.files?.length&&`- **Attached**: ${e.files.join(", ")}`,i&&`- **Open in OpenCode**: ${i}`,e.type==="task"&&e.opencodeSessionId&&!P(e)&&`- **Continue**: followup ${e.id} "<message>"`].filter(Boolean).join(`
`)||null}le({id:"ux-details",order:110,render:t,summary:t});export{o as sessionDeepLink};

//# debugId=31E06E127EC010EF64756E2164756E21
