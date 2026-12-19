import{pl}from"./opencode-companion-68cqm90y.mjs";import{V,vt,Na}from"./opencode-companion-zs3kakp5.mjs";var e=(n,o)=>vt(Number(process.env[n])||o);class Rt extends V()("opencode/CompanionConfig"){}var xt=Na(Rt,()=>({claudeSessionId:pl(),setupRetry:e("OPENCODE_SETUP_RETRY_MS",1500),pluginDataEnv:process.env.CLAUDE_PLUGIN_DATA,platform:process.platform}));
export{Rt,xt};

//# debugId=6308276CE6E15B4D64756E2164756E21
