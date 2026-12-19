import{Z}from"./opencode-companion-f5qyerwa.mjs";import{or,Wg}from"./opencode-companion-endz5094.mjs";import{O}from"./opencode-companion-xg15ze3q.mjs";function n(r){let e=O(r.routing,"tier"),o=O(r.routing,"reason"),t=or(r.verdict);return[e&&`- **Routed**: ${e}${o?`: ${o}`:""}`,...t?Wg(t):[]].filter(Boolean).join(`
`)||null}Z({id:"routing",order:161,render:n,summary:n});

//# debugId=DF2FCA09424DCEF964756E2164756E21
