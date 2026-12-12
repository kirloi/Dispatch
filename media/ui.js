// What the Dispatch pages share: building elements (always with text, never
// HTML), icons from the editor's icon font, and the folder tree used by the
// Commit panel and the Git log's «changed files».
(function () {
    const ICONS = {
        code: ['php', 'js', 'mjs', 'ts', 'jsx', 'tsx', 'css', 'scss', 'sass', 'html', 'twig', 'json', 'xml', 'yml', 'yaml', 'sh', 'py', 'sql', 'map'],
        media: ['svg', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'ico', 'mp4', 'webm', 'woff', 'woff2'],
        text: ['md', 'txt', 'log'],
        pdf: ['pdf'],
        zip: ['zip', 'gz', 'tar', 'vsix'],
    };

    const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    };
    const icon = (name) => el('span', 'codicon codicon-' + name);
    const iconButton = (name, title, onClick) => {
        const button = el('button', 'icon-btn');
        button.type = 'button';
        button.title = title;
        button.setAttribute('aria-label', title);
        button.appendChild(icon(name));
        button.addEventListener('click', onClick);
        return button;
    };
    const fileIcon = (name) => {
        const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
        const kind = Object.keys(ICONS).find((k) => ICONS[k].includes(ext));
        return icon(kind ? 'file-' + kind : 'file');
    };
    const count = (n) => n + (n === 1 ? ' file' : ' files');

    // Folders as a tree; a folder that only holds another folder joins its name («images/icons/glyphs»).
    // Rows are { path, name, dir, … }.
    function buildTree(rows) {
        const root = { name: '', path: '', dirs: new Map(), files: [] };
        for (const row of rows) {
            let node = root;
            for (const segment of (row.dir ? row.dir.split('/') : [])) {
                if (!node.dirs.has(segment)) {
                    node.dirs.set(segment, { name: segment, path: node.path ? node.path + '/' + segment : segment, dirs: new Map(), files: [] });
                }
                node = node.dirs.get(segment);
            }
            node.files.push(row);
        }
        const compact = (node) => {
            for (const [key, child] of [...node.dirs]) {
                let current = child;
                while (!current.files.length && current.dirs.size === 1) {
                    const only = [...current.dirs.values()][0];
                    current = { name: current.name + '/' + only.name, path: only.path, dirs: only.dirs, files: only.files };
                }
                compact(current);
                node.dirs.set(key, current);
            }
        };
        compact(root);
        return root;
    }
    const filesUnder = (node) => [...node.files, ...[...node.dirs.values()].flatMap(filesUnder)];

    /**
     * A bar that resizes what is next to it. `onMove` gets the pointer's
     * position (x for a column bar, y for a row bar); `onEnd` runs when the drag
     * stops, to keep the size; a double click calls `onReset`.
     */
    function sash(axis, onMove, onEnd, onReset) {
        const bar = el('div', 'g-sash g-sash--' + axis);
        bar.setAttribute('role', 'separator');
        bar.setAttribute('aria-orientation', axis === 'x' ? 'vertical' : 'horizontal');
        bar.title = 'Drag to resize, double click to reset';
        bar.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            bar.classList.add('is-active');
            document.body.classList.add(axis === 'x' ? 'is-resizing-x' : 'is-resizing-y');
            const move = (ev) => onMove(axis === 'x' ? ev.clientX : ev.clientY);
            const stop = () => {
                bar.classList.remove('is-active');
                document.body.classList.remove('is-resizing-x', 'is-resizing-y');
                document.removeEventListener('pointermove', move);
                document.removeEventListener('pointerup', stop);
                onEnd();
            };
            document.addEventListener('pointermove', move);
            document.addEventListener('pointerup', stop);
        });
        bar.addEventListener('dblclick', onReset);
        return bar;
    }

    window.DispatchUI = { el, icon, iconButton, fileIcon, count, buildTree, filesUnder, sash };
})();
