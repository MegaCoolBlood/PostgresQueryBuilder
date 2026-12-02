import { randomBytes } from 'crypto';
import type * as vscode from 'vscode';
import { ConnectionColor, parseConnectionColor } from './connectionColors';
import { Logger } from './logger';
import { getIconSprite, getSharedStyles } from './webviewAssets';

/**
 * Generate a cryptographically strong nonce for use with a webview
 * Content-Security-Policy `script-src 'nonce-...'` directive.
 *
 * Uses `crypto.randomBytes` rather than `Math.random()` so the value is not
 * predictable.
 */
export function getNonce(): string {
    return randomBytes(16).toString('base64').replace(/[^a-zA-Z0-9]/g, '');
}

/**
 * Build the Content-Security-Policy string for a webview that allows only:
 * nothing by default, inline styles from the webview origin, and scripts
 * carrying the given nonce.
 */
export function buildCsp(webview: vscode.Webview, nonce: string): string {
    return `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
}

/**
 * JavaScript source (as a string) defining an `escapeHtml(value)` helper for
 * use inside a webview `<script>`. Escapes the five HTML-significant characters
 * (`&`, `<`, `>`, `"`, `'`) and treats `null`/`undefined` as an empty string.
 *
 * Include this in the `script` passed to {@link buildHtmlDocument} so each
 * webview does not redefine its own copy.
 */
export const WEBVIEW_ESCAPE_HTML_JS = `function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
}`;

export interface WebviewHtmlOptions {
    /**
     * Webview used to derive the CSP source. When provided a
     * Content-Security-Policy `<meta>` tag is emitted and the `<script>` carries
     * the nonce.
     */
    webview?: vscode.Webview;
    /** Nonce for the CSP/script. Generated automatically when omitted. */
    nonce?: string;
    /** Raw CSS placed inside a `<style>` element (without the `<style>` tags). */
    styles?: string;
    /** Body markup placed inside `<body>` (without the `<body>` tags). */
    body: string;
    /**
     * Raw JS placed inside a `<script>` element (without the `<script>` tags).
     * The element automatically carries the nonce.
     */
    script?: string;
    /** Document `<title>`. */
    title?: string;
    /** `<html lang>` attribute. Defaults to `en`. */
    lang?: string;
    /**
     * Prepend the shared design tokens/base styles and inline the icon sprite.
     * Defaults to `true`; only turn it off for a document that must stand on
     * its own markup.
     */
    includeSharedAssets?: boolean;
    /**
     * The connection whose colour marks the page. Defaults to the active
     * connection; pass the connection (or null for none) when the page belongs
     * to another one, such as the form editing it.
     */
    connection?: { color?: unknown } | null;
}

/** The message that tells a page the colour of the active connection changed. */
export const CONNECTION_COLOR_MESSAGE = 'connectionColor';

/** Marks the page with the colour the host reports; shared.css draws it. */
const CONNECTION_COLOR_SCRIPT = `window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || msg.type !== '${CONNECTION_COLOR_MESSAGE}') return;
    if (msg.color) document.body.dataset.connectionColor = msg.color;
    else delete document.body.dataset.connectionColor;
});`;

let activeConnectionColor: ConnectionColor | undefined;
const connectionColorFollowers = new Set<vscode.Webview>();

/** The `<body>` attribute that marks a page with the colour of `connection`, or '' for none. */
export function connectionColorAttribute(connection: { color?: unknown } | null | undefined): string {
    const color = parseConnectionColor(connection?.color);
    return color ? ` data-connection-color="${color}"` : '';
}

/** The page of a panel or view; a view also reports when it is shown again. */
export type ConnectionColorHost = Pick<vscode.WebviewView, 'webview'>
    & Partial<Pick<vscode.WebviewView, 'visible' | 'onDidDispose' | 'onDidChangeVisibility'>>;

/** Keep the page of `host` marked with the colour of whichever connection is active. */
export function followActiveConnectionColor(host: ConnectionColorHost): void {
    const webview = host.webview;
    connectionColorFollowers.add(webview);
    // A view without retainContextWhenHidden reloads its first HTML when shown again.
    const visibility = host.onDidChangeVisibility?.(() => {
        if (host.visible) postConnectionColor(webview);
    });
    host.onDidDispose?.(() => {
        connectionColorFollowers.delete(webview);
        visibility?.dispose();
    });
}

/** Remember the active connection and mark every following page with its colour. */
export function setActiveConnectionColor(connection: { color?: unknown } | null | undefined): void {
    activeConnectionColor = parseConnectionColor(connection?.color);
    for (const webview of connectionColorFollowers) postConnectionColor(webview);
}

function postConnectionColor(webview: vscode.Webview): void {
    try {
        Promise.resolve(webview.postMessage({ type: CONNECTION_COLOR_MESSAGE, color: activeConnectionColor ?? '' }))
            .then(undefined, (err: unknown) => Logger.error('webviewUtils.postConnectionColor', err));
    } catch (err: unknown) {
        Logger.error('webviewUtils.postConnectionColor', err);
    }
}

/**
 * Build a complete webview HTML document with the standard `<!DOCTYPE html>`,
 * `<head>` (charset, optional CSP, viewport, optional title and styles) and
 * `<body>` (markup plus an optional nonce-bearing `<script>`).
 *
 * Centralizing this removes the boilerplate each webview otherwise repeats and
 * guarantees a CSP/nonce is applied whenever a `webview` is supplied.
 */
export function buildHtmlDocument(options: WebviewHtmlOptions): string {
    const nonce = options.nonce ?? getNonce();
    const lang = options.lang ?? 'en';
    const shared = options.includeSharedAssets !== false;
    const cspMeta = options.webview
        ? `\n<meta http-equiv="Content-Security-Policy" content="${buildCsp(options.webview, nonce)}">`
        : '';
    const titleTag = options.title ? `\n<title>${options.title}</title>` : '';
    const css = [shared ? getSharedStyles() : '', options.styles ?? ''].filter(Boolean).join('\n');
    const styleTag = css ? `\n<style>\n${css}\n</style>` : '';
    const sprite = shared ? `${getIconSprite()}\n` : '';
    const script = options.script && shared ? `${CONNECTION_COLOR_SCRIPT}\n${options.script}` : options.script;
    const scriptTag = script ? `\n<script nonce="${nonce}">\n${script}\n</script>` : '';
    const body = connectionColorAttribute(options.connection === undefined ? { color: activeConnectionColor } : options.connection);
    return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">${cspMeta}
<meta name="viewport" content="width=device-width, initial-scale=1.0">${titleTag}${styleTag}
</head>
<body${body}>
${sprite}${options.body}${scriptTag}
</body>
</html>`;
}
