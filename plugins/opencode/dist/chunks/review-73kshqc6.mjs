import{W}from"./opencode-companion-s9xer1qm.mjs";import{t}from"./opencode-companion-zt3nqxhp.mjs";var i=(e,n)=>typeof e==="string"?e:n;function s(e){if(!t(e))return null;if(e.hit){let n=e.savedUSD,r=typeof n==="number"?`, saved $${n.toFixed(4)}`:"";return`- **Review Cache**: hit, reused ${String(e.sourceJobId)} from ${String(e.createdAt)}${r} (--no-cache runs a fresh review)`}return e.bypassed?"- **Review Cache**: skipped (--no-cache)":null}function d(e){return[`- **Adversarial Model**: ${i(e.model,"agent default")} (${String(e.source)})`,`- **Adversarial Session**: ${i(e.sessionId,"none")}`]}function o(e){let n=e.type==="review"?e.review:null;if(!n)return null;let r=n.adversarial;return[s(n.cache),...t(r)?d(r):[]].filter(Boolean).join(`
`)||null}W({id:"review",order:110,render:o,summary:o});

//# debugId=F24139C8E6AC770764756E2164756E21
//# sourceMappingURL=review-73kshqc6.mjs.map
