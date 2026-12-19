import{h}from"./opencode-companion-5fwxndeb.mjs";var n=new Map;function Wa(e){if(!e?.id||typeof e.onStep!=="function")throw TypeError("A step hook needs an id and an onStep function.");n.set(e.id,e)}function rg(e){return n.delete(e)}function gu(){return[...n.values()]}var p=(e,t)=>!e.events||e.events.includes(t._tag);async function og(e,t){for(let o of gu()){if(!p(o,e))continue;try{await o.onStep(e,t)}catch(r){t.log(`[step-hook] ${o.id} failed on ${e._tag}: ${h(r)}`)}}}
export{Wa,rg,gu,og};

//# debugId=15D2BF6972B5CD5164756E2164756E21
