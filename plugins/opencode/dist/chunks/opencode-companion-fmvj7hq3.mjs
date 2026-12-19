var r=new Map;function lg(n){if(!n?.id||typeof n.run!=="function")throw TypeError("A run shortcut needs an id and a run function.");r.set(n.id,n)}async function dg(n,t,o){for(let e of r.values())if(await e.run(n,t,o))return!0;return!1}
export{lg,dg};

//# debugId=E31E71596848CA1164756E2164756E21
