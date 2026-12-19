import{Z}from"./opencode-companion-f5qyerwa.mjs";import{C,Dt}from"./opencode-companion-1kaenzgt.mjs";function o(e){return e?`opencode://session/${encodeURIComponent(e)}`:null}function t(e){let n=Dt(e),i=o(e.opencodeSessionId);return[n&&`- **Title**: ${n}`,e.recipe&&`- **Recipe**: ${e.recipe}`,e.parentJobId&&`- **Follow-up of**: ${e.parentJobId}`,e.files?.length&&`- **Attached**: ${e.files.join(", ")}`,i&&`- **Open in OpenCode**: ${i}`,e.type==="task"&&e.opencodeSessionId&&!C(e)&&`- **Continue**: followup ${e.id} "<message>"`].filter(Boolean).join(`
`)||null}Z({id:"ux-details",order:110,render:t,summary:t});export{o as sessionDeepLink};

//# debugId=598318631633A12464756E2164756E21
