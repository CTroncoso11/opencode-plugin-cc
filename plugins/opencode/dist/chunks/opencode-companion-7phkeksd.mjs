import{Pt}from"./opencode-companion-s441yesh.mjs";import{m}from"./opencode-companion-8c9sqygb.mjs";import s from"node:fs";import i from"node:path";function Ix(r){if(typeof r==="string"&&!r.trim())throw m("The workspace directory is empty; pass --cwd <dir>.");let o=i.resolve(r||process.cwd());if(r&&!s.statSync(o,{throwIfNoEntry:!1})?.isDirectory())throw m(`Workspace directory does not exist: ${o}`);return Pt(o)}var t=()=>Promise.all([import("./promise-pgfk43my.mjs"),import("./Workspace-wr105h7p.mjs")]),Px=(r)=>t().then(([{toPromise:o},e])=>o(e.resolveJobWorkspaceOnGit(r))),bl=(r)=>t().then(([{toPromise:o},e])=>o(e.resolveWorkspaceOnGit(r)));
export{Ix,Px,bl};

//# debugId=18C769584303BFE864756E2164756E21
