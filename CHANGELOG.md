# Changelog

All notable changes to this project are listed here. Release entries are
written by release-please from Conventional Commits; see
[docs/release.md](docs/release.md). The 3.0.0 highlights are written by hand.

## [3.3.1](https://github.com/CTroncoso11/opencode-plugin-cc/compare/source-v3.3.0...source-v3.3.1) (2026-12-19)


### Bug Fixes

* **mcp:** start the MCP server on Windows without sh on PATH ([ceb09f5](https://github.com/CTroncoso11/opencode-plugin-cc/commit/ceb09f50e0096d9073d67e615653601710de283f))

## [3.3.0](https://github.com/CTroncoso11/opencode-plugin-cc/compare/source-v3.2.0...source-v3.3.0) (2026-12-19)


### Features

* install from main without a branch name ([f65955c](https://github.com/CTroncoso11/opencode-plugin-cc/commit/f65955cdc2b310329566db0db464221db992b1bd))


### Bug Fixes

* a warm socket that closed early falls back at once ([22dcdd4](https://github.com/CTroncoso11/opencode-plugin-cc/commit/22dcdd4c8cda7824cb17ccb3a2da6647ff9a5bd6))
* **audit:** a finished job's audit line is written in the same state update ([7cae5be](https://github.com/CTroncoso11/opencode-plugin-cc/commit/7cae5be352ef2e1ce308ad75b3ce88cf5765c783))
* **effect:** do not interrupt the cleanup of a cancelled run ([02d51b7](https://github.com/CTroncoso11/opencode-plugin-cc/commit/02d51b74107df0ca3db634348b10431e511a6fd7))

## [3.2.0](https://github.com/CTroncoso11/opencode-plugin-cc/compare/source-v3.1.0...source-v3.2.0) (2026-12-19)

Known test limits: as for 3.1.0.


### Features

* **costs:** show routing and escalation for fanout and best-of dry runs ([15b9985](https://github.com/CTroncoso11/opencode-plugin-cc/commit/15b998547e0d63ab67ebb75054f66c4bc4a13ec5))
* **policy:** chain the live audit log and check it with policy verify ([aa93949](https://github.com/CTroncoso11/opencode-plugin-cc/commit/aa939494b561504e37f4de2bab66960844da5ff5))


### Bug Fixes

* **queue:** release the queue when its runner is cancelled ([fe9c8e3](https://github.com/CTroncoso11/opencode-plugin-cc/commit/fe9c8e31b4ab3c4f96dda8dd5d459e7484cec9d7))
* **routing:** keep the model named for a best-of or fanout child ([027d308](https://github.com/CTroncoso11/opencode-plugin-cc/commit/027d308ace7325cf157f70ba88518b71fd3504ad))

## [3.1.0](https://github.com/CTroncoso11/opencode-plugin-cc/compare/source-v3.0.0...source-v3.1.0) (2026-12-19)

Known test limits: this version is not tested on a real Mac. Batch mode and the
billing comparison are tested only against a fake provider.


### Features

* add a code mode API and a script runner ([e67fb8b](https://github.com/CTroncoso11/opencode-plugin-cc/commit/e67fb8bc0619f00934e8fff9186744f5768d6c1e))
* add an MCP server on the code mode API ([0066d57](https://github.com/CTroncoso11/opencode-plugin-cc/commit/0066d578b76829e89365b59eced3631b6e060af5))
* add open, save-recipe, diff, update, dashboard and selftest commands and remote job notifications ([599cd18](https://github.com/CTroncoso11/opencode-plugin-cc/commit/599cd182d12330e53ea3d8eff02147243638dcc3))
* add the opencode-code-mode skill ([b8fd71e](https://github.com/CTroncoso11/opencode-plugin-cc/commit/b8fd71efa8658ce3a7e6f488d9a9c5ec60593b73))
* **api:** expose the pack task options, a generic command call and MCP estimate, topic and cheap-first ([8aab054](https://github.com/CTroncoso11/opencode-plugin-cc/commit/8aab0544b64b17db79a393aa80da751d138bece1))
* **control:** stall detection, checkpoints, step history and time breakdown ([5612024](https://github.com/CTroncoso11/opencode-plugin-cc/commit/561202445cead3f4b2aed6c849bd032421fb019a))
* costs pack with estimates, budgets, reports, dry run, batch and billing check ([28e823a](https://github.com/CTroncoso11/opencode-plugin-cc/commit/28e823a8bf9c3074825c3cfc8c3c9bbce44fde59))
* flow files, tdd, fanout-split, judge and ping-pong ([21f1d62](https://github.com/CTroncoso11/opencode-plugin-cc/commit/21f1d6213172c949d5f12b85cc2e104ecfad4f9c))
* model routing pack (cheap-first, review models, fallback, adaptive, local tier, verdicts) ([28feec5](https://github.com/CTroncoso11/opencode-plugin-cc/commit/28feec519b2fd7a17d095d1e3f329663c654b9c3))
* **platform:** warm companion, worktree pool, faster Windows process listing and resource hygiene ([5da8a2a](https://github.com/CTroncoso11/opencode-plugin-cc/commit/5da8a2aad25b23475eadcbc7c7addc7e8d3ae6f1))
* **policy:** approval rules per path, team config file, signed audit export ([3741f1d](https://github.com/CTroncoso11/opencode-plugin-cc/commit/3741f1d953a1125f4028cdc4909db681cec23f63))
* prompt pack - sticky sessions, result reuse, shorter prompts, codegraph ([fdcc4dd](https://github.com/CTroncoso11/opencode-plugin-cc/commit/fdcc4ddaeaff457dc0d486ef11a3c8acb01ae5a0))
* **review:** verdict for every review, model fallback and routed dry runs ([f227c01](https://github.com/CTroncoso11/opencode-plugin-cc/commit/f227c01159f7e2e0a58d64eff9e3fd052a55c641))
* shared base for the next packs ([6674be5](https://github.com/CTroncoso11/opencode-plugin-cc/commit/6674be5c1ef7bbd815b5148755e2d52a0bb1793d))
* tell API callers the review job id before the review runs ([48a6ab2](https://github.com/CTroncoso11/opencode-plugin-cc/commit/48a6ab2831140e26fdd768f8088bd547b2eac593))
* typed agent results, GitHub issue and CI fix commands, and scheduled tasks ([139cfc9](https://github.com/CTroncoso11/opencode-plugin-cc/commit/139cfc95372e30e51c9add9fe3c3564177625ec1))
* waiting notifications, notifications.minSeconds, and open-pr checks and published state ([d21c1a4](https://github.com/CTroncoso11/opencode-plugin-cc/commit/d21c1a4b159966b2e7420926ab3fc912698e80c9))


### Bug Fixes

* **cancel:** interrupt the session until it stays idle ([7eedd1e](https://github.com/CTroncoso11/opencode-plugin-cc/commit/7eedd1e88786b853ad42290d58ea6dc9b785486e))
* close six review findings (log rotation restore, waiting notices, ++ secret scan, open-pr reuse, published state docs, verdictless review cache) ([f6dbc5b](https://github.com/CTroncoso11/opencode-plugin-cc/commit/f6dbc5bad527b920963ccb2d4889a8f45fb26044))
* close the gate findings on shell quoting, team rules, locks and Windows schedules ([3ad4baf](https://github.com/CTroncoso11/opencode-plugin-cc/commit/3ad4baf7eed641f76170e2ef6d58e339f3de7e55))
* confine the MCP tools to the project and split changes into apply and discard ([4ba4517](https://github.com/CTroncoso11/opencode-plugin-cc/commit/4ba45178536e1ba5c8b558acb6488cf1b93e9ba2))
* **control:** log step-hook failures, share snapshotAfter, test rollback conflict ([ce25bc1](https://github.com/CTroncoso11/opencode-plugin-cc/commit/ce25bc181133db573786e1b633e7795ec36e1d7e))
* **costs:** trusted provider base URLs, locked stores, surfaced batch and alert errors, dry run on fanout and best-of ([5eb6096](https://github.com/CTroncoso11/opencode-plugin-cc/commit/5eb60961e8d7edec5e2e55a410680131e2980432))
* **flows:** check tdd red scope, split paths, judge gate and flow verify reuse ([013745e](https://github.com/CTroncoso11/opencode-plugin-cc/commit/013745e7a10e46f855ecc4d01005b4b3a5a5abff))
* harden the code mode API and the script runner ([7b1e2da](https://github.com/CTroncoso11/opencode-plugin-cc/commit/7b1e2da4ab657ad432978a2fe2e763fb4eb0df62))
* **integrations:** make open-pr resumable, stage only job files, set PATH in scheduler launcher ([f5664b0](https://github.com/CTroncoso11/opencode-plugin-cc/commit/f5664b0b5d9214827a840c696480d97ac85dd96b))
* **platform:** lock audit appends and log rotation, claim-time worktree age, daemon start backoff, verified WMI script, release hygiene ([a49c98c](https://github.com/CTroncoso11/opencode-plugin-cc/commit/a49c98c88b92039057475320f7fa36452f04a482))
* **policy:** block model routing in team files, warn on broken team file, cache team layer, tidy audit export ([ab97808](https://github.com/CTroncoso11/opencode-plugin-cc/commit/ab978083f5075103df8cf8e238c337a1793c6afd))
* prompt pack keeps Effect off the hook path, keys reuse on attachments and flags ([b19a8f4](https://github.com/CTroncoso11/opencode-plugin-cc/commit/b19a8f4b0cbd3e8beec8181f0c69726a2206b05c))
* rotate job logs by rename so no appended line is lost ([2805926](https://github.com/CTroncoso11/opencode-plugin-cc/commit/2805926e334881c92604aa1999652b9d1a53e170))
* **routing:** request a verdict on native reviews, skip plan-first outcomes ([bcf39ef](https://github.com/CTroncoso11/opencode-plugin-cc/commit/bcf39efa94a6602d1a65a68d3714694cb7d8708d))
* selftest removes its own job record and files ([b9e599f](https://github.com/CTroncoso11/opencode-plugin-cc/commit/b9e599f47aa8d9bbbc5bc02ecd453bae86a1ece6))
* time out local server probes with Effect and parse bundle imports with TypeScript ([8025e17](https://github.com/CTroncoso11/opencode-plugin-cc/commit/8025e17497eb83d8b6270ecd999c04c27b6c1734))
* **ux:** notify only jobs of 30s or more, report delivery failures, map waiting-input, label selftest task, exit 0 on update lookup failure ([d74b9bf](https://github.com/CTroncoso11/opencode-plugin-cc/commit/d74b9bf33a72722212adf69050263ba0c2a29e2e))


### Performance Improvements

* load the job healing code only when a job needs it ([ce38e97](https://github.com/CTroncoso11/opencode-plugin-cc/commit/ce38e977ffef692adc47a181da3b1e8ff9766525))
* **setup:** load the text-only setup hints on demand ([f36c2fb](https://github.com/CTroncoso11/opencode-plugin-cc/commit/f36c2fb7852cf0ddf739780222754c4454ea96bd))
* **skills:** cut opencode-runtime and opencode-result-handling to reference files with size budgets ([79d1d68](https://github.com/CTroncoso11/opencode-plugin-cc/commit/79d1d68aee134991458d71e0e612cbd0b4524bf3))
* stop loading all of Effect and unused modules at start-up ([91fe454](https://github.com/CTroncoso11/opencode-plugin-cc/commit/91fe45414ec018622f1e122374c0455c0d302413))

## [3.0.0](https://github.com/CTroncoso11/opencode-plugin-cc/compare/v1.1.0...source-v3.0.0) (2026-12-18)


### Features

* **args:** support repeatable list options ([8f31f19](https://github.com/CTroncoso11/opencode-plugin-cc/commit/8f31f19dcec2b09f8163dabc4962a2cab6bd2e69))
* **budget:** enforce the daily and per-job budget during review and task runs ([f8c911b](https://github.com/CTroncoso11/opencode-plugin-cc/commit/f8c911beff54fddf887384aa989e50fd0a56aba0))
* **cli:** let modules extend subcommand options and auto-load extensions ([6458d38](https://github.com/CTroncoso11/opencode-plugin-cc/commit/6458d3842c925e10d73f4c5e908ea3b5f9a96274))
* **config:** add validated plugin settings with workspace overrides ([0a38798](https://github.com/CTroncoso11/opencode-plugin-cc/commit/0a387985c362ced6edb03e2c26360bd1a76fbc00))
* **core:** add the Effect core and port setup and status to it ([85b061e](https://github.com/CTroncoso11/opencode-plugin-cc/commit/85b061eb20fd0451d94aee629e6ce7d8a58666c0))
* **cost:** usage in reports, cost command, watchdog limits and audit log ([9a0301c](https://github.com/CTroncoso11/opencode-plugin-cc/commit/9a0301c94c293351f62f50271eb8640a949828d2))
* **efficiency:** add summary reports and the blocking run path ([7923945](https://github.com/CTroncoso11/opencode-plugin-cc/commit/7923945dd89d7e3e3196f382bf0fe53b4f428c8d))
* **flows:** add fanout, best-of and queue subcommands ([a4251f6](https://github.com/CTroncoso11/opencode-plugin-cc/commit/a4251f6e15ab8df98f37c69faaf39d93db5ee062))
* **hooks:** ask for a cross-review of OpenCode write jobs ([d4e2546](https://github.com/CTroncoso11/opencode-plugin-cc/commit/d4e254643b76c5d025467aeaadfabc6412850266))
* **interactive:** relay OpenCode questions and permission requests ([fb21e2c](https://github.com/CTroncoso11/opencode-plugin-cc/commit/fb21e2cb5bdb052e0854c6b6770c537f9809a982))
* **jobs:** add task lifecycle hooks, v3 job fields and usage recording ([5a88b85](https://github.com/CTroncoso11/opencode-plugin-cc/commit/5a88b85423e012f8394ee41f0d78d35c5c1dcf3c))
* **jobs:** report files changed outside git from the session diff or write tools ([a2add54](https://github.com/CTroncoso11/opencode-plugin-cc/commit/a2add54ef96f7669c2c2dfba0c57225b7f930cd4))
* **launcher:** run bundled entry points with a source fallback ([3ceccca](https://github.com/CTroncoso11/opencode-plugin-cc/commit/3ceccca63ceb2b961541b8b82bd076ee84be7e85))
* **model-routing:** profiles per command, --escalate, models and config commands ([5f2c179](https://github.com/CTroncoso11/opencode-plugin-cc/commit/5f2c179af4e61df910c4d89772d2a46aedd40c45))
* **prune:** prune subcommand, retention-based job cap and light automatic prune ([003b41a](https://github.com/CTroncoso11/opencode-plugin-cc/commit/003b41abe8d774468aef54dd722399443ebfa78e))
* **review:** review cache, focus, staged scope, adversarial mode and cheaper stop gate ([237e2cd](https://github.com/CTroncoso11/opencode-plugin-cc/commit/237e2cd0a9437bab177469facc611dad61337a51))
* **safety:** isolated runs, apply/discard/undo, edit rules and secret scan ([78305c4](https://github.com/CTroncoso11/opencode-plugin-cc/commit/78305c463d6c21e7017fe91d2445d78374def91c))
* **server:** wake session waits from the SDK event stream, keep polling as fallback ([1e9151a](https://github.com/CTroncoso11/opencode-plugin-cc/commit/1e9151ac58ebce393c939975452ac1e8bdc2bc5e))
* **setup:** retry and report provider errors, warn on a newer server than the client ([2bccc76](https://github.com/CTroncoso11/opencode-plugin-cc/commit/2bccc7695ff63c2c0d7441bad79ad9e45cc77002))
* **status:** expose every v3 job field in status --json ([e96bd75](https://github.com/CTroncoso11/opencode-plugin-cc/commit/e96bd759882a8cb8b67cb2a1ce3706e15dd0982a))
* **status:** live task progress and OpenCode background jobs in status and result ([61a1c62](https://github.com/CTroncoso11/opencode-plugin-cc/commit/61a1c62e1e67ce409e96ceb70d805101443f99a2))
* **task:** add --plan-first with approve, and --verify with --verify-retries ([b878c7d](https://github.com/CTroncoso11/opencode-plugin-cc/commit/b878c7d000798a910354ec0d3356542dfc42cc7f))
* **tasks:** pass the workspace to option validators and send prompt attachments ([fc79939](https://github.com/CTroncoso11/opencode-plugin-cc/commit/fc799392be34e479f2499b7e46cf4984fd79a765))
* **usage:** add per-session token, cost and step totals ([0c47226](https://github.com/CTroncoso11/opencode-plugin-cc/commit/0c47226186574afd7873e325273438b7695848da))
* **ux:** titles, recipes, attachments, notifications, followup, status filters, statusline and sync-rules ([a482475](https://github.com/CTroncoso11/opencode-plugin-cc/commit/a482475ea2165a870848211cab107a3738440f39))
* **worktree:** add per-job git worktree helpers ([aa33e3b](https://github.com/CTroncoso11/opencode-plugin-cc/commit/aa33e3b93af04cf35141c4b149b5ef8f1e4f66fb))
* **wrappers:** progress lines, git-root default folder and --isolation auto ([6942549](https://github.com/CTroncoso11/opencode-plugin-cc/commit/6942549e3f3da2e73eeee15657467dd88d8403b8))


### Bug Fixes

* address review findings for the parallel flows migration ([d520f13](https://github.com/CTroncoso11/opencode-plugin-cc/commit/d520f133935440cc75573f914ab73854dc08dd63))
* address the v3 review findings in jobs, safety, flows and reports ([59d727b](https://github.com/CTroncoso11/opencode-plugin-cc/commit/59d727b13ecd69b799e3877b95bb3770f99310dc))
* **budget:** keep the budget stop when the abort wins the race, record live usage, watch the adversarial pass ([2186e82](https://github.com/CTroncoso11/opencode-plugin-cc/commit/2186e82d3191475280726c763ab2e860da0d6007))
* **ci:** require an expected latest version, accept range pins, run through symlinks and keep the latest job non-blocking on PRs ([1abb193](https://github.com/CTroncoso11/opencode-plugin-cc/commit/1abb193b8efb8110dd3f86995d14d25113759dca))
* **cli:** refuse an empty --cwd instead of using the current folder ([511265a](https://github.com/CTroncoso11/opencode-plugin-cc/commit/511265ac683cddba1eb029ecf3954e0ea4d63026))
* close gate findings on worktrees, budgets, interruption and job races ([687c572](https://github.com/CTroncoso11/opencode-plugin-cc/commit/687c5720706a34479f5e0f2507eeec52e664ee6e))
* close review gaps in the verify loop and plan approval ([067af34](https://github.com/CTroncoso11/opencode-plugin-cc/commit/067af3424625d44e94d199eca213d5763fd80562))
* **companion:** pass runtime flags to the background worker ([8a50ec4](https://github.com/CTroncoso11/opencode-plugin-cc/commit/8a50ec485de513ae688baf811b6cdbe150b5b5f6))
* **core:** end by the signal after the finalizers ran ([de04c0f](https://github.com/CTroncoso11/opencode-plugin-cc/commit/de04c0fd1832dfaaf2c19436537b8cc79e847c84))
* **core:** keep jobs with invalid fields and share pure job helpers ([e99f957](https://github.com/CTroncoso11/opencode-plugin-cc/commit/e99f957d78027609132b50e3db75d2c9fb9ef2d0))
* **cost:** enforce limits outside git and count every run's spend ([f0a3efa](https://github.com/CTroncoso11/opencode-plugin-cc/commit/f0a3efa28c91fe2599e556a4ffefc00eb6fe275e))
* **cost:** read audit spend leniently and decode server statistics leniently ([540eaa7](https://github.com/CTroncoso11/opencode-plugin-cc/commit/540eaa7c3bbe1b61cbcc80910118c67df1acc1af))
* **efficiency:** keep the run worker alive and the summary mode across waits ([fb61644](https://github.com/CTroncoso11/opencode-plugin-cc/commit/fb616443cfa72a75488fa5371e2812fde7387e0b))
* **flows:** keep parent jobs true after cancel, timeouts and dead coordinators ([4b5d329](https://github.com/CTroncoso11/opencode-plugin-cc/commit/4b5d329a2aebde5ba228730057da32df8e8a0d23))
* **git:** keep the index time stamp on the private index copy ([69c537d](https://github.com/CTroncoso11/opencode-plugin-cc/commit/69c537d0ed67a1db4f757a635773f1b70551c263))
* **hooks:** run the cross-review hook only for companion calls ([80c0595](https://github.com/CTroncoso11/opencode-plugin-cc/commit/80c0595aad544918768277cc16368b94c7da032c))
* **interactive:** address review findings for answer and the Inbox service ([ecab041](https://github.com/CTroncoso11/opencode-plugin-cc/commit/ecab0418ad5a7484cd7b34a63a718ecb9d40086f))
* **interactive:** harden answering and relaying waiting OpenCode jobs ([06f9f2e](https://github.com/CTroncoso11/opencode-plugin-cc/commit/06f9f2ee20c86cc66cd64a7b2087dcf8f5c26044))
* **jobs:** leave a job with a live worker to it, and cancel its whole process tree ([3dff764](https://github.com/CTroncoso11/opencode-plugin-cc/commit/3dff764f3a5aa125f939a6c9ad050699a8d553c4))
* keep review, stop gate and command interruption in parity with the JavaScript flow ([c961e64](https://github.com/CTroncoso11/opencode-plugin-cc/commit/c961e64593759b3fedd91f1f4f5af23acced4b15))
* **launcher:** explain how to switch to the release when a copy has no build ([cb33b09](https://github.com/CTroncoso11/opencode-plugin-cc/commit/cb33b09af5348b0dac6d8929fef2f3430545e5a1))
* **launcher:** require Node 22.6, the minimum the sources need ([1a6e5e5](https://github.com/CTroncoso11/opencode-plugin-cc/commit/1a6e5e5b662815953a720af2713695626dee84d0))
* **model-routing:** follow escalation chains, wait for cold model lists, use gate.model ([e31f4d3](https://github.com/CTroncoso11/opencode-plugin-cc/commit/e31f4d3e55949fcde1b7d9ec73457226f5bc8b27))
* **parallel:** keep the worktrees of a cancelled parent ([2e16de3](https://github.com/CTroncoso11/opencode-plugin-cc/commit/2e16de3ab393d70f5df6fef83ad1046398cd998b))
* **queue:** release the queue before the runner job records its end ([432c151](https://github.com/CTroncoso11/opencode-plugin-cc/commit/432c151b8aaedf4267bf223db2413ab7120a8b8b))
* **release:** ship third-party licenses and guard the dry-run output folder ([24afecc](https://github.com/CTroncoso11/opencode-plugin-cc/commit/24afecc2aefd4b0a3dc1c2eef213d4edd5812f7c))
* **review:** review commit-only turns in the stop gate and keep paid reviews ([3abc7fb](https://github.com/CTroncoso11/opencode-plugin-cc/commit/3abc7fb61bd08f155a880c31bc3ca16199e67911))
* **runtime:** lighter event waits and progress, scoped session diff, version and setup reports ([ded8505](https://github.com/CTroncoso11/opencode-plugin-cc/commit/ded850573c224d867ece2708c35e162647f981c5))
* **safety:** keep unknown isolation states, type git failures and drop dead shims ([ed1e656](https://github.com/CTroncoso11/opencode-plugin-cc/commit/ed1e656b317611031b86f1cc233d0d5ac06cf886))
* **safety:** undo only OpenCode's own changes and close isolation gaps ([220355e](https://github.com/CTroncoso11/opencode-plugin-cc/commit/220355ef5a15629f9dd203593f4ae2ec0891a633))
* **server:** lift a plan run's read-only denies when the session turns writable ([a57f6d1](https://github.com/CTroncoso11/opencode-plugin-cc/commit/a57f6d136e2b1ee8f4fc1a53c28947fa48319ad6))
* single coverage script with thresholds ([162097e](https://github.com/CTroncoso11/opencode-plugin-cc/commit/162097e36c4224f971f218a78b81db86dc6e56ea))
* **state:** key workspace state by the real path so short 8.3 and linked paths find the same jobs ([e843d25](https://github.com/CTroncoso11/opencode-plugin-cc/commit/e843d25b9c6d6be47b1e8e0a5f22441ff5986a0f))
* **status:** live budget spend, one queue read per workspace, exact docs and more tests ([485af26](https://github.com/CTroncoso11/opencode-plugin-cc/commit/485af268c26ed35cf90a0126d04d94fc1c73b27c))
* **task:** lift a plan's read-only denies only when its approval starts ([1bbb900](https://github.com/CTroncoso11/opencode-plugin-cc/commit/1bbb900fd183d6c636a8853b763e7df7aad140f8))
* **task:** make plan approval and --verify behave as documented ([dffb91f](https://github.com/CTroncoso11/opencode-plugin-cc/commit/dffb91f25d485ae6e63a988a79af1eecb10bf296))
* **usage:** page session messages by cursor without an order ([26744e6](https://github.com/CTroncoso11/opencode-plugin-cc/commit/26744e68215aa1a42bc73d1ed97cad856e032d93))
* **ux:** address review findings for the ux pack ([1f4f0f3](https://github.com/CTroncoso11/opencode-plugin-cc/commit/1f4f0f357eb43af8884038016e6ec1e159fe1223))
* **ux:** count partial audit lines in statusline and check pack shims ([743c1db](https://github.com/CTroncoso11/opencode-plugin-cc/commit/743c1dbd9eb238dad8c3431a12dd4a14564b1f73))
* **verify:** end a verify run after the command exits even when a background process holds its pipes ([9a1cce1](https://github.com/CTroncoso11/opencode-plugin-cc/commit/9a1cce12dfbff0c3f7d0b3ff1e50eb8b3d87019d))
* **wrappers:** forward --quiet in wait rounds, approve outside git, flag-neutral isolation errors ([573ccde](https://github.com/CTroncoso11/opencode-plugin-cc/commit/573ccde17765036abd598458ffae7d239ba86d3b))


### Miscellaneous Chores

* release 3.0.0 ([3b3ecf2](https://github.com/CTroncoso11/opencode-plugin-cc/commit/3b3ecf2e8a12c7e06730db83106f26cf7af83941))

## 3.0.0 highlights

Version 3 adds cost control, model routing, safety, interactive jobs and
parallel flows on top of the v2 companion. The companion is now a thin
dispatcher with one file per subcommand, report sections, job hooks and one
settings file (`docs/v3-contract.md`).

### New subcommands

| Subcommand | What it does |
| --- | --- |
| `run` | `task --wait`: start a tracked task and block until it ends or `--max-wait` (default 570 s, at most 590) passes |
| `cost` | Spend per day, model and workspace from the audit log and the OpenCode server (`--days`, `--since`, `--all`, `--json`) |
| `models` | Server models with price, context, variants and the profiles that use them (`--all`, `--provider`, `--search`, `--json`) |
| `config` (extended) | `--set <key>=<value>`, `--unset <key>`, `--scope global\|workspace` for every setting; a model routing section, `routing`, `settings` and `overrides` in `--json`; a model or profile set with `--set` is checked against the server |
| `prune` | Remove old jobs and their files (`--days`, `--max-jobs`, `--dry-run`, `--all`, `--json`) |
| `apply` | Apply an isolated task's worktree to the repository, conflict-safe (`--keep`, `--json`) |
| `discard` | Remove an isolated task's worktree and branch (`--json`) |
| `undo` | Revert the files OpenCode changed in a task, or undo an isolated task (`--dry-run`, `--json`) |
| `approve` | Approve a `--plan-first` plan and build it in the same session (`--model`, `--prompt-file`, `--verify`, `--verify-retries`, `--background`, `--wait`, `--max-wait`) |
| `followup` | Continue a finished task's session with a new message, from any folder |
| `answer` | Answer a question or permission request a job waits on (`--field`, `--reject`, `--item`, `--json`) |
| `statusline` | One status-bar line with active jobs and today's jobs and spend, from local state and the audit log (`--json`, `--all`) |
| `sync-rules` | Copy `CLAUDE.md` rules into a managed block of `AGENTS.md` (`--check`, `--dry-run`, `--remove`, `--source`, `--target`) |
| `fanout` | Run several tasks in parallel worktrees; `fanout diff\|apply\|discard <id> [n...]` |
| `best-of` | Run one task on 2 to 5 models and compare; `best-of pick\|diff\|discard` |
| `queue` | `add` (`--title`, task flags), `list` (`--json`), `remove`, `clear` (`--all`), `run` (`--wait`, `--stop-on-failure`, `--max-wait`): tasks one after another |

### New flags

`task` and `run`:

- Limits: `--max-cost <usd>`, `--max-steps <n>`, `--max-files <n>`,
  `--max-lines <n>`, `--timeout <duration>`. A watchdog stops the task with a
  `budget:`, `size:` or `timeout:` reason; `budgets.dailyUSD` blocks new work.
- Routing: `--model` takes a profile name; `--escalate[=<profiles>]` retries a
  failed run with the next profile in the same session.
- Reports: `--summary`, `--full`, `--max-wait <s>`.
- Safety: `--isolate`, `--allow-path <glob>` (repeatable), `--allow-protected`,
  `--allow-secrets`.
- Flows: `--plan-first`, `--approve` (with `--resume-job`), `--verify "<cmd>"`,
  `--verify-retries <n>`.
- UX: `--title <text>`, `--recipe <name>`, `--file <path>` (repeatable),
  `--notify`.
- Interactive: `--no-questions`, `--unattended`.

`review`: `--focus "<text>"`, `--scope staged`, `--adversarial`, `--no-cache`,
`--title`, `--notify`, `--summary`, `--full`, and `--model <profile>`.

`status`: `--all` (every session in every workspace), `--status <list>`,
`--title <text>`, `--limit <n>`.

`result` and `wait-and-result`: `--summary`, `--full`.

`fanout`: `--task` (repeatable), `--tasks-file`, `--concurrency`, `--apply`.
`best-of`: `--models`. Both: `--setup "<cmd>"`, `--base <ref>`, `--verify`,
`--background`, `--max-wait`, `--title`, plus the task flags for the children (also
`--escalate`; not `--resume-last`, `--resume-job`, `--fresh`, `--wait` or
`--approve`; `--isolate` is refused because every child already has a
worktree). `queue add` takes the same task flags; `--isolate` is refused there
too, since queued tasks run in the workspace.

`approve`: `--model`, `--prompt-file`, `--verify`, `--verify-retries`,
`--background`, `--wait` and `--max-wait`.

`config`: `--set <key>=<value>`, `--unset <key>`, `--scope global|workspace`.

### New slash commands

`/opencode:cost`, `/opencode:undo`, `/opencode:followup`, `/opencode:models`,
`/opencode:config`, `/opencode:answer`, `/opencode:approve`,
`/opencode:ship-task`, `/opencode:fanout`, `/opencode:best-of`,
`/opencode:queue`. `/opencode:delegate`, `/opencode:review`,
`/opencode:status`, `/opencode:result` and `/opencode:setup` take the new flags.

### Other changes

- Session waits wake on the SDK event stream; polling stays as the fallback.
- `status` shows live progress (steps, tool, files, tokens, cost) and
  OpenCode background jobs; `status --json` is `schemaVersion: 2` with
  `title`, `parentJobId`, `progress`, `backgroundJobs` and `inbox`.
- Every report has `### Usage` (cost, tokens, steps, cache hit rate and
  saving); every finished job and stop gate goes to `audit.jsonl`.
- Files changed outside git come from the session diff or the write tools.
- The stop review gate skips unchanged trees, uses `gate.model` (then
  `commandModels.gate`, then the plan agent's model) and respects the daily
  budget.
- Reviews are cached per change set; a missing base branch falls back to the
  working tree with a note.
- Protected paths (`.env*`, lockfiles, migrations) are denied by default; a
  prompt with secrets is refused before anything is sent.
- Jobs in a detached worker (`run`, `task --background`, `followup`,
  `approve`, and fanout, best-of and queue children) relay OpenCode questions
  and permission requests (`waiting-input`, exit code 5).
- Summary reports show every pack field (cost, limits, verify, isolated
  worktree and its next step, title, deep link, routing) and the blocks that
  need an answer (waiting input, plan approval, parent tables).
- Snapshot refs are kept per workspace (`refs/opencode/<workspace-hash>/jobs/`),
  so linked worktrees of one repository keep each other's refs; `prune` drops
  the refs of the jobs it removes and keeps a parent job while a child's
  worktree waits.
- `apply`, `discard` and `undo` refuse a job while another job runs in the same
  worktree; `apply` and `undo` keep LF line ends under `core.autocrlf=true`.
- `cancel` stops a worker only when its pid still runs the companion.
- Settings (`config`): `defaultModel`, `profiles`, `commandModels`,
  `escalate`, `budgets`, `limits`, `protectedPaths`, `gate`, `reportMode`,
  `notify`, `retention`, `crossReview`, `recipes`.
- `crossReview` asks Claude to review the diff of each finished write job.
- Setup retries the provider list and warns about a newer server than the
  bundled client; doctor checks it too.
- CI runs the tests on Node 22 and 24 against the pinned client, and weekly
  against the latest `@opencode/client`.
- New exit code 5: a job waits for input.
- New exit code 6: a budget stopped the job (`--max-cost`, `--max-steps` or
  `budgets.dailyUSD`).
- `doctor` takes `--fix` (heal stuck jobs), `--verbose` (show the hint of
  every check) and `--json`.
- `heal` settles jobs whose worker is gone from their session's outcome on
  the server (`--dry-run`, `--all`, `--json`); `status`, `result` and the
  SessionEnd hook heal such jobs too, and a job that waits for an answer is
  no longer failed when the Claude session ends.
