import { Glob } from "bun";

export type SelectItem = {
    /** Unique key returned in the result. */
    value: string;
    /** Primary text (matched by the filter). */
    label: string;
    /** Secondary dimmed text (also matched by the filter). */
    hint?: string;
};

export type MultiSelectOptions = {
    title: string;
    items: SelectItem[];
    initiallySelected?: Iterable<string>;
};

export const ESC = "\x1b";
export const CSI = ESC + "[";
export const c = {
    reset: CSI + "0m",
    bold: CSI + "1m",
    dim: CSI + "2m",
    inverse: CSI + "7m",
    green: CSI + "32m",
    yellow: CSI + "33m",
    cyan: CSI + "36m",
    red: CSI + "31m",
};

/** Split a raw stdin chunk into individual keys (escape sequences or single chars). */
export function splitKeys(data: Buffer | string): string[] {
    return (
        data
            .toString()
            .match(/\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Za-z]|\x1b|[\s\S]/g) ?? []
    );
}

function matcher(filter: string): (item: SelectItem) => boolean {
    const f = filter.trim();
    if (!f) return () => true;
    if (/[*?[{]/.test(f)) {
        const g = new Glob(f);
        return (item) => g.match(item.label);
    }
    const terms = f.toLowerCase().split(/\s+/);
    return (item) => {
        const hay = `${item.label} ${item.hint ?? ""}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
    };
}

export function truncate(s: string, width: number): string {
    if (width <= 0) return "";
    return s.length > width ? s.slice(0, Math.max(0, width - 1)) + "…" : s;
}

/**
 * Interactive full-screen multi-select with type-to-filter.
 * Resolves with the selected values, or `undefined` when cancelled.
 */
export function multiSelect(
    opts: MultiSelectOptions,
): Promise<string[] | undefined> {
    const stdin = process.stdin;
    const stdout = process.stdout;

    if (!stdin.isTTY || !stdout.isTTY) {
        return Promise.reject(
            new Error("Interactive selection requires a TTY."),
        );
    }

    const selected = new Set<string>(opts.initiallySelected ?? []);
    let filter = "";
    let onlySelected = false;
    let cursor = 0;
    let scroll = 0;
    let visible: SelectItem[] = [];

    const labelWidth = Math.min(
        48,
        Math.max(10, ...opts.items.map((i) => i.label.length)),
    );

    function recompute() {
        const m = matcher(filter);
        visible = opts.items.filter(
            (i) => m(i) && (!onlySelected || selected.has(i.value)),
        );
        if (cursor >= visible.length) cursor = Math.max(0, visible.length - 1);
    }

    function render() {
        const rows = stdout.rows || 24;
        const cols = stdout.columns || 80;
        const listHeight = Math.max(3, rows - 6);

        if (cursor < scroll) scroll = cursor;
        if (cursor >= scroll + listHeight) scroll = cursor - listHeight + 1;
        scroll = Math.max(0, Math.min(scroll, visible.length - listHeight));
        if (scroll < 0) scroll = 0;

        const out: string[] = [];
        out.push(`${c.bold}${truncate(opts.title, cols)}${c.reset}`);
        out.push(
            `${c.cyan}Filter:${c.reset} ${filter}${c.inverse} ${c.reset}` +
                (onlySelected
                    ? `  ${c.yellow}[showing selected only]${c.reset}`
                    : ""),
        );
        out.push("");

        const slice = visible.slice(scroll, scroll + listHeight);
        for (let i = 0; i < listHeight; i++) {
            const item = slice[i];
            if (!item) {
                out.push(
                    i === 0 && visible.length === 0
                        ? `${c.dim}  (no matches)${c.reset}`
                        : "",
                );
                continue;
            }
            const idx = scroll + i;
            const isCursor = idx === cursor;
            const isSel = selected.has(item.value);
            const box = isSel ? `${c.green}◉${c.reset}` : "◯";
            const pointer = isCursor ? `${c.cyan}❯${c.reset}` : " ";
            const label = truncate(item.label, labelWidth).padEnd(labelWidth);
            const hintWidth = cols - labelWidth - 7;
            const hint = item.hint
                ? `${c.dim}${truncate(item.hint, hintWidth)}${c.reset}`
                : "";
            const text = isCursor ? `${c.bold}${label}${c.reset}` : label;
            out.push(`${pointer} ${box} ${text}  ${hint}`);
        }

        const more =
            visible.length > listHeight
                ? ` · ${scroll + 1}-${Math.min(scroll + listHeight, visible.length)}`
                : "";
        out.push("");
        out.push(
            `${c.green}${selected.size} selected${c.reset}` +
                `${c.dim} · ${visible.length}/${opts.items.length} shown${more}${c.reset}`,
        );
        out.push(
            truncate(
                `${c.dim}↑↓ move · space toggle · ^A all · ^T selected only · ^U clear · ⏎ save · esc cancel${c.reset}`,
                cols + 20,
            ),
        );

        stdout.write(CSI + "H" + CSI + "2J" + out.join("\r\n"));
    }

    return new Promise((resolve) => {
        const wasRaw = stdin.isRaw;

        function finish(result: string[] | undefined) {
            stdin.off("data", onData);
            stdout.off("resize", onResize);
            stdin.setRawMode(wasRaw ?? false);
            stdin.pause();
            stdout.write(CSI + "?25h" + CSI + "?1049l");
            resolve(result);
        }

        function toggle(item: SelectItem | undefined) {
            if (!item) return;
            if (selected.has(item.value)) selected.delete(item.value);
            else selected.add(item.value);
        }

        function handleKey(key: string): boolean {
            const pageSize = Math.max(3, (stdout.rows || 24) - 6);
            switch (key) {
                case "\x03": // ctrl-c
                case ESC:
                    finish(undefined);
                    return false;
                case "\r":
                case "\n":
                    finish(
                        opts.items
                            .filter((i) => selected.has(i.value))
                            .map((i) => i.value),
                    );
                    return false;
                case CSI + "A":
                case ESC + "OA":
                case "\x10": // ctrl-p
                    cursor = Math.max(0, cursor - 1);
                    break;
                case CSI + "B":
                case ESC + "OB":
                case "\x0e": // ctrl-n
                    cursor = Math.min(visible.length - 1, cursor + 1);
                    break;
                case CSI + "5~":
                    cursor = Math.max(0, cursor - pageSize);
                    break;
                case CSI + "6~":
                    cursor = Math.min(visible.length - 1, cursor + pageSize);
                    break;
                case CSI + "H":
                case CSI + "1~":
                    cursor = 0;
                    break;
                case CSI + "F":
                case CSI + "4~":
                    cursor = visible.length - 1;
                    break;
                case " ":
                    toggle(visible[cursor]);
                    if (onlySelected) recompute();
                    break;
                case "\t":
                    toggle(visible[cursor]);
                    if (onlySelected) recompute();
                    else cursor = Math.min(visible.length - 1, cursor + 1);
                    break;
                case "\x01": {
                    // ctrl-a: select all shown, or deselect all if all already selected
                    const allSel = visible.every((i) => selected.has(i.value));
                    for (const i of visible) {
                        if (allSel) selected.delete(i.value);
                        else selected.add(i.value);
                    }
                    if (onlySelected) recompute();
                    break;
                }
                case "\x14": // ctrl-t
                    onlySelected = !onlySelected;
                    recompute();
                    break;
                case "\x15": // ctrl-u
                    filter = "";
                    recompute();
                    break;
                case "\x7f":
                case "\b":
                    filter = filter.slice(0, -1);
                    recompute();
                    break;
                default:
                    if (key.length === 1 && key >= " " && key !== "\x7f") {
                        filter += key;
                        cursor = 0;
                        recompute();
                    }
            }
            if (cursor < 0) cursor = 0;
            return true;
        }

        function onData(data: Buffer | string) {
            for (const m of splitKeys(data)) {
                if (!handleKey(m)) return;
            }
            render();
        }

        function onResize() {
            render();
        }

        stdout.write(CSI + "?1049h" + CSI + "?25l");
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on("data", onData);
        stdout.on("resize", onResize);
        recompute();
        render();
    });
}
