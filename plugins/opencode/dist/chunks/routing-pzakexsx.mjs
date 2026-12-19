import{ee}from"./opencode-companion-hy6ae6ee.mjs";import{sr,Vg}from"./opencode-companion-80hsdv4y.mjs";import{O}from"./opencode-companion-q996yhg3.mjs";function n(r){let e=O(r.routing,"tier"),o=O(r.routing,"reason"),t=sr(r.verdict);return[e&&`- **Routed**: ${e}${o?`: ${o}`:""}`,...t?Vg(t):[]].filter(Boolean).join(`
`)||null}ee({id:"routing",order:161,render:n,summary:n});

//# debugId=1DDE9057DFE3F8BE64756E2164756E21
