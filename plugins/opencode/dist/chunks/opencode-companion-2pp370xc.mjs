import{uc}from"./opencode-companion-kt7wcb7g.mjs";import{U,nn,ta}from"./opencode-companion-ccgcw4eg.mjs";var e=(n,o)=>nn(Number(process.env[n])||o);class gt extends U()("opencode/CompanionConfig"){}var ct=ta(gt,()=>({claudeSessionId:uc(),setupRetry:e("OPENCODE_SETUP_RETRY_MS",1500),pluginDataEnv:process.env.CLAUDE_PLUGIN_DATA,platform:process.platform}));
export{gt,ct};

//# debugId=A8B49CF04F66DE0264756E2164756E21
