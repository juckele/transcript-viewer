# transcript-viewer

A small local web app for reading Claude Code session transcripts (`~/.claude/projects/**/*.jsonl`) and
seeing where the tokens went. It can also show claude.ai chats from a data export, and Codex and Antigravity sessions. Pages update live as sessions are written.

```bash
node server.js            # http://127.0.0.1:4777
```

No dependencies (Node 18+). It only listens on 127.0.0.1, and only answers requests addressed to `localhost`,
`127.0.0.1` or `[::1]` on its port, so a web page can't reach it through DNS rebinding.

## Screenshots

The session that built this tool, as the viewer shows it.

**Reader.** Each prompt box shows that turn's time, API calls, tokens and cost. Steps with no visible
reply collapse to one line with their cost and tokens; this one is open to show a tool call.

![Reader with one step expanded](docs/screenshots/reader.png)

**Reader, everything collapsed** (dark theme).

![Reader with all steps collapsed, dark theme](docs/screenshots/reader-collapsed-dark.png)

**Usage.** Estimated cost or tokens per day, split by category.

![Usage page with a daily cost tooltip](docs/screenshots/usage.png)

**Sessions.**

![Sessions list](docs/screenshots/sessions.png)

## Views

- **Sessions**: every session, most recent first: title, folder, prompts, API calls, tokens, estimated cost.
- **Session**: the conversation, split into turns. Tool calls, thinking and subagent conversations are
  collapsed. Each API call shows its tokens (input, cache write, cache read, output, thinking) and cost.
- **Usage**: tokens or estimated cost per day, split by category, plus totals by model.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4777` | HTTP port |
| `HOST` | `127.0.0.1` | Address to listen on |
| `ALLOWED_HOSTS` | unset | Extra host names the server answers to, comma-separated (e.g. a LAN name when `HOST` is `0.0.0.0`) |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects` | Folder of transcripts to read |
| `CLAUDE_PROJECTS_DIRS` | unset | Several folders to read, separated like `PATH`, each with an optional label before `=` (see below). Replaces `CLAUDE_PROJECTS_DIR`. |
| `CLAUDE_CHAT_EXPORTS` | unset | Folders of claude.ai chat exports (and `*.tv.json` web exports), separated like `PATH`, each with an optional label before `=` (default 📱). See below. |
| `CODEX_DIRS` | unset | Codex homes (`~/.codex`), separated like `PATH`, each with an optional label before `=` (default 🌀). See below. |
| `ANTIGRAVITY_DIRS` | unset | Antigravity folders (`~/.gemini/antigravity`), the same way (default ♊). See below. |
| `WEB_CHAT_DIRS` | unset | Folders of web chat exports (`*.tv.json` or `conversations.json`) from the Chrome extension, separated like `PATH`, each with an optional label before `=` (default 📱). See below. |
| `WEEKLY_RESET_AT` | unset | Any past or future weekly-limit reset time (ISO 8601, e.g. `2026-11-12T01:00:00Z`). When set, the Usage page shows totals for the current weekly window. |

### Sessions from several computers

Copy each computer's `~/.claude/projects` to the others (for example with Syncthing, one way, into a folder
outside `~/.claude` so Claude Code doesn't treat the copies as its own), then list every folder:

```bash
CLAUDE_PROJECTS_DIRS="💻=~/.claude/projects:🖥️=~/peers/desktop/projects" node server.js
```

Each session shows its folder's label, the Sessions page gets a button per folder, and the Usage page adds a
table by folder. Links name the folder by its position in the list, so keep the order the same.

### Product, machine and account

A label can carry up to three tags, in this order: the product (🦀 Claude, ♊ Gemini, 🌀 GPT), the machine,
and the account. A label made only of emoji splits into its emoji; any other label splits at spaces or commas.

```bash
CLAUDE_PROJECTS_DIRS="🦀💻🌱=~/.claude/projects:🦀💻🧍=~/.claude-personal/projects:🦀🖥️🌱=~/peers/desktop/projects" \
CLAUDE_CHAT_EXPORTS="🦀📱🧍=~/claude-exports/personal:🦀📱🌱=~/claude-exports/work" node server.js
```

The Sessions page gets a row of buttons for each dimension whose folders differ: All, then one per tag. Clicking a
tag turns it on or off, and a row with no tags on shows every tag. All turns every tag in its row on, or off when
they're all on already. The rows combine: 🧍 and 💻 show the personal account's sessions on the laptop. When every Claude Code folder's label has all three
tags, the Usage page adds a table by product, by machine and by account for the dimensions that differ. A
second account on one computer needs its own config folder, for example a `claude-personal` script that runs
`CLAUDE_CONFIG_DIR=~/.claude-personal claude`.

### Codex and Antigravity

The viewer also reads OpenAI's Codex and Google's Antigravity, from their own folders:

```bash
CODEX_DIRS="🌀💻🌱=~/.codex" ANTIGRAVITY_DIRS="♊💻🧍=~/.gemini/antigravity" node server.js
```

Their labels default to 🌀 and ♊. Their sessions sit in the Sessions list with the others, with their API
calls, tokens and cost, and count on the Usage page.

- **Codex**: each thread in `sessions/` is a session. Thread names come from `session_index.jsonl`. Auto-review
  threads show as subagents of the thread they checked. Each call's model is the one its turn ran on.
- **Antigravity**: each conversation in `brain/` is a session; subagents sit under the call that started them.
  The transcript has each call's tokens but not its model, so the viewer reads the model from the
  conversation's database in `conversations/` (Node 22.5 or later, for `node:sqlite`).
- Image generation (Antigravity's `generate_image`, Codex's image tool) runs outside the logged calls, so its
  cost isn't counted.
- Links name these folders after the chat exports, so adding a chat export folder changes their links.

### claude.ai chats

claude.ai's data export (Settings → Privacy → Export data) emails a list of zip files, one export per
organization. Download `conversations-000.zip`, unzip it anywhere under one folder (each export in its own
subfolder), and point the viewer at that folder:

```bash
CLAUDE_CHAT_EXPORTS=~/claude-exports node server.js
```

To tell accounts apart, give each account its own folder and label, with each export in a dated folder inside:

```bash
CLAUDE_CHAT_EXPORTS="📱=~/claude-exports/personal:🌱=~/claude-exports/work" node server.js
# ~/claude-exports/personal/2026-11-20/conversations.json, ~/claude-exports/work/2026-11-20/conversations.json, …
```

The viewer finds every `conversations.json` up to four folders down and rereads one when it changes. Chats show
📱 and sit in the Sessions list with Claude Code sessions. When a chat is in more than one export (a re-export
a month later, say), the viewer shows the copy with the latest message.

- The export has messages, thinking summaries, tool calls and their results, but no model names or token
  counts, so chats have no cost and don't count on the Usage page. Each reply shows its tool calls and how long
  it took.
- Editing a prompt or retrying a reply makes a branch. The reader shows the branch that ends at the newest
  message and says how many messages are on other branches.
- Prompts claude.ai added to a message (the date, reminders) and the text of attached files are collapsed under
  the prompt.
- Chat folders come after the Claude Code folders in the position-based links, so adding a Claude Code folder
  changes chat links.

### Chrome extension (Claude, Gemini, ChatGPT & Codex web)

`extension/` is an unpacked Manifest V3 Chrome extension that extracts web sessions from:

- **Claude**: `claude.ai` chats (current tab + bulk export via Claude's web API, with DOM fallback) and `claude.ai/code` sessions
- **Gemini**: `gemini.google.com` chats (current tab + sidebar scan & sequential batch extraction via SPA navigation, including expanded thinking blocks)
- **ChatGPT & Codex web**: `chatgpt.com` chats and `chatgpt.com/codex` tasks (current tab + bulk export via ChatGPT's web API, with DOM fallback)

Install it in Chrome:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder in this repo.
3. Open a chat in Claude, Gemini, ChatGPT, or Codex, click the extension icon, and export.

Open **Connect canonical folder / manage exports…** in the popup (the extension's options page) to connect one root export folder (for example, `~/transcript-viewer-web-exports`). Once connected, the extension:

- Reads existing `conversations.json` and `*.tv.json` files directly from that folder (inferring provider from top-level subfolders and account ID from 8-hex-char subfolders, and caching file size and modification time so unchanged exports aren't re-parsed)
- Writes new `*.tv.json` exports straight into `<provider>/<account-id>/extension/` (`claude/`, `claude-code/`, `gemini/`, `chatgpt/`, `codex/`), omitting duplicate segments if you connected a provider or account subfolder directly
- Lets you nickname accounts and inspect recent exports

Point `CLAUDE_CHAT_EXPORTS` and `WEB_CHAT_DIRS` at the subfolders so each provider (and account) keeps its tags:

```bash
CLAUDE_CHAT_EXPORTS="🦀📱🧍=~/transcript-viewer-web-exports/claude/<personal-org>:🦀📱🌱=~/transcript-viewer-web-exports/claude/<work-org>" \
WEB_CHAT_DIRS="🦀📱=~/transcript-viewer-web-exports/claude-code:♊📱=~/transcript-viewer-web-exports/gemini:🌀📱=~/transcript-viewer-web-exports/chatgpt:🌀📱=~/transcript-viewer-web-exports/codex" \
node server.js
```

Exports stop with a prompt if the canonical folder isn't connected or needs re-approval after a Chrome restart; if you want a `~/Downloads/transcript-viewer/<provider>/<account-id>/` fallback, enable it explicitly in the options page.

`CLAUDE_CHAT_EXPORTS` also reads `*.tv.json` files alongside `conversations.json`.

## How the numbers are calculated

- Claude Code writes one API response over several lines that repeat the same `usage`. The viewer
  counts each `message.id` once.
- Costs use the list prices in `pricing.json`. The Opus 5.5 figures match the cost Claude Code itself logs.
  Prices marked `"assumed": true` are guesses; costs that use them show a `~`.
- OpenAI and Google count tokens differently from Anthropic. Codex logs cached input inside `input_tokens`
  and reasoning inside `output_tokens`; the viewer splits out the cached part and prices it at the cached rate.
  Antigravity's input count already leaves out cache reads, and its output count includes thinking, which both
  providers bill as output.
- Above 272k input tokens a GPT-6.2 call costs the long-context rate for every token, as OpenAI bills it. A
  price can change on a date (`changes` in `pricing.json`): Gemini 3.8 Flash doubles on 2027-01-01, so calls
  are priced at the rate of their own day. Fast mode doubles the price.
- Antigravity logs its own names for some models; `aliases` in `pricing.json` maps them to Google's models.
  The executor's name, `gemini-flash-worker-agy`, and an older planner name are assumed, so their costs show `~`.
  Models with no price (Codex's `codex-auto-review`) show "no price" and aren't in the cost.
- Thinking text is usually empty in the logs (the API leaves it out by default). Its token count is still logged.
- The cost is what this usage would cost at API list prices. Your subscription plan's limits are measured
  differently, so treat these numbers as a guide.
- The bold **Discounted cost** column scales list cost by `monthlyPrice / apiCreditsPerMonth` from the
  `subscription` block in `pricing.json`: roughly what the usage costs on the subscription. `apiCreditsPerMonth`
  is how much list-price usage the plan covers in a month, measured from the weekly limit with
  `sampler/analyze.js` (see below); edit it as that changes. It counts only calls to the subscription's
  `provider` (Anthropic). Codex contributes a separate estimate for covered calls. Mixed totals sum the
  estimates for both providers. A dash means no covered cost.

### Codex subscription value (December 2026)

Usage shows the latest plan recorded by each Codex source. The December 7 logs show the move from Plus to
Pro. For GPT-6.2 Sol and Astra from December 3 onward, and GPT-6.3 Astra from December 11 onward, the viewer
prices each call using the plan in its meter snapshot. Calls without a recognized plan or measured model still
count toward API list cost.

| Monthly plan | Estimated monthly API value at full weekly use |
|---|---|
| Plus ($20) | $186 in the December 3 benchmark (about $228 in a 36-account sample); GPT-6.3 Astra scaled 3× (`27.9×`, not separately benchmarked) |
| Pro ($100) | About $2,200 on Sol |
| Pro ($200) | $4,484 on Sol, $3,538 on 6.2 Astra, or $10,474 on 6.3 Astra |
| Pro ($500) | About $11,000 on Sol |

[SemiAnalysis’s December 3 comparison](https://x.com/SemiAnalysis_/status/2128294234667016659) gives
9.3 API dollars per subscription dollar on Plus and about 22 on Sol across the Pro tiers. Its Pro 200
Astra benchmark gives 17.7 for GPT-6.2 Astra. When GPT-6.3 Astra launched on December 11 with 3× the included
usage limit of GPT-6.2 Astra on Plus, Pro and Business, SemiAnalysis estimated Pro 200 at $10,474/mo
(52.4 API dollars per subscription dollar). The $100 and $500 figures scale the Sol multiple by the fee. The
viewer uses those full-use ratios to estimate a share of the subscription fee. Actual monthly spend is the
fee plus any purchased usage. [Eligible ChatGPT use shares the allowance](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-usage-limits).

The estimates have changed along with the plans and the measurement method:

- In June, running long coding tasks to the weekly limit implied up to $14,000 per month on the then-$200
  plan. [June experiment](https://www.tomsguide.com/ai/the-math-doesnt-work-why-your-usd200-ai-subscription-is-secretly-worth-thousands)
- By autumn, trackers priced uncached input, cache reads and output in local logs and compared the sum
  with the change in the weekly meter. One found a median $67 Plus week from August onward.
  [FinOps LLM](https://finopsllm.com/research/codex-usage-limits-chatgpt-pro)
- After the November 26 metering fix, SemiAnalysis’s Pro 200 estimate fell from $5,980 to $4,484 on Sol
  and from $5,998 to $3,538 on Astra. Wokey’s Plus median for the week ending December 7 was $53.
  Its $1,095 Pro 200 week ended November 23, before the fix.
  [December benchmark](https://x.com/SemiAnalysis_/status/2128294234667016659) · [Weekly sample](https://wokey.ai/codex-usage-limits)


## Usage sampler

`sampler/sample-usage.js` records how full the plan's limits are (5-hour, weekly and per-model weekly), so they
can be matched against list-price cost to measure what each limit is worth. `sampler/install.sh` runs it every
minute (a systemd user timer on Linux, a launchd agent on macOS); `install.sh --uninstall` removes it.

```bash
sampler/install.sh
```

Each run:

- Asks `api.anthropic.com/api/oauth/usage` (the endpoint behind `/usage`; not documented, so it may change)
  for the current percentages. It polls every minute while a transcript was written in the last 15 minutes,
  otherwise every 15 minutes.
- Appends a line to `samples-YYYY-MM.jsonl` when any percentage or reset time changes, and at least hourly.
  `prevPollTs` is the last poll that saw the old values, so each change happened between `prevPollTs` and `ts`.
  The percentages are whole numbers; the times they tick over are what pins the estimate down.
- Every 10 minutes while active, updates `ledger.jsonl`: one row per API response in this computer's
  transcripts (`message.id`, time, model, token counts, session), with no message text.
- Uses Claude Code's own login. When the token is about to expire it runs `claude auth status`, which refreshes
  it the same way Claude Code does. On macOS the login is read from the keychain, which may ask once to let
  `security` read "Claude Code-credentials".

Files go to `~/.local/share/claude-usage/<host>/` (`--dir <path>` or `CLAUDE_USAGE_DIR` changes it).

To combine several computers, make an empty private repo and install with it on each one:

```bash
sampler/install.sh --repo https://github.com/<you>/<private-repo>.git   # or set CLAUDE_USAGE_REPO
```

The installer clones it to `~/git/<repo name>`. Every 30 minutes, if anything changed, the sampler commits its
own `<host>/` folder, rebases onto the other computers' commits and pushes. Each computer only writes its own
folder, so the rebase never conflicts. The clone gets its credentials from the GitHub CLI's login
(`gh auth git-credential`) when `gh` is installed, so pushing needs no prompt. The percentages are for the whole
account, so a sample from any computer counts; ledgers combine by `message.id`.

Usage that leaves no transcript here (claude.ai chat, the phone app, cloud sessions) still moves the
percentages, so keep it out of the measuring week or note when it happened.

### Estimating what the limits are worth

```bash
node sampler/analyze.js        # --dir <data dir>, --out <file>, --quiet
```

It reads every computer's folder in the data dir, which it finds the way `install.sh` does (`--dir`,
`CLAUDE_USAGE_DIR`, `~/git/<repo name>` when `CLAUDE_USAGE_REPO` is set, else `~/.local/share/claude-usage`).
Each time a limit goes up by 1%, it adds up the list-price cost of every API call since that window opened.
Cost against percentage is close to a straight line, and its slope is the list-price value of 1% of the limit.
Each window gets its own intercept, which absorbs usage the plan counted but the ledgers don't have. Ticks
where the polls around it are more than 15 minutes apart are left out.

It prints a summary and writes `~/.local/state/claude-usage-sampler/analysis.json` (or under
`CLAUDE_USAGE_STATE_DIR`). The viewer's Usage page shows the last run under "Plan limits at list price": the
value of each limit, its weekly value per month next to `pricing.json`'s estimate, how much usage the
transcripts miss, and which computers have stopped sending samples.

## How it works

`server.js` reads each transcript once, then reads only the lines appended since. It watches the folder
with `fs.watch` (and rescans every 5 s in case an event is missed). It tells open pages what changed over
server-sent events (`/events`), and each page reloads only the data it shows.
