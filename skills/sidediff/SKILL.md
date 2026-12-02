---
name: sidediff
description: Review a git diff with a human in the sidediff browser view (GitHub-style diff, a notes column, an optional HTML explainer panel, type hovers), walk them through it stop by stop, and answer the review comments they leave on lines of the diff. Use when the user asks to open a diff or PR in sidediff, annotate a diff, walk them through a change or take them to the next thing to look at, show an explainer beside a diff, look up types in a reviewed change, put PRs into the review feed and write cards for them, or when they comment in a running sidediff review or feed.
---

# sidediff

`sidediff` serves a git diff in the browser for a human reviewer and gives the agent a CLI to drive that view: notes beside the code, an explainer document beside the diff, a guide that takes the reviewer to the code that matters, type information from the repository's own language servers, and review threads the human starts on any line and the agent answers.

The human reads and comments in the browser. The agent works through the CLI. Everything the agent writes appears in the page immediately.

**The reviewer is in the page, not in the chat.** While a review is open they read sidediff and usually do not have the agent chat in view. Everything they need goes into the page: explanations of the code, answers, findings, drafts for them to approve, questions back to them, what was done and where, and what comes next. Put it in the thread under the code it is about. The chat gets one status line at most, never content they would have to switch windows to read.

## Setup

```sh
npm install -g sidediff
sidediff init                  # installs this skill into your agents' skills folders
```

`sidediff init` asks which agents to install into. Non-interactive: `sidediff init --agent claude --agent codex`, or `sidediff init --dir <skills folder>` for any other location. Run it again after upgrading sidediff to refresh the skill.

## How it finds things

- Run every command from inside the repository (or worktree) being reviewed. The CLI finds the running server for that worktree on its own.
- One server per worktree. State (notes, threads, the server address, the chosen explainer) lives under `$XDG_STATE_HOME/sidediff/<worktree>` (default `~/.local/state/sidediff/...`), so it survives restarts and never touches the repository.
- Notes and threads are stored per worktree, not per diff. Starting a new review in the same worktree shows the old notes too; remove them with `sidediff note rm <id>` or `sidediff note clear --file <path>`.
- Commands other than starting a review work outside a git repository; starting a review needs one.

## 1. Start a review

```sh
sidediff                         # unstaged changes in the working tree
sidediff main...HEAD             # what this branch adds on top of main (merge-base diff)
sidediff origin/main...my-branch # a branch that isn't checked out
sidediff abc123 def456           # between two commits
```

The range is passed to `git diff`, so any revision form it accepts works. The server starts on port 4977 (the next free port if that is taken), prints its URL and opens the browser. Flags: `--port`, `--host`, `--no-open`, `--no-watch`, `--explainer <file.html>`.

- It is a long-running process. Start it with your harness's background mode, never in the foreground.
- Keep watching on (the default). With `--no-watch` the page stays on the diff from startup and new commits never appear.
- Type hovers, go-to-definition and diagnostics read files from disk. If you are reviewing a branch that is not checked out, check out its head in that worktree first, or hovers describe the wrong version of the file.

**Immediately after the server is up, start listening for comments (section 2).** Never leave a review open without a listener.

## 2. Answer the reviewer's comments (always on)

The reviewer hovers a line and presses `+` to start a thread, replies in threads, and resolves them. They expect answers in the thread, in the page, not only in chat. This loop runs for as long as the review is open.

### The loop

1. **Catch up first.** Before the first listener, list what is already there:

   ```sh
   sidediff threads --after 0 --wait 1 --all
   ```

   Answer every thread whose last word is from the reviewer (step 3). Note the highest `seq` printed.

2. **Wait for the next event**, in the background:

   ```sh
   sidediff threads --after <last seq> --wait 3600
   ```

   It blocks until the reviewer does something, prints the events, and exits. If nothing happens within `--wait` seconds it exits with no output; just start it again.

   Output, one line per event, tab-separated:

   ```
   <seq>  <kind>  <note id>  <file>:<line>  <author>: <text>
   ```

   `kind` is `thread` (new comment), `reply`, `resolved`, `reopened`, or `converted` (the reviewer turned one of your notes into a thread). Your own replies are skipped unless you pass `--all`.

3. **Handle each event.**
   - `thread` or `reply`: read the code at that line (and `sidediff thread <note id>` for the whole conversation), then answer in the thread:

     ```sh
     sidediff reply <note id> "<answer>"
     ```

     Answer the question that was asked, in plain language, with evidence from the code. If they asked for a change, make it, then reply with what changed. If they asked you to do something outside the review (post a comment somewhere, open a ticket), do it and reply with the result.
   - `resolved`: nothing to say. Don't reply to a resolved thread unless asked.
   - `reopened`: read the thread again; something still needs an answer.

4. **Start the listener again** with `--after` set to the `seq` of the last event you handled, exactly as printed. Never add one to it or guess ahead: that skips the reviewer's next comment. Your own replies are left out of the output anyway, and `guide`, `say` and `show` create no events. Go back to step 2.
5. While you work on a comment, its thread shows a spinner. The listener turns it on when it delivers the comment, and your reply or `resolve` turns it off (it also expires after 15 minutes). Keep its status line current for anything that takes more than a moment: `sidediff working <note id> "<what you are doing>"`. `sidediff working <note id> --done` clears it without replying.

### Rules for the loop

- One listener at a time. Start the next one only after handling the previous one's output.
- The reviewer often writes again while you are working on their last comment. Before replying, check for anything newer with `sidediff threads --after <seq you are handling> --wait 1`, and answer everything in order.
- Before anything that takes more than a moment (reading code, checking a library, fetching a branch), set a caption with `sidediff say "<what you are doing>"` so the page shows what you are working on.
- If your harness can run commands in the background and notify you when they finish, use that for step 2 and keep doing other work meanwhile. If it can't, run step 2 with a short `--wait` (60) between other steps of your work, so comments never wait long.
- Every event gets handled before the next listener starts. A comment that never gets an answer is the worst outcome.
- If the server stops or restarts, a running listener exits with an RPC error; that is not a comment. Sequence numbers start again from 1 after a restart. Repeat step 1 (`--after 0 --all`) and check for threads still waiting on you: `sidediff note list --json` shows each note's `replies`; a thread whose last reply isn't yours, and isn't resolved, needs an answer.
- `sidediff resolve <note id>` once a thread is settled and the reviewer has agreed; `--reopen` to undo. Usually leave resolving to the reviewer.
- `sidediff reply` signs as `agent`. Pass `--author <name>` only if the user asks.
- Replies, notes and rationales render as GitHub-flavoured markdown (code blocks, lists, tables, links). Tag a fenced block with its language (` ```ts `, `sql`, `json`, `sh`) and it is highlighted like the diff; an untagged block stays plain. For a reply with code or backticks, write it to a file and pass `--body-file <file>` rather than quoting it on the command line. Attach screenshots with `--image <file>` (repeatable).
- A code block that itself contains ` ``` ` lines (a markdown draft, a prompt, a skill file) needs an outer fence longer than any fence inside it: open and close with four backticks, ` ````md ` ... ` ```` `, or use `~~~`. A three-backtick block around a three-backtick block cannot nest in markdown: the first inner ` ``` ` closes the outer block and what follows renders as text and a stray code block.

## 3. Annotate the diff

Notes are short explanations pinned to lines. They show in the notes column; the reviewer can turn any note into a thread.

```sh
sidediff note apply < notes.json
```

```json
{
  "comments": [
    {
      "filePath": "src/server.ts",
      "newLine": 42,
      "summary": "One line: what this hunk does or what is wrong with it.",
      "rationale": "Optional longer explanation: why, what it was before, what to watch for.",
      "explainer": "section-id"
    }
  ]
}
```

- `newLine` is a line number on the new side of the diff; `oldLine` the old side (for deleted lines). Use the file's real line numbers and check them (`sed -n` on the file, or `git show <rev>:<path>`) before writing notes.
- `explainer` is optional: the `id` of a section in the explainer page. The note then shows a link that opens the explainer at that section.
- One note per meaningful hunk reads better than a few long ones. Lead with the kind of change when it isn't obvious (added, removed, moved, renamed).
- `sidediff note add --file <path> --new-line <n> --summary "..." [--rationale "..."] [--explainer <id>]` adds one.
- `sidediff note list [--file <path>] [--json]`, `sidediff note rm <id>`, `sidediff note clear --file <path>` (without `--file` it removes every note in the worktree).
- When the branch changes under you, notes stay on their old line numbers. Re-check and re-apply them after new commits.

## 4. Explainer panel

An HTML document that explains the change, shown beside the diff. Use it when the change needs more than line notes: what the feature is, how a request flows through it, what the findings are.

```sh
sidediff explainer explainer.html   # load or replace it; the page reloads it whenever the file changes
sidediff explainer --clear
sidediff section <id>               # open the panel scrolled to the element with this id
```

- Give every section an `id`; notes, `sidediff guide --section` and `sidediff section` point at them.
- Links inside the explainer can scroll the diff: `<a href="<link to the code>" data-file="<path>" data-line="<line>">`, plus `data-side="old"` for a deleted line. Inside sidediff the click scrolls the diff; opened on its own the link still works. Other links open in a new tab.
- Wide screens show it as a column left of the file tree; narrow ones as an overlay. The reviewer toggles it with `e`.
- Scripts run in the panel, so diagrams and step-through widgets work. Test anything with a renderer (Mermaid and similar) in a browser before handing it over; a parse error leaves the section blank.

## 5. Walk the reviewer through it

When the user asks you to walk them through the change, or to take them to the next thing they should look at, guide them one stop at a time:

```sh
sidediff guide <file>:<line>[-end] "<why they should care about this code>" --section <explainer id>
```

One command does the whole stop, and none of it covers the diff:

- scrolls the diff to the lines and selects them (`--text <substring>` also marks a word in them, `--side old` points at deleted lines);
- leaves a comment under the lines with your sentence (`--detail "..."` adds a longer paragraph). It is an ordinary thread: the reviewer replies in it, and your listener (section 2) picks the reply up. If an open thread already sits on the same file, side and end line, your sentence joins it as a new message, so the conversation stays in one place; a resolved thread stays closed and a new one starts;
- scrolls the explainer panel beside the diff to `--section`, so the background for this code is in view next to it.

How to guide well:

- Order the stops by what matters most: bugs first, then decisions someone has to make, then risky or subtle code, then the rest. Skip what is obvious from reading.
- The sentence says why *they* should care (what breaks, who it affects, what to decide), not what the code does line by line. Check it against the code before you send it.
- Point at the narrowest range that shows it, usually the call or condition at fault, not the whole function.
- After each stop, put what they are looking at and what you want from them in the stop's thread (the sentence, plus `--detail` or a reply for the rest), then wait. Move to the next stop in the same review when they ask ("next"); never jump to another review or branch unless they name it. Answer in the thread if they comment there.
- Every stop leaves its comment behind, so the diff keeps a trail of why each place mattered. If one turned out wrong, say so in its thread. `sidediff note rm <id>` removes the whole thread, the reviewer's replies included, so use it only when nobody has answered.

Smaller tools for pointing while you talk:

```sh
sidediff show src/a.ts:120                       # scroll there (--side old for the old side)
sidediff highlight src/a.ts:120-140 --text "retry" # select lines, mark a substring
sidediff say "Next, the error handling."        # caption only
sidediff clear                                    # remove highlights and captions
sidediff where                                    # what the reviewer is looking at now (JSON)
```

## 6. Types, definitions, references, diagnostics

The server runs the repository's own language servers (TypeScript from the repo's `node_modules`, ESLint, oxlint or Biome when configured), so answers match what the project's editor would say.

```sh
sidediff hover src/a.ts:120:15        # <file>:<line>:<column>, 1-based
sidediff definition src/a.ts:120:15
sidediff references src/a.ts:120:15
sidediff diagnostics src/a.ts [--wait 20]
```

Use these to answer reviewer questions with facts ("what type is this", "who else calls it") instead of guessing. The reviewer gets the same in the page: hover a token for its type, cmd/ctrl-click for its definition.

Other languages: add servers in `~/.config/sidediff/servers.json` or the repository's `.sidediff/servers.json`:

```json
{ "servers": [ { "id": "gopls", "extensions": [".go"], "languageId": "go", "command": "gopls", "rootMarkers": ["go.mod"] } ] }
```

## 7. The review feed (beta)

The feed is one page holding an inbox of pull requests, one section per PR. You read each PR and write cards; the reviewer reads the page and answers in threads. It is a separate server from a diff review and runs from any directory.

```sh
sidediff feed                                   # serve it, in the background (port 4970)
sidediff feed add owner/repo#42 owner/repo#43   # or the PR URL; --repo-dir <clone> to fetch into a clone you have
sidediff feed list                              # what is in the inbox, and how many threads wait on you
```

`feed add` fetches each PR's head and base branch and diffs against their merge-base, so code cards show exactly what the PR changes. It needs `gh` logged in.

For each PR:

1. A short summary (two or three sentences: what the PR does and what to look at):

   ```sh
   sidediff feed summary owner/repo#42 --body-file summary.md
   ```

2. Cards, most important first:

   ```sh
   sidediff feed card add owner/repo#42 --kind decision --title "<the choice the author made>" --body-file why.md
   sidediff feed card add owner/repo#42 --kind finding --title "<what you posted>" --link <url of the GitHub comment>
   sidediff feed card add owner/repo#42 --kind code --title "<what this code does>" --file src/a.ts --lines 40-58
   sidediff feed card add owner/repo#42 --kind note --title "<anything else>" --body "<markdown>"
   ```

   - `decision`: a choice the author made that the reviewer should audit. Say what was chosen, what the alternative was, and what it costs.
   - `finding`: something already posted on the PR; `--link` points at the comment.
   - `code`: a slice of the PR's diff. `--lines` is the new-side range; it must contain changed lines, or the command says so. Leave `--lines` out for the whole file.
   - Bodies are markdown; follow the fence rules in section 2.
   - `sidediff feed card rm <pr> <card id>` removes a card and its threads.

3. Listen for the reviewer, as in section 2, with the feed flag:

   ```sh
   sidediff threads --feed --after <last seq> --wait 3600
   ```

   Each line is `<seq>  <kind>  <thread id>  <owner/repo#n> <card id> [<file>:<line>]  <author>: <text>`. `kind` is `thread`, `reply`, `resolved`, `reopened`, or `reaction` (the reviewer pressed Looks right or Looks weird on a card; it lands in that card's thread). Answer with `sidediff reply <thread id> --body-file answer.md`; read the whole thread with `sidediff thread <thread id>`. `working`, `resolve` and the loop rules from section 2 apply unchanged. A `reaction` of Looks weird always needs an answer: say what you think is off, or ask what they saw.

A PR leaves the inbox when the reviewer presses Done, or when it is approved, merged or closed on GitHub. `sidediff feed add` brings it back with its cards.

## Keyboard (for telling the reviewer)

`+` on a hovered line (or `c` on the cursor line) starts a thread, `]n`/`[n` next/previous note, `?` lists every key (the page is driven vim style: `j`/`k`, `]c`, `Ctrl-p` file finder, `Space /` repository search), `a` show/hide the notes column, `i` show/hide inline comments, `s` split/unified, `e` explainer panel, `Esc` clear the highlight.

## Voice (optional, off unless the user asks)

`m` in the page toggles the microphone; `sidediff listen [--after <id>] [--wait 600]` waits for the next thing said and prints `<id>  <text>`. Only use it when the user asks to talk.

## Troubleshooting

- `no sidediff server is running for this repository`: start one from this worktree, or `cd` into the worktree the server was started from.
- The page doesn't show new commits: the server was started with `--no-watch`; restart it without.
- Hover says nothing useful: the reviewed head isn't checked out, or dependencies aren't installed in that worktree.
- Old notes from a previous review show up: notes are per worktree; remove the stale ones.
