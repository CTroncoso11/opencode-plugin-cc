import{ee}from"./opencode-companion-hy6ae6ee.mjs";import{A,Dt}from"./opencode-companion-ean6gvpc.mjs";function o(e){return e?`opencode://session/${encodeURIComponent(e)}`:null}function t(e){let n=Dt(e),i=o(e.opencodeSessionId);return[n&&`- **Title**: ${n}`,e.recipe&&`- **Recipe**: ${e.recipe}`,e.parentJobId&&`- **Follow-up of**: ${e.parentJobId}`,e.files?.length&&`- **Attached**: ${e.files.join(", ")}`,i&&`- **Open in OpenCode**: ${i}`,e.type==="task"&&e.opencodeSessionId&&!A(e)&&`- **Continue**: followup ${e.id} "<message>"`].filter(Boolean).join(`
`)||null}ee({id:"ux-details",order:110,render:t,summary:t});export{o as sessionDeepLink};

//# debugId=7BDDB79861B48C4964756E2164756E21
