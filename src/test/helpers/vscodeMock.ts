/**
 * Minimal `vscode` module stub for unit tests.
 *
 * Several production modules (e.g. modifyHistoryStore, tableExplorer) do
 * `import * as vscode from 'vscode'` purely to use lightweight helpers such as
 * `EventEmitter` or `TreeItem`. The `vscode` module is only available inside the
 * real extension host, so plain `node --test` runs cannot resolve it. This stub
 * installs a fake `vscode` into the CommonJS module cache so those modules load.
 */
import Module from 'node:module';

class EventEmitter<T> {
    private listeners: Array<(e: T) => void> = [];
    readonly event = (listener: (e: T) => void): { dispose(): void } => {
        this.listeners.push(listener);
        return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
    };
    fire(data: T): void {
        for (const l of [...this.listeners]) {
            l(data);
        }
    }
    dispose(): void {
        this.listeners = [];
    }
}

const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };

class ThemeIcon {
    constructor(public id: string, public color?: ThemeColor) {}
}

class ThemeColor {
    constructor(public id: string) {}
}

class TreeItem {
    label: any;
    collapsibleState: number;
    iconPath: any;
    contextValue?: string;
    command?: any;
    tooltip?: any;
    constructor(label: any, collapsibleState: number = 0) {
        this.label = label;
        this.collapsibleState = collapsibleState;
    }
}

class DataTransferItem {
    constructor(public value: any) {}
    asString(): Promise<string> {
        return Promise.resolve(String(this.value));
    }
}

class DocumentDropEdit {
    constructor(public insertText: any) {}
}

const CompletionItemKind = { Text: 0, Method: 1, Function: 2, Field: 4, Variable: 5, Class: 6, Interface: 7, Module: 8, Property: 9, Value: 11, Keyword: 13, Snippet: 14, EnumMember: 19 };
const CompletionItemTag = { Deprecated: 1 };
const SymbolKind = {
    File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Property: 6, Field: 7, Constructor: 8, Enum: 9,
    Interface: 10, Function: 11, Variable: 12, Constant: 13, String: 14, Number: 15, Boolean: 16, Array: 17, Object: 18,
    Key: 19, Null: 20, EnumMember: 21, Struct: 22, Event: 23, Operator: 24, TypeParameter: 25
};
const CompletionTriggerKind = { Invoke: 0, TriggerCharacter: 1, TriggerForIncompleteCompletions: 2 };
const CodeActionTriggerKind = { Invoke: 1, Automatic: 2 };
const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 };

class CodeActionKind {
    static readonly QuickFix = new CodeActionKind('quickfix');
    static readonly RefactorRewrite = new CodeActionKind('refactor.rewrite');
    constructor(public value: string) {}
}

class CodeAction {
    command?: any;
    diagnostics?: any[];
    isPreferred?: boolean;
    constructor(public title: string, public kind?: CodeActionKind) {}
}

class Diagnostic {
    source?: string;
    constructor(public range: any, public message: string, public severity?: number) {}
}

class MarkdownString {
    isTrusted?: boolean | { enabledCommands: string[] };
    constructor(public value: string = '') {}
}

class Location {
    constructor(public uri: any, public range: any) {}
}

class DocumentSymbol {
    children: DocumentSymbol[] = [];
    constructor(public name: string, public detail: string, public kind: number, public range: any, public selectionRange: any) {}
}

class SymbolInformation {
    constructor(public name: string, public kind: number, public containerName: string, public location: Location) {}
}

class ParameterInformation {
    constructor(public label: string | [number, number], public documentation?: any) {}
}

class SignatureInformation {
    parameters: ParameterInformation[] = [];
    constructor(public label: string, public documentation?: any) {}
}

class SignatureHelp {
    signatures: SignatureInformation[] = [];
    activeSignature = 0;
    activeParameter = 0;
}

class CodeLens {
    constructor(public range: any, public command?: any) {}
}

class Hover {
    constructor(public contents: any, public range?: any) {}
}

/** Records the changes of an edit instead of applying them. */
class WorkspaceEdit {
    readonly changes: Array<{ uri: any; range: any; text: string }> = [];
    replace(uri: any, range: any, text: string): void {
        this.changes.push({ uri, range, text });
    }
}

/** What the code under test registered with `vscode.languages`, for the test to call. */
const languageRegistrations = {
    completion: [] as Array<{ selector: any; provider: any; triggers: string[] }>,
    hover: [] as Array<{ selector: any; provider: any }>,
    codeActions: [] as Array<{ selector: any; provider: any; metadata: any }>,
    diagnostics: [] as any[],
    /** Definition, reference, symbol, signature help and CodeLens providers, by kind. */
    other: [] as Array<{ kind: string; selector: any; provider: any; triggers: string[] }>
};

function registerOther(kind: string) {
    return (selector: any, provider: any, ...triggers: string[]) => {
        languageRegistrations.other.push({ kind, selector, provider, triggers });
        return { dispose() {} };
    };
}

function createDiagnosticCollection(name?: string) {
    const entries = new Map<string, any[]>();
    const collection = {
        name,
        entries,
        set(uri: any, diagnostics: any[]) { entries.set(String(uri), diagnostics); },
        get(uri: any) { return entries.get(String(uri)); },
        delete(uri: any) { entries.delete(String(uri)); },
        dispose() { entries.clear(); }
    };
    languageRegistrations.diagnostics.push(collection);
    return collection;
}

class CompletionItem {
    insertText?: any;
    detail?: string;
    sortText?: string;
    filterText?: string;
    documentation?: any;
    tags?: number[];
    range?: any;
    constructor(public label: string, public kind?: number) {}
}

class SnippetString {
    constructor(public value: string) {}
}

class Position {
    constructor(public line: number, public character: number) {}
}

class Range {
    start: Position;
    end: Position;
    /** `new Range(start, end)` or `new Range(startLine, startCharacter, endLine, endCharacter)`. */
    constructor(a: any, b: any, c?: number, d?: number) {
        if (typeof a === 'number') {
            this.start = new Position(a, b);
            this.end = new Position(c as number, d as number);
        } else {
            this.start = a;
            this.end = b;
        }
    }
}

class Selection extends Range {
    constructor(public anchor: Position, public active: Position) {
        super(anchor, active);
    }
}

const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 };
const TextEditorRevealType = { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 };

/** Listeners registered for the document events the stub can replay. */
const documentListeners = {
    save: [] as Array<(doc: any) => void>,
    close: [] as Array<(doc: any) => void>,
    tabs: [] as Array<(event: any) => void>,
    open: [] as Array<(doc: any) => void>,
    change: [] as Array<(event: any) => void>,
    configuration: [] as Array<(event: any) => void>,
    terminalClose: [] as Array<(terminal: any) => void>
};

function registerDocumentListener(bucket: Array<(doc: any) => void>, listener: (doc: any) => void) {
    bucket.push(listener);
    return {
        dispose() {
            const i = bucket.indexOf(listener);
            if (i >= 0) {
                bucket.splice(i, 1);
            }
        }
    };
}

/** Let a test replay a document save/close to everything that subscribed. */
export function fireDidSaveTextDocument(doc: any): void {
    for (const l of [...documentListeners.save]) {
        l(doc);
    }
}

export function fireDidCloseTextDocument(doc: any): void {
    for (const l of [...documentListeners.close]) {
        l(doc);
    }
}

/** Let a test replay a change of the editor tabs; set `window.tabGroups.all` first. */
export function fireDidChangeTabs(event: any = { opened: [], closed: [], changed: [] }): void {
    for (const l of [...documentListeners.tabs]) {
        l(event);
    }
}

/** Let a test replay a change of the settings `changed` (full keys) to everything that subscribed. */
export function fireDidChangeConfiguration(changed: string[]): void {
    const event = { affectsConfiguration: (section: string) => changed.some((key) => key === section || key.startsWith(`${section}.`)) };
    for (const l of [...documentListeners.configuration]) {
        l(event);
    }
}

/** Let a test replay a change of a document to everything that subscribed. */
export function fireDidChangeTextDocument(document: any): void {
    for (const l of [...documentListeners.change]) {
        l({ document, contentChanges: [] });
    }
}

/** Let a test replay the closing of a terminal to everything that subscribed. */
export function fireDidCloseTerminal(terminal: any): void {
    for (const l of [...documentListeners.terminalClose]) {
        l(terminal);
    }
}

const vscodeStub = {
    EventEmitter,
    ThemeIcon,
    ThemeColor,
    TreeItem,
    DataTransferItem,
    DocumentDropEdit,
    CompletionItemKind,
    CompletionItemTag,
    CompletionTriggerKind,
    CompletionItem,
    SymbolKind,
    Location,
    DocumentSymbol,
    SymbolInformation,
    ParameterInformation,
    SignatureInformation,
    SignatureHelp,
    CodeLens,
    SnippetString,
    CodeAction,
    CodeActionKind,
    CodeActionTriggerKind,
    Diagnostic,
    DiagnosticSeverity,
    Hover,
    MarkdownString,
    WorkspaceEdit,
    Position,
    Range,
    Selection,
    ProgressLocation,
    TextEditorRevealType,
    TreeItemCollapsibleState,
    languages: {
        createDiagnosticCollection,
        registerCompletionItemProvider: (selector: any, provider: any, ...triggers: string[]) => {
            languageRegistrations.completion.push({ selector, provider, triggers });
            return { dispose() {} };
        },
        registerHoverProvider: (selector: any, provider: any) => {
            languageRegistrations.hover.push({ selector, provider });
            return { dispose() {} };
        },
        registerCodeActionsProvider: (selector: any, provider: any, metadata?: any) => {
            languageRegistrations.codeActions.push({ selector, provider, metadata });
            return { dispose() {} };
        },
        registerDefinitionProvider: registerOther('definition'),
        registerReferenceProvider: registerOther('reference'),
        registerDocumentSymbolProvider: registerOther('documentSymbol'),
        registerWorkspaceSymbolProvider: (provider: any) => registerOther('workspaceSymbol')(undefined, provider),
        registerSignatureHelpProvider: registerOther('signatureHelp'),
        registerCodeLensProvider: registerOther('codeLens')
    },
    workspace: {
        workspaceFolders: undefined as any,
        textDocuments: [] as any[],
        onDidChangeConfiguration: (listener: any) => registerDocumentListener(documentListeners.configuration, listener),
        onDidChangeWorkspaceFolders: (_listener: any) => ({ dispose() {} }),
        onDidSaveTextDocument: (listener: any) => registerDocumentListener(documentListeners.save, listener),
        onDidCloseTextDocument: (listener: any) => registerDocumentListener(documentListeners.close, listener),
        onDidOpenTextDocument: (listener: any) => registerDocumentListener(documentListeners.open, listener),
        onDidChangeTextDocument: (listener: any) => registerDocumentListener(documentListeners.change, listener),
        applyEdit: (_edit: any): Promise<boolean> => Promise.resolve(true),
        registerTextDocumentContentProvider: (_scheme: string, _provider: any) => ({ dispose() {} }),
        asRelativePath: (pathOrUri: any, _includeFolder?: boolean): string => String(pathOrUri?.fsPath ?? pathOrUri),
        openTextDocument: (uri: any): Promise<any> => Promise.resolve({ uri, getText: () => '' }),
        getConfiguration: (_section?: string) => ({
            get<T>(_key: string, defaultValue?: T): T {
                return defaultValue as T;
            }
        }),
        createFileSystemWatcher: (_glob: any) => ({
            onDidCreate: (_l: any) => ({ dispose() {} }),
            onDidChange: (_l: any) => ({ dispose() {} }),
            onDidDelete: (_l: any) => ({ dispose() {} }),
            dispose() {}
        }),
        fs: {
            async writeFile() {},
            async readFile() { return Buffer.from(''); },
            async createDirectory() {}
        }
    },
    window: {
        showWarningMessage: (..._args: any[]) => Promise.resolve(undefined),
        showInformationMessage: (..._args: any[]) => Promise.resolve(undefined),
        showErrorMessage: (..._args: any[]) => Promise.resolve(undefined),
        showTextDocument: (..._args: any[]): Promise<any> => Promise.resolve(undefined),
        visibleTextEditors: [] as any[],
        setStatusBarMessage: (..._args: any[]) => ({ dispose() {} }),
        showOpenDialog: (_options?: any): Promise<any> => Promise.resolve(undefined),
        showSaveDialog: (_options?: any): Promise<any> => Promise.resolve(undefined),
        showInputBox: (_options?: any): Promise<any> => Promise.resolve(undefined),
        showQuickPick: (_items?: any, _options?: any): Promise<any> => Promise.resolve(undefined),
        createWebviewPanel: (..._args: any[]): any => undefined,
        createTerminal: (_options?: any): any => ({ show() {}, sendText() {}, dispose() {} }),
        onDidCloseTerminal: (listener: any) => registerDocumentListener(documentListeners.terminalClose, listener),
        terminals: [] as any[],
        createQuickPick: (): any => undefined,
        withProgress: (_options: any, task: (progress: any, token: any) => any): Promise<any> => Promise.resolve(task(
            { report() {} },
            { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) }
        )),
        tabGroups: {
            all: [] as any[],
            onDidChangeTabs: (listener: any) => registerDocumentListener(documentListeners.tabs, listener)
        }
    },
    // The namespace object must exist before a module under test copies it via
    // `import * as vscode`; tests replace the member, never the namespace.
    commands: {
        executeCommand: (..._args: any[]): Promise<any> => Promise.resolve(undefined),
        registerCommand: (_command: string, _callback: (...args: any[]) => any) => ({ dispose() {} })
    },
    debug: {
        registerDebugAdapterDescriptorFactory: (_type: string, _factory: any) => ({ dispose() {} }),
        registerDebugConfigurationProvider: (_type: string, _provider: any) => ({ dispose() {} }),
        onDidStartDebugSession: (_listener: any) => ({ dispose() {} })
    },
    env: {
        appName: 'Visual Studio Code',
        uriScheme: 'vscode',
        openExternal: (_uri: any): Promise<boolean> => Promise.resolve(true),
        clipboard: {
            readText: (): Promise<string> => Promise.resolve(''),
            writeText: (_text: string): Promise<void> => Promise.resolve()
        }
    },
    ViewColumn: { One: 1, Two: 2, Three: 3, Beside: -2, Active: -1 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    McpHttpServerDefinition: class {
        constructor(public label: string, public uri: any, public headers: Record<string, string> = {}, public version?: string) {}
    },
    lm: {
        mcpServerDefinitionProviders: [] as Array<{ id: string; provider: any }>,
        registerMcpServerDefinitionProvider(id: string, provider: any) {
            this.mcpServerDefinitionProviders.push({ id, provider });
            return { dispose() {} };
        }
    },
    Uri: {
        file: (p: string) => ({ fsPath: p, path: p }),
        parse: (value: string, _strict?: boolean) => ({ toString: () => value, scheme: value.split(':')[0] }),
        joinPath: (base: any, ...segs: string[]) => ({
            fsPath: [base?.fsPath ?? base?.path ?? '', ...segs].join('/'),
            path: [base?.path ?? '', ...segs].join('/')
        })
    },
    RelativePattern: class { constructor(public base: any, public pattern: string) {} }
};

let installed = false;

/** Install the `vscode` stub into the module loader. Idempotent. */
export function installVscodeMock(): void {
    if (installed) {
        return;
    }
    installed = true;
    const originalLoad = (Module as any)._load;
    (Module as any)._load = function (request: string, ...args: any[]) {
        if (request === 'vscode') {
            return vscodeStub;
        }
        return originalLoad.call(this, request, ...args);
    };
}

export { vscodeStub, languageRegistrations };

/**
 * Answer `window.showWarningMessage` for the rest of one test: `answer` gets the
 * offered items (everything after the message and options) and returns the
 * one the "user" picks, or `undefined` for Cancel. Returns every call made.
 */
export function stubWarningMessage(
    t: { after(fn: () => void): void },
    answer: (items: string[]) => string | undefined
): unknown[][] {
    const calls: unknown[][] = [];
    const original = vscodeStub.window.showWarningMessage;
    vscodeStub.window.showWarningMessage = ((...args: unknown[]) => {
        calls.push(args);
        const items = args.slice(1).filter((a): a is string => typeof a === 'string');
        return Promise.resolve(answer(items));
    }) as typeof original;
    t.after(() => { vscodeStub.window.showWarningMessage = original; });
    return calls;
}

// Install on import so that `import './helpers/vscodeMock';` as the first import
// of a test file patches the loader before any vscode-dependent module loads.
installVscodeMock();
