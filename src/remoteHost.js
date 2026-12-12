// @ts-check
// The «Remote Host» view: the files on the server as a tree, and the remote
// files as read-only documents (so one opens in an editor and compares with its
// local counterpart). Files dropped on it from the Explorer or Finder go up;
// what is selected in it comes down into a folder the person picks.
'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const config = require('./config');
const { message, prompts } = require('./deploy');

const SCHEME = 'dispatch-remote';

/**
 * @typedef {{ folder: string, server: string, path: string, type: 'file' | 'dir' | 'link' | 'root', name: string }} RemoteNode
 */

/** dispatch-remote://<server>/<remote path>?<workspace folder> */
function toUri(node) {
    return vscode.Uri.from({ scheme: SCHEME, authority: encodeURIComponent(node.server), path: node.path, query: node.folder });
}

/** @param {vscode.Uri} uri */
function fromUri(uri) {
    return { folder: uri.query, server: decodeURIComponent(uri.authority), path: uri.path };
}

/** Remote files as documents: read only, fetched when opened. */
class RemoteFileSystem {
    /** @param {import('./deploy').Deployer} deployer */
    constructor(deployer) {
        this.deployer = deployer;
        this.emitter = new vscode.EventEmitter();
        this.onDidChangeFile = this.emitter.event;
    }

    watch() {
        return new vscode.Disposable(() => { /* nothing to stop */ });
    }

    /** @param {vscode.Uri} uri */
    async stat(uri) {
        // a real stat would cost a listing per file: the editor only needs «it is a file»
        return { type: uri.path.endsWith('/') ? vscode.FileType.Directory : vscode.FileType.File, ctime: 0, mtime: 0, size: 0 };
    }

    /** @param {vscode.Uri} uri */
    async readFile(uri) {
        const { folder, server, path: remotePath } = fromUri(uri);
        const target = this.deployer.server(folder, server);
        if (!target) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        return new Uint8Array(await this.deployer.read(folder, target, remotePath));
    }

    readDirectory() { return []; }
    createDirectory() { throw vscode.FileSystemError.NoPermissions('Remote files are read only here'); }
    writeFile() { throw vscode.FileSystemError.NoPermissions('Remote files are read only here: edit the local file and upload it'); }
    delete() { throw vscode.FileSystemError.NoPermissions('Remote files are read only here'); }
    rename() { throw vscode.FileSystemError.NoPermissions('Remote files are read only here'); }
}

class RemoteHostProvider {
    /** @param {import('./deploy').Deployer} deployer */
    constructor(deployer) {
        this.deployer = deployer;
        this.emitter = new vscode.EventEmitter();
        this.onDidChangeTreeData = this.emitter.event;
        /** @type {string | undefined} the server shown, the project's default when unset */
        this.selected = undefined;
        // after «Disconnect» the server node stays folded until it is opened again
        this.disconnected = false;
        this.generation = 0;
        deployer.onDidChangeConfig(() => this.refresh());
    }

    refresh() {
        this.emitter.fire(undefined);
    }

    disconnect() {
        this.deployer.dropSessions();
        this.disconnected = true;
        // a new id makes the tree forget that the server node was open
        this.generation += 1;
        this.refresh();
    }

    /** The server the view shows, with its project folder. */
    current() {
        const folder = this.deployer.folder();
        if (!folder) {
            return null;
        }
        const server = this.deployer.server(folder, this.selected) || this.deployer.server(folder);
        return server ? { folder, server } : null;
    }

    /** @param {RemoteNode} node */
    getTreeItem(node) {
        if (node.type === 'root') {
            const root = new vscode.TreeItem(node.name, this.disconnected ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
            root.id = 'root:' + node.server + ':' + this.generation;
            root.iconPath = new vscode.ThemeIcon('server');
            root.contextValue = 'dispatchRoot';
            root.tooltip = node.server + ':' + node.path;
            return root;
        }
        const isDir = node.type === 'dir';
        const item = new vscode.TreeItem(node.name, isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        // the resource URI lets the icon theme pick the file's icon by its name
        item.resourceUri = toUri(node);
        item.iconPath = isDir ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
        item.contextValue = isDir ? 'dispatchDir' : 'dispatchFile';
        item.tooltip = node.server + ':' + node.path;
        if (!isDir) {
            item.command = { command: 'dispatch.remote.open', title: 'Open', arguments: [node] };
        }
        return item;
    }

    /** @param {RemoteNode} [node] */
    async getChildren(node) {
        const current = this.current();
        if (!current) {
            return [];
        }
        const { folder, server } = current;
        if (!node) {
            return [{ folder, server: server.name, path: path.posix.join('/', server.rootPath), type: 'root', name: server.name + ' (' + server.host + ')' }];
        }
        this.disconnected = false;
        try {
            const entries = await this.deployer.list(folder, server, node.path);
            return entries
                .filter((entry) => server.showHidden || !entry.name.startsWith('.'))
                .sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name))
                .map((entry) => ({
                    folder,
                    server: server.name,
                    path: path.posix.join(node.path, entry.name),
                    type: entry.type,
                    name: entry.name,
                }));
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + server.name + ' cannot list ' + node.path + ': ' + message(error));
            return [];
        }
    }
}

/**
 * The view and its commands.
 * @param {vscode.ExtensionContext} context @param {import('./deploy').Deployer} deployer
 */
function register(context, deployer) {
    const provider = new RemoteHostProvider(deployer);

    /** The local file a remote node maps to, as an absolute path. */
    const localOf = (node) => {
        const server = deployer.server(node.folder, node.server);
        const rel = server ? config.toLocal(server, node.path) : null;
        return rel === null ? null : path.join(node.folder, rel);
    };
    const serverOf = (node) => {
        const server = deployer.server(node.folder, node.server);
        if (!server) {
            throw new Error('Server ' + node.server + ' is not in this project any more');
        }
        return server;
    };
    const guard = (work) => async (...args) => {
        try {
            await work(...args);
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + message(error));
        }
    };

    /** Files and folders dragged from the Explorer or Finder go up into the folder they are dropped on. */
    const drop = {
        dropMimeTypes: ['text/uri-list'],
        dragMimeTypes: [],
        /** @param {RemoteNode | undefined} target @param {vscode.DataTransfer} dataTransfer */
        handleDrop: guard(async (target, dataTransfer) => {
            const item = dataTransfer.get('text/uri-list');
            const uris = item
                ? (await item.asString()).split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).map((line) => vscode.Uri.parse(line))
                : [];
            const local = uris.filter((uri) => uri.scheme === 'file').map((uri) => uri.fsPath);
            if (!local.length) {
                // the tree's own items carry dispatch-remote addresses: moving files on the server is not offered
                vscode.window.showInformationMessage('Dispatch: drop files or folders from the Explorer or Finder here. Files already on the server are not moved.');
                return;
            }
            const current = provider.current();
            if (!current) {
                return;
            }
            const folder = target ? target.folder : current.folder;
            const server = target ? serverOf(target) : current.server;
            // a drop on a file goes into its folder; a drop beside the tree goes into the root path
            const dir = !target ? path.posix.join('/', server.rootPath)
                : (target.type === 'dir' || target.type === 'root') ? target.path : path.posix.dirname(target.path);
            if (await deployer.uploadInto(folder, server, local, dir)) {
                provider.refresh();
            }
        }),
    };

    const view = vscode.window.createTreeView('dispatch.remoteHost', { treeDataProvider: provider, showCollapseAll: true, canSelectMany: true, dragAndDropController: drop });
    const title = () => {
        view.message = provider.current() ? undefined : 'No server yet. Open Deployment to add one.';
    };
    title();
    deployer.onDidChangeConfig(title);

    /** What «Download Here from Remote Host» in the Explorer takes: the selection, minus the server itself. */
    const selected = () => view.selection.filter((node) => node.type !== 'root');
    // the Explorer shows that entry only while something here is selected
    const showDownloadHere = () => vscode.commands.executeCommand('setContext', 'dispatch.remoteSelection', selected().length > 0);
    const describe = (nodes) => (nodes.length === 1 ? nodes[0].name : nodes.length + ' items');

    context.subscriptions.push(
        view,
        view.onDidChangeSelection(showDownloadHere),
        vscode.workspace.registerFileSystemProvider(SCHEME, new RemoteFileSystem(deployer), { isReadonly: true, isCaseSensitive: true }),

        vscode.commands.registerCommand('dispatch.remote.refresh', () => { deployer.dropSessions(); provider.refresh(); title(); }),

        vscode.commands.registerCommand('dispatch.remote.disconnect', () => provider.disconnect()),

        vscode.commands.registerCommand('dispatch.remote.selectServer', guard(async () => {
            const folder = deployer.folder();
            const servers = folder ? deployer.config(folder).servers : [];
            if (!servers.length) {
                await vscode.commands.executeCommand('dispatch.deployment.open');
                return;
            }
            const pick = await vscode.window.showQuickPick(servers.map((s) => ({ label: s.name, description: s.type.toUpperCase() + ' · ' + s.host })), { title: 'Remote Host: server' });
            if (pick) {
                provider.selected = pick.label;
                provider.refresh();
                title();
            }
        })),

        vscode.commands.registerCommand('dispatch.remote.open', guard(async (node) => {
            await vscode.commands.executeCommand('vscode.open', toUri(node));
        })),

        vscode.commands.registerCommand('dispatch.remote.compare', guard(async (node) => {
            const local = localOf(node);
            if (!local || !fs.existsSync(local)) {
                vscode.window.showWarningMessage('Dispatch: ' + node.name + ' has no local file in this project.');
                return;
            }
            await vscode.commands.executeCommand('vscode.diff', toUri(node), vscode.Uri.file(local), node.name + ' (' + node.server + ' ↔ local)');
        })),

        vscode.commands.registerCommand('dispatch.remote.download', guard(async (node) => {
            const local = localOf(node);
            if (!local) {
                vscode.window.showWarningMessage('Dispatch: no mapping covers ' + node.path + '.');
                return;
            }
            if (fs.existsSync(local)) {
                const answer = await vscode.window.showWarningMessage('Replace the local ' + config.relative(node.folder, local) + ' with the server\'s copy?', { modal: true }, 'Replace');
                if (answer !== 'Replace') {
                    return;
                }
            }
            await deployer.download(node.folder, serverOf(node), node.path, local);
            vscode.window.setStatusBarMessage('$(cloud-download) ' + node.name + ' downloaded from ' + node.server, 6000);
        })),

        vscode.commands.registerCommand('dispatch.remote.downloadTo', guard(async (node, nodes) => {
            const picked = (Array.isArray(nodes) && nodes.length ? nodes : [node]).filter((n) => n && n.type !== 'root');
            if (!picked.length) {
                return;
            }
            const server = serverOf(picked[0]);
            // the dialog opens where these files map to on disk, when that folder is there
            const mapped = localOf({ ...picked[0], path: path.posix.dirname(picked[0].path) });
            const start = mapped && fs.existsSync(mapped) ? mapped : picked[0].folder;
            const chosen = await vscode.window.showOpenDialog({
                canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
                defaultUri: vscode.Uri.file(start), openLabel: 'Download Here', title: 'Download ' + describe(picked) + ' from ' + server.name,
            });
            if (chosen) {
                await deployer.downloadInto(picked[0].folder, server, picked, chosen[0].fsPath);
            }
        })),

        vscode.commands.registerCommand('dispatch.remote.downloadHere', guard(async (uri) => {
            const picked = selected();
            if (!picked.length) {
                vscode.window.showInformationMessage('Dispatch: select files or folders in the Remote Host first, then choose where they go here.');
                return;
            }
            let target = uri instanceof vscode.Uri && uri.scheme === 'file' ? uri.fsPath : picked[0].folder;
            if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) {
                target = path.dirname(target);
            }
            await deployer.downloadInto(picked[0].folder, serverOf(picked[0]), picked, target);
        })),

        vscode.commands.registerCommand('dispatch.remote.uploadHere', guard(async (node) => {
            const picked = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Upload here', defaultUri: vscode.Uri.file(node.folder) });
            if (!picked) {
                return;
            }
            const server = serverOf(node);
            const session = await deployer.session(node.folder, server);
            const there = new Set((await session.run((t) => t.list(node.path))).map((e) => e.name));
            const clashes = picked.map((uri) => path.basename(uri.fsPath)).filter((name) => there.has(name));
            if (clashes.length) {
                if (!(await prompts.confirm('Replace ' + clashes.length + (clashes.length === 1 ? ' file' : ' files') + ' on ' + server.name + '?',
                    clashes.slice(0, 8).join('\n') + (clashes.length > 8 ? '\n…' : ''), 'Replace'))) {
                    return;
                }
            }
            for (const uri of picked) {
                const remote = path.posix.join(node.path, path.basename(uri.fsPath));
                await session.run((t) => t.upload(uri.fsPath, remote));
                deployer.log('↑ ' + uri.fsPath + '  →  ' + server.name + ':' + remote);
            }
            provider.refresh();
        })),

        vscode.commands.registerCommand('dispatch.remote.delete', guard(async (node) => {
            if (node.type === 'root') {
                return;
            }
            const what = node.type === 'dir' ? 'the folder ' + node.path + ' and everything in it' : node.path;
            const answer = await vscode.window.showWarningMessage('Delete ' + what + ' from ' + node.server + '? This cannot be undone.', { modal: true }, 'Delete');
            if (answer !== 'Delete') {
                return;
            }
            await deployer.remove(node.folder, serverOf(node), node.path, node.type === 'dir');
            provider.refresh();
        })),

        vscode.commands.registerCommand('dispatch.remote.openInBrowser', guard(async (node) => {
            const server = serverOf(node);
            const rel = config.toLocal(server, node.path);
            const url = rel === null ? null : config.toWeb(server, rel);
            if (!url) {
                vscode.window.showWarningMessage('Dispatch: ' + server.name + ' has no web server URL.');
                return;
            }
            await vscode.env.openExternal(vscode.Uri.parse(url));
        })),
    );

    return { provider, drop };
}

module.exports = { register, toUri, SCHEME };
