import{yc}from"./opencode-companion-jpk0zcwc.mjs";import{J,on,ia}from"./opencode-companion-90cferj2.mjs";var e=(n,o)=>on(Number(process.env[n])||o);class gt extends J()("opencode/CompanionConfig"){}var ct=ia(gt,()=>({claudeSessionId:yc(),setupRetry:e("OPENCODE_SETUP_RETRY_MS",1500),pluginDataEnv:process.env.CLAUDE_PLUGIN_DATA,platform:process.platform}));
export{gt,ct};

//# debugId=B78506E8E1F6361B64756E2164756E21
