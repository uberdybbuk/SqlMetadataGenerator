import { useCallback, useEffect, useRef, useState } from "react";

import { api, type QueryResult } from "./api";
import { addHistory, type HistoryEntry } from "./history";
import type { ResultSetView } from "./ResultGrid";
import { useCurrentTab } from "./tabs/TabStore";

export interface QueryRunner {
    data: QueryResult | null;
    error: string | null;
    loading: boolean;
    // True once a query has been run here, which is what decides whether the grid shows the
    // preview it loaded with or the answer to what the user actually asked.
    ran: boolean;
    // How long the last query had been running when the user cancelled it; null otherwise.
    cancelledAfterMs: number | null;
    // When the query on screen was started, for an export to say when it ran.
    ranAt: number | null;
    run: (sql: string) => void;
    cancel: () => void;
}

type RunnerState = Omit<QueryRunner, "run" | "cancel">;

const IDLE: RunnerState = { data: null, error: null, loading: false, ran: false, cancelledAfterMs: null, ranAt: null };

// Running a query is an action, not a subscription: it happens when someone asks, and asking again
// with the same text must run it again. That is the opposite of useApi, which fetches from
// dependencies and would treat an unchanged query as nothing to do.
export function useQueryRunner(alias: string, db: string): QueryRunner {
    const [state, setState] = useState<RunnerState>(IDLE);
    const controller = useRef<AbortController | null>(null);
    const alive = useRef(true);
    const tab = useCurrentTab();
    const tabId = tab?.id ?? null;

    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
            controller.current?.abort();
        };
    }, []);

    // Leaving the table drops the previous answer: it belonged to the query that was on screen
    // then, and showing it under a different table's editor would be a lie. The controller is let
    // go first, so the aborted request does not come back reporting a cancel nobody asked for.
    useEffect(() => {
        const previous = controller.current;
        controller.current = null;
        previous?.abort();
        setState(IDLE);
    }, [alias, db]);

    const run = useCallback(
        (sql: string) => {
            const previous = controller.current;
            const abort = new AbortController();
            controller.current = abort;
            previous?.abort();
            const started = performance.now();
            const ranAt = Date.now();
            // Every run goes into the history, however it ended. Written even when the screen no
            // longer wants the answer (the tab was closed meanwhile): the query did run.
            const record = (fields: Partial<HistoryEntry>) =>
                sql.trim() !== "" &&
                void addHistory({
                    alias,
                    db,
                    tabId,
                    sql,
                    ranAt,
                    elapsedMs: Math.round(performance.now() - started),
                    outcome: "ok",
                    error: null,
                    sets: [],
                    rowLimitReached: false,
                    messageCount: 0,
                    ...fields,
                });
            setState({ data: null, error: null, loading: true, ran: true, cancelledAfterMs: null, ranAt });
            api.query(alias, db, sql, abort.signal)
                .then((data) => {
                    record({
                        elapsedMs: data.elapsedMs,
                        outcome: data.error ? "error" : "ok",
                        error: data.error,
                        sets: data.resultSets.map((set) => ({ columns: set.columns.length, rows: set.rows.length, capped: set.capped })),
                        rowLimitReached: data.rowLimitReached,
                        messageCount: data.messages.length,
                    });
                    if (alive.current && controller.current === abort) {
                        setState({ data, error: null, loading: false, ran: true, cancelledAfterMs: null, ranAt });
                    }
                })
                .catch((err: unknown) => {
                    // Aborted because a newer run or another database took over is not a run
                    // anyone asked to stop, so only a real cancel or failure is recorded.
                    if (!abort.signal.aborted) {
                        record({ outcome: "error", error: err instanceof Error ? err.message : String(err) });
                    } else if (controller.current === abort || !alive.current) {
                        record({ outcome: "cancelled" });
                    }
                    // Unmounted, or replaced by a newer run (or a move to another database) that
                    // already owns the state: nothing here is for the screen any more.
                    if (!alive.current || controller.current !== abort) {
                        return;
                    }
                    // Still the current request and aborted: the user pressed Cancel. Not an error
                    // to report, but the screen has to leave "Running" behind. Returning early on
                    // every abort, as this did, left the query running on screen for ever after
                    // the server had already stopped it.
                    if (abort.signal.aborted) {
                        setState({
                            data: null,
                            error: null,
                            loading: false,
                            ran: true,
                            cancelledAfterMs: Math.round(performance.now() - started),
                            ranAt,
                        });
                        return;
                    }
                    const message = err instanceof Error ? err.message : String(err);
                    setState({ data: null, error: message, loading: false, ran: true, cancelledAfterMs: null, ranAt });
                });
        },
        [alias, db, tabId],
    );

    const cancel = useCallback(() => controller.current?.abort(), []);

    // The tab shows that something is running in it, which matters most when it is not the one
    // in front. Leaving the tab (closing it unmounts this) aborts the query above.
    const setBusy = tab?.setBusy;
    useEffect(() => {
        if (!setBusy) {
            return;
        }
        setBusy(state.loading);
        return () => setBusy(false);
    }, [setBusy, state.loading]);

    return { ...state, run, cancel };
}

// A batch's answer as the grid takes it. No column details: the info card already prints the name
// and the type, and a free-form query has nothing else to say about a column — there is no
// catalog row behind an expression.
export function resultSetViews(data: QueryResult): ResultSetView[] {
    return data.resultSets.map((set) => ({
        columns: set.columns.map((column) => ({
            name: column.name,
            typeName: column.typeName,
            scale: column.scale,
            truncated: false,
        })),
        rows: set.rows,
        limitNote: set.capped ? (data.rowLimitReached ? "stopped at the batch limit" : "stopped at 1000 rows") : undefined,
    }));
}

// Said once under the grids when the batch was cut short.
export function batchNote(data: QueryResult): string | undefined {
    return data.rowLimitReached ? "stopped at 5000 rows in total, later result sets were not read" : undefined;
}
