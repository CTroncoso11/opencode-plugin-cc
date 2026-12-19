import{x}from"./opencode-companion-mf1b1rns.mjs";import{o}from"./opencode-companion-jsrvgf7y.mjs";import{_e}from"./opencode-companion-kbzby6nb.mjs";import{y,e,E}from"./opencode-companion-90cferj2.mjs";function fo(r){return["max-cost","max-steps","timeout"].flatMap((t)=>r[t]===void 0?[]:[`--${t}`,r[t]])}var ba=(r,t,i)=>e(function*(){let n=yield*x(()=>_e(r,t));if(!n)return yield*new o({message:`No ${i}. Pass it as text or with --prompt-file <path>.`});return n}),Ea=(r,t,i)=>{let n=t===void 0?i:Number(t);return Number.isInteger(n)&&n>=1?y(n):E(new o({message:`--${r} must be a whole number of 1 or more.`}))};
export{fo,ba,Ea};

//# debugId=C609E820EBFE809E64756E2164756E21
