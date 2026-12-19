import{s}from"./opencode-companion-q996yhg3.mjs";import i from"node:fs";var a=["session_id","cwd","transcript_path","hook_event_name","tool_name","agent_id","last_assistant_message"];function _(r){let n=r.trim(),e=n?JSON.parse(n):{};if(!s(e))return{};let o={...e};for(let t of a)if(t in o&&typeof o[t]!=="string")delete o[t];if("tool_input"in o&&!s(o.tool_input))delete o.tool_input;if("stop_hook_active"in o&&typeof o.stop_hook_active!=="boolean")delete o.stop_hook_active;return o}function el(){return _(i.readFileSync(0,"utf8"))}
export{el};

//# debugId=95EEDBC830D64B4764756E2164756E21
