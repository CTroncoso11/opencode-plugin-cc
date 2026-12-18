import{Ji}from"./opencode-companion-2p7em4j1.mjs";import p from"node:fs";import l from"node:path";function Lr(r,t){let e=p.readFileSync(l.join(Ji(),"prompts",r),"utf8").replace(/\r\n/g,`
`);return Object.entries(t).reduce((n,[o,i])=>n.replaceAll(`{{${o}}}`,()=>i),e)}
export{Lr};

//# debugId=838A2798B355DAD664756E2164756E21
//# sourceMappingURL=opencode-companion-krzpgem7.mjs.map
