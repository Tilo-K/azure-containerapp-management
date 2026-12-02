#!/usr/bin/env bun
import arg from "arg";
import {
    listApps,
    confirmAndRun,
    followLogs,
    listGroups,
    editGroup,
    deleteGroup,
    type AppFilter,
} from "./commands";
import { watchStatus } from "./watch";

const HELP = `capp - manage Azure Container Apps

Usage: capp [action] [filters]

Actions (default: list):
  -l,  --list                 List matching apps
  -s,  --start                Start matching apps
  -t,  --stop                 Stop matching apps
  -r,  --restart              Restart the active revision(s) in place and
                              wait until they are healthy again
       --hard                 With -r: stop, then start the whole app instead
  -w,  --watch                Live status view: state, replicas, restarts,
                              revision and image tag of matching apps
       --interval <seconds>   Refresh interval for --watch (default 10)
  -fl, --logs <glob>          Follow logs of an app

Filters (combine freely):
  -g,  --glob <glob>          Include apps whose name matches (repeatable, OR)
  -x,  --exclude <glob>       Exclude apps whose name matches (repeatable)
  -G,  --group <name>         Only apps in this group (repeatable, OR)
  -te, --tenant <glob>        Only subscriptions whose tenant name matches

Groups:
       --groups               List defined groups
       --group-create <name>  Create a group with the interactive picker
       --group-edit <name>    Edit a group with the interactive picker
       --group-delete <name>  Delete a group
  (-g/-x/-te narrow the apps shown in the picker)

Examples:
  capp -r -g 'api-*' -x '*-worker'
  capp -r -G backend -x 'legacy-*'
  capp --group-create backend -g 'api-*'
  capp -w -G backend
`;

// `arg` only supports single-character short flags, so map the legacy
// multi-character aliases to their long form before parsing.
const legacyAliases: Record<string, string> = {
    "-fl": "--logs",
    "-te": "--tenant",
};

async function main() {
    const argv = process.argv.slice(2).map((a) => legacyAliases[a] ?? a);
    const args = arg(
        {
            "--help": Boolean,
            "--list": Boolean,
            "--stop": Boolean,
            "--start": Boolean,
            "--restart": Boolean,
            "--hard": Boolean,
            "--watch": Boolean,
            "--interval": Number,
            "--glob": [String],
            "--exclude": [String],
            "--group": [String],
            "--groups": Boolean,
            "--group-create": String,
            "--group-edit": String,
            "--group-delete": String,
            "--logs": String,
            "--tenant": String,
            "-h": "--help",
            "-l": "--list",
            "-g": "--glob",
            "-x": "--exclude",
            "-w": "--watch",
            "-G": "--group",
            "-s": "--start",
            "-r": "--restart",
            "-t": "--stop",
        },
        { argv },
    );

    if (args["--help"]) {
        console.log(HELP);
        return;
    }

    const filter: AppFilter = {
        tenant: args["--tenant"] ?? "*",
        include: args["--glob"] ?? [],
        exclude: args["--exclude"] ?? [],
        groups: args["--group"] ?? [],
    };

    if (args["--groups"]) {
        await listGroups();
    } else if (args["--group-create"]) {
        await editGroup(args["--group-create"], filter, "create");
    } else if (args["--group-edit"]) {
        await editGroup(args["--group-edit"], filter, "edit");
    } else if (args["--group-delete"]) {
        await deleteGroup(args["--group-delete"]);
    } else if (args["--watch"]) {
        const interval = args["--interval"] ?? 10;
        if (!(interval >= 2)) {
            throw new Error("--interval must be at least 2 seconds");
        }
        await watchStatus(filter, interval);
    } else if (args["--logs"]) {
        await followLogs({
            ...filter,
            include: [args["--logs"]],
        });
    } else if (args["--stop"]) {
        await confirmAndRun(filter, "stop");
    } else if (args["--start"]) {
        await confirmAndRun(filter, "start");
    } else if (args["--restart"]) {
        await confirmAndRun(
            filter,
            args["--hard"] ? "hard-restart" : "restart",
        );
    } else {
        await listApps(filter);
    }
}

try {
    await main();
} catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
}
