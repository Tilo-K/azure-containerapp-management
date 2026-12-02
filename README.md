# capp-mgmt

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.2.21. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## Usage

```
capp [action] [filters]
```

Run `capp --help` for the full list of flags.

### Filtering

| Flag                   | Meaning                                                    |
| ---------------------- | ---------------------------------------------------------- |
| `-g, --glob <glob>`    | Include apps whose name matches (repeatable, OR'ed)        |
| `-x, --exclude <glob>` | Exclude apps whose name matches (repeatable)               |
| `-G, --group <name>`   | Only apps in a saved group (repeatable, OR'ed)             |
| `-te, --tenant <glob>` | Only subscriptions whose tenant display name matches       |

Filters combine: `capp -r -G backend -x 'legacy-*'` restarts every app in the
`backend` group except the legacy ones.

### Restarting

`capp -r` restarts every **active revision** of the matching apps in place
(the `restart revision` API, same as `az containerapp revision restart`), then
waits until each revision is `Running` and `Healthy` again (10 min timeout).
Stopped apps and revisions scaled to zero are skipped.

`capp -r --hard` uses the old behaviour: stop all matching apps, then start them.

### Watching status

`capp -w` (combine with any filter, e.g. `capp -w -G backend`) opens a live
view that refreshes every 10 s (`--interval <seconds>` to change). Per app it shows:

- running status
- ready/total replicas across active revisions, plus the scale range (min-max)
- container restart count, with `(+N)` for restarts since the watch started
- active revision (`+N` when several are active) and image tag(s)

Keys: `↑/↓` (or `j/k`) move, `Enter` expand an app into revisions, replicas
and containers, `e` expand all, `r` refresh now, `q` quit.

### Groups

Groups are saved app selections (stored by resource id in
`~/.config/capp-mgmt/groups.json`, override with `CAPP_GROUPS_FILE`).

```bash
capp --group-create backend            # pick apps interactively
capp --group-create backend -g 'api-*' # only offer apps matching api-*
capp --group-edit backend
capp --groups                          # list groups
capp --group-delete backend
```

Picker keys: type to filter (substring, or a glob if it contains `*`/`?`),
`↑/↓` move, `space` toggle, `Ctrl-A` toggle all shown, `Ctrl-T` show only
selected, `Ctrl-U` clear filter, `Enter` save, `Esc` cancel.
