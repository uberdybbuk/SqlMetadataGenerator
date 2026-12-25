// A label with some of its letters picked out: the ones a fuzzy filter matched (see fuzzy.ts).
// Shared by the object tree's rows and the pickers above it.

export function Marked({ text, marks }: { text: string; marks?: number[] }) {
    if (!marks || marks.length === 0) {
        return <>{text}</>;
    }
    const hit = new Set(marks);
    const parts: { text: string; hit: boolean }[] = [];
    for (let i = 0; i < text.length; i++) {
        const last = parts[parts.length - 1];
        if (last && last.hit === hit.has(i)) {
            last.text += text[i];
        } else {
            parts.push({ text: text[i], hit: hit.has(i) });
        }
    }
    return <>{parts.map((part, i) => (part.hit ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>))}</>;
}
