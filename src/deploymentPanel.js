// @ts-check
// The «Deployment» settings: the project's servers on the left, and for the
// selected one its connection, mappings and excluded paths. Saved to
// .vscode/deployment.json; passwords go to the keychain and are never sent to
// the page (it only learns whether one is stored).
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const config = require('./config');
const { html } = require('./commitView');
const { message } = require('./deploy');

/** @type {vscode.WebviewPanel | undefined} */
let panel;

/** @param {vscode.ExtensionContext} context @param {import('./deploy').Deployer} deployer */
function open(context, deployer) {
    const folder = deployer.folder();
    if (!folder) {
        vscode.window.showWarningMessage('Dispatch: open a project folder first.');
        return;
    }
    if (panel) {
        panel.reveal();
        return;
    }

    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    const icons = vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
    panel = vscode.window.createWebviewPanel('dispatch.deployment', 'Deployment', vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [media, icons],
    });
    panel.iconPath = vscode.Uri.joinPath(media, 'dispatch.svg');
    panel.webview.html = html(panel.webview, media, icons, 'deployment');
    panel.onDidDispose(() => { panel = undefined; });

    const send = async () => {
        const cfg = deployer.config(folder);
        /** @type {Record<string, boolean>} */
        const stored = {};
        for (const server of cfg.servers) {
            stored[server.name] = (await context.secrets.get(config.secretKey(folder, server.name))) !== undefined;
        }
        panel && panel.webview.postMessage({ type: 'config', config: cfg, stored, folder, ports: config.DEFAULT_PORT });
    };

    panel.webview.onDidReceiveMessage(async (msg) => {
        try {
            if (msg.type === 'ready') {
                await send();
            } else if (msg.type === 'save') {
                // msg.passwords: server name → new password; msg.renamed: new name → old name
                const before = deployer.config(folder);
                const cfg = config.normalize(msg.config);
                // what the page cannot see: the files on disk the settings point at
                for (const server of cfg.servers) {
                    const missing = server.mappings.find((m) => !fs.existsSync(path.join(folder, m.local === '.' ? '' : m.local)));
                    const found = config.problems(server);
                    let text = found.length ? server.name + ': ' + found.join('; ') + '.' : '';
                    if (!text && missing) {
                        text = server.name + ': the local path «' + missing.local + '» does not exist in this project.';
                    }
                    if (!text && server.type === 'sftp' && server.privateKey && !fs.existsSync(server.privateKey.replace(/^~/, os.homedir()))) {
                        text = server.name + ': the private key file ' + server.privateKey + ' does not exist.';
                    }
                    if (text) {
                        panel && panel.webview.postMessage({ type: 'invalid', text: text + ' Nothing was saved.' });
                        return;
                    }
                }
                for (const server of cfg.servers) {
                    const old = msg.renamed[server.name];
                    if (old && old !== server.name) {
                        const kept = await context.secrets.get(config.secretKey(folder, old));
                        if (kept !== undefined) {
                            await context.secrets.store(config.secretKey(folder, server.name), kept);
                        }
                    }
                    if (typeof msg.passwords[server.name] === 'string') {
                        await context.secrets.store(config.secretKey(folder, server.name), msg.passwords[server.name]);
                    }
                }
                for (const gone of before.servers.filter((s) => !cfg.servers.some((n) => n.name === s.name))) {
                    await context.secrets.delete(config.secretKey(folder, gone.name));
                }
                deployer.saveConfig(folder, cfg);
                if (msg.close) {
                    panel && panel.dispose();
                } else {
                    await send();
                    panel && panel.webview.postMessage({ type: 'saved' });
                }
            } else if (msg.type === 'test') {
                const server = config.normalize({ servers: [msg.server] }).servers[0];
                const typed = typeof msg.password === 'string' ? msg.password : undefined;
                const stored = await context.secrets.get(config.secretKey(folder, msg.storedAs || server.name));
                try {
                    const count = await deployer.test(server, typed !== undefined ? typed : (stored || ''));
                    panel && panel.webview.postMessage({ type: 'tested', ok: true, text: 'Connected to ' + server.host + ': ' + count + (count === 1 ? ' item' : ' items') + ' in ' + server.rootPath });
                } catch (error) {
                    panel && panel.webview.postMessage({ type: 'tested', ok: false, text: message(error) });
                }
            } else if (msg.type === 'autodetect') {
                const server = config.normalize({ servers: [msg.server] }).servers[0];
                const typed = typeof msg.password === 'string' ? msg.password : undefined;
                const stored = await context.secrets.get(config.secretKey(folder, msg.storedAs || server.name));
                try {
                    const found = await deployer.autodetect(server, typed !== undefined ? typed : (stored || ''));
                    panel && panel.webview.postMessage({ type: 'autodetected', ok: true, path: found, text: 'This login lands in ' + found + '.' });
                } catch (error) {
                    panel && panel.webview.postMessage({ type: 'autodetected', ok: false, text: message(error) });
                }
            } else if (msg.type === 'openWeb' && msg.url) {
                await vscode.env.openExternal(vscode.Uri.parse(msg.url));
            } else if (msg.type === 'cancel') {
                panel && panel.dispose();
            }
        } catch (error) {
            vscode.window.showErrorMessage('Dispatch: ' + message(error));
        }
    });
}

module.exports = { open };
