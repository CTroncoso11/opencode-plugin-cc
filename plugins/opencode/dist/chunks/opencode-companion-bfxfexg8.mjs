import{zt}from"./opencode-companion-zbcs2c7f.mjs";import{_d}from"./opencode-companion-zmnbba35.mjs";import{tS,nS}from"./opencode-companion-qe33h0dc.mjs";import{zi,ns}from"./opencode-companion-pbksmq03.mjs";import{H,fe,he,i,e,y,D}from"./opencode-companion-zs3kakp5.mjs";var Qc=(t,g,p,s,o,l)=>e(function*(){let r=o?zi(o):yield*ns(t.messages,g,p).pipe(D(()=>i(null)));if(!r)return H();let n=typeof s==="string"?s:zt(s),a=null;if(r.tokens.cacheRead>0&&n){let c=yield*nS(()=>y(t.listModels,(f)=>_d(f.data)),n,l);a=he(c)?tS(c.value,r.tokens.cacheRead):null}return fe({...r,cacheSavingsUSD:a})});
export{Qc};

//# debugId=950A7E114B8BE2EA64756E2164756E21
