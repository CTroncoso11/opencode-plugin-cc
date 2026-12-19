import{hn}from"./opencode-companion-sxb4229e.mjs";import p from"node:fs";import l from"node:path";function ki(r,t){let e=p.readFileSync(l.join(hn(),"prompts",r),"utf8").replace(/\r\n/g,`
`);return Object.entries(t).reduce((n,[o,i])=>n.replaceAll(`{{${o}}}`,()=>i),e)}
export{ki};

//# debugId=352158D88005764B64756E2164756E21
