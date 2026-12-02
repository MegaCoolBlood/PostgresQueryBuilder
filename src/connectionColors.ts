/**
 * The colours a saved connection can be marked with, so every surface of the
 * extension shows which database it talks to. They map to the theme's chart
 * colours (`charts.red`, `--vscode-charts-red`, …), so they follow the theme
 * instead of being fixed values.
 */
export type ConnectionColor = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple';

export const CONNECTION_COLORS: ReadonlyArray<ConnectionColor> = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];

/** How a colour is offered to the user. */
export const CONNECTION_COLOR_LABELS: Readonly<Record<ConnectionColor, string>> = {
    red: 'Red',
    orange: 'Orange',
    yellow: 'Yellow',
    green: 'Green',
    blue: 'Blue',
    purple: 'Purple'
};

/** The colour `value` names, or undefined for none or anything unknown. */
export function parseConnectionColor(value: unknown): ConnectionColor | undefined {
    const color = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return CONNECTION_COLORS.includes(color as ConnectionColor) ? color as ConnectionColor : undefined;
}

/** The id of the theme colour a connection colour is drawn with (`charts.red`). */
export function connectionThemeColorId(color: ConnectionColor): string {
    return `charts.${color}`;
}
