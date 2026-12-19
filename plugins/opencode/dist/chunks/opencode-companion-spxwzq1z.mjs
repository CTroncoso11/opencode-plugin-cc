import{Es}from"./opencode-companion-ezf9fg3t.mjs";import{l}from"./opencode-companion-5fwxndeb.mjs";var n=600,lh=590,dh=570,uh=30000,ph=250;function Po(r,e,o=n){let t=Number(r??e);if(!Number.isInteger(t)||t<1||t>o)throw l(`--max-wait must be a whole number of seconds between 1 and ${o}.`);return t}var i=()=>import("./job-wait-8cgbpqn6.mjs");async function fh(r,e,o){return(await i()).awaitJobReportPromise(r,e,o,Es())}
export{lh,dh,uh,ph,Po,fh};

//# debugId=1335878C705E1BCB64756E2164756E21
