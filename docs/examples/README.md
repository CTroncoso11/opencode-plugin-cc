# Examples

Flows and recipes to copy and change.

## Flows

A flow is a YAML file with steps. OpenCode runs them in order in a separate
worktree, and each step can have its own model and budget.

| File | Steps | Use it for |
| --- | --- | --- |
| [bugfix.yml](flows/bugfix.yml) | implement, verify, review, apply | A bug you can describe |
| [feature.yml](flows/feature.yml) | plan, implement, verify, review | A feature you want to see before you apply it |
| [refactor.yml](flows/refactor.yml) | plan, implement, verify, review, apply | A refactor with a limit on its size |

1. Copy a file into your project and change `task` and `verify`.
2. Check it: `/opencode:flow validate bugfix.yml`
3. See the steps without running them: `/opencode:flow run bugfix.yml --dry-run`
4. Run it: `/opencode:flow run bugfix.yml`

A step without `model` uses the flow's `model`, else your default model.
Costs are in USD, and timeouts in seconds.

## Recipes

A recipe is a prompt you use often. `{{task}}` is where your text goes.

| File | Agent | Use it for |
| --- | --- | --- |
| [security.json](recipes/security.json) | `plan` (does not edit) | Look for security problems |
| [explain.json](recipes/explain.json) | `plan` (does not edit) | Understand code that is new to you |
| [cleanup.json](recipes/cleanup.json) | `build` (edits files) | Remove code that nothing uses |

To add one, ask Claude: "add the recipe in `security.json` to OpenCode as
`security`". Or run this in a shell, from the root of a clone of this repository after `npm run build`:

```sh
sh plugins/opencode/scripts/run.sh config --set "recipes.security=$(cat docs/examples/recipes/security.json)"
```

Then use it: `/opencode:delegate --recipe security src/auth`

`tests`, `bugfix`, `refactor` and `docs` are built in. To make a recipe from a
job that went well, use `/opencode:save-recipe <job-id> <name>`.

## Share yours

Open a pull request that adds the file here and a line to its table. Leave out
model names, secrets and anything that only works in your project. The tests
check that every flow and recipe in this folder is valid.
