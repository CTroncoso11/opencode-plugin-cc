var r=new Map;function tg(n){if(!n?.id||typeof n.run!=="function")throw TypeError("A run shortcut needs an id and a run function.");r.set(n.id,n)}async function ng(n,t,o){for(let e of r.values())if(await e.run(n,t,o))return!0;return!1}
export{tg,ng};

//# debugId=B758BFBBF2E8661964756E2164756E21
