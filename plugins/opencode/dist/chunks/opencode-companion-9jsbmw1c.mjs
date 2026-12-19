import{x}from"./opencode-companion-qr12nd91.mjs";import{Ke}from"./opencode-companion-w4kcng21.mjs";import{o}from"./opencode-companion-dpxnjw9z.mjs";import{i,e,b}from"./opencode-companion-zs3kakp5.mjs";function Jo(r){return["max-cost","max-steps","timeout"].flatMap((t)=>r[t]===void 0?[]:[`--${t}`,r[t]])}var Va=(r,t,s)=>e(function*(){let n=yield*x(()=>Ke(r,t));if(!n)return yield*new o({message:`No ${s}. Pass it as text or with --prompt-file <path>.`});return n}),Ha=(r,t,s)=>{let n=t===void 0?s:Number(t);return Number.isInteger(n)&&n>=1?i(n):b(new o({message:`--${r} must be a whole number of 1 or more.`}))};
export{Jo,Va,Ha};

//# debugId=3BCE24953F107FCF64756E2164756E21
