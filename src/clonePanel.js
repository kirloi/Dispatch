// @ts-check
// «Clone Repository»: by address, or picked from the projects of a GitLab
// server you sign in to with a personal access token. The clone itself is the
// editor's own (`git.clone`), so credentials, progress and «open the folder?»
// work as usual. A token is kept in the keychain, is only ever sent to the
// server it belongs to, and never goes back to the page.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');
const { html } = require('./commitView');
const { git, message } = require('./deploy');

const HOSTS_KEY = 'dispatch.gitlabHosts';
const tokenKey = (host) => 'dispatch:gitlab:' + host;

/** @type {vscode.WebviewPanel | undefined} */
let panel;

/** «git.example.com» or «https://git.example.com/» → «https://git.example.com». */
function normalizeHost(typed) {
    const text = String(typed || '').trim().replace(/\/+$/, '');
    if (!text) {
        return '';
    }
    return /^https?:\/\//i.test(text) ? text : 'https://' + text;
}

/**
 * One call to a GitLab server's API.
 * @param {string} host @param {string} token @param {string} resource path and query after /api/v4
 * @returns {Promise<any>}
 */
async function gitlab(host, token, resource) {
    let response;
    try {
        response = await fetch(host + '/api/v4' + resource, { headers: { 'PRIVATE-TOKEN': token, Accept: 'application/json' } });
    } catch (error) {
        throw new Error('Cannot reach ' + host + ' (' + message(error) + '). Check the address.');
    }
    if (response.status === 401 || response.status === 403) {
        throw new Error(host + ' refused the token. It needs the read_api scope and must not be expired.');
    }
    if (!response.ok) {
        throw new Error(host + ' answered ' + response.status + '. Is it a GitLab server?');
    }
    return response.json();
}

/** The projects the signed-in user is a member of, most recently active first. */
async function projects(host, token, search) {
    const query = '/projects?membership=true&simple=true&order_by=last_activity_at&per_page=50' + (search ? '&search=' + encodeURIComponent(search) : '');
    const list = await gitlab(host, token, query);
    return list.map((p) => ({
        name: p.path_with_namespace,
        description: p.description || '',
        http: p.http_url_to_repo,
        ssh: p.ssh_url_to_repo,
        active: p.last_activity_at,
    }));
}

/** @param {vscode.ExtensionContext} context @param {import('./deploy').Deployer} deployer @param {import('./commitView').CommitView} commitView */
async function open(context, deployer, commitView) {
    if (panel) {
        panel.reveal();
        return;
    }
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    const icons = vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
    panel = vscode.window.createWebviewPanel('dispatch.clone', 'Clone Repository', vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [media, icons],
    });
    panel.iconPath = vscode.Uri.joinPath(media, 'dispatch.svg');
    panel.webview.html = html(panel.webview, media, icons, 'clone');
    panel.onDidDispose(() => { panel = undefined; });
    const send = (msg) => panel && panel.webview.postMessage(msg);
    const hosts = () => context.globalState.get(HOSTS_KEY, /** @type {string[]} */ ([]));

    /** Where new clones go by default, and the GitLab server this project already comes from. */
    const start = async () => {
        const folder = deployer.folder();
        let suggested = '';
        const repo = await commitView.repo().catch(() => undefined);
        const api = await commitView.git().catch(() => undefined);
        if (repo && api) {
            const url = (await git(api.git.path, repo.rootUri.fsPath, ['remote', 'get-url', 'origin']).catch(() => '')).trim();
            const found = /^https?:\/\/([^/@]+@)?([^/]+)/i.exec(url) || /^(?:ssh:\/\/)?(?:[^@]+@)([^:/]+)/i.exec(url);
            const host = found ? found[found.length - 1] : '';
            if (host && !/github\.com$/i.test(host)) {
                suggested = 'https://' + host;
            }
        }
        send({ type: 'init', directory: folder ? path.dirname(folder) : os.homedir(), hosts: hosts(), suggested });
    };

    panel.webview.onDidReceiveMessage(async (msg) => {
        try {
            if (msg.type === 'ready') {
                await start();
            } else if (msg.type === 'browse') {
                const picked = await vscode.window.showOpenDialog({
                    canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Clone here',
                    defaultUri: vscode.Uri.file(msg.directory || os.homedir()),
                });
                if (picked && picked[0]) {
                    send({ type: 'directory', directory: picked[0].fsPath });
                }
            } else if (msg.type === 'gitlab.login') {
                const host = normalizeHost(msg.host);
                const token = String(msg.token || '').trim();
                if (!host || !token) {
                    send({ type: 'gitlab.error', text: 'Give the server address and a token.' });
                    return;
                }
                const user = await gitlab(host, token, '/user');
                await context.secrets.store(tokenKey(host), token);
                await context.globalState.update(HOSTS_KEY, [...new Set([...hosts(), host])]);
                send({ type: 'gitlab', host, user: user.username, hosts: hosts(), projects: await projects(host, token, '') });
            } else if (msg.type === 'gitlab.projects') {
                const host = normalizeHost(msg.host);
                const token = await context.secrets.get(tokenKey(host));
                if (!token) {
                    send({ type: 'gitlab.signedOut', host, hosts: hosts() });
                    return;
                }
                send({ type: 'gitlab', host, hosts: hosts(), request: msg.request, projects: await projects(host, token, String(msg.search || '')) });
            } else if (msg.type === 'gitlab.logout') {
                const host = normalizeHost(msg.host);
                await context.secrets.delete(tokenKey(host));
                await context.globalState.update(HOSTS_KEY, hosts().filter((h) => h !== host));
                send({ type: 'gitlab.signedOut', host, hosts: hosts() });
            } else if (msg.type === 'clone') {
                const url = String(msg.url || '').trim();
                const directory = String(msg.directory || '').trim();
                if (!url || !directory) {
                    send({ type: 'error', text: 'Give the repository address and the folder to clone into.' });
                    return;
                }
                if (!/^(https?:\/\/\S+|ssh:\/\/\S+|git@[^\s:]+:\S+|file:\/\/\S+)$/i.test(url)) {
                    send({ type: 'error', text: 'That is not a repository address. It starts with https://, ssh:// or git@ (for example git@gitlab.com:team/project.git).' });
                    return;
                }
                if (!fs.existsSync(directory) || !fs.statSync(directory).isDirectory()) {
                    send({ type: 'error', text: 'The folder ' + directory + ' does not exist. Pick one with «Browse…».' });
                    return;
                }
                const name = url.replace(/\/+$/, '').replace(/^.*[\/:]/, '').replace(/\.git$/, '') || 'repository';
                if (fs.existsSync(path.join(directory, name))) {
                    send({ type: 'error', text: 'There is already a folder named «' + name + '» in ' + directory + '. Pick another directory, or move that folder first.' });
                    return;
                }
                panel && panel.dispose();
                // the editor's own clone: it asks for credentials, shows progress and offers to open the result
                await vscode.commands.executeCommand('git.clone', url, directory);
            } else if (msg.type === 'github') {
                panel && panel.dispose();
                await vscode.commands.executeCommand('git.clone');
            } else if (msg.type === 'cancel') {
                panel && panel.dispose();
            }
        } catch (error) {
            send({ type: msg.type && msg.type.startsWith('gitlab') ? 'gitlab.error' : 'error', text: message(error) });
        }
    });
}

module.exports = { open, normalizeHost, projects };
