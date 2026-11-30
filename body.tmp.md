Fixes #5011: agy's own manage_task tool and its task-log read were refused by the agy guard (B7, 29 Nov, parity run #4578).

What changed (kit/guard/shim-agy.mjs only):
- `TASK_TOOLS = ['manage_task']`: an exact name match (like Codex's clock tools); it parses as a no-effect tool. Args missing or an object; anything else (string, number, null, array) is refused, as is any other spelling (case, spaces, manage_tasks).
- A read tool (read_file, view_file) on a file inside `<home>/.gemini/antigravity-cli/brain/` is allowed (reads only). The folder itself, `..` escapes, other .gemini files, links that lead out, secret names, and any write there stay refused. Home comes from USERPROFILE or HOME, else the OS home.

Tests (test/guard-agy.test.ts): rows for manage_task by role and look-alikes, for the log read, and the refused neighbours. manage_task left the "unlisted tool" row. The test file failed on main (imports of the new names), then passed.

Ran locally (M170): test/guard*.test.ts, fault-log, agents: 414 tests, 408 pass in the first run, 2 timing rows over budget under load (long runs that match nothing; long commands stay fast): both pass alone (2 of 2), and core.mjs is untouched on this branch. Not run: replay, full suite, a live agy seat (the real manage_task arguments are not in the card; only the name is allowed).
Risk: the argument shape of manage_task is unconfirmed; a task kill or start runs through whatever agy then calls (run_command is judged separately).
