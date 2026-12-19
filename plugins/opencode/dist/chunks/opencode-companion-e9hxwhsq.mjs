var $c="2023-06-01",n={anthropic:"https://api.anthropic.com",openai:"https://api.openai.com"},r={anthropic:"ANTHROPIC_BASE_URL",openai:"OPENAI_BASE_URL"},s=new Set(["localhost","127.0.0.1","[::1]"]),i=(t,e)=>{if(!URL.canParse(e))return!1;let o=new URL(e);return o.host===new URL(n[t]).host?o.protocol==="https:":s.has(o.hostname)},Us=(t,e)=>{let o=e[r[t]]?.replace(/\/+$/,"");return o&&i(t,o)?o:n[t]};function Qo(t){let[e=""]=t.split("#"),o=e.indexOf("/");return o<0?{provider:"",id:e}:{provider:e.slice(0,o),id:e.slice(o+1)}}
export{$c,Us,Qo};

//# debugId=A4B1CFA56DBE534E64756E2164756E21
