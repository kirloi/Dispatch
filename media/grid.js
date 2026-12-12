// The page that shows rows: a table's data (with a filter, a sort order and
// pages) or the result of a statement run from a query console. Cell values
// are always set as text.
(function () {
    const vscode = acquireVsCodeApi();
    const app = document.getElementById('app');
    const { el, icon, iconButton } = window.DispatchUI;
    const post = (type, data) => vscode.postMessage({ type, ...data });

    let view = null;
    let error = '';
    let where = '';

    function bar() {
        const top = el('div', 'r-bar');
        if (!view) return top;
        top.append(icon(view.mode === 'table' ? 'table' : 'output'), el('span', 'r-bar__title', view.title), el('span', 'dim', view.source));
        if (view.mode === 'table') {
            const filter = el('input', 'r-bar__filter');
            filter.type = 'text';
            filter.placeholder = 'WHERE …';
            filter.setAttribute('aria-label', 'Filter: the condition of a WHERE clause');
            filter.value = where;
            filter.addEventListener('input', () => { where = filter.value; });
            filter.addEventListener('keydown', (e) => { if (e.key === 'Enter') post('filter', { where }); });
            top.append(filter,
                iconButton('filter', 'Apply the filter (Enter)', () => post('filter', { where })),
                iconButton('refresh', 'Reload', () => post('refresh')),
                iconButton('terminal', 'Open this query in a console', () => post('console', { sql: view.sql })));
            const pager = el('span', 'r-bar__pager');
            const back = iconButton('chevron-left', 'Previous rows', () => post('page', { forward: false }));
            back.disabled = !view.offset;
            const next = iconButton('chevron-right', 'Next rows', () => post('page', { forward: true }));
            next.disabled = !view.more;
            const first = view.rows.length ? view.offset + 1 : 0;
            pager.append(back, el('span', 'dim', first + '–' + (view.offset + view.rows.length)), next);
            top.appendChild(pager);
        }
        return top;
    }

    function body() {
        const box = el('div', 'r-body');
        if (error) {
            box.appendChild(el('p', 'r-error', error));
            return box;
        }
        if (!view) {
            box.appendChild(el('p', 'c-empty', 'Loading…'));
            return box;
        }
        if (!view.columns.length) {
            const n = view.affected === null || view.affected === undefined ? 0 : view.affected;
            box.appendChild(el('p', 'c-empty', 'Done: ' + n + (n === 1 ? ' row' : ' rows') + ' affected.'));
            return box;
        }
        const table = el('table', 'r-table');
        const head = el('tr');
        head.appendChild(el('th', 'r-num', '#'));
        view.columns.forEach((name) => {
            const th = el('th', '', name);
            if (view.mode === 'table') {
                th.classList.add('is-sortable');
                th.title = 'Sort by ' + name;
                if (view.order === name) th.appendChild(icon(view.descending ? 'arrow-down' : 'arrow-up'));
                th.addEventListener('click', () => post('sort', { column: name }));
            }
            head.appendChild(th);
        });
        const thead = el('thead');
        thead.appendChild(head);
        const tbody = el('tbody');
        view.rows.forEach((row, index) => {
            const tr = el('tr');
            tr.appendChild(el('td', 'r-num dim', String((view.offset || 0) + index + 1)));
            row.forEach((value) => {
                const td = el('td');
                if (value === null) {
                    td.className = 'r-null';
                    td.textContent = 'NULL';
                } else {
                    const text = String(value);
                    if (typeof value === 'number') td.className = 'r-number';
                    td.textContent = text.length > 200 ? text.slice(0, 200) + '…' : text;
                    if (text.length > 40) td.title = text.slice(0, 2000);
                }
                tr.appendChild(td);
            });
            tbody.appendChild(tr);
        });
        table.append(thead, tbody);
        box.appendChild(table);
        if (!view.rows.length) box.appendChild(el('p', 'c-empty', 'No rows.'));
        return box;
    }

    function foot() {
        const line = el('div', 'r-foot dim');
        if (view) {
            const parts = [];
            if (view.columns.length) parts.push(view.rows.length + (view.rows.length === 1 ? ' row' : ' rows') + (view.clipped ? ' shown (the first 2000)' : ''));
            if (view.ms !== undefined) parts.push(view.ms + ' ms');
            line.append(el('span', '', parts.join(' · ')), el('code', 'r-foot__sql', view.sql.replace(/\s+/g, ' ')));
        }
        return line;
    }

    function render() {
        app.textContent = '';
        app.append(bar(), body(), foot());
    }

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (msg.type === 'rows') {
            view = msg;
            error = '';
            if (msg.where !== undefined) where = msg.where;
        } else if (msg.type === 'error') {
            error = msg.text;
            if (!view && msg.mode) view = { mode: msg.mode, title: 'Result', source: msg.source || '', sql: msg.sql || '', columns: [], rows: [] };
            if (view && msg.sql) view.sql = msg.sql;
        }
        render();
    });

    render();
    post('ready');
})();
