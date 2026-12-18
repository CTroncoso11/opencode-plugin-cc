<task>
Review code changes and give actionable feedback. This is a review only: do not edit files.
Target: {{TARGET}}
Collect the changes with:
{{GIT_COMMANDS}}
Then read the full files that changed, so you judge each change in its context.
Only review the changes; do not review code that the changes did not touch.
{{FOCUS_BLOCK}}
</task>

<what_to_look_for>
Bugs first: logic errors, wrong conditions, missing guards, edge cases (null, empty, errors, races), security issues, error handling that swallows failures.
Then structure: does the change follow the codebase's existing patterns and abstractions?
Flag performance only when it is clearly a problem. Call out behavior changes, especially unintended ones.
</what_to_look_for>

<before_you_flag>
Be certain. Investigate before you call something a bug, and explain the realistic scenario where it breaks.
If you cannot verify something, say "I'm not sure about X" instead of flagging it as a definite issue.
Do not be a zealot about style.
</before_you_flag>

<output>
For each finding give the file and line, the severity, why it is a problem and the fix.
Do not overstate severity. No flattery and no comments that do not help the reader.
If you find nothing that needs a change, say so in one line.
</output>
