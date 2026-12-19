import{x}from"./opencode-companion-x6469vwf.mjs";import{o}from"./opencode-companion-x2764h36.mjs";import{_e}from"./opencode-companion-4ccr6rv3.mjs";import{y,e,E}from"./opencode-companion-ccgcw4eg.mjs";function co(r){return["max-cost","max-steps","timeout"].flatMap((t)=>r[t]===void 0?[]:[`--${t}`,r[t]])}var ma=(r,t,i)=>e(function*(){let n=yield*x(()=>_e(r,t));if(!n)return yield*new o({message:`No ${i}. Pass it as text or with --prompt-file <path>.`});return n}),ga=(r,t,i)=>{let n=t===void 0?i:Number(t);return Number.isInteger(n)&&n>=1?y(n):E(new o({message:`--${r} must be a whole number of 1 or more.`}))};
export{co,ma,ga};

//# debugId=CF32FD0FCA5C16BE64756E2164756E21
