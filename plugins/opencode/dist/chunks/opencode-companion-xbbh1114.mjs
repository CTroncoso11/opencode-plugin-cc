import{Fr}from"./opencode-companion-2qzpna6a.mjs";import{Ct}from"./opencode-companion-v4mhrby9.mjs";import{l}from"./opencode-companion-g7tn7jdg.mjs";import i from"node:fs";import e from"node:path";function jc(r){if(typeof r==="string"&&!r.trim())throw l("The workspace directory is empty; pass --cwd <dir>.");let o=e.resolve(r||process.cwd());if(r&&!i.statSync(o,{throwIfNoEntry:!1})?.isDirectory())throw l(`Workspace directory does not exist: ${o}`);return Ct(o)}async function Tf(r){if(r!==void 0)return Nn(r);let o=jc(void 0),t=await Fr(o);if(!t)throw l(`No --cwd was given and ${o} is not inside a git repository; pass --cwd <folder>.`);return e.resolve(t)}async function Nn(r){let o=jc(r),t=await Fr(o);return t?e.resolve(t):o}
export{jc,Tf,Nn};

//# debugId=D18B3F0DA9F773CB64756E2164756E21
