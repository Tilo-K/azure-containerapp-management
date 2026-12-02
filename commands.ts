import { Glob } from "bun";
import { table } from "table";
import { Listr } from "listr2";
import { AzureCliCredential } from "@azure/identity";
import {
    ContainerAppsAPIClient,
    type ContainerApp,
} from "@azure/arm-appcontainers";

import { $ } from "bun";
import {
    getGroup,
    loadGroups,
    upsertGroup,
    deleteGroup as removeGroup,
    groupsFilePath,
    subscriptionIdFromAppId,
    type GroupMember,
} from "./groups";
import { multiSelect } from "./tui";

type AzSubscription = {
    id: string;
    name: string;
    subscriptionId: string;
    tenantId: string;
    state: "Enabled" | string;
    tenantDisplayName: string;
};

type IdParts = {
    subscriptionId: string;
    resourceGroupName: string;
    name: string;
};

export type AppFilter = {
    /** Glob on tenant display name. */
    tenant: string;
    /** App must match at least one of these globs (empty = everything). */
    include: string[];
    /** App is dropped if it matches any of these globs. */
    exclude: string[];
    /** App must be a member of at least one of these groups (empty = no group filter). */
    groups: string[];
};

export type ResolvedApp = {
    app: ContainerApp;
    parsed: IdParts;
    client: ContainerAppsAPIClient;
};

let cachedSubscriptions: AzSubscription[] | undefined = undefined;

async function getCliSubscriptions(
    tenantGlob: string,
): Promise<AzSubscription[]> {
    if (cachedSubscriptions) {
        return cachedSubscriptions;
    }
    const g = new Glob(tenantGlob);
    const res = await $`az account list --all --output json`.quiet();

    const subs = JSON.parse(res.text()) as any[];

    const sbs = subs
        .filter(
            (s) =>
                s.id &&
                s.tenantId &&
                s.state === "Enabled" &&
                !s.tenantDisplayName.includes("Test") &&
                g.match(s.tenantDisplayName),
        )
        .map((s) => ({
            id: s.id,
            name: s.name,
            subscriptionId: s.id,
            tenantId: s.tenantId,
            state: s.state,
            tenantDisplayName: s.tenantDisplayName,
        }));

    cachedSubscriptions = sbs;
    return sbs;
}

function parseContainerAppId(id: string): IdParts {
    const m = id.match(
        /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/Microsoft\.App\/containerApps\/([^/]+)$/i,
    );
    if (!m) throw new Error("Invalid Container App resource ID");
    return { subscriptionId: m[1]!, resourceGroupName: m[2]!, name: m[3]! };
}

function globsMatcher(globs: string[]): (s: string) => boolean {
    const compiled = globs.map((g) => new Glob(g));
    return (s) => compiled.some((g) => g.match(s));
}

/**
 * Resolve the container apps matching the filter.
 * Apps are returned sorted by name.
 */
async function getApps(
    filter: AppFilter,
    opts: { warn?: boolean } = {},
): Promise<ResolvedApp[]> {
    const include = globsMatcher(
        filter.include.length ? filter.include : ["*"],
    );
    const exclude = globsMatcher(filter.exclude);

    // Group membership (union of all requested groups), keyed on lowercase resource id.
    let members: Set<string> | undefined;
    let groupSubs: Set<string> | undefined;
    if (filter.groups.length) {
        members = new Set();
        groupSubs = new Set();
        for (const name of filter.groups) {
            const group = await getGroup(name);
            if (!group) {
                throw new Error(
                    `Unknown group "${name}". Use --groups to list groups.`,
                );
            }
            for (const m of group.apps) {
                members.add(m.id.toLowerCase());
                const sub = subscriptionIdFromAppId(m.id);
                if (sub) groupSubs.add(sub);
            }
        }
    }

    let subscriptions = await getCliSubscriptions(filter.tenant);
    if (groupSubs) {
        // Only query the subscriptions that actually contain group members.
        subscriptions = subscriptions.filter((s) =>
            groupSubs!.has(s.id.toLowerCase()),
        );
    }

    const lists = await Promise.all(
        subscriptions.map(async (sub) => {
            const credential = new AzureCliCredential({
                tenantId: sub.tenantId,
            });
            const client = new ContainerAppsAPIClient(credential, sub.id);
            const out: ResolvedApp[] = [];
            for await (const app of client.containerApps.listBySubscription()) {
                const name = app.name ?? "";
                if (!app.id) continue;
                if (members && !members.has(app.id.toLowerCase())) continue;
                if (!include(name) || exclude(name)) continue;
                out.push({ app, parsed: parseContainerAppId(app.id), client });
            }
            return out;
        }),
    );

    const apps = lists.flat();
    apps.sort((a, b) => (a.app.name ?? "").localeCompare(b.app.name ?? ""));

    if (members) {
        const found = new Set(apps.map((a) => a.app.id!.toLowerCase()));
        const missing = [...members].filter((id) => !found.has(id));
        // Only report members that disappeared, not those removed on purpose by -g/-x.
        if (
            opts.warn !== false &&
            missing.length &&
            !filter.include.length &&
            !filter.exclude.length
        ) {
            console.warn(
                `Warning: ${missing.length} group member(s) not found (deleted, or outside the tenant filter):\n` +
                    missing.map((id) => "  - " + id).join("\n"),
            );
        }
    }

    return apps;
}

function printApps(apps: ResolvedApp[], nums: boolean = false) {
    const header = [
        "Name",
        "Subscription",
        "Resource Group",
        "Location",
        "Image(s)",
        "Status",
    ];
    const rows = [nums ? ["#", ...header] : header];

    apps.forEach(({ app, parsed }, i) => {
        const images =
            app.template?.containers
                ?.map((c) => c.image?.split("/").at(-1) ?? "")
                .join("\n") ?? "";

        const row = [
            app.name ?? "No name",
            parsed.subscriptionId.split("-").at(-1) ?? "",
            parsed.resourceGroupName,
            app.location ?? "",
            images,
            app.runningStatus ?? "Unknown",
        ];
        rows.push(nums ? [i.toString(), ...row] : row);
    });

    if (apps.length === 0) {
        console.log("No apps found");
        return;
    }
    console.log(table(rows));
}

async function listApps(filter: AppFilter) {
    printApps(await getApps(filter));
}

async function followLogs(filter: AppFilter) {
    const apps = await getApps(filter);

    let selected = apps[0];
    if (apps.length > 1) {
        printApps(apps, true);
        const i = parseInt(prompt("Which app do you want to follow?") ?? "-1");
        if (isNaN(i) || i < 0 || i >= apps.length) {
            console.log("Invalid index");
            return;
        }
        selected = apps[i];
    }
    if (!selected) {
        console.log("No apps found");
        return;
    }
    const { app, parsed } = selected;
    console.log(
        `az containerapp logs show --name ${app.name} --resource-group ${parsed.resourceGroupName} --follow`,
    );

    await $`az containerapp logs show --name ${app.name} --resource-group ${parsed.resourceGroupName} --follow`;
}

type Action = "stop" | "start" | "restart" | "hard-restart";

const verbs: Record<Action, [string, string]> = {
    stop: ["stop", "Stopping"],
    start: ["start", "Starting"],
    restart: ["restart (active revisions of)", "Restarting"],
    "hard-restart": ["stop and start", "Restarting"],
};

async function runOnApps(apps: ResolvedApp[], action: "stop" | "start") {
    const tasks = apps.map(({ parsed, client }) => ({
        title: " " + parsed.name,
        task: () =>
            action === "stop"
                ? client.containerApps.beginStopAndWait(
                      parsed.resourceGroupName,
                      parsed.name,
                  )
                : client.containerApps.beginStartAndWait(
                      parsed.resourceGroupName,
                      parsed.name,
                  ),
    }));
    console.log(`${verbs[action][1]} ${tasks.length} apps`);
    const listr = new Listr(tasks, {
        concurrent: true,
        exitOnError: false,
    });
    await listr.run();
    if (listr.tasks.some((t) => t.hasFailed())) process.exitCode = 1;
}

const RESTART_SETTLE_MS = 10_000;
const RESTART_POLL_MS = 5_000;
const RESTART_TIMEOUT_MS = 10 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Restart every active revision of an app in place (no stop/start of the
 * app, no new revision) and wait until each one is Running and Healthy again.
 */
async function restartAppRevisions(
    { client, parsed }: ResolvedApp,
    setTitle: (title: string) => void,
    skip: (reason: string) => void,
) {
    const rg = parsed.resourceGroupName;
    const name = parsed.name;

    const revisions = [];
    for await (const rev of client.containerAppsRevisions.listRevisions(
        rg,
        name,
    )) {
        if (rev.active && rev.name) revisions.push(rev);
    }
    // Scaled-to-zero revisions have no replicas to restart.
    const targets = revisions.filter((r) => r.replicas !== 0);
    if (targets.length === 0) {
        skip(
            revisions.length === 0
                ? `${name}: no active revisions (stopped?) - use --start or --hard`
                : `${name}: active revisions are scaled to zero, nothing to restart`,
        );
        return;
    }

    const revNames = targets.map((r) => r.name!);
    const label = `${name} [${revNames.join(", ")}]`;
    setTitle(`${label}: requesting restart`);
    await Promise.all(
        revNames.map((rev) =>
            client.containerAppsRevisions.restartRevision(rg, name, rev),
        ),
    );

    // The API returns once the restart is accepted; give the platform a
    // moment to start replacing replicas before trusting the health state.
    setTitle(`${label}: restarting`);
    await sleep(RESTART_SETTLE_MS);

    const deadline = Date.now() + RESTART_TIMEOUT_MS;
    const pending = new Set(revNames);
    while (pending.size) {
        const states: string[] = [];
        for (const rev of [...pending]) {
            const r = await client.containerAppsRevisions.getRevision(
                rg,
                name,
                rev,
            );
            if (r.runningState === "Failed") {
                throw new Error(
                    `${rev} failed: ${r.provisioningError ?? r.runningState}`,
                );
            }
            const healthy =
                r.runningState === "Running" &&
                (r.healthState === "Healthy" || r.healthState === "None");
            if (healthy) pending.delete(rev);
            else states.push(`${rev}: ${r.runningState}/${r.healthState}`);
        }
        if (!pending.size) break;
        if (Date.now() > deadline) {
            throw new Error(
                `timed out waiting for healthy revisions (${states.join(", ")})`,
            );
        }
        setTitle(`${name}: waiting (${states.join(", ")})`);
        await sleep(RESTART_POLL_MS);
    }
    setTitle(label);
}

async function restartRevisions(apps: ResolvedApp[]) {
    const tasks = apps.map((resolved) => ({
        title: resolved.parsed.name,
        task: (_ctx: unknown, task: any) =>
            restartAppRevisions(
                resolved,
                (t) => (task.title = t),
                (reason) => task.skip(reason),
            ),
    }));
    console.log(`Restarting active revisions of ${tasks.length} apps`);
    const listr = new Listr(tasks, {
        concurrent: true,
        exitOnError: false,
    });
    await listr.run();
    if (listr.tasks.some((t) => t.hasFailed())) process.exitCode = 1;
}

/** List the matching apps, ask for confirmation, then perform the action. */
async function confirmAndRun(filter: AppFilter, action: Action) {
    const apps = await getApps(filter);
    printApps(apps);
    if (apps.length === 0) return;

    const answer = prompt(
        `Are you sure you want to ${verbs[action][0]} these ${apps.length} apps? [y/N]`,
    );
    if (answer?.trim().toLowerCase() !== "y") {
        return;
    }

    if (action === "restart") {
        await restartRevisions(apps);
    } else if (action === "hard-restart") {
        await runOnApps(apps, "stop");
        await runOnApps(apps, "start");
    } else {
        await runOnApps(apps, action);
    }
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

async function listGroups() {
    const groups = await loadGroups();
    if (groups.length === 0) {
        console.log(
            `No groups defined yet. Create one with: capp --group-create <name>\n(stored in ${groupsFilePath()})`,
        );
        return;
    }
    const rows = [["Group", "#", "Apps"]];
    for (const g of groups) {
        rows.push([
            g.name,
            g.apps.length.toString(),
            g.apps
                .map((a) => a.name)
                .sort()
                .join("\n"),
        ]);
    }
    console.log(table(rows));
    console.log(`Groups file: ${groupsFilePath()}`);
}

/**
 * Open the interactive picker to create or edit a group.
 * `filter` narrows the candidate apps shown in the picker (tenant, -g, -x).
 */
async function editGroup(
    name: string,
    filter: AppFilter,
    mode: "create" | "edit",
) {
    const existing = await getGroup(name);
    if (mode === "create" && existing) {
        console.error(
            `Group "${name}" already exists. Use --group-edit ${name} to change it.`,
        );
        process.exitCode = 1;
        return;
    }
    if (mode === "edit" && !existing) {
        console.error(
            `Group "${name}" does not exist. Use --group-create ${name} to create it.`,
        );
        process.exitCode = 1;
        return;
    }

    console.log("Loading container apps…");
    // Candidates are never restricted by group membership.
    const apps = await getApps({ ...filter, groups: [] });
    const candidateIds = new Set(apps.map((a) => a.app.id!.toLowerCase()));

    // Existing members that are not part of the current candidate list are
    // left untouched (e.g. when editing with a narrower -g/-x/--tenant filter).
    const hidden: GroupMember[] = (existing?.apps ?? []).filter(
        (m) => !candidateIds.has(m.id.toLowerCase()),
    );

    if (apps.length === 0) {
        console.log("No apps match the current filters.");
        return;
    }

    const items = apps.map(({ app, parsed }) => ({
        value: app.id!.toLowerCase(),
        label: app.name ?? "",
        hint: `${parsed.resourceGroupName} · ${parsed.subscriptionId.split("-").at(-1)} · ${app.location ?? ""} · ${app.runningStatus ?? ""}`,
    }));

    const result = await multiSelect({
        title:
            `${mode === "create" ? "Create" : "Edit"} group "${name}" — select the container apps` +
            (hidden.length
                ? ` (+${hidden.length} members outside current filter kept)`
                : ""),
        items,
        initiallySelected: (existing?.apps ?? []).map((m) =>
            m.id.toLowerCase(),
        ),
    });

    if (!result) {
        console.log("Cancelled, nothing saved.");
        return;
    }

    const byId = new Map(apps.map((a) => [a.app.id!.toLowerCase(), a]));
    const members: GroupMember[] = [
        ...hidden,
        ...result.map((id) => ({
            id: byId.get(id)!.app.id!,
            name: byId.get(id)!.app.name ?? "",
        })),
    ];

    if (members.length === 0) {
        console.log("No apps selected, nothing saved.");
        return;
    }

    await upsertGroup(name, members);
    console.log(
        `Saved group "${name}" with ${members.length} app(s):\n` +
            members.map((m) => "  - " + m.name).join("\n"),
    );
}

async function deleteGroup(name: string) {
    const existing = await getGroup(name);
    if (!existing) {
        console.error(`Group "${name}" does not exist.`);
        process.exitCode = 1;
        return;
    }
    const answer = prompt(
        `Delete group "${name}" (${existing.apps.length} apps)? [y/N]`,
    );
    if (answer?.trim().toLowerCase() !== "y") return;
    await removeGroup(name);
    console.log(`Deleted group "${name}".`);
}

export {
    getApps,
    listApps,
    confirmAndRun,
    restartRevisions,
    followLogs,
    listGroups,
    editGroup,
    deleteGroup,
};
