import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CONNECTION_COLOR_MESSAGE,
    buildCsp,
    buildHtmlDocument,
    followActiveConnectionColor,
    getNonce,
    setActiveConnectionColor,
    WEBVIEW_ESCAPE_HTML_JS
} from '../webviewUtils';
import { getIconSprite, getSharedStyles } from '../webviewAssets';

test('getNonce returns an alphanumeric string', () => {
    const nonce = getNonce();
    assert.match(nonce, /^[a-zA-Z0-9]+$/);
    assert.ok(nonce.length >= 16);
});

test('getNonce returns a different value each call', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
        seen.add(getNonce());
    }
    assert.equal(seen.size, 100);
});

test('buildCsp embeds the nonce and cspSource', () => {
    const fakeWebview = { cspSource: 'vscode-resource://abc' } as any;
    const csp = buildCsp(fakeWebview, 'NONCE123');
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("style-src vscode-resource://abc 'unsafe-inline'"));
    assert.ok(csp.includes("script-src 'nonce-NONCE123'"));
});

test('buildHtmlDocument wraps body and embeds styles and script', () => {
    const html = buildHtmlDocument({
        body: '<h1>Hello</h1>',
        styles: 'body { color: red; }',
        script: 'console.log(1);',
    });
    assert.ok(html.startsWith('<!DOCTYPE html>'));
    assert.ok(html.includes('<style>'));
    assert.ok(html.includes('body { color: red; }'));
    assert.ok(html.includes('<h1>Hello</h1>'));
    assert.ok(html.includes('console.log(1);'));
});

test('buildHtmlDocument emits CSP meta and nonce when a webview is provided', () => {
    const fakeWebview = { cspSource: 'vscode-resource://abc' } as any;
    const html = buildHtmlDocument({
        webview: fakeWebview,
        nonce: 'NONCE123',
        body: '<div></div>',
        script: 'noop();',
    });
    assert.ok(html.includes('http-equiv="Content-Security-Policy"'));
    assert.ok(html.includes("script-src 'nonce-NONCE123'"));
    assert.ok(html.includes('<script nonce="NONCE123">'));
});

test('buildHtmlDocument generates a nonce for the script when none is given', () => {
    const fakeWebview = { cspSource: 'vscode-resource://abc' } as any;
    const html = buildHtmlDocument({ webview: fakeWebview, body: '', script: 'x();' });
    const match = html.match(/<script nonce="([a-zA-Z0-9]+)">/);
    assert.ok(match, 'expected a nonce-bearing script tag');
    assert.ok(match![1].length >= 16);
});

test('buildHtmlDocument omits the script tag when no script is provided', () => {
    const html = buildHtmlDocument({ body: '<p>x</p>' });
    assert.ok(!html.includes('<script'));
});

test('buildHtmlDocument applies custom title and lang', () => {
    const html = buildHtmlDocument({ body: '', title: 'My Title', lang: 'de' });
    assert.ok(html.includes('<html lang="de">'));
    assert.ok(html.includes('<title>My Title</title>'));
});

test('WEBVIEW_ESCAPE_HTML_JS escapes the five HTML-sensitive characters at runtime', () => {
    const factory = new Function(`${WEBVIEW_ESCAPE_HTML_JS}; return escapeHtml;`);
    const escapeHtml = factory();
    assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');
});

test('buildHtmlDocument gives every surface the design tokens and the icon sprite', () => {
    const html = buildHtmlDocument({ body: '<p>x</p>' });
    assert.ok(html.includes(getSharedStyles()));
    assert.ok(html.includes(getIconSprite()));
});

test('buildHtmlDocument places the shared styles before the surface styles so they can be overridden', () => {
    const html = buildHtmlDocument({ body: '', styles: '.marker { top: 0; }' });
    assert.ok(html.indexOf('--sp-1') < html.indexOf('.marker'));
});

test('buildHtmlDocument puts the sprite directly after <body> so it never shifts the layout', () => {
    const html = buildHtmlDocument({ body: '<p>x</p>' });
    assert.ok(html.indexOf('icon-sprite') < html.indexOf('<p>x</p>'));
});

test('buildHtmlDocument can suppress the shared assets', () => {
    const html = buildHtmlDocument({ body: '<p>x</p>', includeSharedAssets: false });
    assert.equal(html.includes('icon-sprite'), false);
    assert.equal(html.includes('--sp-1'), false);
});

test('buildHtmlDocument keeps the CSP intact while injecting the shared assets', () => {
    const fakeWebview = { cspSource: 'vscode-resource://abc' } as any;
    const html = buildHtmlDocument({ webview: fakeWebview, nonce: 'NONCE123', body: '', script: 'x();' });
    assert.ok(html.includes("script-src 'nonce-NONCE123'"));
    assert.ok(html.includes('icon-sprite'));
    // The sprite is inline markup, so it must not require any extra CSP source.
    assert.equal(html.includes('img-src'), false);
});

test('buildHtmlDocument marks the page with the colour of the active connection unless told which connection it belongs to', () => {
    try {
        assert.ok(buildHtmlDocument({ body: '' }).includes('<body>\n'));
        setActiveConnectionColor({ color: 'Red' });
        assert.ok(buildHtmlDocument({ body: '' }).includes('<body data-connection-color="red">'));
        assert.ok(buildHtmlDocument({ body: '', connection: { color: 'blue' } }).includes('<body data-connection-color="blue">'));
        assert.ok(buildHtmlDocument({ body: '', connection: null }).includes('<body>\n'));
        assert.ok(buildHtmlDocument({ body: '', connection: { color: '"><script>' } }).includes('<body>\n'));
    } finally {
        setActiveConnectionColor(null);
    }
});

test('a page with a script repaints itself when the host reports another connection colour', () => {
    const html = buildHtmlDocument({ body: '', script: 'void 0;' });
    const script = html.match(/<script nonce="\w+">([\s\S]*?)<\/script>/)![1];
    const listeners: ((event: { data: unknown }) => void)[] = [];
    const dataset: Record<string, string> = {};
    new Function('window', 'document', script)(
        { addEventListener: (_type: string, listener: (event: { data: unknown }) => void) => listeners.push(listener) },
        { body: { dataset } }
    );
    const send = (data: unknown) => listeners.forEach((listener) => listener({ data }));
    send({ type: CONNECTION_COLOR_MESSAGE, color: 'green' });
    assert.equal(dataset.connectionColor, 'green');
    send({ type: 'somethingElse', color: 'red' });
    assert.equal(dataset.connectionColor, 'green');
    send({ type: CONNECTION_COLOR_MESSAGE, color: '' });
    assert.equal('connectionColor' in dataset, false);
});

test('a page following the active connection is recoloured on a switch and when shown again, until it is closed', () => {
    const posted: unknown[] = [];
    let showAgain = () => {};
    let close = () => {};
    const view = {
        webview: { postMessage: (message: unknown) => { posted.push(message); return Promise.resolve(true); } },
        visible: false,
        onDidChangeVisibility: (listener: () => void) => { showAgain = listener; return { dispose() {} }; },
        onDidDispose: (listener: () => void) => { close = listener; return { dispose() {} }; }
    };
    try {
        followActiveConnectionColor(view as any);
        setActiveConnectionColor({ color: 'purple' });
        assert.deepEqual(posted, [{ type: CONNECTION_COLOR_MESSAGE, color: 'purple' }]);
        showAgain();
        assert.equal(posted.length, 1, 'a hidden view is not sent anything');
        view.visible = true;
        showAgain();
        assert.deepEqual(posted[1], { type: CONNECTION_COLOR_MESSAGE, color: 'purple' });
        close();
        setActiveConnectionColor(null);
        assert.equal(posted.length, 2);
    } finally {
        setActiveConnectionColor(null);
    }
});
