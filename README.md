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
