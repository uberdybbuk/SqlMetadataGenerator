import { getSetting, subscribeSettings } from "./settings";

// The result grid's font, from the Font and Font Size settings, written on <html> as CSS
// variables. The stylesheet reads them only inside .result-grid, so the lists keep their own type.
const FAMILIES: Record<string, string> = {
    arial: 'Arial, "Helvetica Neue", Helvetica, sans-serif',
    system: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
    helvetica: '"Helvetica Neue", Helvetica, Arial, sans-serif',
    tahoma: "Tahoma, Verdana, sans-serif",
    verdana: "Verdana, sans-serif",
    mono: "var(--mono)",
};

function apply(): void {
    const style = document.documentElement.style;
    style.setProperty("--grid-font", FAMILIES[getSetting("grid.font")] ?? FAMILIES.arial);
    style.setProperty("--grid-font-size", `${getSetting("grid.fontSize")}px`);
}

// Called before the first render, like the theme, so a grid never paints in the wrong font first.
export function installGridFont(): void {
    apply();
    subscribeSettings(apply);
}
