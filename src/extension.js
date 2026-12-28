// @ts-check
// Dispatch: a Commit panel that commits the files you tick, and deployment over
// FTP, FTP with TLS and SFTP (upload on commit, a Remote Host browser, compare
// with the deployed version). This file only wires the parts together.
'use strict';

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const config = require('./config');
const { Deployer, message } = require('./deploy');
const { CommitView } = require('./commitView');
const { LogView } = require('./logView');
const deploymentPanel = require('./deploymentPanel');
const clonePanel = require('./clonePanel');
const { DatabaseView } = require('./databaseView');
const remoteHost = require('./remoteHost');
const update = require('./update');

/** @param {vscode.ExtensionContext} context */
function activate(context) {
    const deployer = new Deployer(context);
    const commitView = new CommitView(context, deployer);
    const logView = new LogView(context, deployer, commitView);

    update.register(context);
    const remote = remoteHost.register(context, deployer);
    const databaseView = new DatabaseView(context, deployer);
    databaseView.register(context);

    /** The files and folders a command was run on: the Explorer selection, else the open file. */
    const targets = (uri, uris) => {
        const picked = Array.isArray(uris) && uris.length ? uris : (uri ? [uri] : []);
        const active = vscode.window.activeTextEditor;
        const list = picked.length ? picked : (active && active.document.uri.scheme === 'file' ? [active.document.uri] : []);
        return list.map((u) => u.fsPath);
    };
    /** The project folder and its default server, or a message saying what is missing. */
    const ready = () => {
        const folder = deployer.folder();
        const server = folder ? deployer.server(folder) : undefined;
        if (!folder || !server) {
            vscode.window.showWarningMessage('Dispatch: this project has no server yet.', 'Open Deployment')
                .then((choice) => { if (choice) { deploymentPanel.open(context, deployer); } });
            return null;
        }
        return { folder, server };
    };
    const guard = (work) => async (...args) => {
        try {
            await work(...args);
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + message(error));
        }
    };

    context.subscriptions.push(
        deployer,
        commitView,
        vscode.window.registerWebviewViewProvider('dispatch.commit', commitView, { webviewOptions: { retainContextWhenHidden: true } }),
        logView,
        vscode.window.registerWebviewViewProvider('dispatch.log', logView, { webviewOptions: { retainContextWhenHidden: true } }),

        vscode.commands.registerCommand('dispatch.deployment.open', () => deploymentPanel.open(context, deployer)),
        vscode.commands.registerCommand('dispatch.showLog', () => deployer.output.show()),
        vscode.commands.registerCommand('dispatch.clone', () => clonePanel.open(context, deployer, commitView)),

        vscode.commands.registerCommand('dispatch.upload', guard(async (uri, uris) => {
            const target = ready();
            const paths = targets(uri, uris);
            if (!target || !paths.length) {
                return;
            }
            await deployer.upload(target.folder, target.server, deployer.expand(target.folder, target.server, paths));
        })),

        vscode.commands.registerCommand('dispatch.uploadCommit', guard(async () => {
            const target = ready();
            const repo = target ? await commitView.repo() : undefined;
            const api = await commitView.git();
            if (!target || !repo || !api) {
                return;
            }
            await deployer.uploadCommit(target.folder, repo.rootUri.fsPath, api.git.path);
        })),

        vscode.commands.registerCommand('dispatch.compare', guard(async (uri, uris) => {
            const target = ready();
            const [file] = targets(uri, uris);
            if (!target || !file) {
                return;
            }
            const rel = config.relative(target.folder, file);
            const remote = rel === null ? null : config.toRemote(target.server, rel);
            if (!remote) {
                vscode.window.showWarningMessage('Dispatch: no mapping covers ' + path.basename(file) + '.');
                return;
            }
            const node = { folder: target.folder, server: target.server.name, path: remote, type: 'file', name: path.basename(file) };
            await vscode.commands.executeCommand('vscode.diff', remoteHost.toUri(node), vscode.Uri.file(file),
                path.basename(file) + ' (' + target.server.name + ' ↔ local)');
        })),

        vscode.commands.registerCommand('dispatch.download', guard(async (uri, uris) => {
            const target = ready();
            const [file] = targets(uri, uris);
            if (!target || !file) {
                return;
            }
            const rel = config.relative(target.folder, file);
            const remote = rel === null ? null : config.toRemote(target.server, rel);
            if (!remote) {
                vscode.window.showWarningMessage('Dispatch: no mapping covers ' + path.basename(file) + '.');
                return;
            }
            if (fs.existsSync(file)) {
                const answer = await vscode.window.showWarningMessage('Replace the local ' + rel + ' with the copy on ' + target.server.name + '?', { modal: true }, 'Replace');
                if (answer !== 'Replace') {
                    return;
                }
            }
            await deployer.download(target.folder, target.server, remote, file);
            vscode.window.setStatusBarMessage('$(cloud-download) ' + rel + ' downloaded from ' + target.server.name, 6000);
        })),
    );

    // for the tests in test/host/, which drive the real parts inside the editor
    return { deployer, commitView, logView, databaseView, remoteHost: remote };
}

function deactivate() { /* everything is disposed through context.subscriptions */ }

module.exports = { activate, deactivate };
