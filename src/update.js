// @ts-check
// New versions of Dispatch. It is in no marketplace, so the editor cannot update
// it: once a day this asks GitHub for the last release, and installs its .vsix
// the way «Install from VSIX…» does. The editor uses it after a reload, which is
// left to the user.
'use strict';

const fs = require('fs');
const path = require('path');

const LAST = 'https://api.github.com/repos/kirloi/Dispatch/releases/latest';
const FILES = 'https://github.com/kirloi/Dispatch/releases/download/';
const DAY = 24 * 60 * 60 * 1000;

/** The numbers of a version, or null when it is not one. @param {unknown} version */
function numbers(version) {
    const found = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version));
    return found ? found.slice(1).map(Number) : null;
}

/** @param {string} a @param {string} b */
function isNewer(a, b) {
    const [x, y] = [numbers(a), numbers(b)];
    if (!x || !y) {
        return false;
    }
    const at = x.findIndex((n, i) => n !== y[i]);
    return at >= 0 && x[at] > y[at];
}

/**
 * The .vsix of a release that is newer than this one, or null. Only a file of
 * Dispatch's own releases counts.
 * @param {any} release @param {string} current
 * @returns {{ version: string, name: string, url: string, size: number } | null}
 */
function newer(release, current) {
    const version = String(release && release.tag_name).replace(/^v/, '');
    if (!isNewer(version, current)) {
        return null;
    }
    const name = 'dispatch-' + version + '.vsix';
    const file = (Array.isArray(release.assets) ? release.assets : []).find((a) => a.name === name);
    return file && String(file.browser_download_url).startsWith(FILES) && file.size > 0
        ? { version, name, url: file.browser_download_url, size: file.size } : null;
}

/** @param {string} url @param {number} wait */
async function get(url, wait) {
    const answer = await fetch(url, { headers: { 'User-Agent': 'Dispatch' }, signal: AbortSignal.timeout(wait) });
    if (!answer.ok) {
        throw new Error('GitHub answered ' + answer.status + '. Try again later.');
    }
    return answer;
}

/** Downloads the file into `folder` and gives its path back. @param {{ name: string, url: string, size: number }} file @param {string} folder */
async function download(file, folder) {
    const bytes = Buffer.from(await (await get(file.url, 10 * 60 * 1000)).arrayBuffer());
    if (bytes.length !== file.size) {
        throw new Error('The new version did not arrive whole. Try again later.');
    }
    await fs.promises.mkdir(folder, { recursive: true });
    const to = path.join(folder, file.name);
    await fs.promises.writeFile(to, bytes);
    return to;
}

/** @param {import('vscode').ExtensionContext} context */
function register(context) {
    const vscode = require('vscode');
    const current = String(context.extension.packageJSON.version);
    let busy = false;

    const offerReload = async (version) => {
        const choice = await vscode.window.showInformationMessage('Dispatch ' + version + ' is installed. Reload the window to use it.', 'Reload');
        if (choice) {
            await vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
    };
    /** Whether somebody asked: then it also says when there is nothing new, or what went wrong. @param {boolean} asked */
    const check = async (asked) => {
        if (busy) {
            return;
        }
        busy = true;
        try {
            const release = await (await get(LAST, 20000)).json();
            await context.globalState.update('update.last', Date.now());
            const file = newer(release, current);
            // Another window may have installed it, and this one was not reloaded yet.
            const done = context.globalState.get('update.installed');
            if (!file) {
                if (asked) {
                    vscode.window.showInformationMessage('Dispatch ' + current + ' is the latest version.');
                }
            } else if (done === file.version) {
                if (asked) {
                    offerReload(file.version);
                }
            } else {
                const vsix = await download(file, context.globalStorageUri.fsPath);
                await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(vsix));
                await context.globalState.update('update.installed', file.version);
                offerReload(file.version);
            }
        } catch (error) {
            if (asked) {
                vscode.window.showErrorMessage('Dispatch could not be updated: ' + (error instanceof Error ? error.message : String(error)));
            }
        } finally {
            busy = false;
        }
    };
    const checkIfDue = () => {
        const last = Number(context.globalState.get('update.last')) || 0;
        const isOn = vscode.workspace.getConfiguration('dispatch').get('autoUpdate', true);
        // A date in the future means the clock was changed.
        if (isOn && (Date.now() - last > DAY || last > Date.now())) {
            check(false);
        }
    };

    context.subscriptions.push(vscode.commands.registerCommand('dispatch.checkForUpdates', () => check(true)));
    // Not while Dispatch itself is being worked on.
    if (context.extensionMode === vscode.ExtensionMode.Production) {
        const timer = setInterval(checkIfDue, 60 * 60 * 1000);
        context.subscriptions.push({ dispose: () => clearInterval(timer) });
        checkIfDue();
    }
}

module.exports = { register, newer, isNewer, download };
