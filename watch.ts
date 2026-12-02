import type { Replica, Revision } from "@azure/arm-appcontainers";
import { getApps, type AppFilter, type ResolvedApp } from "./commands";
import { CSI, c, splitKeys, truncate } from "./tui";

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

export type ContainerStatus = {
    name: string;
    ready: boolean;
    state: string;
    restarts: number;
};

export type ReplicaStatus = {
    name: string;
    state: string;
    created?: Date;
    containers: ContainerStatus[];
};

export type RevisionStatus = {
    name: string;
    traffic?: number;
    runningState: string;
    healthState: string;
    images: string[];
    replicas: ReplicaStatus[];
};

export type AppStatus = {
    id: string;
    name: string;
    resourceGroup: string;
    status: string;
    minReplicas?: number;
    maxReplicas?: number;
    revisions: RevisionStatus[];
    error?: string;
};

/** "myacr.azurecr.io/team/api:1.2.3" -> "api:1.2.3", digests shortened. */
export function shortImage(image: string | undefined): string {
    if (!image) return "?";
    const last = image.split("/").at(-1) ?? image;
    return last.replace(/@sha256:([0-9a-f]{12})[0-9a-f]*/i, "@$1");
}

export function replicaReady(r: ReplicaStatus): boolean {
    return r.containers.length > 0 && r.containers.every((x) => x.ready);
}

export function appTotals(a: AppStatus) {
    const replicas = a.revisions.flatMap((r) => r.replicas);
    return {
        ready: replicas.filter(replicaReady).length,
        total: replicas.length,
        restarts: replicas
            .flatMap((r) => r.containers)
            .reduce((sum, x) => sum + x.restarts, 0),
        images: [...new Set(a.revisions.flatMap((r) => r.images))],
    };
}

/** Run `fn` over `items` with at most `limit` calls in flight. */
async function mapLimit<T, R>(
    items: T[],
    limit: number,
    fn: (item: T) => Promise<R>,
): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    async function worker() {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i]!);
        }
    }
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, worker),
    );
    return out;
}

function toReplica(r: Replica): ReplicaStatus {
    return {
        name: r.name ?? "?",
        state: r.runningState ?? "Unknown",
        created: r.createdTime,
        containers: (r.containers ?? []).map((x) => ({
            name: x.name ?? "?",
            ready: x.ready ?? false,
            state: x.runningState ?? "Unknown",
            restarts: x.restartCount ?? 0,
        })),
    };
}

async function collectApp({ app, parsed, client }: ResolvedApp) {
    const base: AppStatus = {
        id: app.id!,
        name: parsed.name,
        resourceGroup: parsed.resourceGroupName,
        status: app.runningStatus ?? "Unknown",
        minReplicas: app.template?.scale?.minReplicas,
        maxReplicas: app.template?.scale?.maxReplicas,
        revisions: [],
    };
    try {
        const revs: Revision[] = [];
        for await (const rev of client.containerAppsRevisions.listRevisions(
            parsed.resourceGroupName,
            parsed.name,
        )) {
            if (rev.active && rev.name) revs.push(rev);
        }
        base.revisions = await Promise.all(
            revs.map(async (rev) => {
                const replicas =
                    rev.replicas === 0
                        ? []
                        : ((
                              await client.containerAppsRevisionReplicas.listReplicas(
                                  parsed.resourceGroupName,
                                  parsed.name,
                                  rev.name!,
                              )
                          ).value ?? []);
                return {
                    name: rev.name!,
                    traffic: rev.trafficWeight,
                    runningState: rev.runningState ?? "Unknown",
                    healthState: rev.healthState ?? "Unknown",
                    images: (rev.template?.containers ?? []).map((x) =>
                        shortImage(x.image),
                    ),
                    replicas: replicas.map(toReplica),
                } satisfies RevisionStatus;
            }),
        );
        base.revisions.sort((a, b) => (b.traffic ?? 0) - (a.traffic ?? 0));
    } catch (e) {
        base.error = e instanceof Error ? e.message : String(e);
    }
    return base;
}

export async function collectStatus(filter: AppFilter): Promise<AppStatus[]> {
    const apps = await getApps(filter, { warn: false });
    return mapLimit(apps, 8, collectApp);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export type WatchView = {
    apps: AppStatus[];
    /** Restart count per app id when the watch started, to show deltas. */
    baseline: Map<string, number>;
    cursor: number;
    scroll: number;
    expanded: Set<string>;
    lastUpdate?: Date;
    refreshing: boolean;
    error?: string;
    interval: number;
};

function statusColor(s: string): string {
    switch (s) {
        case "Running":
        case "Healthy":
        case "Ready":
            return c.green;
        case "Stopped":
        case "NotRunning":
        case "None":
            return c.dim;
        case "Failed":
        case "Degraded":
        case "Unhealthy":
        case "Terminated":
            return c.red;
        default:
            return c.yellow;
    }
}

function age(d?: Date): string {
    if (!d) return "";
    const s = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400)
        return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
    return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
}

type Cell = { text: string; color?: string };

function layout(rows: Cell[][], widths: number[]): string {
    return rows
        .map((row) =>
            row
                .map((cell, i) => {
                    const w = widths[i]!;
                    const t = truncate(cell.text, w);
                    const padded = i === row.length - 1 ? t : t.padEnd(w);
                    return cell.color ? cell.color + padded + c.reset : padded;
                })
                .join("  "),
        )
        .join("\r\n");
}

/** Render the whole screen as a list of lines (without clearing). */
export function renderWatch(
    view: WatchView,
    cols: number,
    rows: number,
): string[] {
    const header = [
        "App",
        "Status",
        "Replicas",
        "Restarts",
        "Revision",
        "Image",
    ];
    const fixed = [0, 11, 14, 12, 0];
    const nameW = Math.min(
        40,
        Math.max(3, ...view.apps.map((a) => a.name.length)),
    );
    const revW = Math.min(
        36,
        Math.max(
            8,
            ...view.apps.map(
                (a) =>
                    (a.revisions[0]?.name ?? "").length +
                    (a.revisions.length > 1 ? 4 : 0),
            ),
        ),
    );
    const widths = [nameW, fixed[1]!, fixed[2]!, fixed[3]!, revW];
    const used = widths.reduce((s, w) => s + w + 2, 2);
    widths.push(Math.max(10, cols - used));

    type Line = { text: string; app?: number };
    const lines: Line[] = [];

    view.apps.forEach((a, i) => {
        const t = appTotals(a);
        const delta = t.restarts - (view.baseline.get(a.id) ?? t.restarts);
        const scale =
            a.minReplicas !== undefined || a.maxReplicas !== undefined
                ? ` (${a.minReplicas ?? 0}-${a.maxReplicas ?? "?"})`
                : "";
        const rev = a.revisions[0];
        const cells: Cell[] = [
            { text: a.name, color: i === view.cursor ? c.bold : undefined },
            { text: a.status, color: statusColor(a.status) },
            {
                text: `${t.ready}/${t.total}${scale}`,
                color:
                    a.status === "Running" && t.ready < t.total
                        ? c.yellow
                        : undefined,
            },
            {
                text: delta > 0 ? `${t.restarts} (+${delta})` : `${t.restarts}`,
                color: delta > 0 ? c.red : t.restarts > 0 ? c.yellow : c.dim,
            },
            {
                text: rev
                    ? rev.name +
                      (a.revisions.length > 1
                          ? ` +${a.revisions.length - 1}`
                          : "")
                    : "-",
                color: c.dim,
            },
            {
                text: a.error ? `error: ${a.error}` : t.images.join(", "),
                color: a.error ? c.red : c.cyan,
            },
        ];
        const pointer = i === view.cursor ? `${c.cyan}❯${c.reset}` : " ";
        lines.push({ text: pointer + " " + layout([cells], widths), app: i });

        if (!view.expanded.has(a.id)) return;
        if (a.revisions.length === 0) {
            lines.push({ text: `${c.dim}    no active revisions${c.reset}` });
        }
        for (const r of a.revisions) {
            const traffic = r.traffic !== undefined ? ` ${r.traffic}%` : "";
            lines.push({
                text:
                    `    ${c.bold}${r.name}${c.reset}${traffic}  ` +
                    `${statusColor(r.runningState)}${r.runningState}${c.reset}/` +
                    `${statusColor(r.healthState)}${r.healthState}${c.reset}  ` +
                    `${c.cyan}${truncate(r.images.join(", "), cols - 50)}${c.reset}`,
            });
            if (r.replicas.length === 0) {
                lines.push({ text: `${c.dim}      no replicas${c.reset}` });
            }
            for (const rep of r.replicas) {
                const ready = rep.containers.filter((x) => x.ready).length;
                const restarts = rep.containers.reduce(
                    (s, x) => s + x.restarts,
                    0,
                );
                lines.push({
                    text:
                        `      ${truncate(rep.name, 40).padEnd(40)}  ` +
                        `${statusColor(rep.state)}${rep.state.padEnd(10)}${c.reset}  ` +
                        `${ready}/${rep.containers.length} ready  ` +
                        `${restarts > 0 ? c.yellow : c.dim}${restarts} restarts${c.reset}  ` +
                        `${c.dim}${age(rep.created)}${c.reset}`,
                });
                if (
                    rep.containers.length > 1 ||
                    rep.containers.some((x) => !x.ready)
                ) {
                    for (const x of rep.containers) {
                        lines.push({
                            text:
                                `${c.dim}        ${x.name.padEnd(30)}${c.reset}  ` +
                                `${statusColor(x.state)}${x.state}${c.reset}  ` +
                                `${x.ready ? "ready" : c.yellow + "not ready" + c.reset}  ` +
                                `${x.restarts} restarts`,
                        });
                    }
                }
            }
        }
    });

    // Title + header + footer take 5 lines.
    const listHeight = Math.max(3, rows - 5);
    const cursorLine = Math.max(
        0,
        lines.findIndex((l) => l.app === view.cursor),
    );
    if (cursorLine < view.scroll) view.scroll = cursorLine;
    if (cursorLine >= view.scroll + listHeight)
        view.scroll = cursorLine - listHeight + 1;
    view.scroll = Math.max(0, Math.min(view.scroll, lines.length - listHeight));

    const updated = view.lastUpdate
        ? `updated ${age(view.lastUpdate)} ago`
        : "loading…";
    const title =
        `${c.bold}Container app status${c.reset}  ${c.dim}${view.apps.length} apps · every ${view.interval}s · ${updated}${c.reset}` +
        (view.refreshing ? `  ${c.yellow}refreshing…${c.reset}` : "") +
        (view.error
            ? `  ${c.red}${truncate(view.error, cols - 60)}${c.reset}`
            : "");

    const out = [
        title,
        "",
        "  " +
            c.dim +
            layout([header.map((h) => ({ text: h }))], widths) +
            c.reset,
    ];
    const visible = lines.slice(view.scroll, view.scroll + listHeight);
    for (let i = 0; i < listHeight; i++) out.push(visible[i]?.text ?? "");
    out.push(
        `${c.dim}↑↓ move · enter expand · e expand all · r refresh · q quit${c.reset}`,
    );
    return out;
}

// ---------------------------------------------------------------------------
// Interactive loop
// ---------------------------------------------------------------------------

export async function watchStatus(filter: AppFilter, interval: number) {
    const stdin = process.stdin;
    const stdout = process.stdout;
    if (!stdin.isTTY || !stdout.isTTY) {
        throw new Error("--watch requires an interactive terminal.");
    }

    const view: WatchView = {
        apps: [],
        baseline: new Map(),
        cursor: 0,
        scroll: 0,
        expanded: new Set(),
        refreshing: false,
        interval,
    };

    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ticker: ReturnType<typeof setInterval> | undefined;

    function render() {
        if (done) return;
        const lines = renderWatch(
            view,
            stdout.columns || 100,
            stdout.rows || 30,
        );
        stdout.write(CSI + "H" + CSI + "2J" + lines.join("\r\n"));
    }

    async function refresh() {
        if (done || view.refreshing) return;
        clearTimeout(timer);
        view.refreshing = true;
        render();
        try {
            const apps = await collectStatus(filter);
            for (const a of apps) {
                if (!view.baseline.has(a.id)) {
                    view.baseline.set(a.id, appTotals(a).restarts);
                }
            }
            const selectedId = view.apps[view.cursor]?.id;
            view.apps = apps;
            const idx = apps.findIndex((a) => a.id === selectedId);
            view.cursor =
                idx >= 0
                    ? idx
                    : Math.min(view.cursor, Math.max(0, apps.length - 1));
            view.lastUpdate = new Date();
            view.error = undefined;
        } catch (e) {
            view.error = e instanceof Error ? e.message : String(e);
        }
        view.refreshing = false;
        render();
        if (!done) timer = setTimeout(refresh, interval * 1000);
    }

    await new Promise<void>((resolve) => {
        function finish() {
            done = true;
            clearTimeout(timer);
            clearInterval(ticker);
            stdin.off("data", onData);
            stdout.off("resize", render);
            stdin.setRawMode(false);
            stdin.pause();
            stdout.write(CSI + "?25h" + CSI + "?1049l");
            resolve();
        }

        function onData(data: Buffer | string) {
            const page = Math.max(1, (stdout.rows || 30) - 6);
            const last = Math.max(0, view.apps.length - 1);
            for (const key of splitKeys(data)) {
                switch (key) {
                    case "q":
                    case "\x03":
                    case "\x1b":
                        finish();
                        return;
                    case "r":
                        void refresh();
                        break;
                    case CSI + "A":
                    case "k":
                        view.cursor = Math.max(0, view.cursor - 1);
                        break;
                    case CSI + "B":
                    case "j":
                        view.cursor = Math.min(last, view.cursor + 1);
                        break;
                    case CSI + "5~":
                        view.cursor = Math.max(0, view.cursor - page);
                        break;
                    case CSI + "6~":
                        view.cursor = Math.min(last, view.cursor + page);
                        break;
                    case CSI + "H":
                    case "g":
                        view.cursor = 0;
                        break;
                    case CSI + "F":
                    case "G":
                        view.cursor = last;
                        break;
                    case "\r":
                    case " ": {
                        const id = view.apps[view.cursor]?.id;
                        if (id && !view.expanded.delete(id))
                            view.expanded.add(id);
                        break;
                    }
                    case "e":
                        if (view.expanded.size === view.apps.length)
                            view.expanded.clear();
                        else for (const a of view.apps) view.expanded.add(a.id);
                        break;
                }
            }
            render();
        }

        stdout.write(CSI + "?1049h" + CSI + "?25l");
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
        stdout.on("resize", render);
        // Keep the "updated Ns ago" label fresh.
        ticker = setInterval(render, 1000);
        void refresh();
    });
}
