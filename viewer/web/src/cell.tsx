import type { ReactNode } from "react";

import { getSetting } from "./settings";

// Formats values according to their SQL type.
//
// The backend sends date and time values as ISO 8601 ("o"), which is right for a machine but
// bad to read on screen: writing "2026-07-22T00:00:00.0000000" in a `date` column says nothing,
// since the time part is zero by definition. The 'T' in the middle is ISO's separator and tells
// a person nothing either.
//
// The sub-second part comes back as its own <span>: the value is shown in full, but the eye
// catches the meaningful part first.

const DATE_ONLY = new Set(["date"]);
const DATE_TIME = new Set(["datetime", "datetime2", "smalldatetime", "datetimeoffset"]);
const TIME_ONLY = new Set(["time"]);

// scale is the column's fractional-second digits, for the types that carry one (datetime2,
// datetimeoffset, time). Unknown, the value is shown with all seven digits it arrived with.
export function formatCell(value: unknown, typeName: string, scale?: number | null): ReactNode {
    // NULL and an empty string must not look the same on screen: one is "no value", the other
    // is "a value, and it is empty". As in SSMS, NULL is marked with its own colour.
    if (value === null || value === undefined) {
        return <span className="null">NULL</span>;
    }

    const t = typeName.toLowerCase();
    const text = String(value);

    if (text === "") {
        return <span className="empty">empty</span>;
    }

    if (DATE_ONLY.has(t)) {
        // "2026-07-22T00:00:00.0000000" -> "2026-07-22"
        return showDate(text.slice(0, 10));
    }

    if (DATE_TIME.has(t)) {
        return splitTimestamp(trimToType(text, t, scale));
    }

    if (TIME_ONLY.has(t)) {
        const [main, fraction] = splitFraction(trimToType(text, t, scale));
        return (
            <>
                {main}
                {showFraction(fraction)}
            </>
        );
    }

    return text.length > 300 ? text.slice(0, 300) + "…" : text;
}

// "2026-07-22T20:27:03.1717949" -> "2026-07-22 20:27:03" plus a faint ".1717949"
function splitTimestamp(text: string): ReactNode {
    const t = text.indexOf("T");
    if (t < 0) {
        return text;
    }

    const date = text.slice(0, t);
    const [time, fraction] = splitFraction(text.slice(t + 1));
    return (
        <>
            {showDate(date)} {time}
            {showFraction(fraction)}
        </>
    );
}

// The Date Format setting. Display only: the clipboard keeps year-first (see formatCellText).
// "2026-07-22" -> "22.07.2026"
function showDate(iso: string): string {
    if (getSetting("grid.dateFormat") !== "dmy") {
        return iso;
    }
    const [year, month, day] = iso.split("-");
    return day && month ? `${day}.${month}.${year}` : iso;
}

// ".1717949+03:00" -> the faint fraction and the offset. With fractional seconds turned off only
// the digits go: the offset is part of the value, not precision, and hiding it would change the
// moment the cell names.
function showFraction(fraction: string): ReactNode {
    if (!fraction) {
        return null;
    }
    if (getSetting("grid.fractionalSeconds")) {
        return <span className="sub">{fraction}</span>;
    }
    const rest = fraction.replace(/^\.\d*/, "");
    return rest ? <span className="sub">{rest}</span> : null;
}

// The backend writes every DateTime with seven fractional digits ("o"), whatever the column can
// hold. Showing ".0000000" in a smalldatetime column claims a precision the type does not have, so
// the fraction is cut to what the type stores, as SSMS does:
//   smalldatetime -> to the minute, no fraction:  "2026-10-01T00:00:00"
//   datetime      -> 1/300 s, shown as three digits: ".0066667" -> ".007"
//   datetime2, datetimeoffset, time -> the column's scale: datetime2(3) ".1230000" -> ".123",
//                                      datetime2(0) no fraction. A datetimeoffset keeps its offset.
// Cutting is exact for these: the value has no digits past the scale, the rest are zeros.
function trimToType(text: string, t: string, scale?: number | null): string {
    const match = /^(.*\d{2}:\d{2}:\d{2})\.(\d+)(.*)$/.exec(text);
    if (!match) {
        return text;
    }
    const [, main, digits, offset] = match;
    if (t === "smalldatetime") {
        return main;
    }
    if (t === "datetime") {
        // Rounded, not cut: SQL Server stores .007 as 0.0066667 s, and cutting would show .006.
        // datetime's largest fraction is .997, so rounding never carries into the seconds.
        const ms = Math.round(Number("0." + digits) * 1000);
        return `${main}.${String(ms).padStart(3, "0")}`;
    }
    if (scale !== undefined && scale !== null && scale < digits.length) {
        return (scale > 0 ? `${main}.${digits.slice(0, scale)}` : main) + offset;
    }
    return text;
}

// Separates the sub-second part and the time-zone suffix, when there is one.
function splitFraction(time: string): [string, string] {
    const dot = time.indexOf(".");
    if (dot < 0) {
        return [time, ""];
    }
    return [time.slice(0, dot), time.slice(dot)];
}

// The plain-text counterpart of formatCell — used when copying to the clipboard.
// It writes what is on screen: the same date format, without ISO's 'T' separator.
// The one difference is the empty string: the screen shows an "empty" label, but EMPTY goes to
// the clipboard, otherwise the word "empty" would be pasted into the cell.
export function formatCellText(value: unknown, typeName: string, scale?: number | null): string {
    if (value === null || value === undefined) {
        return "NULL";
    }

    const t = typeName.toLowerCase();
    const text = String(value);

    if (DATE_ONLY.has(t)) {
        return text.slice(0, 10);
    }
    if (DATE_TIME.has(t)) {
        return trimToType(text, t, scale).replace("T", " ");
    }
    if (TIME_ONLY.has(t)) {
        return trimToType(text, t, scale);
    }
    return text;
}

// Numeric types are right-aligned; text and dates go left.
const NUMERIC = new Set([
    "bigint", "int", "smallint", "tinyint", "decimal", "numeric",
    "float", "real", "money", "smallmoney", "bit",
]);

export function isNumericType(typeName: string): boolean {
    return NUMERIC.has(typeName.toLowerCase());
}
