import{le}from"./opencode-companion-05vsytez.mjs";import{vr,Dh}from"./opencode-companion-7v2jrqbt.mjs";import{I}from"./opencode-companion-5tngcgqr.mjs";function n(r){let e=I(r.routing,"tier"),o=I(r.routing,"reason"),t=vr(r.verdict);return[e&&`- **Routed**: ${e}${o?`: ${o}`:""}`,...t?Dh(t):[]].filter(Boolean).join(`
`)||null}le({id:"routing",order:161,render:n,summary:n});

//# debugId=D6B156C30BE1763A64756E2164756E21
