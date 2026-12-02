import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { mkdir } from "node:fs/promises";

export type GroupMember = {
    /** Full ARM resource id of the container app (unique across subscriptions). */
    id: string;
    /** App name, stored for readability. */
    name: string;
};

export type Group = {
    name: string;
    apps: GroupMember[];
    createdAt: string;
    updatedAt: string;
};

type GroupsFile = {
    version: 1;
    groups: Group[];
};

export function groupsFilePath(): string {
    if (process.env.CAPP_GROUPS_FILE) {
        return process.env.CAPP_GROUPS_FILE;
    }
    const base =
        process.env.XDG_CONFIG_HOME ||
        (process.platform === "win32" && process.env.APPDATA) ||
        join(homedir(), ".config");
    return join(base, "capp-mgmt", "groups.json");
}

export async function loadGroups(): Promise<Group[]> {
    const file = Bun.file(groupsFilePath());
    if (!(await file.exists())) {
        return [];
    }
    const data = (await file.json()) as GroupsFile;
    return data.groups ?? [];
}

export async function saveGroups(groups: Group[]): Promise<void> {
    const path = groupsFilePath();
    await mkdir(dirname(path), { recursive: true });
    const data: GroupsFile = {
        version: 1,
        groups: [...groups].sort((a, b) => a.name.localeCompare(b.name)),
    };
    await Bun.write(path, JSON.stringify(data, null, 4) + "\n");
}

export async function getGroup(name: string): Promise<Group | undefined> {
    return (await loadGroups()).find((g) => g.name === name);
}

export async function upsertGroup(
    name: string,
    apps: GroupMember[],
): Promise<Group> {
    const groups = await loadGroups();
    const now = new Date().toISOString();
    const existing = groups.find((g) => g.name === name);
    let group: Group;
    if (existing) {
        existing.apps = apps;
        existing.updatedAt = now;
        group = existing;
    } else {
        group = { name, apps, createdAt: now, updatedAt: now };
        groups.push(group);
    }
    await saveGroups(groups);
    return group;
}

export async function deleteGroup(name: string): Promise<boolean> {
    const groups = await loadGroups();
    const remaining = groups.filter((g) => g.name !== name);
    if (remaining.length === groups.length) {
        return false;
    }
    await saveGroups(remaining);
    return true;
}

export function subscriptionIdFromAppId(id: string): string | undefined {
    return id.match(/^\/subscriptions\/([^/]+)\//i)?.[1]?.toLowerCase();
}
