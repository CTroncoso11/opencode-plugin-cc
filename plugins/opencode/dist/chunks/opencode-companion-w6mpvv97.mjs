import{t}from"./opencode-companion-zt3nqxhp.mjs";import i from"node:fs";var a=["session_id","cwd","transcript_path","hook_event_name","tool_name","agent_id","last_assistant_message"];function _(s){let e=s.trim(),r=e?JSON.parse(e):{};if(!t(r))return{};let o={...r};for(let n of a)if(n in o&&typeof o[n]!=="string")delete o[n];if("tool_input"in o&&!t(o.tool_input))delete o.tool_input;if("stop_hook_active"in o&&typeof o.stop_hook_active!=="boolean")delete o.stop_hook_active;return o}function Xo(){return _(i.readFileSync(0,"utf8"))}
export{Xo};

//# debugId=1EE23D55D09F13AF64756E2164756E21
//# sourceMappingURL=opencode-companion-w6mpvv97.mjs.map
