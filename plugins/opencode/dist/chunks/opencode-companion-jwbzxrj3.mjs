import{cn}from"./opencode-companion-pe33t9vp.mjs";import p from"node:fs";import l from"node:path";function ei(r,t){let e=p.readFileSync(l.join(cn(),"prompts",r),"utf8").replace(/\r\n/g,`
`);return Object.entries(t).reduce((n,[o,i])=>n.replaceAll(`{{${o}}}`,()=>i),e)}
export{ei};

//# debugId=8FC391F5FCCC889964756E2164756E21
