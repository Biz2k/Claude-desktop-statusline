# Claude Desktop Statusline

🌐 **English** | [Русский](README.ru.md)

A Claude Code mod (`desktop-statusline`) that draws a compact status band above the prompt in the
**Claude Desktop app's Code tab**, where the CLI `statusLine` script never runs.
The interface is in Russian for now.

Based on [`desktop-statusline`](https://github.com/centminmod/claude-plugins/tree/master/plugins/desktop-statusline)
by George Liu (MIT), reworked: Russian labels, a two-row layout, and a `/compact` button.

## What it shows

1. **Context** — a meter of how full the context window is, tokens used against the
   window, the number of compactions, the last turn's prompt-cache hit rate, the
   minutes left before the prompt cache goes cold, and the idle time. At the right
   end of the row, a **`/compact`** button: one click runs `/compact` (queued if a
   turn is running). From 80% of the context the button takes the bar's colour
   (amber, red from 95%) as a reminder to compact.
2. **5 hours / Week** — the plan usage limits, each with a meter and a short reset
   countdown (`↻ 2ч 59м (14:40)`, `↻ 3д 16ч`). On a narrow window they stack.
3. Running agents, one row each.

Desktop only: in a terminal session it draws nothing. No network calls; the only
process it starts is `git`, in the session's folder.

## Install

From this repository as a plugin marketplace:

```
/plugin marketplace add Biz2k/Claude-desktop-statusline
/plugin install desktop-statusline@biz2k
```

From a local clone:

```bash
claude plugin marketplace add "<path to the clone>"
claude plugin install desktop-statusline@biz2k
```

Start a new session (or restart the desktop app) to see the band. If the original
`desktop-statusline@centminmod` is installed too, disable it, or two bands are drawn.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `cache_ttl` | `1h` | How long the prompt cache lives: `1h` on a subscription, `5m` with API billing |

## License

MIT — see [LICENSE](LICENSE).
