<p align="center">
  <img src="https://raw.githubusercontent.com/kirloi/Dispatch/main/media/icon.png" alt="Dispatch icon" width="128">
</p>

# Dispatch

A private extension for VSCodium / VS Code that puts a commit-and-deploy
workflow in one place: a Commit panel with changelists, upload on commit over
FTP, FTP with TLS or SFTP, a Remote Host browser, the Git log, clone, and a
Database view.

- **Commit** (side bar): the changed files as a tree of folders with a
  checkbox each (or a flat list: the eye button), Amend, the message,
  «Commit» and «Commit and Push…». A commit takes exactly the ticked files as
  they are on disk (`git commit --only`), whatever is staged. A click on a
  file shows its diff. A right click on a file, a folder or a list: add
  unversioned files to Git, add them to `.gitignore` (the toolbar button
  does it for the ticked files), move to a changelist, upload to the server,
  roll back. A file Git already tracks leaves Git when it is ignored: it
  stays on disk, and the next commit removes it from the repository. The
  panel tells the two kinds of removal apart: a file **deleted from disk** is
  struck through; a file that only **leaves Git** is grey, not struck through, and
  carries a «kept on disk» tag (the Git log marks it the same way). Neither
  deletes anything on the server. **Changelists** are named lists of changed files, kept per project by
  the extension (git knows nothing of them). The eye button can switch the
  panel to **git's staging area**: «Staged» and «Unstaged» with a stage or
  unstage button on each file and folder, and a commit of what is staged.
  Above the message: the history of earlier messages, and **Claude**, which
  writes the message for the ticked or staged files. The bar above the
  message resizes it (double click to reset). Under the gear: the author,
  sign-off, **Check TODO** (asks before committing a new TODO or FIXME), **Run
  before commit** (a command in the project folder, for example the styles
  build: if it fails, nothing is committed, and files it changed that are not
  ticked are named), the server a commit uploads to, and the **prompt** added
  to what Claude is told ($GIT_BRANCH_NAME becomes the branch).
- **Git › Log** (bottom panel): branches and tags on the left (click to
  filter, double click to check out), the commits with their graph in the
  middle, filtered by text or hash, branch, user, date and path, and on the
  right the files and the message of the selected commit. A double click on
  a file shows its diff in that commit; Cmd or Shift click picks several, and
  a right click (on them or on a folder) uploads them to the server. The
  columns and the message are resized by dragging the bars between them. Toolbar: refresh, fetch, pull, push, clone.
  A right click on a commit: copy its number, check it out, branch from it,
  or upload it to the default server.
- **Database** (right side bar, next to Remote Host): the project's data
  sources (MySQL / MariaDB, PostgreSQL, SQLite) as a tree of schemas, tables,
  views and columns. A click on a table opens its rows, a page at a time, with
  a `WHERE` filter and a sort order per column. «New Query Console» opens an
  SQL document attached to a source; «Run Statement» (Cmd+Enter) runs the
  selection or the statement the cursor is in, and shows the result beside
  it. A statement that changes data is asked about first, and refused on a
  source marked read-only. Sources live in `.vscode/database.json`, passwords
  in the keychain.
- **Clone Repository…** (palette, or the Git toolbar): by address, or picked
  from the projects of a GitLab server you sign in to with a personal access
  token (kept in the keychain); GitHub goes through the editor's own picker.
- **Remote Host** (right side bar): the server's files as a tree. Open a remote file
  (read only), compare it with the local one, download it, upload into a
  folder, delete, open in the browser. Files and folders dragged from the
  Explorer or Finder onto a folder go up into it (onto a file: into its
  folder), whatever the mappings say. «Download to…» brings the selected files
  and folders down into a folder you pick; Cmd or Shift click picks several.
- **Deployment…** (the gear): the project's servers. Connection (type, host,
  port, root path, user, password, private key for SFTP, «Test Connection»),
  Mappings (local path → deployment path → web path) and Excluded Paths.
- In the Explorer's menu: «Upload to Default Server», «Compare with Deployed
  Version», «Download from Default Server», and on a folder, while something
  is selected in the Remote Host, «Download Here from Remote Host». In the palette: «Upload Last
  Commit to Default Server» (for a commit made outside the Commit panel) and
  «Show Log».

## Guards

Nothing that cannot be undone happens quietly, and nothing is left out
without saying so.

- **Commit:** the buttons stay off, with the reason under them, until there
  is something to commit (ticked or staged files) and a message. When upload
  after commit is on, the server is checked first: a server with no host or
  user, or a password not given, means nothing is committed. If the commit
  goes in and its upload or push fails, the message says so, with «Retry».
  A file that would not go up (system file, excluded path, no mapping) is
  marked on its row.
- **Upload:** a server that cannot be used is refused before connecting. An
  upload without a commit asks first. System files (`.DS_Store`,
  `Thumbs.db`, `desktop.ini`) never go up. At the end it says how many went
  up, which were left out and why, and which failed, with «Retry».
- **Deployment settings:** nothing is saved while a server has no host, no
  user (unless anonymous), a bad port, a root path without «/», no mapping, a
  local path that does not exist, or a missing key file.
- **Remote Host:** uploading over a file that is there, downloading over a
  local file and deleting all ask first. A drop or a download onto a folder
  that is already there says so: files with the same name are replaced, the
  others stay. A drop never sends system files, nor a file of the project in
  an excluded path, and names what it left out.
- **.gitignore:** ignoring files Git tracks asks first and names them (a
  folder counts the tracked files inside it that have not changed). Pulling
  the commit that removes them deletes them from other people's copies. Upload
  after commit never deletes such a file on the server, even when «delete on
  the server» is on, because it is still on disk.
- **Git log:** checking out a single commit (no branch) or with uncommitted
  changes asks first.
- **Clone:** the address must look like a repository, the folder must exist,
  and the clone must not land on a folder that is already there.
- **Database:** one statement per run; a statement that changes data says
  what it does (every row when there is no WHERE, a table gone for good) and
  asks; a read-only source refuses it; a filter cannot hold «;»; a SQLite
  file that does not exist is an error, not a new empty database.

## The Claude button

It runs the Claude Code command-line tool once (`claude -p`, no tools, no MCP
servers, from a neutral folder) with the last commit subjects and the diff on
its input, and puts the answer in the message box. It uses the login Claude
Code already has, so a subscription is enough: no API key. The diff of the
chosen files is sent to Anthropic, as in any Claude Code session. Settings:
`dispatch.commitMessageModel` (default `haiku`, the lightest on your usage;
`sonnet` reads a large diff more carefully, `opus` is the most thorough; the
arrow beside the button sets it) and `dispatch.claudePath`.

## New versions

Once a day Dispatch asks GitHub for its last release, installs it when it is newer,
and offers to reload the window. «Dispatch: Check for Updates» in the palette does
it now, and `dispatch.autoUpdate` turns it off. A release needs its
`dispatch-<version>.vsix` attached, with the tag `v<version>`.

## Where things are kept

- Servers: `.vscode/deployment.json` in the project. Whether it goes in Git is
  your choice; it holds the host and the user name, never a password.
- Passwords: the editor's secret storage (the macOS Keychain), per project and
  server. If none is stored, Dispatch asks once and keeps it.

## What it does not do (0.4.0)

- One project folder per window: the first that has a `deployment.json`.
- Upload on commit covers commits made in the Commit panel, not ones made in
  the terminal or in Source Control.
- Remote files open read only: edit the local file and upload it.
- Nothing drags from the Remote Host onto the Explorer: the editor's Explorer
  refuses items dragged from an extension's tree. Use «Download to…» or
  «Download Here from Remote Host». Dragging inside the Remote Host does not
  move files on the server.
- «Delete…» in the Remote Host deletes the item you right-clicked, not the
  whole selection.
- No shelf, and no commit checks before a commit.
- The data grid shows rows; it does not edit them (use a console).
- PostgreSQL is written against its library's documented API but has not
  been run against a real server yet.
- The log reads history; it does not rebase, cherry-pick, revert or reset.
- A clone goes into a folder named after the repository, inside the directory you pick.
- FTP with TLS is explicit TLS on the FTP port. Implicit TLS (port 990) is not
  supported.
- SFTP is written against the library's documented API but has not been run
  against a real server yet.

## Build, test, install

```sh
npm install --ignore-scripts
npm run check        # type-check against the editor API
npm test             # path mapping, FTP against a local test server, SQLite
                     # (and MySQL when DISPATCH_TEST_MYSQL=host:port:user:password)
npm run test:host    # the extension inside a hidden, throwaway editor instance
npm run package      # dispatch-<version>.vsix
codium --install-extension dispatch-0.7.0.vsix
```

`--ignore-scripts` keeps the optional native parts of the SSH library from
being compiled: they would be built for the wrong Node and the library falls
back to JavaScript without them.

## Layout

- `src/config.js`: the settings file, path mapping, excluded paths.
- `src/transport/`: one connection per server (`Session`), FTP and SFTP.
- `src/deploy.js`: uploads, downloads, the log.
- `src/commitView.js`, `media/commit.js`: the Commit panel.
- `src/deploymentPanel.js`, `media/deployment.js`: the Deployment page.
- `src/remoteHost.js`: the Remote Host tree and remote files as documents.
- `src/logView.js`, `media/log.js`: the Git log.
- `src/clonePanel.js`, `media/clone.js`: Clone Repository.
- `src/db.js`, `src/databaseView.js`, `media/grid.js`: the Database view.
- `media/ui.js`: what the pages share (elements, icons, the folder tree).
- `src/update.js`: finds and installs a new version of Dispatch.
- `src/extension.js`: wires the parts and the commands.
