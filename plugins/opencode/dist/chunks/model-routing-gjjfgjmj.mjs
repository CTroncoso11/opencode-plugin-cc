import{we}from"./opencode-companion-kbzby6nb.mjs";import{l}from"./opencode-companion-5fwxndeb.mjs";var s=/^[\w.-]+(\/[^\s,]+)?(,[\w.-]+(\/[^\s,]+)?)+$/;we("task",{optionalValueOptions:["escalate"],validate:(e,a)=>{if(e.escalate==="")throw l("--escalate= needs a list of profiles, for example --escalate=cheap,smart.");let t=a[0]??"";if(e.escalate===!0&&s.test(t))throw l(`--escalate takes its list only as --escalate=${t} (with "="). Without "=", "${t}" would start the task text. To start the task text with it, use --prompt-file.`)}});

//# debugId=2630D2D3C8FA6BAE64756E2164756E21
