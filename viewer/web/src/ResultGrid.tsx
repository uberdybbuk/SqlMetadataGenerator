import { type CSSProperties, type ReactNode, useContext, useMemo, useState } from "react";

import { DataTable, type Column } from "./DataTable";
import { formatCell, isNumericType } from "./cell";
import { Icon } from "./Icon";
import { ResultsToggle } from "./resultsToggle";
import { setSetting, useSetting } from "./settings";
import { MOD } from "./shortcuts";

// The general component for showing a query result. Not just for the table preview: free-form
// queries, WHERE validation and generation reports will all use it later, which is why it knows
// nothing about tables or schemas — only columns, rows, elapsed time and messages.
//
// A batch can answer with several result sets. By default they are stacked one under the other,
// as in SSMS; the switch above them gives each a tab of its own instead. A single result set
// looks exactly as it did before batches existed: no numbering, no switch.
//
// Selection and copying are NOT here: they belong to DataTable, so that every grid in the app —
// this one, the column list, the object lists — answers a header click the same way.

export interface ResultColumn {
    name: string;
    typeName: string;
    // Fractional-second digits for datetime2, datetimeoffset and time; see formatCell.
    scale?: number | null;
    truncated: boolean;
    // Extra information to open on hovering the header; the caller fills it in.
    details?: ReactNode;
}

type Row = (string | number | boolean | null)[];

// One result set as the grid shows it.
export interface ResultSetView {
    columns: ResultColumn[];
    rows: Row[];
    // The upper bound to display when the row count is limited (e.g. TOP 20).
    limitNote?: string;
}

export interface ResultGridProps {
    sets: ResultSetView[];
    elapsedMs: number;
    messages: string[];
    // A statement that failed after earlier ones had answered. Their sets stay on screen.
    error?: string | null;
    // Said once for the whole batch, e.g. that reading stopped at its total row limit.
    batchNote?: string;
    // Saves the query and its answer as a file. Left out where there is nothing of the user's
    // to save, such as a table's preview.
    onExport?: () => void;
}

interface GridRow {
    index: number;
    values: Row;
}

// One field of the result, read down the page instead of across it.
interface FieldRow {
    column: ResultColumn;
    index: number;
    values: Row;
}

// How many result rows become columns before transposing stops being useful. Past this you are
// scrolling sideways through a wall, which is the problem transposing was meant to solve; the
// status bar says how many are shown so the cut is never silent.
const MAX_TRANSPOSED = 50;

export function ResultGrid({ sets, elapsedMs, messages, error, batchNote, onExport }: ResultGridProps) {
    const layout = useSetting("grid.resultSets");
    const multiple = sets.length > 1;
    const stacked = multiple && layout === "stacked";

    const [view, setView] = useState<"results" | "messages">("results");
    const [chosenSet, setChosenSet] = useState(0);
    // A later run with fewer sets must not leave the tab pointing at one that is gone.
    const activeSet = Math.min(chosenSet, Math.max(sets.length - 1, 0));
    const hasMessages = messages.length > 0 || !!error;
    // The Messages tab is there only when the server sent something. A later query without
    // messages takes the screen back to the results instead of to a tab that is gone.
    const tab = hasMessages ? view : "results";

    // Transposed: the column names run down the first column and each result row becomes a
    // column of its own. For a wide row — a log table with twenty fields — that is the
    // difference between reading a record and scrolling sideways hunting for it. Kept per set:
    // one wide row beside a long list is the usual reason to transpose only one of them.
    const [transposed, setTransposed] = useState<Record<number, boolean>>({});
    const toggleTranspose = (index: number) => setTransposed((t) => ({ ...t, [index]: !t[index] }));

    // Inside a query window, the results can make way for the editor.
    const toggleResults = useContext(ResultsToggle);

    const current = sets[activeSet];
    const totalRows = sets.reduce((sum, set) => sum + set.rows.length, 0);

    return (
        <div className="result">
            <div className="result-tabs">
                {multiple && !stacked ? (
                    sets.map((set, i) => (
                        <button
                            key={i}
                            className="tab"
                            aria-selected={tab === "results" && i === activeSet}
                            onClick={() => {
                                setChosenSet(i);
                                setView("results");
                            }}
                        >
                            Results {i + 1}
                            <span className="sub">{set.rows.length}</span>
                        </button>
                    ))
                ) : (
                    <button className="tab" aria-selected={tab === "results"} onClick={() => setView("results")}>
                        Results
                        {multiple && <span className="sub">{sets.length}</span>}
                    </button>
                )}
                {hasMessages && (
                    <button className="tab" aria-selected={tab === "messages"} onClick={() => setView("messages")}>
                        Messages<span className="count">{messages.length + (error ? 1 : 0)}</span>
                    </button>
                )}
                <span className="grow" />
                {!stacked && (
                    <button
                        className="tool"
                        aria-pressed={!!transposed[activeSet]}
                        onClick={() => toggleTranspose(activeSet)}
                        disabled={tab !== "results" || !current || current.rows.length === 0}
                        title="Show the column names down the page and each row as a column"
                    >
                        Transpose
                    </button>
                )}
                {multiple && (
                    <div className="rset-mode" role="group" aria-label="Result sets">
                        <button
                            type="button"
                            className={stacked ? "on" : ""}
                            onClick={() => setSetting("grid.resultSets", "stacked")}
                            title="Show the result sets one under the other"
                        >
                            stacked
                        </button>
                        <button
                            type="button"
                            className={stacked ? "" : "on"}
                            onClick={() => setSetting("grid.resultSets", "tabs")}
                            title="Give each result set a tab of its own"
                        >
                            tabs
                        </button>
                    </div>
                )}
                {onExport && (
                    <button
                        className="tool"
                        onClick={onExport}
                        title="Save the query, its result sets and messages as a JSON file"
                    >
                        Export JSON
                    </button>
                )}
                {toggleResults && (
                    <button className="icon-button" onClick={toggleResults} title={`Hide the results (${MOD}R)`}>
                        <Icon name="panel-bottom-close" />
                    </button>
                )}
            </div>

            {tab === "messages" ? (
                <div className="messages">
                    {messages.map((message, i) => (
                        <div key={i}>{message}</div>
                    ))}
                    {error && <div className="message-error">{error}</div>}
                </div>
            ) : sets.length === 0 ? (
                <div className="empty-note">The query returned no result set.</div>
            ) : stacked ? (
                // Each grid gets an equal share of the pane at most, so three big sets all show a
                // screenful of their rows; a small one takes only what it needs and the rest move
                // up. The pane scrolls when they do not fit.
                <div className="result-stack" style={{ "--sets": sets.length } as CSSProperties}>
                    {sets.map((set, i) => (
                        <div className="rset" key={i}>
                            <div className="rset-head">
                                <b>{i + 1}</b>
                                <span className="muted">
                                    {describe(set)}
                                    {transposed[i] && set.rows.length > MAX_TRANSPOSED && ` · transposed: first ${MAX_TRANSPOSED} rows`}
                                </span>
                                <span className="grow" />
                                <button
                                    className="tool"
                                    aria-pressed={!!transposed[i]}
                                    onClick={() => toggleTranspose(i)}
                                    disabled={set.rows.length === 0}
                                    title="Show the column names down the page and each row as a column"
                                >
                                    Transpose
                                </button>
                            </div>
                            <SetTable set={set} transposed={!!transposed[i]} />
                        </div>
                    ))}
                </div>
            ) : (
                <SetTable key={activeSet} set={current} transposed={!!transposed[activeSet]} />
            )}

            {error && (
                <div className="result-error" title={error}>
                    A later statement failed: {error}
                </div>
            )}

            <div className="status">
                {stacked ? (
                    <span>
                        {sets.length} result sets · {totalRows} {totalRows === 1 ? "row" : "rows"}
                        {batchNote && <span className="muted"> · {batchNote}</span>}
                    </span>
                ) : (
                    <>
                        <span>
                            {current?.rows.length ?? 0} {current?.rows.length === 1 ? "row" : "rows"}
                            {current?.limitNote && <span className="muted"> · {current.limitNote}</span>}
                        </span>
                        <span>
                            {current?.columns.length ?? 0} {current?.columns.length === 1 ? "column" : "columns"}
                        </span>
                        {current && transposed[activeSet] && current.rows.length > MAX_TRANSPOSED && (
                            <span className="muted">transposed: first {MAX_TRANSPOSED} rows</span>
                        )}
                        {batchNote && <span className="muted">{batchNote}</span>}
                    </>
                )}
                <span className="grow" />
                <span title="Time from sending the command to reading the last row">{elapsedMs} ms</span>
            </div>
        </div>
    );
}

function describe(set: ResultSetView): string {
    const rows = `${set.rows.length} ${set.rows.length === 1 ? "row" : "rows"}`;
    const columns = `${set.columns.length} ${set.columns.length === 1 ? "column" : "columns"}`;
    return [rows, columns, set.limitNote].filter(Boolean).join(" · ");
}

// One result set's grid, straight or transposed.
function SetTable({ set, transposed }: { set: ResultSetView; transposed: boolean }) {
    const { columns, rows } = set;
    // Column widths are measured from the text, so a grid whose font changes is built again and
    // measures again. Otherwise a bigger size left every value cut off at the old width.
    const fontKey = `${useSetting("grid.font")}-${useSetting("grid.fontSize")}`;

    const gridRows: GridRow[] = useMemo(
        () => rows.map((values, index) => ({ index, values })),
        [rows],
    );

    const shownRows = Math.min(rows.length, MAX_TRANSPOSED);

    const fieldRows: FieldRow[] = useMemo(
        () => columns.map((column, i) => ({ column, index: i, values: rows.map((row) => row[i]) })),
        [columns, rows],
    );

    // Transposed, a single column holds an int, a date and a string at once, so everything the
    // grid normally decides per column — alignment, how a value is formatted, whether it reads
    // as mono — is decided per ROW here instead, from that row's own type.
    const transposedColumns: Column<FieldRow>[] = useMemo(() => {
        const head: Column<FieldRow> = {
            key: "__field",
            header: "Column",
            sortValue: (row) => row.column.name,
            render: (row) => (
                <>
                    {row.column.name}
                    <span className="muted"> {row.column.typeName}</span>
                </>
            ),
        };

        const perRow: Column<FieldRow>[] = Array.from({ length: shownRows }, (_, r) => ({
            key: `row-${r}`,
            header: String(r + 1),
            render: (field) => formatCell(field.values[r], field.column.typeName, field.column.scale),
            // No sorting across rows of different types, but the raw value is still what gets
            // copied and what the cell popup shows.
            copyValue: (field) => field.values[r],
            cellClassName: (field) =>
                [
                    field.values[r] === null ? "isnull" : null,
                    isNumericType(field.column.typeName) ? "num" : null,
                ]
                    .filter(Boolean)
                    .join(" ") || undefined,
        }));

        return [head, ...perRow];
    }, [shownRows]);

    const dataColumns: Column<GridRow>[] = columns.map((column, i) => ({
        key: `${i}-${column.name}`,
        numeric: isNumericType(column.typeName),
        header: column.name,
        copyType: column.typeName,
        copyScale: column.scale,
        info: (
            <span className="card">
                <b className="mono">{column.name}</b>
                {/* The type is printed once. A caller that knows more — precision, nullability,
                    key membership — says so in details and owns that line; one that knows only what
                    the reader reported falls back to the bare type name. */}
                {column.details ?? <span className="mono muted">{column.typeName}</span>}
                {column.truncated && (
                    <span className="warn-line">
                        Truncated to 256 characters for this preview. Large text and binary values are
                        not transferred in full.
                    </span>
                )}
            </span>
        ),
        sortValue: (row) => row.values[i],
        render: (row) => formatCell(row.values[i], column.typeName, column.scale),
        // The background of a NULL cell is painted, so "no value" is never confused with "empty value".
        cellClassName: (row) => (row.values[i] === null ? "isnull" : undefined),
        peekNote: column.truncated ? "Truncated to 256 characters for this preview." : undefined,
    }));

    return transposed ? (
        <DataTable
            key={fontKey}
            columns={transposedColumns}
            rows={fieldRows}
            rowKey={(row) => String(row.index)}
            dense
            resizable
            className="result-grid"
            emptyNote="The query returned no rows."
        />
    ) : (
        // The headers show even when no rows came back: which columns were queried is
        // information independent of the result being empty.
        <DataTable
            key={fontKey}
            columns={dataColumns}
            rows={gridRows}
            rowKey={(row) => String(row.index)}
            dense
            resizable
            className="result-grid"
            emptyNote="The query returned no rows."
        />
    );
}
