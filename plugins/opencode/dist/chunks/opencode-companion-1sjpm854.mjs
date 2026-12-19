import{Qn,Dr}from"./opencode-companion-ean6gvpc.mjs";import{zS}from"./opencode-companion-ws73ghdf.mjs";import n from"node:fs";var i=8388608,u="OPENCODE_COMPANION_LOG_MAX_BYTES";function s(t=process.env){let r=Number(t[u]);return Number.isInteger(r)&&r>0?r:i}var m=(t)=>`${t}.1`,o=(t,r)=>n.statSync(t).size>=r,c=(t)=>{try{n.rmSync(t,{force:!0})}catch{}};function y(t){let r=m(t);try{n.renameSync(t,r)}catch{let e=`${r}.stale`;c(e),n.renameSync(r,e);try{n.renameSync(t,r)}catch(a){throw n.renameSync(e,r),a}c(e)}}function g(t,r=s()){let e=`${t}.rotate.lock`;try{if(!o(t,r)||Qn(e).kind!=="acquired")return!1}catch{return!1}try{if(!o(t,r))return!1;return y(t),!0}catch{return!1}finally{Dr(e)}}function No(t,r,e=s()){g(t,e),zS(t,r)}
export{No};

//# debugId=674D3CF91D1D7DDE64756E2164756E21
