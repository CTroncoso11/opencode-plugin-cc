var n=Object.freeze({OK:0,FAILED:1,RUNNING:2,USAGE:3,NOT_FOUND:4,WAITING:5,BUDGET:6});class ee extends Error{exitCode;constructor(e,o=n.FAILED){super(e);this.name="CompanionError",this.exitCode=o}}var Ud=(e)=>Object.values(n).find((o)=>o===e)??n.FAILED;function s(e){return new ee(e,n.USAGE)}function Bt(e){return String(e??"").replace(/\s*[\r\n]+\s*/g," ").trim()}function d(e){return e instanceof Error?e.message:String(e)}function Qe(e){if(typeof e!=="object"||e===null||!("code"in e))return;return typeof e.code==="string"?e.code:void 0}function ll(e){let o=typeof e==="object"&&e!==null?e:{},t=(typeof o.message==="string"?o.message:"")||(typeof o.error==="string"?o.error:"");return[typeof o.name==="string"&&o.name!=="Error"?o.name:"",t].filter(Boolean).join(": ")||String(e)}
export{n,ee,Ud,s,Bt,d,Qe,ll};

//# debugId=5A4C857EB6A950E764756E2164756E21
//# sourceMappingURL=opencode-companion-35va5448.mjs.map
