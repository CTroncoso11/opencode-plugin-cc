import{an}from"./opencode-companion-zc6hafft.mjs";import p from"node:fs";import l from"node:path";function Ys(r,t){let e=p.readFileSync(l.join(an(),"prompts",r),"utf8").replace(/\r\n/g,`
`);return Object.entries(t).reduce((n,[o,i])=>n.replaceAll(`{{${o}}}`,()=>i),e)}
export{Ys};

//# debugId=3C097C43B210036B64756E2164756E21
