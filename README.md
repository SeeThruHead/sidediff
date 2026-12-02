# sidediff

GitHub-style diff review in the browser, with a live notes column. Built on [`@pierre/diffs`](https://diffs.com).

- GitHub-style review: a collapsible file tree, split or unified diffs, per-file Viewed checkboxes with a progress bar, and a third column of notes aligned to the lines they describe.
- Base16 Tomorrow Night and Tomorrow Night Eighties themes with muted change highlighting and a near-black code background.
- Expand unmodified lines between hunks, like GitHub; the server serves both sides of the range.
- Viewed marks are stored per repository in the browser and clear themselves when a file changes again, like GitHub.
- Watch mode by default: edits, commits and checkouts re-render the page without a refresh. sidediff watches only the folders of the changed files and the git refs it compares (at most 256 folders), and checks for other changes by polling, so very large monorepos work. If the system runs out of file watchers it logs once and keeps going by polling; `--poll` skips watchers entirely, `--no-watch` turns updates off.
- Notes are plain files that any tool or agent can write while you read; they appear immediately.
- Keyboard only, vim style: a cursor line, hunk and file jumps, a fuzzy finder over the whole repository, ripgrep search, and a jump list.
- Tracks how much of the change you actually read, from what was on screen, per file and overall.

## Install

```sh
npm install -g sidediff
```

Or from source:

```sh
git clone https://github.com/SeeThruHead/sidediff.git
cd sidediff
pnpm install
pnpm run build
npm link
```

## Agents

sidediff ships a skill that teaches a coding agent the whole workflow: opening a review, annotating it, the explainer panel, walking you through the change, type lookups, and above all listening for and answering the comments you leave on the diff. Install it into your agents' skills folders:

```sh
sidediff init                                  # pick from Claude Code, Codex, OpenCode, Pi and ~/.agents
sidediff init --agent claude --agent codex     # no prompt
sidediff init --dir ./.claude/skills           # any other skills folder, e.g. one per project
```

The picker pre-selects the agents it finds in your home directory. Folders that are symlinks to the same place are written once. Run it again after upgrading sidediff to refresh the skill. Pi also finds the skill in the installed package on its own (the `pi.skills` entry in `package.json`).

The skill itself is [`skills/sidediff/SKILL.md`](skills/sidediff/SKILL.md).

## Use

```sh
sidediff                      # working tree against HEAD
sidediff origin/main...HEAD   # a branch against its base
sidediff HEAD~1 --no-watch    # a fixed range, no watching
```

Options: `--port` (default 4977, falls back to the next free port), `--host` (default 127.0.0.1), `--no-open`, `--no-watch`, `--poll`. Any other arguments are passed to `git diff`.

## Keys

Everything works from the keyboard, vim style; `?` in the page lists every key. A highlighted cursor line shows where you are, and a count goes before a motion (`5j`, `3]c`).

- Move: `j` / `k` lines, `h` / `l` old or new side in split view, `gg` / `G` first and last line, `Ctrl-d` / `Ctrl-u` half a page, `Ctrl-f` / `Ctrl-b` a page.
- Jump: `]c` / `[c` next or previous change, `]f` / `[f` files, `]u` / `[u` changes you have not read yet, `]n` / `[n` notes, `Ctrl-o` / `Ctrl-i` back and forward through the jump list.
- Find: `/` searches the diff and `n` / `N` repeat it; `Ctrl-p` (or `Space f`) is a fuzzy finder over every file in the repository; `Space /` (or `Space g`) searches the whole repository with ripgrep; `gf` opens the whole file at the cursor line. A file or search hit opens in the diff when the line is part of it, otherwise in a whole-file view (`q` goes back).
- Review: `zo` / `zc` / `za` (or `Enter`) open and close a file, `v` marks it viewed and moves to the next, `c` comments on the cursor line, `yy` copies `path:line`.
- View: `s` split or unified, `a` notes, `i` comments, `e` explainer, `m` talk.
- `:` opens a command line: `:42`, `:e path:line`, `:rg text`, `:find text`, `:split`, `:unified`, `:viewed`, `:theme eighties`, `:help`.

Repository search needs `rg` on the machine running sidediff.

## How much you read

A changed line counts as read once it has been fully on screen for a little over a second while the page has focus and you are not idle. Each file header and the file tree show how many of its changed lines you have read, the status line shows the total ("read 62% of changed lines"), unread changed lines carry a yellow bar on the left, and `]u` jumps to the next unread change. Read lines are stored per repository in the browser, like Viewed marks, and a line that changes again counts as unread.

## Notes

```sh
sidediff note add --file src/app.ts --new-line 42 --summary "Why this changed" --rationale "Longer explanation"
echo '{"comments":[{"filePath":"src/app.ts","newLine":42,"summary":"Why"}]}' | sidediff note apply
sidediff note list [--json] [--file src/app.ts]
sidediff note rm <id>
sidediff note clear [--file src/app.ts]
```

`--new-line` targets the new side of the diff, `--old-line` the old side. The batch format matches Hunk's `session comment apply`, so existing agent tooling can target either.

Notes, review threads and the running server's address are stored per worktree under `$XDG_STATE_HOME/sidediff/<worktree>/` (`~/.local/state/sidediff/<worktree>/` by default), one file per note, so concurrent writers never collide, nothing is committed to the repository, worktrees of the same repository never see each other's notes, and a review's annotations and threads come back when its server restarts. Versions before 0.3.1 kept them in the repository's shared `<git dir>/sidediff`; those files are left where they are.

## Review threads

Hover a line in the diff and press `+` to start a thread on it. Every note is a thread: it lists its replies and has a reply box and Resolve. Threads, replies and resolved state are saved with the note, so they survive restarts.

The agent side talks to the running server, so the page updates the moment it replies:

```sh
sidediff threads [--after <seq>] [--wait 600] [--all]   # blocks until the reviewer starts a thread, replies or resolves
sidediff thread <id>                                    # print a thread: the first comment and every reply
sidediff reply <id> "text"                              # reply as the agent
sidediff resolve <id> [--reopen]
```

`sidediff threads` prints `seq  kind  note-id  file:line  author: text` and skips the agent's own events unless `--all` is passed. Pass the last `seq` as `--after` to pick up where you left off. Threads started in the page are attributed to `git config user.name`.

## Explainer

An HTML document that explains the change can sit beside the diff:

```sh
sidediff explainer review/explainer.html      # load it into the running server
sidediff explainer --clear                    # remove it
sidediff origin/main...HEAD --explainer review/explainer.html   # or load it at start
sidediff section data-flow                    # open the panel at the element with id="data-flow"
```

On a screen at least 1500px wide the explainer is a column left of the file tree; narrower, it opens as an overlay. `e` toggles it and its right edge drags to resize. It reloads when the file changes and keeps its scroll position. The choice is remembered per worktree.

Links go both ways:

- A note with `"explainer": "<id>"` (or `note add --explainer <id>`) shows a `§` link that opens the explainer at that element.
- An element in the explainer with `data-file="src/app.ts" data-line="42"` (and `data-side="old"` for the old side) scrolls the diff to that line when clicked. Put it on a link to the code on GitHub and the same document still works outside sidediff. Other outbound links open in a new tab.

## Guiding the reviewer

A running server accepts commands that drive the open page, so a person or an agent can walk someone through a change without covering the diff:

```sh
sidediff guide src/app.ts:40-48 "Why this matters: ..." --section data-flow   # the main one
sidediff show src/app.ts:40                     # just scroll there
sidediff highlight src/app.ts:40-48 --text userId   # select lines and mark text
sidediff say "Next, the worker"                 # a caption (spoken with --speak)
sidediff clear
sidediff where                                  # which file the reader is on
sidediff listen [--after <id>] [--wait 600]     # blocks until the reader says something
```

`guide` is one stop on a walkthrough. It scrolls the diff to the lines and selects them, leaves a comment under them saying why they matter (a normal thread: the reviewer can reply and the agent sees it through `sidediff threads`), and scrolls the explainer to `--section` beside it. When an open thread already sits on the same file, side and end line, the sentence joins it as a new message instead of starting a second thread. `--text` marks a substring, `--detail` adds a longer explanation, `--side old` points at deleted lines. The agent decides what comes next; there is no prepared tour file.

Press Talk (or `m`) in the page to speak. Recognition uses the browser's built-in speech service (Chrome sends audio to Google; Safari uses Apple's), each finished sentence is posted to the server, and `sidediff listen` returns it. Replies are read aloud with the browser's speech synthesis.

## Review feed (beta)

One page for a whole inbox of pull requests, one section per PR in the order they arrived. An agent reads each PR and writes cards; the reviewer reads the page and answers in threads.

```sh
sidediff feed                                     # serve the page (port 4970; --no-open, --poll-every <seconds>)
sidediff feed add acme/shop#42 acme/api#7         # or the PR URL; --repo-dir <clone> to use a clone you have
sidediff feed list [--all] [--json]
sidediff feed summary acme/shop#42 --body-file summary.md
sidediff feed card add acme/shop#42 --kind decision --title "Retries live in the client" --body-file why.md
sidediff feed card add acme/shop#42 --kind finding --title "Missing timeout" --link <url of the posted comment>
sidediff feed card add acme/shop#42 --kind code --title "The retry loop" --file src/pay.ts --lines 40-58
sidediff feed card add acme/shop#42 --kind note --title "Read the migration first"
sidediff feed card rm acme/shop#42 <card id>
sidediff feed done acme/shop#42                   # the page has a Done button for this
```

- `feed add` fetches the PR head (`pull/<n>/head`) and the base branch with git, and diffs against their merge-base. Without `--repo-dir` it keeps a blobless clone per repository under `$XDG_STATE_HOME/sidediff/feed/repos`. PR details come from the GitHub CLI (`gh`), and private repositories authenticate through `gh auth git-credential`.
- Cards: `decision` is a choice the author made, to audit; `finding` is something already posted on GitHub (`--link` points at the comment); `code` is a slice of the PR's real diff, the whole file or `--lines a-b` on the new side with a few lines of context, rendered like the review diff; `note` is anything else. Bodies are markdown with highlighted fences.
- Threads work as in a review: the reviewer comments on a card or on any line of a code card, and replies and resolves. Looks right / Looks weird on a card is posted into the card's thread. The agent listens with `sidediff threads --feed` (also used when no review server runs for the current repository), reads with `sidediff thread <id>`, and answers with `sidediff reply <id>`; feed thread ids start with `t-`, so `reply`, `resolve` and `working` route on their own. Feed events print `seq  kind  thread-id  owner/repo#n card-id [file:line]  author: text`.
- A PR leaves the inbox when the reviewer presses Done, or when GitHub shows it approved, merged or closed (checked every five minutes). `feed add` brings it back.
- The inbox, cards and threads live in `$XDG_STATE_HOME/sidediff/feed/`, one file per PR, so they survive restarts.

## Develop

```sh
pnpm install
pnpm run build      # client and CLI
pnpm run dev        # rebuild the client on change
pnpm run typecheck
```

MIT licensed.
