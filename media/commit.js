// The Commit panel's page. The extension sends the changed files and the
// settings; this page keeps what is ticked, what is folded, the message and
// Amend, and asks the extension to commit, to roll back, to move files between
// changelists, to stage or unstage, or to have Claude write the message.
// Two ways of working, chosen under the eye button:
//   • checkboxes and changelists (the default): a commit takes the ticked files;
//   • git's staging area: «Staged» and «Unstaged», a commit takes what is staged.
// Names and paths are always set as text, never as HTML.
(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const saved = vscode.getState() || {};

    let state = {
        hasRepo: false, branch: '', changes: [], lists: [], staging: false, staged: [], unstaged: [],
        servers: [], uploadTo: '', uploadAlways: true, options: { author: '', signoff: false }, history: [], busy: false,
    };
    const checked = new Set(saved.checked || []);
    const collapsed = new Set(saved.collapsed || ['g:unversioned']);
    let byDirectory = saved.byDirectory !== false;
    let formHeight = saved.formHeight || 0;
    let selected = '';
    let generating = false;
    /** @type {string[]} what was in the box before Claude or the history replaced it */
    const drafts = [];
    const { el, icon, iconButton, fileIcon, count, buildTree, filesUnder } = window.DispatchUI;
    const post = (type, data) => vscode.postMessage({ type, ...data });

    // ── Built once ───────────────────────────────────────────────────────
    const toolbar = el('div', 'c-toolbar');
    const rollback = iconButton('discard', 'Rollback the ticked files…', () => {
        const paths = pathsOf(ticked().filter((c) => c.group === 'changes'));
        if (paths.length) post('rollback', { paths });
    });
    const ignoreTicked = iconButton('diff-ignored', 'Add the ticked files to .gitignore', () => {
        const paths = ticked().map((c) => c.path);
        if (paths.length) post('ignore', { paths });
    });
    const diff = iconButton('diff', 'Show diff', () => {
        const all = state.staging ? [...state.staged, ...state.unstaged] : state.changes;
        const target = selected || (ticked()[0] || all[0] || {}).path;
        if (target) post('open', { path: target });
    });
    const uploadTicked = iconButton('cloud-upload', 'Upload the ticked files', () => {
        const paths = ticked().map((c) => c.path);
        if (paths.length) post('uploadFiles', { paths, server: target() });
    });
    const newList = iconButton('add', 'New changelist…', () => post('list.new', { paths: [] }));
    const viewWrap = el('span', 'c-anchor');
    const viewButton = iconButton('eye', 'View options', (e) => { e.stopPropagation(); renderView(); toggleMenu(viewMenu); });
    const viewMenu = el('div', 'c-menu');
    viewMenu.hidden = true;
    viewWrap.append(viewButton, viewMenu);
    const branch = el('span', 'c-toolbar__branch dim');
    toolbar.append(
        iconButton('refresh', 'Refresh', () => post('refresh')),
        rollback, ignoreTicked, diff, uploadTicked, newList, viewWrap,
        iconButton('expand-all', 'Expand all', () => { collapsed.clear(); persist(); renderTree(); }),
        iconButton('collapse-all', 'Collapse all', () => { groups().forEach((g) => collapsed.add('g:' + g.key)); persist(); renderTree(); }),
        branch,
    );

    const tree = el('div', 'c-tree');
    tree.setAttribute('role', 'tree');

    // the bar between the files and the message: drag it to give the message more or less room
    const sash = el('div', 'c-sash');
    sash.setAttribute('role', 'separator');
    sash.setAttribute('aria-orientation', 'horizontal');
    sash.title = 'Drag to resize the message area';

    const form = el('div', 'c-form');
    const head = el('div', 'c-form__head');
    const amendLabel = el('label', 'c-check');
    const amend = el('input');
    amend.type = 'checkbox';
    amendLabel.append(amend, document.createTextNode('Amend'));
    const historyWrap = el('span', 'c-anchor c-form__tools');
    const historyButton = iconButton('history', 'Commit message history', (e) => { e.stopPropagation(); renderHistory(); toggleMenu(historyMenu); });
    const historyMenu = el('div', 'c-menu c-menu--right');
    historyMenu.hidden = true;
    // «Claude · Haiku» writes the message; the arrow beside it picks the model
    const MODELS = [
        ['haiku', 'Haiku', 'Lightest on your usage. Good for most changes.'],
        ['sonnet', 'Sonnet', 'Reads a large change more carefully.'],
        ['opus', 'Opus', 'The most thorough, and the heaviest on your usage.'],
    ];
    const modelName = (id) => (MODELS.find((m) => m[0] === id) || [id, id])[1];
    const claudeWrap = el('span', 'c-split c-anchor');
    const generate = el('button', 'btn c-generate');
    generate.type = 'button';
    const generateIcon = icon('sparkle');
    const generateLabel = el('span', '', 'Claude');
    generate.append(generateIcon, generateLabel);
    const modelButton = el('button', 'btn c-split__arrow');
    modelButton.type = 'button';
    modelButton.title = 'Choose the Claude model';
    modelButton.setAttribute('aria-label', 'Choose the Claude model');
    modelButton.setAttribute('aria-haspopup', 'menu');
    modelButton.appendChild(icon('chevron-down'));
    const modelMenu = el('div', 'c-menu c-menu--right c-models');
    modelMenu.hidden = true;
    modelButton.addEventListener('click', (e) => { e.stopPropagation(); renderModels(); toggleMenu(modelMenu); });
    claudeWrap.append(generate, modelButton, modelMenu);
    historyWrap.append(historyButton, claudeWrap, historyMenu);
    head.append(amendLabel, historyWrap);

    const message = el('textarea');
    message.placeholder = 'Commit Message';
    message.setAttribute('aria-label', 'Commit message');
    message.value = saved.message || '';

    const after = el('p', 'c-after dim');
    const buttons = el('div', 'c-buttons');
    const commit = el('button', 'btn btn--primary', 'Commit');
    commit.type = 'button';
    const commitPush = el('button', 'btn', 'Commit and Push…');
    commitPush.type = 'button';
    const optionsWrap = el('span', 'c-anchor c-buttons__gear');
    const optionsButton = iconButton('settings-gear', 'Commit options', (e) => { e.stopPropagation(); renderOptions(); toggleMenu(optionsMenu); });
    const optionsMenu = el('div', 'c-menu c-menu--right c-menu--up c-options');
    optionsMenu.hidden = true;
    optionsWrap.append(optionsButton, optionsMenu);
    buttons.append(commit, commitPush, optionsWrap);
    const reasonLine = el('p', 'c-reason');
    reasonLine.setAttribute('role', 'status');
    form.append(head, message, after, reasonLine, buttons);

    // the menu a right click opens, placed at the pointer
    const context = el('div', 'c-menu c-context');
    context.hidden = true;
    app.append(toolbar, tree, sash, form, context);

    // ── Resizing the message area ────────────────────────────────────────
    function applyHeight() {
        if (!formHeight) return;
        const limit = Math.max(160, app.clientHeight - 140);
        form.style.flex = '0 0 ' + Math.min(Math.max(formHeight, 160), limit) + 'px';
    }
    sash.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        sash.setPointerCapture(e.pointerId);
        sash.classList.add('is-active');
        const move = (ev) => {
            formHeight = app.getBoundingClientRect().bottom - ev.clientY;
            applyHeight();
        };
        const stop = () => {
            sash.classList.remove('is-active');
            sash.removeEventListener('pointermove', move);
            sash.removeEventListener('pointerup', stop);
            persist();
        };
        sash.addEventListener('pointermove', move);
        sash.addEventListener('pointerup', stop);
    });
    sash.addEventListener('dblclick', () => { formHeight = 0; form.style.flex = ''; persist(); });
    window.addEventListener('resize', applyHeight);

    // ── Menus ────────────────────────────────────────────────────────────
    const menus = [viewMenu, historyMenu, optionsMenu, modelMenu, context];
    function toggleMenu(menu) {
        const open = menu.hidden;
        menus.forEach((m) => { m.hidden = true; });
        menu.hidden = !open;
    }
    document.addEventListener('click', (e) => {
        if (!menus.some((m) => m.contains(e.target))) menus.forEach((m) => { m.hidden = true; });
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') menus.forEach((m) => { m.hidden = true; }); });

    document.addEventListener('contextmenu', (e) => {
        if (!(e.target instanceof Element) || !e.target.closest('textarea, input[type="text"]')) e.preventDefault();
        // a right click that reaches here was not on a file, a folder or a list: nothing to offer
        context.hidden = true;
    });

    const menuItem = (label, on, onClick) => {
        const item = el('button', 'c-menu__item');
        item.type = 'button';
        item.setAttribute('role', on === null ? 'menuitem' : 'menuitemcheckbox');
        if (on !== null) item.setAttribute('aria-checked', String(on));
        item.append(el('span', 'c-menu__tick' + (on ? ' codicon codicon-check' : '')), el('span', '', label));
        item.addEventListener('click', onClick);
        return item;
    };

    function renderView() {
        viewMenu.textContent = '';
        viewMenu.append(
            el('p', 'c-menu__title', 'Group By'),
            menuItem('Directory', byDirectory, () => { byDirectory = !byDirectory; persist(); renderView(); renderTree(); }),
            el('p', 'c-menu__title', 'Commit'),
            menuItem('Use git staging area', state.staging, () => { viewMenu.hidden = true; post('staging', { value: !state.staging }); }),
        );
    }

    function renderModels() {
        modelMenu.textContent = '';
        modelMenu.appendChild(el('p', 'c-menu__title', 'Model that writes the message'));
        for (const [id, name, note] of MODELS) {
            const item = menuItem(name, state.model === id, () => {
                modelMenu.hidden = true;
                state.model = id;
                renderControls();
                post('model', { value: id });
            });
            item.title = note;
            item.appendChild(el('span', 'c-menu__note dim', note));
            modelMenu.appendChild(item);
        }
        if (!MODELS.some((m) => m[0] === state.model)) {
            modelMenu.appendChild(el('p', 'c-menu__title', 'Set in settings: ' + state.model));
        }
    }

    function renderHistory() {
        historyMenu.textContent = '';
        const entries = [...drafts.map((m) => ['Draft', m]), ...state.history.map((m) => ['', m])];
        if (!entries.length) {
            historyMenu.appendChild(el('p', 'c-menu__title', 'No earlier messages in this project yet.'));
            return;
        }
        historyMenu.appendChild(el('p', 'c-menu__title', 'Earlier messages'));
        for (const [tag, text] of entries) {
            const item = el('button', 'c-menu__item c-menu__item--text');
            item.type = 'button';
            item.title = text;
            item.textContent = (tag ? tag + ': ' : '') + text.split('\n')[0];
            item.addEventListener('click', () => { setMessage(text); historyMenu.hidden = true; });
            historyMenu.appendChild(item);
        }
    }

    function renderOptions() {
        optionsMenu.textContent = '';
        const author = el('input');
        author.type = 'text';
        author.id = 'c-author';
        author.placeholder = 'Name <email>';
        author.value = state.options.author;
        const signoff = el('input');
        signoff.type = 'checkbox';
        signoff.checked = state.options.signoff;
        const authorError = el('p', 'c-field-error');
        authorError.hidden = true;
        const todo = el('input');
        todo.type = 'checkbox';
        todo.checked = Boolean(state.options.checkTodo);
        const before = el('input');
        before.type = 'text';
        before.id = 'c-before';
        before.placeholder = 'Command';
        before.value = state.options.beforeCommit || '';
        before.spellcheck = false;
        const sendOptions = () => {
            const typed = author.value.trim();
            const ok = !typed || /^[^<>]+\s<[^<>\s@]+@[^<>\s]+>$/.test(typed);
            authorError.hidden = ok;
            authorError.textContent = ok ? '' : 'Write it as «Name <email>». Until then the last valid author is kept.';
            author.setAttribute('aria-invalid', String(!ok));
            if (!ok) return;
            state.options = { author: typed, signoff: signoff.checked, checkTodo: todo.checked, beforeCommit: before.value.trim() };
            post('options', state.options);
        };
        author.addEventListener('change', sendOptions);
        signoff.addEventListener('change', sendOptions);
        todo.addEventListener('change', sendOptions);
        before.addEventListener('change', sendOptions);
        const authorLabel = el('label', 'c-options__row', 'Author');
        authorLabel.htmlFor = 'c-author';
        authorLabel.append(author, authorError);
        const signLabel = el('label', 'c-check');
        signLabel.append(signoff, document.createTextNode('Sign-off commit'));

        const target = el('select');
        target.id = 'c-upload';
        [['', 'None'], ...state.servers.map((s) => [s, s])].forEach(([value, label]) => {
            const option = el('option', '', label);
            option.value = value;
            option.selected = state.uploadTo === value;
            target.appendChild(option);
        });
        const always = el('input');
        always.type = 'checkbox';
        always.checked = state.uploadAlways;
        const sendUpload = () => {
            state.uploadTo = target.value;
            state.uploadAlways = always.checked;
            renderControls();
            post('upload', { to: target.value, always: always.checked });
        };
        target.addEventListener('change', sendUpload);
        always.addEventListener('change', sendUpload);
        const targetLabel = el('label', 'c-options__row', 'Upload files to');
        targetLabel.htmlFor = 'c-upload';
        const targetLine = el('span', 'c-options__line');
        targetLine.append(target, iconButton('ellipsis', 'Deployment…', () => post('settings')));
        targetLabel.appendChild(targetLine);
        const alwaysLabel = el('label', 'c-check');
        alwaysLabel.append(always, document.createTextNode('Always use selected server'));

        const todoLabel = el('label', 'c-check');
        todoLabel.append(todo, document.createTextNode('Check TODO'));
        const beforeLabel = el('label', 'c-options__row', 'Run before commit');
        beforeLabel.htmlFor = 'c-before';
        beforeLabel.append(before, el('span', 'hint', 'In the project folder, for example a build that compiles the styles. If it fails, nothing is committed.'));

        const prompt = el('textarea');
        prompt.id = 'c-prompt';
        prompt.rows = 3;
        prompt.placeholder = 'Prompt';
        prompt.value = state.prompt || '';
        prompt.addEventListener('change', () => { state.prompt = prompt.value.trim(); post('prompt', { value: prompt.value }); });
        const promptLabel = el('label', 'c-options__row', 'Prompt for the message');
        promptLabel.htmlFor = 'c-prompt';
        promptLabel.append(prompt, el('span', 'hint', 'Added to what Claude is told, for every project. $GIT_BRANCH_NAME becomes the branch.'));

        optionsMenu.append(
            el('p', 'c-menu__title', 'Git'), authorLabel, signLabel,
            el('p', 'c-menu__title', 'Commit Checks'), todoLabel, el('span', 'hint c-options__hint', 'Asks before committing a change that adds a TODO or FIXME.'), beforeLabel,
            el('p', 'c-menu__title', 'After Commit'), targetLabel, alwaysLabel,
            el('p', 'c-menu__title', 'Claude'), promptLabel);
    }

    /** Opens the right-click menu at the pointer with these entries ([label, action] or a title string). */
    function openContext(event, entries) {
        event.preventDefault();
        event.stopPropagation();
        context.textContent = '';
        for (const entry of entries) {
            if (typeof entry === 'string') {
                context.appendChild(el('p', 'c-menu__title', entry));
            } else {
                context.appendChild(menuItem(entry[0], entry[2] === undefined ? null : entry[2], () => { context.hidden = true; entry[1](); }));
            }
        }
        menus.forEach((m) => { m.hidden = true; });
        context.hidden = false;
        const box = context.getBoundingClientRect();
        context.style.left = Math.max(4, Math.min(event.clientX, window.innerWidth - box.width - 4)) + 'px';
        context.style.top = Math.max(4, Math.min(event.clientY, window.innerHeight - box.height - 4)) + 'px';
    }

    // ── State ────────────────────────────────────────────────────────────
    const persist = () => vscode.setState({ checked: [...checked], collapsed: [...collapsed], message: message.value, byDirectory, formHeight });
    const ticked = () => (state.staging ? [] : state.changes.filter((c) => checked.has(c.path)));
    const pathsOf = (files) => files.flatMap((c) => (c.from ? [c.path, c.from] : [c.path]));
    /** The files an action on one row applies to: every ticked file when that row is ticked, else the row alone. */
    const subjects = (change) => (checked.has(change.path) && !state.staging ? ticked() : [change]);

    /** The server «Upload» goes to: the one chosen for commits, else the project's first. */
    const target = () => state.uploadTo || state.servers[0] || '';

    /**
     * What a right click offers for some files: one row, the ticked rows, or
     * everything under a folder or in a list.
     * @param {any[]} files @param {string} side '' | 'staged' | 'unstaged' @param {string} [folder] the folder clicked, if one was
     */
    function entriesFor(files, side, folder) {
        const paths = files.map((c) => c.path);
        const untracked = files.filter((c) => c.group === 'unversioned');
        const tracked = files.filter((c) => c.group === 'changes');
        const entries = [];
        if (files.length === 1 && !folder) entries.push(['Show Diff', () => post('open', { path: paths[0] })]);
        if (side) {
            entries.push([side === 'staged' ? 'Unstage' : 'Stage', () => post(side === 'staged' ? 'unstage' : 'stage', { paths })]);
        } else {
            if (untracked.length) {
                entries.push(['Add to Git', () => post('add', { paths: untracked.map((c) => c.path) })]);
            }
            entries.push('Move to Changelist', ['Changes', () => post('list.move', { paths, list: '' }), files.every((c) => !c.list)]);
            state.lists.forEach((name) => entries.push([name, () => post('list.move', { paths, list: name }), files.every((c) => c.list === name)]));
            entries.push(['New Changelist…', () => post('list.new', { paths })]);
        }
        if (target()) {
            entries.push('Deployment', ['Upload to ' + target(), () => post('uploadFiles', { paths, server: target() })]);
        }
        // tracked files (or a folder, which may hold some) are asked about: they stop being tracked
        entries.push('Git', [tracked.length || folder ? 'Add to .gitignore…' : 'Add to .gitignore',
            () => post('ignore', { paths: folder ? [folder + '/'] : paths })]);
        if (tracked.length && side !== 'staged') {
            entries.push(['Rollback…', () => post('rollback', { paths: pathsOf(tracked) })]);
        }
        return entries;
    }

    /** The lists of the tree, top to bottom, for the way of working in use. */
    function groups() {
        if (state.staging) {
            return [
                { key: 'staged', label: 'Staged', rows: state.staged, side: 'staged' },
                { key: 'unstaged', label: 'Unstaged', rows: state.unstaged, side: 'unstaged' },
            ];
        }
        const inList = (name) => state.changes.filter((c) => c.list === name);
        return [
            { key: 'changes', label: 'Changes', rows: state.changes.filter((c) => !c.list && c.group === 'changes') },
            ...state.lists.map((name) => ({ key: 'l:' + name, label: name, rows: inList(name), custom: name })),
            { key: 'unversioned', label: 'Unversioned Files', rows: state.changes.filter((c) => !c.list && c.group === 'unversioned'), optional: true },
        ];
    }

    /** What stops a commit right now, in words the person can act on; '' when nothing does. */
    function blocker() {
        if (!state.hasRepo) return 'This folder is not a Git repository.';
        if (state.merge) return 'A merge is in progress: finish it in the Source Control view.';
        if (state.staging ? (!state.staged.length && !amend.checked) : (!ticked().length && !amend.checked)) {
            return state.staging ? 'Stage the files to commit.' : 'Tick the files to commit.';
        }
        if (!message.value.trim()) return 'Write a commit message.';
        if (state.uploadTo && state.targetProblems && state.targetProblems.length) {
            return 'Upload after commit goes to ' + state.uploadTo + ', but ' + state.targetProblems.join('; ') + '. Fix it under Deployment, or choose «None» under the gear.';
        }
        return '';
    }

    function setMessage(text) {
        if (message.value.trim() && message.value !== text) drafts.unshift(message.value);
        drafts.splice(5);
        message.value = text;
        persist();
        renderControls();
    }

    function send(push) {
        if (blocker()) { renderControls(); message.focus(); return; }
        const files = ticked();
        post('commit', {
            // a rename is two paths for git: where the file was and where it is
            paths: pathsOf(files),
            untracked: files.filter((c) => c.group === 'unversioned').map((c) => c.path),
            message: message.value,
            amend: amend.checked,
            push,
            staged: state.staging,
        });
    }

    commit.addEventListener('click', () => send(false));
    commitPush.addEventListener('click', () => send(true));
    message.addEventListener('input', () => { persist(); renderControls(); });
    message.addEventListener('keydown', (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); send(false); }
    });
    amend.addEventListener('change', () => {
        // like the IDE this panel follows: Amend brings the last message back to edit
        if (amend.checked && !message.value.trim()) post('lastMessage');
        renderControls();
    });
    generate.addEventListener('click', () => {
        const files = ticked();
        generating = true;
        renderControls();
        post('generate', {
            paths: pathsOf(files),
            untracked: files.filter((c) => c.group === 'unversioned').map((c) => c.path),
            staged: state.staging,
        });
    });

    // ── The tree ─────────────────────────────────────────────────────────
    /** A checkbox that stands for several files: ticked, empty, or in between. */
    function groupBox(files, label) {
        const box = el('input');
        box.type = 'checkbox';
        const on = files.filter((c) => checked.has(c.path)).length;
        box.checked = files.length > 0 && on === files.length;
        box.indeterminate = on > 0 && on < files.length;
        box.disabled = !files.length;
        box.setAttribute('aria-label', label);
        box.addEventListener('click', (e) => e.stopPropagation());
        box.addEventListener('change', () => {
            files.forEach((c) => (box.checked ? checked.add(c.path) : checked.delete(c.path)));
            persist(); renderTree(); renderControls();
        });
        return box;
    }

    /** In the staging area a row carries one button instead of a checkbox: stage, or unstage. */
    function stageButton(files, side) {
        const staged = side === 'staged';
        const button = iconButton(staged ? 'remove' : 'add', staged ? 'Unstage' : 'Stage', (e) => {
            e.stopPropagation();
            post(staged ? 'unstage' : 'stage', { paths: files.map((c) => c.path) });
        });
        button.classList.add('c-stage');
        button.disabled = !files.length;
        return button;
    }

    function fold(key, row) {
        row.setAttribute('aria-expanded', String(!collapsed.has(key)));
        row.addEventListener('click', () => {
            collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key);
            persist(); renderTree();
        });
        return icon(collapsed.has(key) ? 'chevron-right' : 'chevron-down');
    }

    function fileMenu(event, change, side) {
        openContext(event, entriesFor(side ? [change] : subjects(change), side || ''));
    }

    function fileRow(change, depth, withDir, side) {
        const id = (side || '') + ':' + change.path;
        // «K»: leaves git but stays on disk, apart from «D», deleted from disk (struck through)
        const row = el('div', 'c-row c-row--' + (change.kept ? 'K' : change.status) + (selected === id ? ' is-selected' : ''));
        row.setAttribute('role', 'treeitem');
        row.style.paddingLeft = (8 + depth * 16 + 16) + 'px';
        row.title = change.from ? change.from + ' → ' + change.path : change.path;
        if (change.kept) {
            row.title += '\nRemoved from Git only: the file stays on disk and is not deleted from the server.';
        }
        if (side) {
            row.appendChild(stageButton([change], side));
        } else {
            const box = el('input');
            box.type = 'checkbox';
            box.checked = checked.has(change.path);
            box.setAttribute('aria-label', change.path);
            box.addEventListener('click', (e) => e.stopPropagation());
            box.addEventListener('change', () => {
                box.checked ? checked.add(change.path) : checked.delete(change.path);
                persist(); renderTree(); renderControls();
            });
            row.appendChild(box);
        }
        row.append(fileIcon(change.name), el('span', 'c-row__name', change.name));
        if (change.kept) row.appendChild(el('span', 'c-row__tag', 'kept on disk'));
        if (withDir) row.appendChild(el('span', 'c-row__dir dim', change.dir));
        if (change.skip && state.uploadTo) {
            const mark = icon('circle-slash');
            mark.classList.add('c-row__skip');
            mark.title = 'Not uploaded to ' + state.uploadTo + ': ' + change.skip;
            mark.setAttribute('aria-label', mark.title);
            row.appendChild(mark);
            row.title += '\nNot uploaded to ' + state.uploadTo + ': ' + change.skip;
        }
        row.addEventListener('click', () => {
            selected = id;
            renderTree();
            post('open', { path: change.path });
        });
        row.addEventListener('contextmenu', (e) => fileMenu(e, change, side));
        return row;
    }

    function renderNode(node, depth, group) {
        const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
        for (const dir of dirs) {
            const key = 'd:' + group.key + ':' + dir.path;
            const files = filesUnder(dir);
            const row = el('div', 'c-dir');
            row.setAttribute('role', 'treeitem');
            row.style.paddingLeft = (8 + depth * 16) + 'px';
            row.append(fold(key, row), group.side ? stageButton(files, group.side) : groupBox(files, dir.path),
                icon('folder'), el('span', '', dir.name), el('span', 'dim', count(files.length)));
            row.addEventListener('contextmenu', (e) => openContext(e, entriesFor(files, group.side || '', dir.path)));
            tree.appendChild(row);
            if (!collapsed.has(key)) renderNode(dir, depth + 1, group);
        }
        node.files.forEach((change) => tree.appendChild(fileRow(change, depth, false, group.side)));
    }

    function renderTree() {
        tree.textContent = '';
        if (!state.hasRepo) {
            tree.appendChild(el('p', 'c-empty', 'This folder is not a Git repository.'));
            return;
        }
        const all = groups();
        if (!state.staging && !state.changes.length && !state.lists.length) {
            tree.appendChild(el('p', 'c-empty', 'No changes.'));
            return;
        }
        for (const group of all) {
            if (group.optional && !group.rows.length) continue;
            const key = 'g:' + group.key;
            const head = el('div', 'c-group');
            head.setAttribute('role', 'treeitem');
            head.append(fold(key, head), group.side ? stageButton(group.rows, group.side) : groupBox(group.rows, group.label),
                el('span', '', group.label), el('span', 'c-group__count dim', count(group.rows.length)));
            head.addEventListener('contextmenu', (e) => {
                const entries = group.rows.length ? entriesFor(group.rows, group.side || '') : [];
                if (group.custom) {
                    entries.push('Changelist', ['Rename…', () => post('list.rename', { list: group.custom })],
                        ['Delete', () => post('list.delete', { list: group.custom })]);
                }
                if (entries.length) openContext(e, entries); else e.preventDefault();
            });
            tree.appendChild(head);
            if (collapsed.has(key)) continue;
            if (byDirectory) {
                renderNode(buildTree(group.rows), 1, group);
            } else {
                group.rows.forEach((change) => tree.appendChild(fileRow(change, 0, true, group.side)));
            }
        }
    }

    function renderControls() {
        const n = state.staging ? state.staged.length : ticked().length;
        branch.textContent = state.branch;
        rollback.hidden = state.staging;
        uploadTicked.hidden = state.staging || !target();
        uploadTicked.disabled = state.busy || !ticked().length;
        uploadTicked.title = 'Upload the ticked files to ' + target();
        newList.hidden = state.staging;
        rollback.disabled = state.busy || !ticked().some((c) => c.group === 'changes');
        ignoreTicked.hidden = state.staging;
        ignoreTicked.disabled = state.busy || !ticked().length;
        diff.disabled = !(state.staging ? state.staged.length + state.unstaged.length : state.changes.length);
        const stop = blocker();
        commit.disabled = state.busy || Boolean(stop);
        commitPush.disabled = state.busy || Boolean(stop);
        reasonLine.textContent = state.busy ? '' : stop;
        reasonLine.hidden = !reasonLine.textContent;
        commit.textContent = state.busy ? 'Committing…' : (n ? 'Commit ' + count(n) : 'Commit');
        generate.disabled = generating || state.busy || !(state.staging ? state.staged.length : state.changes.length);
        generateLabel.textContent = 'Claude · ' + modelName(state.model || 'haiku');
        generate.title = 'Write the commit message with Claude ' + modelName(state.model || 'haiku')
            + ', for the ticked or staged files (all the changes when none is ticked). The arrow picks the model.';
        modelButton.disabled = generating;
        generateIcon.className = generating ? 'codicon codicon-loading codicon-modifier-spin' : 'codicon codicon-sparkle';
        after.hidden = !state.uploadTo;
        after.textContent = 'After commit: upload to ' + state.uploadTo + (state.uploadAlways ? '' : ' (this commit only)');
    }

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (msg.type === 'state') {
            state = msg;
            // a file that is no longer changed cannot stay ticked
            const present = new Set(state.changes.map((c) => c.path));
            [...checked].forEach((p) => { if (!present.has(p)) checked.delete(p); });
            persist();
            renderTree();
            renderControls();
        } else if (msg.type === 'message') {
            if (!msg.onlyIfEmpty || !message.value.trim()) setMessage(msg.message);
        } else if (msg.type === 'generated') {
            generating = false;
            renderControls();
        } else if (msg.type === 'committed') {
            checked.clear();
            message.value = '';
            amend.checked = false;
            drafts.length = 0;
            persist();
        }
    });

    applyHeight();
    renderTree();
    renderControls();
    post('ready');
})();
