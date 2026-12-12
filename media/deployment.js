// The Deployment settings page: servers on the left, the selected server's
// Connection, Mappings and Excluded Paths on the right. Nothing is saved until
// OK or Apply. A password typed here goes to the extension on save, which keeps
// it in the keychain; the page never receives a stored password back.
(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const TYPES = [['ftp', 'FTP'], ['ftps', 'FTP with TLS (FTPS)'], ['sftp', 'SFTP']];

    let cfg = { default: '', uploadTo: '', uploadAlways: true, servers: [] };
    let stored = {};
    let ports = { ftp: 21, ftps: 21, sftp: 22 };
    let selected = 0;
    let tab = 'connection';
    let result = null;
    let error = '';
    let advancedOpen = false;
    // per server object: the name it was loaded with, and a password typed now
    const original = new WeakMap();
    const typed = new WeakMap();

    const { el, icon, iconButton } = window.DispatchUI;
    const button = (label, className, onClick) => {
        const node = el('button', 'btn' + (className ? ' ' + className : ''), label);
        node.type = 'button';
        node.addEventListener('click', onClick);
        return node;
    };
    const input = (type, value, onInput, id) => {
        const node = el('input');
        node.type = type;
        node.value = value;
        if (id) node.id = id;
        node.addEventListener('input', () => onInput(node.value));
        return node;
    };
    const check = (label, value, onChange) => {
        const wrap = el('label', 'd-check');
        const box = el('input');
        box.type = 'checkbox';
        box.checked = value;
        box.addEventListener('change', () => onChange(box.checked));
        wrap.append(box, document.createTextNode(label));
        return wrap;
    };

    const current = () => cfg.servers[selected];
    const blank = (name) => ({
        name, type: 'ftp', host: '', port: 21, user: '', rootPath: '/', webUrl: '', insecure: false, privateKey: '',
        deleteRemoved: false, anonymous: false, showHidden: true, mappings: [{ local: '.', remote: '/', web: '/' }], excluded: ['.git', '.idea', '.vscode', 'node_modules'],
    });
    const freeName = (base) => {
        let name = base;
        for (let n = 2; cfg.servers.some((s) => s.name === name); n++) name = base + ' ' + n;
        return name;
    };

    function validate() {
        const names = cfg.servers.map((s) => s.name.trim());
        if (names.some((n) => !n)) return 'Every server needs a name.';
        if (new Set(names).size !== names.length) return 'Two servers share a name.';
        for (const server of cfg.servers) {
            const at = ' (' + server.name + ')';
            if (!server.host.trim()) return 'Give the host' + at + '.';
            if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) return 'The port is a number from 1 to 65535' + at + '.';
            if (!server.anonymous && !server.user.trim()) return 'Give the user name, or tick «Login as anonymous»' + at + '.';
            if (!server.rootPath.startsWith('/')) return 'The root path starts with «/»' + at + '.';
            if (!server.mappings.length) return 'Add a mapping, or no file has a place on the server' + at + '.';
            if (server.mappings.some((m) => !m.local.trim())) return 'Every mapping needs a local path («.» is the whole project)' + at + '.';
        }
        return '';
    }

    function save(close) {
        error = validate();
        if (error) { render(); return; }
        const passwords = {};
        const renamed = {};
        cfg.servers.forEach((s) => {
            s.name = s.name.trim();
            if (typeof typed.get(s) === 'string') passwords[s.name] = typed.get(s);
            if (original.get(s)) renamed[s.name] = original.get(s);
        });
        if (!cfg.servers.some((s) => s.name === cfg.default)) cfg.default = cfg.servers[0] ? cfg.servers[0].name : '';
        const target = cfg.servers.find((s) => original.get(s) === cfg.uploadTo);
        cfg.uploadTo = target ? target.name : (cfg.servers.some((s) => s.name === cfg.uploadTo) ? cfg.uploadTo : '');
        vscode.postMessage({ type: 'save', config: cfg, passwords, renamed, close });
    }

    // ── Left: the servers ────────────────────────────────────────────────
    function renderList() {
        const aside = el('aside', 'd-list');
        const tools = el('div', 'd-list__tools');
        tools.append(
            iconButton('add', 'Add server', () => {
                cfg.servers.push(blank(freeName('Server')));
                selected = cfg.servers.length - 1;
                if (!cfg.default) cfg.default = current().name;
                tab = 'connection'; result = null; render();
            }),
            iconButton('remove', 'Remove server', () => {
                if (!current()) return;
                const gone = cfg.servers.splice(selected, 1)[0];
                if (cfg.default === gone.name) cfg.default = cfg.servers[0] ? cfg.servers[0].name : '';
                selected = Math.max(0, selected - 1);
                result = null; render();
            }),
            iconButton('copy', 'Duplicate server', () => {
                if (!current()) return;
                const copy = JSON.parse(JSON.stringify(current()));
                copy.name = freeName(copy.name + ' copy');
                cfg.servers.push(copy);
                selected = cfg.servers.length - 1;
                result = null; render();
            }),
        );
        const list = el('ul');
        list.setAttribute('role', 'listbox');
        cfg.servers.forEach((server, index) => {
            const item = el('li', index === selected ? 'is-selected' : '');
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', String(index === selected));
            item.append(icon('server'), el('span', '', server.name || '(no name)'));
            if (server.name === cfg.default) item.appendChild(el('span', 'd-list__default', 'default'));
            item.addEventListener('click', () => { selected = index; result = null; render(); });
            list.appendChild(item);
        });
        aside.append(tools, list);
        return aside;
    }

    // ── Right: the selected server ───────────────────────────────────────
    function renderConnection(server) {
        const fields = el('div', 'd-fields');
        const row = (label, control, extra, id) => {
            const lab = el('label', '', label);
            if (id) lab.htmlFor = id;
            if (!extra) control.classList.add('d-wide');
            fields.append(lab, control);
            if (extra) fields.appendChild(extra);
        };
        const testing = (type) => {
            result = { ok: null, text: type === 'test' ? 'Connecting…' : 'Asking the server…' };
            render();
            vscode.postMessage({ type, server, password: typed.get(server), storedAs: original.get(server) });
        };

        const type = el('select');
        type.id = 'd-type';
        TYPES.forEach(([value, label]) => {
            const option = el('option', '', label);
            option.value = value;
            option.selected = server.type === value;
            type.appendChild(option);
        });
        type.addEventListener('change', () => {
            // the port follows the type only while it is still the old type's usual one
            if (server.port === ports[server.type]) server.port = ports[type.value];
            server.type = type.value;
            result = null; render();
        });
        row('Type', type, null, 'd-type');
        if (server.type === 'ftp') {
            fields.append(el('span'), el('p', 'hint d-wide', 'Plain FTP sends the password and the files unencrypted. Use it only when the server offers nothing else.'));
        }

        const pair = el('span', 'd-pair d-wide');
        const port = input('number', String(server.port), (v) => { server.port = parseInt(v, 10) || ports[server.type]; }, 'd-port');
        port.min = '1';
        port.max = '65535';
        const portLabel = el('label', '', 'Port');
        portLabel.htmlFor = 'd-port';
        pair.append(input('text', server.host, (v) => { server.host = v.trim(); }, 'd-host'), portLabel, port);
        const hostLabel = el('label', '', 'Host');
        hostLabel.htmlFor = 'd-host';
        fields.append(hostLabel, pair);

        const user = input('text', server.user, (v) => { server.user = v.trim(); }, 'd-user');
        user.disabled = server.anonymous;
        row('User name', user, server.type === 'sftp' ? el('span') : check('Login as anonymous', server.anonymous, (v) => { server.anonymous = v; render(); }), 'd-user');

        if (!server.anonymous) {
            const password = input('password', typed.get(server) || '', (v) => { typed.set(server, v); }, 'd-password');
            password.autocomplete = 'off';
            row(server.type === 'sftp' && server.privateKey ? 'Key passphrase' : 'Password', password, null, 'd-password');
            const kept = stored[original.get(server)];
            fields.append(el('span'), el('p', 'hint d-wide', kept
                ? 'A password is saved in the system keychain. Leave this empty to keep it.'
                : 'Saved in the system keychain, never in the project file.'));
        }
        if (server.type === 'sftp') {
            row('Private key file', input('text', server.privateKey, (v) => { server.privateKey = v.trim(); }, 'd-key'), null, 'd-key');
            fields.append(el('span'), el('p', 'hint d-wide', 'For example ~/.ssh/id_ed25519. Leave empty to sign in with the password.'));
        }

        const test = el('span', 'd-wide');
        test.appendChild(button('Test Connection', '', () => testing('test')));
        fields.append(el('span'), test);

        row('Root path', input('text', server.rootPath, (v) => { server.rootPath = v.trim() || '/'; }, 'd-root'),
            button('Autodetect', '', () => testing('autodetect')), 'd-root');
        row('Web server URL', input('text', server.webUrl, (v) => { server.webUrl = v.trim(); }, 'd-web'),
            button('Open', '', () => vscode.postMessage({ type: 'openWeb', url: server.webUrl })), 'd-web');

        if (!server.anonymous && !server.user && server.type !== 'sftp') {
            fields.append(el('span'), el('p', 'd-note d-wide', 'User name is not specified.'));
        }
        if (result) {
            fields.append(el('span'), el('p', 'd-result' + (result.ok === true ? ' is-ok' : (result.ok === false ? ' is-error' : '')), result.text));
        }

        const advanced = el('details', 'd-advanced');
        advanced.open = advancedOpen;
        advanced.addEventListener('toggle', () => { advancedOpen = advanced.open; });
        advanced.appendChild(el('summary', '', 'Advanced'));
        advanced.appendChild(check('Show hidden files in Remote Host', server.showHidden, (v) => { server.showHidden = v; }));
        if (server.type === 'ftps') {
            advanced.appendChild(check('Trust any certificate (for a server reached by its IP address)', server.insecure, (v) => { server.insecure = v; }));
        }
        advanced.appendChild(check('When a commit deletes a file, delete it on the server too', server.deleteRemoved, (v) => { server.deleteRemoved = v; }));
        fields.appendChild(advanced);
        return fields;
    }

    function renderMappings(server) {
        const wrap = el('div');
        server.mappings.forEach((mapping, index) => {
            const block = el('div', 'd-mapping');
            [['local', 'Local path'], ['remote', 'Deployment path'], ['web', 'Web path']].forEach(([key, label], n) => {
                const id = 'd-map-' + index + '-' + key;
                const lab = el('label', '', label);
                lab.htmlFor = id;
                block.append(lab, input('text', mapping[key], (v) => { mapping[key] = v.trim(); }, id),
                    n === 0 && server.mappings.length > 1
                        ? iconButton('close', 'Remove mapping', () => { server.mappings.splice(index, 1); render(); })
                        : el('span'));
            });
            wrap.appendChild(block);
        });
        wrap.append(
            el('p', 'hint', 'Local path is relative to the project («.» is the whole project). Deployment path is relative to the server root path ('
                + server.rootPath + '). Web path is relative to the web server URL' + (server.webUrl ? ' (' + server.webUrl + ')' : '') + '.'),
            button('Add New Mapping', 'd-add', () => { server.mappings.push({ local: '', remote: '/', web: '/' }); render(); }));
        return wrap;
    }

    function renderExcluded(server) {
        const wrap = el('div');
        const table = el('div', 'd-table');
        server.excluded.forEach((entry, index) => {
            const line = el('div', 'd-table__row d-table__row--one');
            const field = input('text', entry, (v) => { server.excluded[index] = v.trim(); });
            field.setAttribute('aria-label', 'Excluded path');
            line.append(field, iconButton('close', 'Remove path', () => { server.excluded.splice(index, 1); render(); }));
            table.appendChild(line);
        });
        if (!server.excluded.length) {
            wrap.appendChild(el('p', 'dim', 'No excluded paths added.'));
        }
        wrap.append(table,
            button('Add excluded path', 'd-add', () => { server.excluded.push(''); render(); }),
            el('p', 'hint', 'Any matching file or folder, and everything inside it, is left out of uploads. Paths are relative to the project: «runtime», «docker/logs». The .git folder is always left out.'));
        return wrap;
    }

    function renderForm() {
        const section = el('section', 'd-form');
        const server = current();
        if (!server) {
            const empty = el('div', 'd-empty');
            empty.append(el('p', '', 'No servers in this project yet.'),
                button('Add server', 'btn--primary', () => {
                    cfg.servers.push(blank('Server'));
                    cfg.default = 'Server';
                    selected = 0; render();
                }));
            section.appendChild(empty);
            return section;
        }

        const head = el('div', 'd-form__head');
        const nameLabel = el('label', '', 'Name');
        const name = input('text', server.name, (v) => {
            const wasDefault = cfg.default === server.name;
            server.name = v;
            if (wasDefault) cfg.default = v;
            const label = app.querySelector('.d-list li.is-selected span:nth-child(2)');
            if (label) label.textContent = v || '(no name)';
        }, 'd-name');
        nameLabel.htmlFor = 'd-name';
        nameLabel.appendChild(name);
        head.append(nameLabel, check('Use as default', cfg.default === server.name, (v) => {
            cfg.default = v ? server.name : (cfg.servers.find((s) => s !== server) || server).name;
            render();
        }));

        const tabs = el('div', 'd-tabs');
        tabs.setAttribute('role', 'tablist');
        [['connection', 'Connection'], ['mappings', 'Mappings'], ['excluded', 'Excluded Paths']].forEach(([key, label]) => {
            const t = el('button', 'd-tab' + (tab === key ? ' is-active' : ''), label);
            t.type = 'button';
            t.setAttribute('role', 'tab');
            t.setAttribute('aria-selected', String(tab === key));
            t.addEventListener('click', () => { tab = key; render(); });
            tabs.appendChild(t);
        });

        section.append(head, tabs,
            tab === 'connection' ? renderConnection(server) : (tab === 'mappings' ? renderMappings(server) : renderExcluded(server)));
        return section;
    }

    function renderFoot() {
        const foot = el('footer', 'd-foot');
        foot.appendChild(el('span', 'd-foot__check dim', 'Uploading after a commit is chosen in the Commit panel, under the gear.'));
        if (error) foot.appendChild(el('span', 'd-foot__error', error));
        foot.append(
            button('OK', 'btn--primary', () => save(true)),
            button('Cancel', '', () => vscode.postMessage({ type: 'cancel' })),
            button('Apply', '', () => save(false)),
        );
        return foot;
    }

    function render() {
        app.textContent = '';
        app.append(renderList(), renderForm(), renderFoot());
    }

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (msg.type === 'config') {
            cfg = msg.config;
            stored = msg.stored;
            ports = msg.ports;
            cfg.servers.forEach((s) => original.set(s, s.name));
            selected = Math.min(selected, Math.max(0, cfg.servers.length - 1));
            error = '';
            render();
        } else if (msg.type === 'invalid') {
            error = msg.text;
            render();
        } else if (msg.type === 'tested') {
            result = { ok: msg.ok, text: msg.text };
            render();
        } else if (msg.type === 'autodetected') {
            if (msg.ok && current()) current().rootPath = msg.path;
            result = { ok: msg.ok, text: msg.text };
            render();
        }
    });

    render();
    vscode.postMessage({ type: 'ready' });
})();
