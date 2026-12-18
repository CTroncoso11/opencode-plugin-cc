import{W}from"./opencode-companion-s9xer1qm.mjs";import{f,Dt}from"./opencode-companion-49tp4b24.mjs";function o(e){return e?`opencode://session/${encodeURIComponent(e)}`:null}function t(e){let n=Dt(e),i=o(e.opencodeSessionId);return[n&&`- **Title**: ${n}`,e.recipe&&`- **Recipe**: ${e.recipe}`,e.parentJobId&&`- **Follow-up of**: ${e.parentJobId}`,e.files?.length&&`- **Attached**: ${e.files.join(", ")}`,i&&`- **Open in OpenCode**: ${i}`,e.type==="task"&&e.opencodeSessionId&&!f(e)&&`- **Continue**: followup ${e.id} "<message>"`].filter(Boolean).join(`
`)||null}W({id:"ux-details",order:110,render:t,summary:t});export{o as sessionDeepLink};

//# debugId=0694BF565FEF4ACF64756E2164756E21
//# sourceMappingURL=ux-y9jw2408.mjs.map
