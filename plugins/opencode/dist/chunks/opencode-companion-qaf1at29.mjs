function mc(){return{tokens:{input:0,output:0,reasoning:0,cacheRead:0,cacheWrite:0},costUSD:0,steps:0,cacheHitRatio:null}}function lo(o){let e={input:0,output:0,reasoning:0,cacheRead:0,cacheWrite:0},a=0,r=0;for(let s of o){if(s.type==="assistant")r++;let n=s.tokens;if(n)e.input+=n.input??0,e.output+=n.output??0,e.reasoning+=n.reasoning??0,e.cacheRead+=n.cache?.read??0,e.cacheWrite+=n.cache?.write??0;a+=s.cost??0}let t=e.input+e.cacheRead+e.cacheWrite;return{tokens:e,costUSD:a,steps:r,cacheHitRatio:t>0?e.cacheRead/t:null}}async function st(o,e,a=0){let r=[],t;for(let s=0;s<50;s++){let{data:n=[],cursor:c}=await o.getMessagePage(e,{limit:100,...t?{cursor:t}:{}}),i=n.filter((u)=>(u.time?.created??0)>=a);if(r.push(...i),t=c?.next,!t||i.length<n.length||n.length===0)break}return r}async function Gt(o,e,a=0){return lo(await st(o,e,a))}
export{mc,lo,st,Gt};

//# debugId=70DE2CF1C8E5260E64756E2164756E21
//# sourceMappingURL=opencode-companion-qaf1at29.mjs.map
