import{R}from"./opencode-companion-a081tc1h.mjs";import{P}from"./opencode-companion-kmekwf6b.mjs";import{Gt}from"./opencode-companion-wdzcfj5f.mjs";import{I,te}from"./opencode-companion-5tngcgqr.mjs";var s=(t)=>I(te(t,"routing")?.escalation,"to");function zd(t,e){let n=[],r=new Set;for(let o=e;o&&!r.has(o.id);){r.add(o.id),n.push(o);let i=s(o);o=i?R(t,i):null}return n}function Ln(t,e){return zd(t,e).at(-1)??e}function ll(t,e){let n=R(t,e);return n?Ln(t,n):null}function VS(t,e){return zd(t,e).map((n)=>n.id)}function d(t){if(t?.status!=="failed")return!1;let e=te(te(t,"request"),"flags")?.escalate;return Boolean(e)&&!te(t,"routing")?.escalation&&Gt(t.pid)}function or(t){return P(t)||t!==null&&t!==void 0&&d(t)}
export{zd,Ln,ll,VS,or};

//# debugId=D1FD05C9C635171D64756E2164756E21
