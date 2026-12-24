import { useEffect, useState } from "react";

// Every query that was run, kept in this browser per connection.
//
// IndexedDB, not localStorage: the history has no limit, and localStorage gives an origin about
// 5 MB that the tabs and their drafts already use. A full localStorage would stop the tabs from
// being saved, so the history must not live there.
//
// Only what was run and how it went is kept, never the rows: running the query again shows the
// result, and rows would fill the disk fast. A batch is one entry, whatever number of result sets
// it returned. Each set is kept as its column and row count.

export interface HistorySet {
    columns: number;
    rows: number;
    // The set had more rows than were read.
    capped: boolean;
}

export type HistoryOutcome = "ok" | "error" | "cancelled";

export interface HistoryEntry {
    id?: number;
    alias: string;
    db: string;
    // The tab the query was run in. Its editor lists its own history by this.
    tabId: string | null;
    sql: string;
    // Epoch milliseconds.
    ranAt: number;
    elapsedMs: number;
    outcome: HistoryOutcome;
    // The whole request failed, or a statement failed after earlier ones had answered.
    error: string | null;
    sets: HistorySet[];
    rowLimitReached: boolean;
    messageCount: number;
}

const DB_NAME = "sqlbrowser";
const STORE = "queryHistory";
const CHANNEL = "sqlbrowser.history";

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
    if (!opening) {
        opening = new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, 1);
            request.onupgradeneeded = () => {
                const store = request.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
                store.createIndex("alias", ["alias", "ranAt"]);
                store.createIndex("tab", ["tabId", "ranAt"]);
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        // A refused open (a private window can refuse IndexedDB) is tried again next time.
        opening.catch(() => {
            opening = null;
        });
    }
    return opening;
}

function done(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}

// ---------------------------------------------------------------- change notification

// The panels and the history tab refresh when an entry is written. The other browser tabs of the
// app hear it over the channel, so a query run in one window shows in the history of another.
const listeners = new Set<() => void>();
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
if (channel) {
    channel.onmessage = () => listeners.forEach((listener) => listener());
}

function changed(): void {
    listeners.forEach((listener) => listener());
    channel?.postMessage("changed");
}

export function subscribeHistory(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

// ---------------------------------------------------------------- reading and writing

export async function addHistory(entry: HistoryEntry): Promise<void> {
    try {
        const db = await open();
        const transaction = db.transaction(STORE, "readwrite");
        transaction.objectStore(STORE).add(entry);
        await done(transaction);
        changed();
    } catch {
        // No storage (private window, full disk): the query still ran, only its trace is lost.
    }
}

// Newest first, all of them.
async function listBy(index: "alias" | "tab", key: string): Promise<HistoryEntry[]> {
    try {
        const db = await open();
        const range = IDBKeyRange.bound([key, -Infinity], [key, Infinity]);
        const request = db.transaction(STORE).objectStore(STORE).index(index).getAll(range);
        const entries = await new Promise<HistoryEntry[]>((resolve, reject) => {
            request.onsuccess = () => resolve(request.result as HistoryEntry[]);
            request.onerror = () => reject(request.error);
        });
        return entries.reverse();
    } catch {
        return [];
    }
}

export function connectionHistory(alias: string): Promise<HistoryEntry[]> {
    return listBy("alias", alias);
}

export function tabHistory(tabId: string): Promise<HistoryEntry[]> {
    return listBy("tab", tabId);
}

export async function deleteHistoryEntry(id: number): Promise<void> {
    const db = await open();
    const transaction = db.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).delete(id);
    await done(transaction);
    changed();
}

export async function clearConnectionHistory(alias: string): Promise<void> {
    const db = await open();
    const transaction = db.transaction(STORE, "readwrite");
    const range = IDBKeyRange.bound([alias, -Infinity], [alias, Infinity]);
    const request = transaction.objectStore(STORE).index("alias").openKeyCursor(range);
    request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
            transaction.objectStore(STORE).delete(cursor.primaryKey);
            cursor.continue();
        }
    };
    await done(transaction);
    changed();
}

// ---------------------------------------------------------------- how an entry reads

export function describeSets(entry: HistoryEntry): string {
    if (entry.outcome === "cancelled") {
        return "cancelled";
    }
    if (entry.sets.length === 0) {
        return entry.outcome === "error" ? "" : "no result set";
    }
    const label = entry.sets.length === 1 ? "1 result set" : `${entry.sets.length} result sets`;
    const rows = entry.sets.map((set) => `${set.rows.toLocaleString()}${set.capped ? "+" : ""}`).join(" · ");
    return `${label} · ${rows} ${entry.sets.length === 1 && entry.sets[0].rows === 1 ? "row" : "rows"}`;
}

export function formatElapsed(ms: number): string {
    return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function formatTime(ranAt: number): string {
    return new Date(ranAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// "Today", "Yesterday" or the date: the heading a day's entries are grouped under.
export function dayLabel(ranAt: number, now = new Date()): string {
    const day = new Date(ranAt);
    const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diff = Math.round((start(now) - start(day)) / 86_400_000);
    if (diff === 0) {
        return "Today";
    }
    if (diff === 1) {
        return "Yesterday";
    }
    return day.toLocaleDateString([], {
        day: "numeric",
        month: "short",
        year: day.getFullYear() === now.getFullYear() ? undefined : "numeric",
    });
}

// Entries matching a search: every word must appear in the SQL or the database name.
export function matchesSearch(entry: HistoryEntry, search: string): boolean {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
        return true;
    }
    const haystack = `${entry.sql}\n${entry.db}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
}

// The entries of one tab or one connection, refreshed whenever any entry is written. Null while
// the first read is under way.
export function useHistoryList(kind: "tab" | "connection", key: string | null): HistoryEntry[] | null {
    const [state, setState] = useState<{ key: string | null; entries: HistoryEntry[] | null }>({ key, entries: null });
    useEffect(() => {
        if (key === null) {
            return;
        }
        let alive = true;
        const load = () => {
            (kind === "tab" ? tabHistory(key) : connectionHistory(key)).then((entries) => {
                if (alive) {
                    setState({ key, entries });
                }
            });
        };
        load();
        const unsubscribe = subscribeHistory(load);
        return () => {
            alive = false;
            unsubscribe();
        };
    }, [kind, key]);
    return state.key === key ? state.entries : null;
}
