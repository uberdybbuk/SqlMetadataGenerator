import {
    type KeyboardEvent,
    type MouseEvent,
    type ReactNode,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";

import { type PeekInfo, useCellPeek } from "./CellPeek";
import { formatCellText } from "./cell";
import { buildHtml, buildPlainText, type CopyColumn, type CopyRegion } from "./clipboard";
import { IS_MAC } from "./shortcuts";

// The one grid in the app. Sorting, column widths and selection all live here, so that a header
// click means the same thing whether you are looking at a query result, a column list or a table
// list — there is no second behaviour to opt into, and therefore none to drift apart from.
//
// Selection works as it does in SSMS: the row-number gutter down the left edge selects rows, the
// header name selects the column, the corner cell selects everything, and Ctrl/Cmd+C copies the
// selection as text and as HTML. Sorting has its own arrow button, shown under the pointer.
//
// The grid selects cells, never text. A drag that sometimes picked text and sometimes cells left
// the user guessing which one it would be. Dragging or Shift+clicking selects a rectangle, the
// arrows move the active cell and Shift+arrows grow or shrink the selection from its anchor, as
// in Excel. A value's text is reached on purpose: Enter, F2 or a double-click opens the cell in
// the peek dialog, where text is selected as usual.
export type SortValue = string | number | boolean | null;

export interface Column<T> {
    key: string;
    header: ReactNode;
    // The plain-text header, for the clipboard. Only needed when the header is not a string.
    title?: string;
    // The card that opens on hovering the header. Secondary information such as the type lives
    // here: written into the header row it widened the column for no good reason.
    info?: ReactNode;
    // Numeric columns are right-aligned and sort descending on the first click.
    numeric?: boolean;
    // The raw value used for sorting. Without it the column cannot be sorted.
    sortValue?: (row: T) => SortValue;
    // The raw value that goes on the clipboard. Defaults to sortValue, which in every table here
    // is already the column's underlying value rather than the decorated cell.
    copyValue?: (row: T) => SortValue;
    // The SQL type name, so a pasted cell reads the way it does on screen (dates lose ISO's 'T')
    // and Excel is told what it is holding. See clipboard.ts.
    copyType?: string;
    // The fractional-second digits of a datetime2/datetimeoffset/time column, read with copyType.
    copyScale?: number | null;
    render: (row: T) => ReactNode;
    className?: string;
    // A cell class that varies by row (e.g. to paint a NULL cell).
    cellClassName?: (row: T) => string | undefined;
    // Shown under the full value when a cut-off cell is opened, e.g. that the server truncated it.
    peekNote?: string;
    // The header is drawn as-is: it is not wrapped in a sort/selection button and its
    // width is not measured. For columns that carry their own control, like the row
    // number — otherwise a button ends up nested inside a button.
    plain?: boolean;
    // This column takes whatever width is left over.
    //
    // Frozen widths plus a full-width panel leave a surplus, and table-layout:fixed spreads a
    // surplus PROPORTIONALLY — so on a wide monitor a column holding "Trs" grew by the same
    // factor as one holding "CentralBankHourlyRateLogs". Marking the column that actually
    // benefits from width gives it the whole surplus and leaves the others at the size their
    // content asked for. At most one per table; a second would simply share with the first.
    grow?: boolean;
}

interface DataTableProps<T> {
    columns: Column<T>[];
    rows: T[];
    rowKey: (row: T) => string;
    initialSort?: { key: string; desc?: boolean };
    // Applied AFTER sorting, so "the first N by this" keeps its meaning.
    limit?: number;
    // Tighter row height and smaller type, for the data grid.
    dense?: boolean;
    // Width adjustment by dragging the column edges.
    resizable?: boolean;
    // Added to the wrapper's classes, for a caller that styles its grids apart from the lists.
    className?: string;
    // The upper bound on a measured width, so one long value cannot swallow the screen.
    maxWidth?: number;
    // What the table says when it has no rows. The wording belongs to the caller: "no rows" from
    // a query and "nothing matched your search" are different facts.
    emptyNote?: string;
}

const MIN_WIDTH = 56;
const GUTTER = "__rownum";

// A cell by its row key and column key.
interface Pos {
    row: string;
    col: string;
}

interface Selection {
    // Row keys, not indexes: sorting moves rows around and a selection must survive that.
    rows: Set<string>;
    cols: Set<string>;
    // "rowKey:columnKey"
    cells: Set<string>;
    all: boolean;
    // Where a Shift+click or Shift+arrow range starts, and the cell the keyboard moves from.
    // The range between them is worked out against the rows as they are on screen.
    anchor: Pos | null;
    active: Pos | null;
}

// What a range covers: a rectangle of cells, a run of whole rows, or a run of whole columns.
type Extent = "cell" | "row" | "col";

const NO_SELECTION: Selection = {
    rows: new Set(),
    cols: new Set(),
    cells: new Set(),
    all: false,
    anchor: null,
    active: null,
};

const cellKey = (row: string, column: string) => `${row}:${column}`;

export function DataTable<T>({
    columns,
    rows,
    rowKey,
    initialSort,
    limit,
    dense,
    resizable,
    className,
    maxWidth = 320,
    emptyNote = "No rows.",
}: DataTableProps<T>) {
    const [sort, setSort] = useState<{ key: string; desc: boolean } | null>(
        initialSort ? { key: initialSort.key, desc: initialSort.desc ?? false } : null,
    );
    const [widths, setWidths] = useState<Record<string, number> | null>(null);
    const [dragged, setDragged] = useState<Set<string>>(() => new Set());
    // The width the table has to fill. Measured, because the grow column's width is computed from
    // it — see laidOut below.
    const [avail, setAvail] = useState(0);
    const wrapRef = useRef<HTMLDivElement>(null);
    const [selection, setSelection] = useState<Selection>(NO_SELECTION);
    const tableRef = useRef<HTMLTableElement>(null);

    const columnKeys = columns.map((c) => c.key).join("|");

    // A new set of rows or columns is a new table; the old selection points at nothing.
    useEffect(() => setSelection(NO_SELECTION), [rows, columnKeys]);

    // The full text of a cut-off cell, on hover. See CellPeek.tsx.
    const peek = useCellPeek();
    const { reset: resetPeek } = peek;
    useEffect(() => resetPeek(), [rows, columnKeys, resetPeek]);

    const sorted = useMemo(() => {
        const column = sort && columns.find((c) => c.key === sort.key);
        if (!column?.sortValue) {
            return limit ? rows.slice(0, limit) : rows;
        }
        const direction = sort!.desc ? -1 : 1;
        const copy = [...rows].sort((a, b) => compare(column.sortValue!(a), column.sortValue!(b)) * direction);
        return limit ? copy.slice(0, limit) : copy;
    }, [rows, columns, sort, limit]);

    // For the cell popup, which knows a cell only by the row key written on it.
    const byKey = useMemo(() => new Map(sorted.map((row) => [rowKey(row), row])), [sorted, rowKey]);

    // The row number is the position in what is ON SCREEN, so it still reads 1..n after a sort.
    const position = useMemo(() => {
        const map = new Map<string, number>();
        sorted.forEach((row, i) => map.set(rowKey(row), i + 1));
        return map;
    }, [sorted, rowKey]);

    // The on-screen order, which ranges and the arrow keys go by.
    const rowKeys = useMemo(() => sorted.map(rowKey), [sorted, rowKey]);
    const rowIndex = useMemo(() => new Map(rowKeys.map((key, i) => [key, i])), [rowKeys]);
    const colKeys = columns.map((c) => c.key);
    const colIndex = new Map(colKeys.map((key, i) => [key, i]));

    // Every kind of selection clears the others: clicking a cell drops the previous row,
    // column or select-all, and that cell becomes the active selection.
    function single(target: Pos): Selection {
        return { ...NO_SELECTION, cells: new Set([cellKey(target.row, target.col)]), anchor: target, active: target };
    }

    // From the anchor to the target. The anchor stays put, so Shift+arrows grow the range and,
    // going back the other way, shrink it again.
    function extended(current: Selection, target: Pos, extent: Extent): Selection {
        const anchor = current.anchor ?? target;
        const base = { ...NO_SELECTION, anchor, active: target };
        if (extent === "row") {
            return { ...base, rows: new Set(span(rowKeys, rowIndex, anchor.row, target.row)) };
        }
        if (extent === "col") {
            return { ...base, cols: new Set(span(colKeys, colIndex, anchor.col, target.col)) };
        }
        const cells = new Set<string>();
        for (const row of span(rowKeys, rowIndex, anchor.row, target.row)) {
            for (const col of span(colKeys, colIndex, anchor.col, target.col)) {
                cells.add(cellKey(row, col));
            }
        }
        return { ...base, cells };
    }

    // Cmd/Ctrl+click: adds to, or takes out of, a selection of the same kind.
    function toggled(current: Selection, target: Pos, extent: Extent): Selection {
        const pick = (set: Set<string>, key: string) => {
            const next = new Set(current.all ? [] : set);
            toggle(next, key);
            return next;
        };
        const base = { ...NO_SELECTION, anchor: target, active: target };
        if (extent === "row") {
            return { ...base, rows: pick(current.rows, target.row) };
        }
        if (extent === "col") {
            return { ...base, cols: pick(current.cols, target.col) };
        }
        return { ...base, cells: pick(current.cells, cellKey(target.row, target.col)) };
    }

    function focusGrid() {
        wrapRef.current?.focus({ preventScroll: true });
    }

    // Set while the mouse button is held after pressing a cell or a row number: crossing other
    // cells then stretches the range to them.
    const dragging = useRef<Extent | null>(null);
    useEffect(() => {
        const release = () => {
            dragging.current = null;
        };
        window.addEventListener("mouseup", release);
        return () => window.removeEventListener("mouseup", release);
    }, []);

    // On mousedown, not on click, so a drag can start from the same press.
    function pressCell(event: MouseEvent<HTMLTableCellElement>, row: string, col: string) {
        if (event.button !== 0) {
            return;
        }
        const isGutter = col === GUTTER;
        const extent: Extent = isGutter ? "row" : "cell";
        const target: Pos = { row, col: isGutter ? (selection.active?.col ?? colKeys[0] ?? "") : col };
        const shift = event.shiftKey;
        const additive = event.metaKey || event.ctrlKey;
        setSelection((current) => {
            if (shift) {
                return extended(current, target, extent);
            }
            if (additive) {
                return toggled(current, target, extent);
            }
            return isGutter ? { ...NO_SELECTION, rows: new Set([row]), anchor: target, active: target } : single(target);
        });
        // A link or a checkbox in a cell keeps its own press: focus goes to it and no drag starts.
        const interactive = (event.target as HTMLElement).closest("a, button, input, select, textarea, label");
        if (!interactive) {
            // No text selection, and focus to the grid, which the copy handler and the keys go by.
            event.preventDefault();
            focusGrid();
            if (!additive) {
                dragging.current = extent;
            }
        }
    }

    function pickColumn(event: MouseEvent<HTMLButtonElement>, key: string) {
        const target: Pos = { row: selection.active?.row ?? rowKeys[0] ?? "", col: key };
        const shift = event.shiftKey;
        const additive = event.metaKey || event.ctrlKey;
        setSelection((current) => {
            if (shift) {
                return extended(current, target, "col");
            }
            if (additive) {
                return toggled(current, target, "col");
            }
            return { ...NO_SELECTION, cols: new Set([key]), anchor: target, active: target };
        });
        focusGrid();
    }

    function selectAll() {
        setSelection((current) => ({
            ...NO_SELECTION,
            all: !current.all,
            anchor: current.anchor,
            active: current.active,
        }));
        focusGrid();
    }

    function cellElement(pos: Pos): HTMLElement | null {
        return (
            tableRef.current?.querySelector<HTMLElement>(
                `td[data-row="${CSS.escape(pos.row)}"][data-col="${CSS.escape(pos.col)}"]`,
            ) ?? null
        );
    }

    // The value's text in the peek dialog. A NULL has no text to show.
    function openCell(pos: Pos) {
        const column = columns.find((c) => c.key === pos.col);
        const row = byKey.get(pos.row);
        const cell = cellElement(pos);
        const info = column && row !== undefined ? peekInfoOf(column, row, pos.row) : null;
        if (cell && info) {
            peek.open(cell, info);
        }
    }

    // How many rows one Page Up/Down moves: what fits in the scrolling area, less one row so the
    // reader keeps a line of context.
    function pageRows(): number {
        const wrap = wrapRef.current;
        const first = tableRef.current?.tBodies[0]?.rows[0];
        if (!wrap || !first || first.offsetHeight === 0) {
            return 10;
        }
        const visible = Math.min(wrap.clientHeight, window.innerHeight) - (tableRef.current?.tHead?.offsetHeight ?? 0);
        return Math.max(1, Math.floor(visible / first.offsetHeight) - 1);
    }

    // Where a navigation key takes the active cell. Cmd/Ctrl with an arrow goes to the edge.
    function moveTarget(key: string, toEdge: boolean): Pos | null {
        const lastRow = rowKeys.length - 1;
        const lastCol = colKeys.length - 1;
        if (lastRow < 0 || lastCol < 0) {
            return null;
        }
        const from = selection.active;
        let r = from ? rowIndex.get(from.row) : undefined;
        let c = from ? colIndex.get(from.col) : undefined;
        if (r === undefined || c === undefined) {
            // Nothing active yet: the first key lands on the first cell.
            return NAVIGATION_KEYS.has(key) ? { row: rowKeys[0], col: colKeys[0] } : null;
        }
        switch (key) {
            case "ArrowUp":
                r = toEdge ? 0 : r - 1;
                break;
            case "ArrowDown":
                r = toEdge ? lastRow : r + 1;
                break;
            case "ArrowLeft":
                c = toEdge ? 0 : c - 1;
                break;
            case "ArrowRight":
                c = toEdge ? lastCol : c + 1;
                break;
            case "Home":
                if (toEdge) {
                    r = 0;
                }
                c = 0;
                break;
            case "End":
                if (toEdge) {
                    r = lastRow;
                }
                c = lastCol;
                break;
            case "PageUp":
                r -= pageRows();
                break;
            case "PageDown":
                r += pageRows();
                break;
            default:
                return null;
        }
        return { row: rowKeys[clamp(r, 0, lastRow)], col: colKeys[clamp(c, 0, lastCol)] };
    }

    // Only a key pressed on the grid itself: a focused link or checkbox in a cell keeps its keys.
    const scrollToActive = useRef(false);
    function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        if (event.target !== wrapRef.current || event.altKey) {
            return;
        }
        const mod = IS_MAC ? event.metaKey : event.ctrlKey;
        if (mod && !event.shiftKey && event.key.toLowerCase() === "a") {
            event.preventDefault();
            setSelection((current) => ({ ...NO_SELECTION, all: true, anchor: current.anchor, active: current.active }));
            return;
        }
        if (event.key === "Escape") {
            const any = selection.all || selection.rows.size + selection.cols.size + selection.cells.size > 0;
            if (any) {
                // The active cell stays, so the arrows go on from where they were.
                event.preventDefault();
                setSelection((current) => ({ ...NO_SELECTION, anchor: current.active, active: current.active }));
            }
            return;
        }
        if (event.key === "Enter" || event.key === "F2") {
            if (selection.active) {
                event.preventDefault();
                openCell(selection.active);
            }
            return;
        }
        const target = moveTarget(event.key, mod);
        if (!target) {
            return;
        }
        event.preventDefault();
        scrollToActive.current = true;
        const extend = event.shiftKey;
        setSelection((current) => (extend ? extended(current, target, extentOf(current)) : single(target)));
    }

    // A cell the keyboard moved to is brought into view. A clicked one is already there.
    useLayoutEffect(() => {
        if (!scrollToActive.current) {
            return;
        }
        scrollToActive.current = false;
        if (selection.active) {
            cellElement(selection.active)?.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selection.active]);

    const gutter: Column<T> = {
        key: GUTTER,
        // The button covers the whole cell, so nobody has to hit a tiny glyph.
        header: (
            <>
                <button type="button" className="corner" onClick={selectAll} aria-label="Select all">
                    ◧
                </button>
                <span className="colinfo">
                    <span className="card">
                        <b>Select all</b>
                        <span className="muted">
                            Selects every row and column. Ctrl/Cmd+C copies the selection as
                            tab-separated text.
                        </span>
                    </span>
                </span>
            </>
        ),
        render: (row) => position.get(rowKey(row)) ?? 0,
        className: "rownum",
        plain: true,
    };

    const allColumns = [gutter, ...columns];

    // A selection is only useful if it can be copied. Two flavours go on the clipboard at once:
    // plain text (editor/terminal) and HTML (Excel — see clipboard.ts).
    //
    // The listener is on the document, so it hears every copy on the page. It answers only while
    // focus is inside THIS grid: a selection left behind in the grid must not hijack Cmd+C pressed
    // in the SQL editor or a text box, and with two grids on a page only the focused one may answer.
    useEffect(() => {
        function onCopy(event: ClipboardEvent) {
            if (!wrapRef.current?.contains(document.activeElement)) {
                return;
            }
            // No check for a text selection: the grid has none, and one left elsewhere on the page
            // does not go away when a cell is pressed, so it would win over the cells just picked.
            const region = buildRegion(selection, columns, sorted, rowKey);
            if (!region) {
                return;
            }

            event.clipboardData?.setData("text/plain", buildPlainText(region));
            event.clipboardData?.setData("text/html", buildHtml(region));
            event.preventDefault();
        }

        document.addEventListener("copy", onCopy);
        return () => document.removeEventListener("copy", onCopy);
    }, [selection, columns, sorted, rowKey]);

    // Every column is as wide as its content, and only what is left over goes to the grow column.
    // The widths are measured from the browser's automatic layout, then frozen into a fixed one;
    // otherwise table-layout:fixed would give every column the same width.
    //
    // Measured again whenever the rows on screen change, not just once. A width frozen from an
    // earlier set of rows is wrong for the next: the Rows column of a database's largest tables
    // stayed at the width of its header, cutting 28,345,678 down to "28,3…", while the grow
    // column sat on 1600px of nothing. A column the user has dragged keeps the dragged width.
    useLayoutEffect(() => {
        const table = tableRef.current;
        if (!resizable || !table) {
            return;
        }
        // Not laid out: a tab in the background is display:none, and every cell there measures 0.
        // Its rows arrive while another tab is in front, and freezing that answer pinned every
        // column to MIN_WIDTH. The measurement waits until the grid is on screen; `avail` leaving
        // 0 is what brings it back here.
        if (table.getClientRects().length === 0) {
            return;
        }

        // Measured at max-content, NOT at the table's on-screen width.
        //
        // The base rule is `table { width: 100% }`, so an auto layout has already stretched every
        // column to fill the panel by the time this runs — on a 2560px monitor a column holding
        // "Trs" measured 320px, and freezing that is what made the surplus disappear before the
        // grow column could be given it. Shrink-to-fit first, read the widths the CONTENT wants,
        // then restore. The fixed layout and the colgroup widths of a previous measurement are
        // lifted too, or they would be read back as the answer. This happens inside a layout
        // effect, so nothing is painted in between.
        const cols = [...table.querySelectorAll("col")];
        const colWidths = cols.map((col) => col.style.width);
        const before = { width: table.style.width, layout: table.style.tableLayout };
        cols.forEach((col) => (col.style.width = ""));
        table.style.tableLayout = "auto";
        table.style.width = "max-content";
        const cells = table.querySelectorAll("thead th");
        const measured: Record<string, number> = {};
        cells.forEach((cell, i) => {
            const column = allColumns[i];
            if (column) {
                // plain columns are measured too: even when their width comes from CSS, their
                // contribution to the table's total width still has to count.
                measured[column.key] =
                    widths && dragged.has(column.key)
                        ? widths[column.key]
                        : Math.min(maxWidth, Math.max(MIN_WIDTH, Math.round(cell.getBoundingClientRect().width)));
            }
        });
        cols.forEach((col, i) => (col.style.width = colWidths[i]));
        table.style.width = before.width;
        table.style.tableLayout = before.layout;

        if (Object.keys(measured).length === 0) {
            return;
        }
        // Only a real change is written back; an equal answer would render and measure forever.
        const same = widths !== null && Object.keys(measured).every((key) => widths[key] === measured[key]);
        if (!same) {
            setWidths(measured);
        }
        // columnKeys, not allColumns: the column array is rebuilt on every render, and what
        // actually invalidates a measurement is the SET of columns changing, or the rows shown.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [resizable, widths === null, columnKeys, sorted, maxWidth, avail === 0]);

    // When the columns change (moving to another table) the measurement has to reset.
    const previousKeys = useRef(columnKeys);
    if (previousKeys.current !== columnKeys) {
        previousKeys.current = columnKeys;
        if (widths) {
            setWidths(null);
        }
    }

    const startResize = useCallback((key: string, event: React.MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        // Dragging a grow column has to win over growing it, otherwise its resizer is a handle
        // that visibly does nothing.
        setDragged((current) => (current.has(key) ? current : new Set(current).add(key)));
        const startX = event.clientX;
        const th = (event.currentTarget as HTMLElement).closest("th");
        const startWidth = th?.getBoundingClientRect().width ?? MIN_WIDTH;

        // globalThis, because React's own MouseEvent is in scope here and is a different type.
        const onMove = (e: globalThis.MouseEvent) => {
            const next = Math.max(MIN_WIDTH, Math.round(startWidth + e.clientX - startX));
            setWidths((current) => ({ ...(current ?? {}), [key]: next }));
        };
        const onUp = () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
            document.body.classList.remove("resizing");
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        document.body.classList.add("resizing");
    }, []);

    function toggleSort(column: Column<T>) {
        if (!column.sortValue) {
            return;
        }
        // A rectangle of cells means nothing in the new order: it would come apart into scattered
        // cells. It shrinks to its active cell. Whole rows and columns stay what they are.
        setSelection((current) => (current.cells.size > 1 && current.active ? single(current.active) : current));
        setSort((current) =>
            current?.key === column.key
                ? { key: column.key, desc: !current.desc }
                : // Numeric columns sort descending first: what you are after is usually the largest.
                  { key: column.key, desc: column.numeric === true },
        );
    }

    useLayoutEffect(() => {
        const el = wrapRef.current;
        if (!el) {
            return;
        }
        const measure = () => setAvail(el.clientWidth);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    const fixed = resizable && widths !== null;
    // Under a fixed layout the table width is given EXPLICITLY. Left as "max-content" the
    // browser grows to fit the cell content and overrides the colgroup widths; left as
    // "auto" it stretches to the container. Both inflated the columns.
    const totalWidth = fixed ? Object.values(widths!).reduce((sum, w) => sum + w, 0) : undefined;

    // Every column gets an explicit width that together add up to exactly the space available, so
    // there is NO surplus for the browser to distribute.
    //
    // The obvious approach — leave the grow column's width unset and let a fixed layout hand it
    // the remainder — does not work: Chrome spreads a surplus across every column, so a 189px
    // Schema column still inflated to 320px on a wide monitor. The surplus has to be given away
    // here rather than left for the layout to share out.
    const growKey = allColumns.find((c) => c.grow && !dragged.has(c.key))?.key;
    const laidOut = useMemo(() => {
        if (!fixed || !widths) {
            return null;
        }
        const surplus = avail - (totalWidth ?? 0);
        if (!growKey || surplus <= 0) {
            return widths;
        }
        return { ...widths, [growKey]: widths[growKey] + surplus };
    }, [fixed, widths, avail, totalWidth, growKey]);

    // Only a table with a grow column is stretched to fill its panel. Without one — the result
    // grid — the table stays at its content width, because there a short result spreading itself
    // across the window is worse than honest empty space beside it.
    const tableWidth = fixed ? (growKey ? Math.max(totalWidth ?? 0, avail) : totalWidth) : undefined;

    // One listener on the body instead of one per cell. The row number column is left out: it
    // never holds anything worth opening.
    function hoverCell(event: MouseEvent<HTMLTableSectionElement>) {
        const cell = (event.target as HTMLElement).closest("td");
        if (!cell) {
            return;
        }
        const column = allColumns.find((c) => c.key === cell.dataset.col);
        const key = cell.dataset.row;
        const row = key === undefined ? undefined : byKey.get(key);

        // A drag in progress stretches the range. No popup meanwhile: it would cover the cells
        // being swept over.
        const extent = dragging.current;
        if (extent && (event.buttons & 1) === 1) {
            peek.hoverCell(cell, null);
            if (column && key !== undefined && row !== undefined) {
                const col = column.key === GUTTER || extent === "row" ? (selection.active?.col ?? column.key) : column.key;
                if (selection.active?.row !== key || selection.active?.col !== col) {
                    setSelection((current) => extended(current, { row: key, col }, extent));
                }
            }
            return;
        }

        if (!column || column.key === GUTTER || key === undefined || row === undefined) {
            peek.hoverCell(cell, null);
            return;
        }
        peek.hoverCell(cell, peekInfoOf(column, row, key));
    }

    // The raw value, not what the cell shows: the screen caps long text (see formatCell), and the
    // popup exists precisely to show the rest. NULL has nothing more to show.
    function peekInfoOf(column: Column<T>, row: T, key: string): PeekInfo | null {
        const header = copyHeaderOf(column);
        const hasRaw = column.copyValue !== undefined || column.sortValue !== undefined;
        const raw = hasRaw ? copyValueOf(column, row) : undefined;
        if (raw === null) {
            return null;
        }
        return {
            label: header.name,
            row: position.get(key) ?? 0,
            type: column.copyType,
            note: column.peekNote,
            text: raw === undefined ? undefined : formatCellText(raw, header.typeName, header.scale),
        };
    }

    return (
        <>
            <div
                className={["table-wrap", dense ? "dense" : "", className ?? ""].filter(Boolean).join(" ")}
                ref={wrapRef}
                // Focusable so that a click in the grid takes focus away from the editor, which is what
                // the copy handler and the keys go by. Focused explicitly: Safari does not focus a
                // clicked button, and a click on a plain cell would otherwise leave focus wherever it was.
                tabIndex={-1}
                onKeyDown={onKeyDown}
                onClick={() => {
                    const wrap = wrapRef.current;
                    if (wrap && !wrap.contains(document.activeElement)) {
                        wrap.focus({ preventScroll: true });
                    }
                }}
            >
                <table
                    ref={tableRef}
                    style={fixed ? { tableLayout: "fixed", width: tableWidth } : undefined}
                >
                    {fixed && (
                        <colgroup>
                            {allColumns.map((c) => (
                                <col key={c.key} style={c.plain ? undefined : { width: laidOut![c.key] }} />
                            ))}
                        </colgroup>
                    )}
                    <thead>
                        <tr>
                            {allColumns.map((column) => {
                                const active = sort?.key === column.key;
                                const arrow = active ? (sort!.desc ? "↓" : "↑") : "⇅";
                                const selected = selection.all || selection.cols.has(column.key);
                                return (
                                    <th
                                        key={column.key}
                                        className={[
                                            column.numeric ? "num" : "",
                                            column.key === GUTTER ? "rownum-head" : "",
                                            selected ? "selected" : "",
                                        ]
                                            .filter(Boolean)
                                            .join(" ")}
                                        aria-sort={active ? (sort!.desc ? "descending" : "ascending") : undefined}
                                        // Attached unconditionally: the card can come from the column's
                                        // info OR be baked into a plain header (the corner cell), and a
                                        // card with no coordinates lands in the top-left of the page.
                                        onMouseEnter={placeInfoCard}
                                    >
                                        {column.plain ? (
                                            column.header
                                        ) : (
                                            // The name selects and the arrow sorts: two separate buttons.
                                            <span className={column.sortValue ? "sort sortable" : "sort"}>
                                                <button
                                                    type="button"
                                                    className="hname pick"
                                                    onClick={(e) => pickColumn(e, column.key)}
                                                >
                                                    {column.header}
                                                </button>
                                                {column.sortValue && (
                                                    <button
                                                        type="button"
                                                        className={active ? "arrow sortbtn active" : "arrow sortbtn"}
                                                        onClick={() => toggleSort(column)}
                                                        aria-label="Sort"
                                                    >
                                                        {arrow}
                                                    </button>
                                                )}
                                            </span>
                                        )}
                                        {column.info && <span className="colinfo">{column.info}</span>}
                                        {resizable && !column.plain && (
                                            <span
                                                className="resizer"
                                                onMouseDown={(e) => startResize(column.key, e)}
                                                role="separator"
                                                aria-orientation="vertical"
                                                aria-label={`Resize column`}
                                            />
                                        )}
                                    </th>
                                );
                            })}
                        </tr>
                    </thead>
                    <tbody onMouseOver={hoverCell} onMouseLeave={peek.leaveGrid}>
                        {sorted.map((row) => {
                            const key = rowKey(row);
                            const rowSelected = selection.all || selection.rows.has(key);
                            return (
                                <tr key={key} className={rowSelected ? "selected" : undefined}>
                                    {allColumns.map((column) => {
                                        const isGutter = column.key === GUTTER;
                                        const isActive =
                                            !isGutter &&
                                            selection.active?.row === key &&
                                            selection.active.col === column.key;
                                        return (
                                            <td
                                                key={column.key}
                                                data-row={key}
                                                data-col={column.key}
                                                onMouseDown={(e) => pressCell(e, key, column.key)}
                                                onDoubleClick={
                                                    isGutter ? undefined : () => openCell({ row: key, col: column.key })
                                                }
                                                className={[
                                                    column.numeric ? "num" : "",
                                                    column.className ?? "",
                                                    column.cellClassName?.(row) ?? "",
                                                    isGutter
                                                        ? rowSelected
                                                            ? "selected"
                                                            : ""
                                                        : isCellSelected(selection, key, column.key)
                                                          ? "selected"
                                                          : "",
                                                    isActive ? "active" : "",
                                                ]
                                                    .filter(Boolean)
                                                    .join(" ")}
                                            >
                                                {column.render(row)}
                                            </td>
                                        );
                                    })}
                                </tr>
                            );
                        })}
                        {sorted.length === 0 && (
                            <tr className="norows">
                                <td colSpan={allColumns.length} className="empty-note">
                                    {emptyNote}
                                </td>
                            </tr>
                        )}
                    </tbody>
                </table>
            </div>
            {/* Outside the wrapper: the popup is portalled to the body, but React still bubbles its
                events up this tree, and the wrapper's click handler would take focus on every click. */}
            {peek.element}
        </>
    );
}

function toggle<T>(set: Set<T>, value: T): void {
    if (set.has(value)) {
        set.delete(value);
    } else {
        set.add(value);
    }
}

const NAVIGATION_KEYS = new Set([
    "ArrowUp",
    "ArrowDown",
    "ArrowLeft",
    "ArrowRight",
    "Home",
    "End",
    "PageUp",
    "PageDown",
]);

// The keys from a to b in on-screen order, whichever comes first. A key no longer on screen (a
// sort with a row limit can push it out) leaves just b.
function span(keys: string[], index: Map<string, number>, a: string, b: string): string[] {
    const i = index.get(a);
    const j = index.get(b);
    if (j === undefined) {
        return [];
    }
    if (i === undefined) {
        return [b];
    }
    return keys.slice(Math.min(i, j), Math.max(i, j) + 1);
}

// Shift+arrows grow what is already there: a run of rows stays rows, a run of columns stays columns.
function extentOf(selection: Selection): Extent {
    if (selection.rows.size > 0) {
        return "row";
    }
    if (selection.cols.size > 0) {
        return "col";
    }
    return "cell";
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function isCellSelected(selection: Selection, row: string, column: string): boolean {
    return (
        selection.all ||
        selection.rows.has(row) ||
        selection.cols.has(column) ||
        selection.cells.has(cellKey(row, column))
    );
}

// The clipboard sees the column's underlying value, not its rendered cell: a <Link> or a pill is
// a way of showing a name, and what belongs in a spreadsheet is the name.
function copyValueOf<T>(column: Column<T>, row: T): SortValue {
    const read = column.copyValue ?? column.sortValue;
    return read ? read(row) : null;
}

function copyHeaderOf<T>(column: Column<T>): CopyColumn {
    return {
        name: column.title ?? (typeof column.header === "string" ? column.header : column.key),
        // A numeric column with no declared type still copies as a number where Excel can hold it
        // losslessly; everything else travels as text, which is the safe default.
        typeName: column.copyType ?? (column.numeric ? "float" : ""),
        scale: column.copyScale,
    };
}

// Turns the selection into a copyable rectangle. With individual cells selected no header is
// written; with a row, column or select-all it is, because otherwise what the pasted columns
// are gets lost.
function buildRegion<T>(
    selection: Selection,
    columns: Column<T>[],
    rows: T[],
    rowKey: (row: T) => string,
): CopyRegion | null {
    const head = columns.map(copyHeaderOf);
    const valuesOf = (row: T, picked: Column<T>[]) => picked.map((c) => copyValueOf(c, row));

    if (selection.all) {
        return { columns: head, rows: rows.map((r) => valuesOf(r, columns)), includeHeader: true };
    }

    if (selection.cols.size > 0) {
        const picked = columns.filter((c) => selection.cols.has(c.key));
        return {
            columns: picked.map(copyHeaderOf),
            rows: rows.map((r) => valuesOf(r, picked)),
            includeHeader: true,
        };
    }

    if (selection.rows.size > 0) {
        return {
            columns: head,
            rows: rows.filter((r) => selection.rows.has(rowKey(r))).map((r) => valuesOf(r, columns)),
            includeHeader: true,
        };
    }

    if (selection.cells.size > 0) {
        // The smallest rectangle covering the selected cells: the row and column alignment is
        // preserved so the shape survives a paste into Excel.
        const usedColumns = columns.filter((c) =>
            rows.some((r) => selection.cells.has(cellKey(rowKey(r), c.key))),
        );
        const usedRows = rows.filter((r) =>
            usedColumns.some((c) => selection.cells.has(cellKey(rowKey(r), c.key))),
        );
        return {
            columns: usedColumns.map(copyHeaderOf),
            rows: usedRows.map((r) =>
                usedColumns.map((c) =>
                    selection.cells.has(cellKey(rowKey(r), c.key)) ? copyValueOf(c, r) : null,
                ),
            ),
            includeHeader: usedColumns.length > 1 || usedRows.length > 1,
        };
    }

    return null;
}

// The info card is positioned against the viewport, not the header, because the table sits in a
// container that clips its overflow (it has to, for horizontal scrolling) and a card anchored
// inside it was cut off at the container's edge. Fixed positioning escapes that clip; the
// coordinates have to come from JS, and they are written as custom properties on the header so
// the card inherits them without React re-rendering on hover.
const CARD_WIDTH = 320;

function placeInfoCard(event: MouseEvent<HTMLTableCellElement>): void {
    const th = event.currentTarget;
    const box = th.getBoundingClientRect();
    // Keep the card on screen when the header is close to the right edge.
    const left = Math.max(8, Math.min(box.left, window.innerWidth - CARD_WIDTH - 12));
    th.style.setProperty("--tip-x", `${Math.round(left)}px`);
    th.style.setProperty("--tip-y", `${Math.round(box.bottom + 2)}px`);
}

// null/undefined always sort last; empty values never come first, whichever direction is chosen.
function compare(a: SortValue, b: SortValue): number {
    const aEmpty = a === null || a === undefined || a === "";
    const bEmpty = b === null || b === undefined || b === "";
    if (aEmpty || bEmpty) {
        return aEmpty && bEmpty ? 0 : aEmpty ? 1 : -1;
    }
    if (typeof a === "number" && typeof b === "number") {
        return a - b;
    }
    if (typeof a === "boolean" && typeof b === "boolean") {
        return Number(a) - Number(b);
    }
    return String(a).localeCompare(String(b), "en", { numeric: true, sensitivity: "base" });
}
