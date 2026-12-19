import{Fe}from"./opencode-companion-w4kcng21.mjs";import{m}from"./opencode-companion-8c9sqygb.mjs";var s=/^[\w.-]+(\/[^\s,]+)?(,[\w.-]+(\/[^\s,]+)?)+$/;Fe("task",{optionalValueOptions:["escalate"],validate:(e,a)=>{if(e.escalate==="")throw m("--escalate= needs a list of profiles, for example --escalate=cheap,smart.");let t=a[0]??"";if(e.escalate===!0&&s.test(t))throw m(`--escalate takes its list only as --escalate=${t} (with "="). Without "=", "${t}" would start the task text. To start the task text with it, use --prompt-file.`)}});

//# debugId=E0E148E999D2E46C64756E2164756E21
