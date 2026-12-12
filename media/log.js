// The Git panel's Log page: branches on the left, commits in the middle, the
// selected commit's files and message on the right. The extension runs git;
// this page keeps the filters, the selection and draws the graph.
(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const { el, icon, iconButton, fileIcon, count, buildTree, filesUnder, sash } = window.DispatchUI;
    const post = (type, data) => vscode.postMessage({ type, ...data });

    const ROW = 24;      // height of a commit row
    const LANE = 12;     // width of one line of the graph
    const COLOURS = ['--vscode-charts-blue', '--vscode-charts-orange', '--vscode-charts-green', '--vscode-charts-purple', '--vscode-charts-red', '--vscode-charts-yellow'];
    const SINCE = [['', 'Date'], ['24 hours ago', 'Last 24 hours'], ['7 days ago', 'Last 7 days'], ['30 days ago', 'Last 30 days'], ['1 year ago', 'Last year']];
    const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });

    let refs = null;
    let commits = [];
    let more = false;
    let loading = false;
    let request = 0;
    let selected = '';
    let details = null;
    const filters = { text: '', branch: '', author: '', since: '', path: '' };
    const collapsed = new Set();
    const saved = vscode.getState() || {};
    // the widths of the branch column and of the details column, and the height of the message
    const sizes = { side: saved.side || 220, pane: saved.pane || 320, message: saved.message || 0 };
    /** @type {Set<string>} files picked in the selected commit's tree */
    const picked = new Set();
    let anchor = '';

    // ── Skeleton ─────────────────────────────────────────────────────────
    const side = el('aside', 'g-side');
    const refFilter = el('input');
    refFilter.type = 'text';
    refFilter.placeholder = 'Branch or tag';
    refFilter.setAttribute('aria-label', 'Branch or tag');
    const refTree = el('div', 'g-tree');
    side.append(refFilter, refTree);

    const main = el('section', 'g-main');
    const bar = el('div', 'g-bar');
    const field = (placeholder, key, className) => {
        const input = el('input', className);
        input.type = 'text';
        input.placeholder = placeholder;
        input.setAttribute('aria-label', placeholder);
        let timer;
        input.addEventListener('input', () => {
            clearTimeout(timer);
            timer = setTimeout(() => { filters[key] = input.value.trim(); reload(); }, 350);
        });
        return input;
    };
    const branchSelect = el('select');
    branchSelect.setAttribute('aria-label', 'Branch');
    branchSelect.addEventListener('change', () => { filters.branch = branchSelect.value; renderRefs(); reload(); });
    const sinceSelect = el('select');
    sinceSelect.setAttribute('aria-label', 'Date');
    SINCE.forEach(([value, label]) => {
        const option = el('option', '', label);
        option.value = value;
        sinceSelect.appendChild(option);
    });
    sinceSelect.addEventListener('change', () => { filters.since = sinceSelect.value; reload(); });
    const actions = el('span', 'g-bar__actions');
    actions.append(
        iconButton('refresh', 'Refresh', () => { post('refs'); reload(); }),
        iconButton('repo-fetch', 'Fetch', () => post('fetch')),
        iconButton('repo-pull', 'Pull', () => post('pull')),
        iconButton('repo-push', 'Push', () => post('push')),
        iconButton('repo-clone', 'Clone Repository…', () => post('clone')),
    );
    bar.append(field('Text or hash', 'text', 'g-bar__text'), branchSelect, field('User', 'author', 'g-bar__small'), sinceSelect, field('Paths', 'path', 'g-bar__small'), actions);
    const list = el('div', 'g-list');
    list.setAttribute('role', 'listbox');
    list.tabIndex = 0;
    main.append(bar, list);

    const pane = el('aside', 'g-details');
    const context = el('div', 'c-menu c-context');
    context.hidden = true;
    const keep = () => vscode.setState({ side: sizes.side, pane: sizes.pane, message: sizes.message });
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, Math.max(lo, hi)));
    // the widths you set are kept as they are; a narrow panel only shows them narrower for now
    function applySizes() {
        const room = app.clientWidth || window.innerWidth;
        const side = clamp(sizes.side, 140, room - 460);
        const paneWidth = clamp(sizes.pane, 200, room - side - 260);
        app.style.gridTemplateColumns = side + 'px 4px minmax(0, 1fr) 4px ' + paneWidth + 'px';
    }
    const sideSash = sash('x', (x) => {
        sizes.side = clamp(x - app.getBoundingClientRect().left, 140, app.clientWidth - sizes.pane - 260);
        applySizes();
    }, keep, () => { sizes.side = 220; applySizes(); keep(); });
    const paneSash = sash('x', (x) => {
        sizes.pane = clamp(app.getBoundingClientRect().right - x, 200, app.clientWidth - sizes.side - 260);
        applySizes();
    }, keep, () => { sizes.pane = 320; applySizes(); keep(); });
    app.append(side, sideSash, main, paneSash, pane, context);
    window.addEventListener('resize', applySizes);

    // ── Right-click menu ─────────────────────────────────────────────────
    function menu(event, entries) {
        event.preventDefault();
        context.textContent = '';
        for (const [label, action] of entries) {
            const item = el('button', 'c-menu__item', label);
            item.type = 'button';
            item.addEventListener('click', () => { context.hidden = true; action(); });
            context.appendChild(item);
        }
        context.hidden = false;
        const box = context.getBoundingClientRect();
        context.style.left = Math.max(4, Math.min(event.clientX, window.innerWidth - box.width - 4)) + 'px';
        context.style.top = Math.max(4, Math.min(event.clientY, window.innerHeight - box.height - 4)) + 'px';
    }
    document.addEventListener('click', (e) => { if (!context.contains(e.target)) context.hidden = true; });
    // the editor's own Cut / Copy / Paste menu only makes sense in the text boxes
    document.addEventListener('contextmenu', (e) => {
        if (!(e.target instanceof Element) || !e.target.closest('input[type="text"]')) e.preventDefault();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') context.hidden = true; });

    // ── Branches ─────────────────────────────────────────────────────────
    function refRow(label, ref, depth, options = {}) {
        const row = el('div', 'g-ref' + (filters.branch === ref && ref ? ' is-selected' : ''));
        row.style.paddingLeft = (8 + depth * 14) + 'px';
        row.append(icon(options.icon || 'git-branch'), el('span', options.current ? 'g-ref__current' : '', label));
        row.title = ref;
        row.addEventListener('click', () => {
            filters.branch = filters.branch === ref ? '' : ref;
            branchSelect.value = filters.branch;
            renderRefs();
            reload();
        });
        if (!options.plain) {
            row.addEventListener('dblclick', () => post('checkout', { ref: options.checkout || ref }));
            row.addEventListener('contextmenu', (e) => menu(e, [
                ['Checkout', () => post('checkout', { ref: options.checkout || ref })],
                ['New Branch from ' + label + '…', () => post('branch', { from: ref, label })],
                ['Copy Name', () => post('copy', { text: label })],
            ]));
        }
        return row;
    }

    function folder(label, key, depth, children) {
        const head = el('div', 'g-ref g-ref--folder');
        head.style.paddingLeft = (8 + depth * 14) + 'px';
        head.append(icon(collapsed.has(key) ? 'chevron-right' : 'chevron-down'), el('span', '', label));
        head.addEventListener('click', () => { collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key); renderRefs(); });
        refTree.appendChild(head);
        if (!collapsed.has(key)) children();
    }

    function renderRefs() {
        refTree.textContent = '';
        if (!refs) {
            refTree.appendChild(el('p', 'c-empty', 'This folder is not a Git repository.'));
            return;
        }
        const wanted = refFilter.value.trim().toLowerCase();
        const match = (name) => !wanted || name.toLowerCase().includes(wanted);
        refTree.appendChild(refRow('HEAD (Current Branch)', 'HEAD', 0, { icon: 'target', plain: true }));
        folder('Local', 'local', 0, () => refs.local.filter((b) => match(b.name)).forEach((b) => {
            refTree.appendChild(refRow(b.name, b.name, 1, { current: b.name === refs.current, icon: b.name === refs.current ? 'tag' : 'git-branch' }));
        }));
        folder('Remote', 'remote', 0, () => Object.keys(refs.remotes).sort().forEach((remote) => {
            folder(remote, 'remote:' + remote, 1, () => refs.remotes[remote].filter(match).forEach((name) => {
                // checking out a remote branch by its short name makes the local branch that tracks it
                refTree.appendChild(refRow(name, remote + '/' + name, 2, { checkout: name }));
            }));
        }));
        if (refs.tags.length) {
            folder('Tags', 'tags', 0, () => refs.tags.filter(match).forEach((name) => refTree.appendChild(refRow(name, name, 1, { icon: 'tag' }))));
        }

        const keep = filters.branch;
        branchSelect.textContent = '';
        [['', 'Branch: All'], ['HEAD', 'HEAD'], ...refs.local.map((b) => [b.name, b.name]),
            ...Object.keys(refs.remotes).flatMap((r) => refs.remotes[r].map((n) => [r + '/' + n, r + '/' + n]))].forEach(([value, label]) => {
            const option = el('option', '', label);
            option.value = value;
            option.selected = value === keep;
            branchSelect.appendChild(option);
        });
    }
    refFilter.addEventListener('input', renderRefs);

    // ── The graph ────────────────────────────────────────────────────────
    // Each line of history keeps a column. A commit sits in the column that was
    // waiting for it; its first parent carries on there and other parents take
    // (or join) other columns.
    function layout(items) {
        let lanes = [];
        return items.map((commit) => {
            const before = lanes.slice();
            let col = lanes.indexOf(commit.hash);
            const fresh = col === -1;
            if (fresh) {
                col = lanes.indexOf(null);
                if (col === -1) col = lanes.length;
            }
            const joining = [];
            lanes.forEach((hash, i) => { if (hash === commit.hash && i !== col) { joining.push(i); lanes[i] = null; } });
            lanes[col] = null;
            const out = [];
            commit.parents.forEach((parent, n) => {
                let to = lanes.indexOf(parent);
                if (to === -1) {
                    to = n === 0 ? col : lanes.indexOf(null);
                    if (to === -1) to = lanes.length;
                    lanes[to] = parent;
                }
                out.push(to);
            });
            while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
            const through = [];
            before.forEach((hash, i) => { if (hash && i !== col && !joining.includes(i) && lanes[i] === hash) through.push(i); });
            return { col, fresh, joining, out, through, width: Math.max(before.length, lanes.length, col + 1) };
        });
    }

    const SVG = 'http://www.w3.org/2000/svg';
    const colour = (i) => 'var(' + COLOURS[i % COLOURS.length] + ', var(--vscode-foreground))';
    function graph(row, lanes) {
        const svg = document.createElementNS(SVG, 'svg');
        svg.setAttribute('class', 'g-graph');
        svg.setAttribute('width', String(lanes * LANE + 6));
        svg.setAttribute('height', String(ROW));
        const x = (i) => i * LANE + LANE / 2 + 2;
        const mid = ROW / 2;
        const line = (d, i) => {
            const p = document.createElementNS(SVG, 'path');
            p.setAttribute('d', d);
            p.setAttribute('fill', 'none');
            p.setAttribute('stroke', colour(i));
            p.setAttribute('stroke-width', '1.6');
            svg.appendChild(p);
        };
        row.through.forEach((i) => line('M' + x(i) + ' 0V' + ROW, i));
        if (!row.fresh) line('M' + x(row.col) + ' 0V' + mid, row.col);
        row.joining.forEach((i) => line('M' + x(i) + ' 0C' + x(i) + ' ' + mid + ' ' + x(row.col) + ' 0 ' + x(row.col) + ' ' + mid, i));
        row.out.forEach((to) => {
            if (to === row.col) line('M' + x(to) + ' ' + mid + 'V' + ROW, to);
            else line('M' + x(row.col) + ' ' + mid + 'C' + x(row.col) + ' ' + ROW + ' ' + x(to) + ' ' + mid + ' ' + x(to) + ' ' + ROW, to);
        });
        const dot = document.createElementNS(SVG, 'circle');
        dot.setAttribute('cx', String(x(row.col)));
        dot.setAttribute('cy', String(mid));
        dot.setAttribute('r', '3.4');
        dot.setAttribute('fill', colour(row.col));
        svg.appendChild(dot);
        return svg;
    }

    // ── Commits ──────────────────────────────────────────────────────────
    const filtered = () => Boolean(filters.text || filters.author || filters.since || filters.path);

    function renderList() {
        list.textContent = '';
        if (!commits.length) {
            list.appendChild(el('p', 'c-empty', loading ? 'Loading…' : (refs ? 'No commits match.' : '')));
            return;
        }
        // with a filter on, commits are no longer neighbours: the lines between them would lie
        const rows = filtered() ? commits.map(() => ({ col: 0, fresh: true, joining: [], out: [], through: [], width: 1 })) : layout(commits);
        const lanes = Math.min(10, rows.reduce((max, r) => Math.max(max, r.width), 1));
        commits.forEach((commit, index) => {
            const row = el('div', 'g-row' + (commit.hash === selected ? ' is-selected' : ''));
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', String(commit.hash === selected));
            row.appendChild(graph(rows[index], lanes));
            row.appendChild(el('span', 'g-row__subject', commit.subject));
            const badges = el('span', 'g-row__refs');
            commit.refs.forEach((ref) => badges.appendChild(el('span', 'g-badge' + (ref.startsWith('tag: ') ? ' g-badge--tag' : ''), ref.replace(/^HEAD -> /, '').replace(/^tag: /, ''))));
            row.append(badges, el('span', 'g-row__author', commit.author), el('span', 'g-row__date dim', dateFormat.format(new Date(commit.time))));
            row.title = commit.hash;
            row.addEventListener('click', () => select(commit.hash));
            row.addEventListener('contextmenu', (e) => {
                select(commit.hash);
                const entries = [
                    ['Copy Revision Number', () => post('copy', { text: commit.hash })],
                    ['Checkout Revision', () => post('checkout', { ref: commit.hash })],
                    ['New Branch from Here…', () => post('branch', { from: commit.hash, label: commit.hash.slice(0, 8) })],
                ];
                if (refs && refs.server) entries.push(['Upload This Commit to ' + refs.server, () => post('upload', { hash: commit.hash })]);
                menu(e, entries);
            });
            list.appendChild(row);
        });
        if (more) list.appendChild(el('p', 'c-empty', 'Scroll for older commits…'));
    }

    function select(hash) {
        if (selected === hash) return;
        selected = hash;
        details = null;
        picked.clear();
        anchor = '';
        list.querySelectorAll('.g-row').forEach((row) => row.classList.toggle('is-selected', row.title === hash));
        renderDetails();
        post('show', { hash });
    }

    function reload() {
        commits = [];
        more = false;
        load(0);
    }

    function load(skip) {
        loading = true;
        request += 1;
        if (!skip) renderList();
        post('load', { filters, skip, request });
    }

    list.addEventListener('scroll', () => {
        if (more && !loading && list.scrollTop + list.clientHeight > list.scrollHeight - ROW * 8) load(commits.length);
    });
    list.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        e.preventDefault();
        const index = commits.findIndex((c) => c.hash === selected) + (e.key === 'ArrowDown' ? 1 : -1);
        if (commits[index]) {
            select(commits[index].hash);
            const row = list.children[index];
            if (row) row.scrollIntoView({ block: 'nearest' });
        }
    });

    // ── The selected commit ──────────────────────────────────────────────
    /** The files of the commit in the order the tree shows them, for a Shift range. */
    const visibleFiles = () => [...pane.querySelectorAll('.c-row[data-path]')].map((row) => row.dataset.path);
    const fileOf = (p) => details.files.find((f) => f.path === p);
    const diffOf = (file) => post('diff', { hash: details.hash, path: file.path, from: file.from });

    function pick(file, event) {
        if (event.shiftKey && anchor) {
            const order = visibleFiles();
            const [a, b] = [order.indexOf(anchor), order.indexOf(file.path)].sort((x, y) => x - y);
            if (!(event.metaKey || event.ctrlKey)) picked.clear();
            order.slice(a, b + 1).forEach((p) => picked.add(p));
        } else if (event.metaKey || event.ctrlKey) {
            picked.has(file.path) ? picked.delete(file.path) : picked.add(file.path);
            anchor = file.path;
        } else {
            picked.clear();
            picked.add(file.path);
            anchor = file.path;
        }
        paintPicked();
    }
    function paintPicked() {
        pane.querySelectorAll('.c-row[data-path]').forEach((row) => row.classList.toggle('is-picked', picked.has(row.dataset.path)));
    }

    /** The right-click menu for some files of the commit: what can be done with them. */
    function filesMenu(event, files) {
        const sendable = files.filter((f) => f.status !== 'D');
        const entries = [];
        if (files.length === 1) entries.push(['Show Diff', () => diffOf(files[0])]);
        if (refs && refs.server && sendable.length) {
            const label = sendable.length === 1 ? 'Upload the Current File to ' : 'Upload the Current ' + sendable.length + ' Files to ';
            entries.push([label + refs.server, () => post('uploadFiles', { paths: sendable.map((f) => f.path) })]);
        }
        entries.push([files.length === 1 ? 'Copy Path' : 'Copy Paths', () => post('copy', { text: files.map((f) => f.path).join('\n') })]);
        menu(event, entries);
    }

    function renderFiles(node, depth, box) {
        [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name)).forEach((dir) => {
            const key = 'f:' + dir.path;
            const row = el('div', 'c-dir');
            row.style.paddingLeft = (8 + depth * 16) + 'px';
            row.append(icon(collapsed.has(key) ? 'chevron-right' : 'chevron-down'), icon('folder'), el('span', '', dir.name), el('span', 'dim', count(filesUnder(dir).length)));
            row.addEventListener('click', () => { collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key); renderDetails(); });
            // a right click on a folder offers everything under it
            row.addEventListener('contextmenu', (e) => {
                const files = filesUnder(dir);
                picked.clear();
                files.forEach((f) => picked.add(f.path));
                paintPicked();
                filesMenu(e, files);
            });
            box.appendChild(row);
            if (!collapsed.has(key)) renderFiles(dir, depth + 1, box);
        });
        node.files.forEach((file) => {
            const row = el('div', 'c-row c-row--' + (file.kept ? 'K' : file.status) + (picked.has(file.path) ? ' is-picked' : ''));
            row.dataset.path = file.path;
            row.style.paddingLeft = (8 + depth * 16 + 16) + 'px';
            row.title = (file.from ? file.from + ' → ' + file.path : file.path) + '\nDouble click to see the diff. Cmd or Shift click to pick several.'
                + (file.kept ? '\nRemoved from Git by this commit; the file is still on disk.' : '');
            row.append(fileIcon(file.name), el('span', 'c-row__name', file.name));
            if (file.kept) row.appendChild(el('span', 'c-row__tag', 'kept on disk'));
            row.addEventListener('click', (e) => pick(file, e));
            row.addEventListener('dblclick', () => diffOf(file));
            row.addEventListener('contextmenu', (e) => {
                if (!picked.has(file.path)) pick(file, { shiftKey: false, metaKey: false, ctrlKey: false });
                filesMenu(e, [...picked].map(fileOf).filter(Boolean));
            });
            box.appendChild(row);
        });
    }

    function renderDetails() {
        pane.textContent = '';
        if (!selected) {
            pane.appendChild(el('p', 'c-empty', 'Select a commit to see what it changed.'));
            return;
        }
        if (!details) {
            pane.appendChild(el('p', 'c-empty', 'Loading…'));
            return;
        }
        const files = el('div', 'g-files');
        files.tabIndex = 0;
        files.setAttribute('aria-label', 'Files of the commit');
        files.addEventListener('keydown', (e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
                e.preventDefault();
                details.files.forEach((f) => picked.add(f.path));
                paintPicked();
            } else if (e.key === 'Enter' && picked.size === 1) {
                diffOf(fileOf([...picked][0]));
            }
        });
        renderFiles(buildTree(details.files), 0, files);
        if (!details.files.length) files.appendChild(el('p', 'c-empty', 'No files changed.'));
        const text = el('div', 'g-message');
        const [subject, ...rest] = details.message.split('\n');
        text.append(el('p', 'g-message__subject', subject), el('pre', 'g-message__body', rest.join('\n').trim()));
        const meta = el('p', 'g-message__meta dim');
        const hash = el('button', 'g-hash', details.hash.slice(0, 8));
        hash.type = 'button';
        hash.title = 'Copy the full revision number';
        hash.addEventListener('click', () => post('copy', { text: details.hash }));
        meta.append(hash, document.createTextNode(' ' + details.author + ' <' + details.email + '> on ' + dateFormat.format(new Date(details.time))));
        text.appendChild(meta);
        if (sizes.message) text.style.flex = '0 0 ' + sizes.message + 'px';
        const bar = sash('y', (y) => {
            const box = pane.getBoundingClientRect();
            sizes.message = Math.max(60, Math.min(box.bottom - y, box.height - 80));
            text.style.flex = '0 0 ' + sizes.message + 'px';
        }, keep, () => { sizes.message = 0; text.style.flex = ''; keep(); });
        pane.append(files, bar, text);
    }

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (msg.type === 'refs') {
            refs = msg.refs;
            renderRefs();
            if (!commits.length) reload();
        } else if (msg.type === 'commits') {
            if (msg.request !== request) return;   // an answer to an older question
            loading = false;
            commits = msg.skip ? [...commits, ...msg.items] : msg.items;
            more = msg.more;
            renderList();
        } else if (msg.type === 'details') {
            if (msg.details && msg.details.hash === selected) {
                details = msg.details;
                renderDetails();
            }
        } else if (msg.type === 'changed') {
            post('refs');
            reload();
        } else if (msg.type === 'failed') {
            loading = false;
        }
    });

    applySizes();
    renderRefs();
    renderList();
    renderDetails();
    post('ready');
})();
