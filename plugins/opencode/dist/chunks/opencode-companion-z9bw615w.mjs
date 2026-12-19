import{h}from"./opencode-companion-g7tn7jdg.mjs";var n=new Map;function ja(e){if(!e?.id||typeof e.onStep!=="function")throw TypeError("A step hook needs an id and an onStep function.");n.set(e.id,e)}function sg(e){return n.delete(e)}function du(){return[...n.values()]}var p=(e,t)=>!e.events||e.events.includes(t._tag);async function ig(e,t){for(let o of du()){if(!p(o,e))continue;try{await o.onStep(e,t)}catch(r){t.log(`[step-hook] ${o.id} failed on ${e._tag}: ${h(r)}`)}}}
export{ja,sg,du,ig};

//# debugId=AD2217CCCF4D0D5564756E2164756E21
