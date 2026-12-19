import{ys}from"./opencode-companion-ft2207xe.mjs";import{l}from"./opencode-companion-g7tn7jdg.mjs";var n=600,th=590,nh=570,rh=30000,oh=250;function Ao(r,e,o=n){let t=Number(r??e);if(!Number.isInteger(t)||t<1||t>o)throw l(`--max-wait must be a whole number of seconds between 1 and ${o}.`);return t}var i=()=>import("./job-wait-3hqge5er.mjs");async function sh(r,e,o){return(await i()).awaitJobReportPromise(r,e,o,ys())}
export{th,nh,rh,oh,Ao,sh};

//# debugId=8E16E95B9696041D64756E2164756E21
