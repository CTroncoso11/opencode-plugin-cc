import{Ae}from"./opencode-companion-kntfmpqn.mjs";import{s}from"./opencode-companion-35va5448.mjs";var o=/^[\w.-]+(\/[^\s,]+)?(,[\w.-]+(\/[^\s,]+)?)+$/;Ae("task",{optionalValueOptions:["escalate"],validate:(e,a)=>{if(e.escalate==="")throw s("--escalate= needs a list of profiles, for example --escalate=cheap,smart.");let t=a[0]??"";if(e.escalate===!0&&o.test(t))throw s(`--escalate takes its list only as --escalate=${t} (with "="). Without "=", "${t}" would start the task text. To start the task text with it, use --prompt-file.`)}});

//# debugId=120E7A48B2DC022E64756E2164756E21
//# sourceMappingURL=model-routing-w79785mt.mjs.map
