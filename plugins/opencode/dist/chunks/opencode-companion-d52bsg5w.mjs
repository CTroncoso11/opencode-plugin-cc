import{Mr}from"./opencode-companion-f61bwq8k.mjs";import{Ct}from"./opencode-companion-ws73ghdf.mjs";import{l}from"./opencode-companion-5fwxndeb.mjs";import i from"node:fs";import e from"node:path";function Hc(r){if(typeof r==="string"&&!r.trim())throw l("The workspace directory is empty; pass --cwd <dir>.");let o=e.resolve(r||process.cwd());if(r&&!i.statSync(o,{throwIfNoEntry:!1})?.isDirectory())throw l(`Workspace directory does not exist: ${o}`);return Ct(o)}async function Nf(r){if(r!==void 0)return Un(r);let o=Hc(void 0),t=await Mr(o);if(!t)throw l(`No --cwd was given and ${o} is not inside a git repository; pass --cwd <folder>.`);return e.resolve(t)}async function Un(r){let o=Hc(r),t=await Mr(o);return t?e.resolve(t):o}
export{Hc,Nf,Un};

//# debugId=3D0AD853D7BD85AC64756E2164756E21
