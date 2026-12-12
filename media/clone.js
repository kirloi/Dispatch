// The «Clone Repository» page: sources on the left (an address, GitLab servers,
// GitHub), and on the right the form of the selected one. A GitLab token typed
// here goes to the extension once, which keeps it in the keychain.
(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const { el, icon } = window.DispatchUI;
    const post = (type, data) => vscode.postMessage({ type, ...data });

    let directory = '';
    let hosts = [];
    let suggested = '';
    let source = 'url';            // 'url', 'github', 'gitlab:new' or 'gitlab:<host>'
    let url = '';
    let error = '';
    let busy = false;
    let request = 0;
    /** @type {Record<string, { projects: any[], search: string, picked: string, ssh: boolean }>} */
    const servers = {};

    const button = (label, className, onClick) => {
        const node = el('button', 'btn' + (className ? ' ' + className : ''), label);
        node.type = 'button';
        node.addEventListener('click', onClick);
        return node;
    };
    const input = (type, value, placeholder, onInput, id) => {
        const node = el('input');
        node.type = type;
        node.value = value;
        node.placeholder = placeholder;
        if (id) node.id = id;
        node.addEventListener('input', () => onInput(node.value));
        return node;
    };
    const labelled = (text, control, id) => {
        const label = el('label', '', text);
        label.htmlFor = id;
        return [label, control];
    };
    const repoName = (address) => address.replace(/\/+$/, '').replace(/^.*[/:]/, '').replace(/\.git$/, '');

    function directoryRow() {
        const line = el('span', 'k-line');
        line.append(input('text', directory, 'Folder', (v) => { directory = v.trim(); updateHint(); }, 'k-dir'),
            button('Browse…', '', () => post('browse', { directory })));
        return labelled('Directory', line, 'k-dir');
    }

    let hint = el('p', 'hint');
    function updateHint() {
        const address = source === 'url' ? url : ((servers[source.slice(7)] || {}).picked || '');
        hint.textContent = address && directory ? 'Clones into ' + directory.replace(/\/+$/, '') + '/' + repoName(address) + '.' : 'The repository gets a folder of its own inside the directory.';
    }

    function sources() {
        const aside = el('aside', 'k-sources');
        const item = (key, glyph, title, note) => {
            const row = el('button', 'k-source' + (source === key ? ' is-selected' : ''));
            row.type = 'button';
            row.append(icon(glyph), el('span', 'k-source__text'));
            row.lastChild.append(el('span', 'k-source__title', title));
            if (note) row.lastChild.appendChild(el('span', 'k-source__note dim', note));
            row.addEventListener('click', () => {
                source = key;
                error = '';
                render();
                if (key.startsWith('gitlab:') && key !== 'gitlab:new' && !servers[key.slice(7)]) search(key.slice(7), '');
            });
            aside.appendChild(row);
        };
        item('url', 'repo-clone', 'Repository URL');
        hosts.forEach((host) => item('gitlab:' + host, 'server', 'GitLab', host.replace(/^https?:\/\//, '')));
        item('gitlab:new', 'add', 'GitLab', hosts.length ? 'Add a server' : 'No accounts');
        item('github', 'github', 'GitHub', 'The editor\'s own sign-in');
        return aside;
    }

    function search(host, text) {
        request += 1;
        busy = true;
        post('gitlab.projects', { host, search: text, request });
    }

    function body() {
        const section = el('section', 'k-body');
        const fields = el('div', 'd-fields');

        if (source === 'url') {
            section.appendChild(el('h2', 'k-title', 'Clone from a Repository URL'));
            fields.append(...labelled('URL', input('text', url, 'https://… or git@…', (v) => { url = v.trim(); updateHint(); }, 'k-url'), 'k-url'));
            fields.lastChild.classList.add('d-wide');
            fields.append(...directoryRow());
            fields.lastChild.classList.add('d-wide');
        } else if (source === 'github') {
            section.append(el('h2', 'k-title', 'Clone from GitHub'),
                el('p', '', 'The editor signs in to GitHub itself and lists your repositories in its own picker.'),
                button('Open the GitHub picker', 'btn--primary', () => post('github')));
            return section;
        } else if (source === 'gitlab:new') {
            let host = suggested;
            let token = '';
            section.appendChild(el('h2', 'k-title', 'Log In to GitLab'));
            fields.append(...labelled('Server', input('text', host, 'https://gitlab.com', (v) => { host = v; }, 'k-host'), 'k-host'));
            fields.lastChild.classList.add('d-wide');
            const secret = input('password', '', 'Personal access token', (v) => { token = v; }, 'k-token');
            secret.autocomplete = 'off';
            fields.append(...labelled('Token', secret, 'k-token'));
            fields.lastChild.classList.add('d-wide');
            fields.append(el('span'), el('p', 'hint d-wide', 'Create it in GitLab under Preferences › Access Tokens, with the read_api scope. It is kept in the system keychain and only ever sent to this server.'));
            const login = el('span', 'd-wide');
            login.appendChild(button('Log In', 'btn--primary', () => { busy = true; error = ''; post('gitlab.login', { host, token }); render(); }));
            fields.append(el('span'), login);
        } else {
            const host = source.slice(7);
            const server = servers[host] || (servers[host] = { projects: [], search: '', picked: '', ssh: false });
            section.appendChild(el('h2', 'k-title', 'Clone from ' + host.replace(/^https?:\/\//, '')));
            let timer;
            const box = input('text', server.search, 'Search your projects', (v) => {
                server.search = v;
                clearTimeout(timer);
                timer = setTimeout(() => search(host, v.trim()), 350);
            }, 'k-search');
            box.setAttribute('aria-label', 'Search your projects');
            const list = el('div', 'k-projects');
            list.setAttribute('role', 'listbox');
            if (!server.projects.length) list.appendChild(el('p', 'c-empty', busy ? 'Loading…' : 'No projects found.'));
            server.projects.forEach((project) => {
                const address = server.ssh ? project.ssh : project.http;
                const row = el('button', 'k-project' + (server.picked === address ? ' is-selected' : ''));
                row.type = 'button';
                row.setAttribute('role', 'option');
                row.append(icon('repo'), el('span', 'k-project__name', project.name), el('span', 'k-project__note dim', project.description));
                row.addEventListener('click', () => { server.picked = address; render(); });
                row.addEventListener('dblclick', () => { server.picked = address; post('clone', { url: address, directory }); });
                list.appendChild(row);
            });
            const ssh = el('label', 'c-check');
            const sshBox = el('input');
            sshBox.type = 'checkbox';
            sshBox.checked = server.ssh;
            sshBox.addEventListener('change', () => { server.ssh = sshBox.checked; server.picked = ''; render(); });
            ssh.append(sshBox, document.createTextNode('Clone over SSH instead of HTTPS'));
            const out = el('button', 'k-link', 'Log out of this server');
            out.type = 'button';
            out.addEventListener('click', () => post('gitlab.logout', { host }));
            section.append(box, list, ssh);
            fields.append(...directoryRow());
            fields.lastChild.classList.add('d-wide');
            section.append(fields, hint, out);
            updateHint();
            return section;
        }

        section.append(fields, hint);
        updateHint();
        return section;
    }

    function foot() {
        const footer = el('footer', 'd-foot');
        footer.appendChild(el('span', 'd-foot__check d-foot__error', error));
        const address = source === 'url' ? url : ((servers[source.slice(7)] || {}).picked || '');
        const clone = button('Clone', 'btn--primary', () => post('clone', { url: address, directory }));
        clone.disabled = !address || !directory || source === 'github' || source === 'gitlab:new';
        footer.append(button('Cancel', '', () => post('cancel')), clone);
        return footer;
    }

    function render() {
        hint = el('p', 'hint');
        app.textContent = '';
        app.append(sources(), body(), foot());
    }

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (msg.type === 'init') {
            directory = msg.directory;
            hosts = msg.hosts;
            suggested = msg.suggested;
        } else if (msg.type === 'directory') {
            directory = msg.directory;
        } else if (msg.type === 'gitlab') {
            if (msg.request !== undefined && msg.request !== request) return;
            busy = false;
            hosts = msg.hosts;
            const kept = servers[msg.host] || { search: '', picked: '', ssh: false };
            servers[msg.host] = { ...kept, projects: msg.projects };
            if (source === 'gitlab:new') source = 'gitlab:' + msg.host;
            error = '';
            // while searching, redraw only the list so the search box keeps the focus
            if (document.activeElement && document.activeElement.id === 'k-search') {
                const typed = document.activeElement.value;
                const at = document.activeElement.selectionStart;
                render();
                const again = document.getElementById('k-search');
                if (again) { again.value = typed; again.focus(); again.setSelectionRange(at, at); }
                return;
            }
        } else if (msg.type === 'gitlab.signedOut') {
            hosts = msg.hosts;
            delete servers[msg.host];
            source = 'gitlab:new';
            busy = false;
        } else if (msg.type === 'gitlab.error' || msg.type === 'error') {
            busy = false;
            error = msg.text;
        }
        render();
    });

    render();
    post('ready');
})();
