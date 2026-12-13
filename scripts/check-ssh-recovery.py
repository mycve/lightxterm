# /// script
# requires-python = ">=3.10"
# dependencies = ["asyncssh==2.24.2", "websockets"]
# ///
"""Check recovery in the Windows desktop app using an isolated, interruptible SSH link.

Start Vite and build the debug desktop executable before running this script.
The test starts a separate WebView profile and only listens on loopback.
"""

import asyncio
from contextlib import suppress
import json
import os
from pathlib import Path
import socket
import stat
import struct
import subprocess
from tempfile import TemporaryDirectory
from urllib.request import urlopen

import asyncssh
import websockets


HOST = "127.0.0.1"
TARGET_HOST = "lightxterm-fixture.invalid"


def unused_port():
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        return sock.getsockname()[1]


async def eventually(check, description, timeout=20):
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        result = await check()
        if result:
            return result
        await asyncio.sleep(0.12)
    raise AssertionError(description)


class SshServer(asyncssh.SSHServer):
    target_port = None

    def connection_made(self, connection):
        self.connection = connection

    def begin_auth(self, _username):
        return True

    def password_auth_supported(self):
        return True

    def validate_password(self, username, password):
        return username == "fixture" and password == "fixture-only-password"

    def connection_requested(self, host, port, _origin_host, _origin_port):
        if host == TARGET_HOST and port == self.target_port:
            return self.connection.forward_connection(HOST, port)
        return host == HOST and port == self.echo_port


class TrackedSftp(asyncssh.SFTPServer):
    active_writes = 0
    peak_writes = 0
    permissions = {}
    written = 0
    read_bytes = 0

    async def write(self, file_obj, offset, data):
        TrackedSftp.active_writes += 1
        TrackedSftp.peak_writes = max(TrackedSftp.peak_writes, TrackedSftp.active_writes)
        try:
            await asyncio.sleep(0.18)
            result = super().write(file_obj, offset, data)
            TrackedSftp.written += len(data)
            return result
        finally:
            TrackedSftp.active_writes -= 1

    async def read(self, file_obj, offset, size):
        await asyncio.sleep(0.12)
        data = super().read(file_obj, offset, size)
        TrackedSftp.read_bytes += len(data)
        return data

    def setstat(self, path, attrs):
        result = super().setstat(path, attrs)
        if attrs.permissions is not None:
            TrackedSftp.permissions[path] = attrs.permissions & 0o7777
        return result


async def echo(reader, writer):
    try:
        while data := await reader.read(8192):
            writer.write(data)
            await writer.drain()
    finally:
        writer.close()


class NetworkLink:
    def __init__(self, target_port):
        self.target_port = target_port
        self.port = unused_port()
        self.streams = set()
        self.listener = None

    async def open(self):
        self.listener = await asyncio.start_server(self.bridge, HOST, self.port)

    async def cut(self):
        self.listener.close()
        for writer in tuple(self.streams):
            sock = writer.get_extra_info("socket")
            with suppress(OSError):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("HH", 1, 0))
            writer.transport.abort()
        await self.listener.wait_closed()

    async def bridge(self, client_reader, client_writer):
        self.streams.add(client_writer)
        try:
            target_reader, target_writer = await asyncio.open_connection(HOST, self.target_port)
            self.streams.add(target_writer)
            try:
                async def copy(reader, writer):
                    while data := await reader.read(8192):
                        writer.write(data)
                        await writer.drain()

                tasks = [asyncio.create_task(copy(client_reader, target_writer)),
                         asyncio.create_task(copy(target_reader, client_writer))]
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
            finally:
                self.streams.discard(target_writer)
                target_writer.close()
        finally:
            self.streams.discard(client_writer)
            client_writer.close()


class DevTools:
    def __init__(self, ws):
        self.ws = ws
        self.sequence = 0

    async def command(self, method, params):
        self.sequence += 1
        await self.ws.send(json.dumps({"id": self.sequence, "method": method, "params": params}))
        while True:
            response = json.loads(await asyncio.wait_for(self.ws.recv(), 10))
            if response.get("id") == self.sequence:
                break
        if "error" in response:
            raise AssertionError(response["error"])
        return response["result"]

    async def evaluate(self, expression):
        result = await self.command("Runtime.evaluate", {
            "expression": expression, "returnByValue": True, "awaitPromise": True,
        })
        if "exceptionDetails" in result:
            raise AssertionError(result["exceptionDetails"])
        return result["result"].get("value")

    def wait(self, expression, description):
        return eventually(lambda: self.evaluate(expression), description)


async def debugger_target(port, exclude=None):
    def read():
        with urlopen(f"http://{HOST}:{port}/json/list", timeout=1) as response:
            return json.load(response)

    with suppress(OSError):
        tabs = await asyncio.to_thread(read)
        return next((tab["webSocketDebuggerUrl"] for tab in tabs if "localhost:1420" in tab["url"] and tab["webSocketDebuggerUrl"] != exclude), None)


async def forwarded(port, message):
    try:
        reader, writer = await asyncio.open_connection(HOST, port)
        try:
            writer.write(message)
            await writer.drain()
            return await asyncio.wait_for(reader.readexactly(len(message)), 2) == message
        finally:
            writer.close()
    except (OSError, asyncio.IncompleteReadError, asyncio.TimeoutError):
        return False


APP = "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('app')"


async def trust(cdp, name):
    await cdp.wait(f"document.querySelector('.fingerprint-content strong')?.textContent === {json.dumps(name)}",
                   f"Missing host key confirmation for {name}")
    await cdp.evaluate("document.querySelector('.fingerprint-content').closest('.arco-modal').querySelector('.arco-modal-footer .arco-btn-primary').click(); true")


async def drop_files(cdp, *paths, directory=None):
    await cdp.wait("""(() => {
        const card = document.querySelector('.sftp-card');
        if (!card) return false;
        const area = card.getBoundingClientRect();
        return card.contains(document.elementFromPoint(area.left + area.width / 2, area.top + area.height / 2));
    })()""", "The SFTP drop area is covered")
    await cdp.evaluate(f"""(async () => {{
        const directory = {json.dumps(directory)};
        const target = directory ? [...document.querySelectorAll('[data-drop-directory]')]
            .find(el => el.dataset.dropDirectory === directory) : document.querySelector('.sftp-card');
        const area = target.getBoundingClientRect();
        const position = {{ x: Math.round((area.left + area.width / 2) * devicePixelRatio),
                            y: Math.round((area.top + area.height / 2) * devicePixelRatio) }};
        window.fixtureDrop = {{ position, paths: {json.dumps([str(path) for path in paths])} }};
        await window.__TAURI__.event.emit('tauri://drag-enter', window.fixtureDrop);
        return true;
    }})()""")
    await cdp.wait("!!document.querySelector('.sftp-drop-target')", "SFTP did not show the drop target")
    if directory:
        assert await cdp.evaluate(f"document.querySelector('.sftp-drop-target').textContent.includes({json.dumps(directory)})")
    await cdp.evaluate("window.__TAURI__.event.emit('tauri://drag-drop', window.fixtureDrop).then(() => true)")


async def verify_snippets(cdp):
    await cdp.evaluate(f"{APP}.railMode = 'snippets'; true")
    await cdp.wait("!!document.querySelector('.host-rail textarea')", "Snippet view missing")
    snippets = "document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('snippets')"
    assert await cdp.evaluate(f"{snippets}.save('sample-label', 'sample-body', true)")
    try:
        assert await cdp.evaluate("!JSON.stringify(localStorage).includes('sample-')")
        await cdp.evaluate("location.reload(); true")
        await cdp.wait("!!document.querySelector('.rail-search-input')", "Workbench did not reload")
        await cdp.evaluate(f"{APP}.railMode = 'snippets'; true")
        await cdp.wait(f"{snippets}?.items[0]?.text === 'sample-body'", "Snippet was not restored")
        await cdp.evaluate(f"{snippets}.remove({snippets}.items[0]).then(() => true)")
        assert await cdp.evaluate("localStorage.lightxterm_snippet_ids === '[]'")
    finally:
        await cdp.evaluate(f"{APP}.railMode = 'hosts'; true")
    print("Snippet restored from credential store after reload and removed", flush=True)


async def verify_terminal_window(cdp, debug_port, main_url):
    await cdp.wait("document.querySelector('.terminal-output').textContent.includes('recovery-fixture-ready')", "Missing terminal output")
    await cdp.evaluate("document.querySelector('.tab-item').dispatchEvent(new MouseEvent('contextmenu', {bubbles:true})); true")
    await cdp.evaluate("document.querySelector('.tab-context-menu button').click(); true")
    url = await eventually(lambda: debugger_target(debug_port, main_url), "Detached window did not start")
    async with websockets.connect(url) as ws:
        child = DevTools(ws)
        await child.wait("document.querySelector('.xterm')?.textContent.includes('recovery-fixture-ready')", "Missing detached terminal snapshot")
        await child.command("Input.insertText", {"text": "window-fixture"})
        await cdp.wait("document.querySelector('.terminal-output').textContent.includes('window-fixture')", "Detached input did not reach the same shell")
    await cdp.evaluate("document.querySelector('.window-return').click(); true")
    await cdp.wait(f"!{APP}.activeSession.detached", "Terminal did not return")
    print("Detached window kept the shell and restored its terminal", flush=True)


async def verify_local_terminal(cdp):
    await cdp.wait("!!document.querySelector('.topbar [aria-label=\"Local Terminal\"]')", "Local terminal action missing")
    await cdp.evaluate("document.querySelector('.topbar [aria-label=\"Local Terminal\"]').click(); true")
    await cdp.wait(f"{APP}.activeSession?.local && {APP}.activeSession.status === 'connected'", "Local shell failed")
    await cdp.wait("document.querySelector('.terminal-output').textContent.includes('PS ')", "PowerShell prompt missing")
    assert await cdp.evaluate(f"!{APP}.showContextDock && !{APP}.lastWorkspace.some(s => !s.configId)")
    await cdp.command("Emulation.setDeviceMetricsOverride", {"width": 960, "height": 620, "deviceScaleFactor": 1, "mobile": False})
    await cdp.wait("document.querySelector('.command-trigger').getBoundingClientRect().right < document.querySelector('.topbar .arco-space').getBoundingClientRect().left", "Terminal buttons overlap")
    await cdp.wait(f"!!{APP}.activeSession.grid", "Local terminal size missing")
    await cdp.command("Input.insertText", {"text": "Write-Output (12345 * 67)"})
    await cdp.command("Input.dispatchKeyEvent", {"type": "keyDown", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13})
    await cdp.command("Input.dispatchKeyEvent", {"type": "keyUp", "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13})
    await cdp.wait("document.querySelector('.terminal-output').textContent.includes('827115')", "Local shell input failed")
    await cdp.evaluate(f"window.__TAURI__.core.invoke('local_shell_event', {{id:{APP}.activeSessionId,event:{{type:'input',data:'exit\\r'}}}})")
    await cdp.wait(f"!{APP}.sessions.some(s => s.local)", "Exited local terminal was not released")
    await cdp.command("Emulation.clearDeviceMetricsOverride", {})
    print("Interactive local terminal and exit passed", flush=True)


async def verify(cdp, link, echo_port, debug_port, main_url):
    local_port = unused_port()
    host = {"id": "fixture", "name": "Recovery fixture", "host": HOST, "port": link.port, "user": "fixture",
            "authType": "password", "password": "fixture-only-password", "autoReconnect": True}
    await cdp.wait("!!document.querySelector('.host-rail')", "Desktop workbench did not load")
    assert await cdp.evaluate(f"{APP}.connections.length === 0"), "Expected an isolated test profile"
    await verify_snippets(cdp)
    await cdp.evaluate(f"localStorage.setItem('lightxterm_connections', JSON.stringify([{json.dumps(host)}])); true")
    await cdp.evaluate(f"{APP}.loadFromStorage().then(() => true)")
    assert await cdp.evaluate("!localStorage.lightxterm_connections.includes('fixture-only-password')")
    await cdp.evaluate(f"{APP}.loadFromStorage().then(() => true)")
    await cdp.evaluate("document.querySelector('.rail-host').click(); true")
    await trust(cdp, host["name"])
    first_id = await cdp.wait(f"{APP}.activeSession?.status === 'connected' && {APP}.activeSessionId", "Initial SSH login failed")
    await verify_terminal_window(cdp, debug_port, main_url)
    await cdp.evaluate(f"{APP}.openContextDock('forward'); true")
    await cdp.evaluate(f""" {{
        for (const [name, value] of [['Local Port', {local_port}], ['Remote Port', {echo_port}]]) {{
            const field = document.querySelector('.forward-form input[aria-label="' + name + '"]');
            field.value = String(value);
            field.dispatchEvent(new Event('input', {{ bubbles: true }}));
        }}
    }} true""")
    await cdp.wait("document.querySelector('.forward-form button[type=submit]:not(:disabled)') !== null", "Forward form stayed disabled")
    await cdp.evaluate("document.querySelector('.forward-form button[type=submit]').click(); true")
    await cdp.wait(f"{APP}.connections[0]?.forwardRules?.[0]?.localPort === {local_port}", "New tunnel was not saved to its host")
    await eventually(lambda: forwarded(local_port, b"before interruption"), "Initial tunnel failed")
    await cdp.evaluate("window.fixtureTerminal = document.querySelector('.terminal-instance'); true")

    await link.cut()
    await cdp.wait(f"{APP}.activeSession?.status === 'disconnected' && {APP}.forwards[0]?.status === 'waiting'", "Link reset did not put terminal and tunnel in recovery")
    await asyncio.sleep(1.8)
    assert not await forwarded(local_port, b"while offline"), "Tunnel carried traffic across the cut link"
    await link.open()
    await cdp.wait(f"{APP}.activeSession?.status === 'connected' && {APP}.activeSessionId !== {json.dumps(first_id)}", "Automatic SSH reconnect failed")
    assert await cdp.evaluate("window.fixtureTerminal === document.querySelector('.terminal-instance')"), "Reconnect replaced the terminal buffer"
    await cdp.wait(f"['enabled', 'failed'].includes({APP}.forwards[0]?.status)", "Forward rule did not finish restoring")
    rules = await cdp.evaluate(f"{APP}.forwards.map(({{status, error}}) => ({{status, error}}))")
    assert rules == [{"status": "enabled"}], f"Unexpected forward state after reconnect {rules}"
    await eventually(lambda: forwarded(local_port, b"after reconnect"), "Restored tunnel did not carry TCP data")
    print("SSH link cut, terminal recovered in place, and saved port carried traffic again", flush=True)

    await link.cut()
    await cdp.wait(f"{APP}.activeSession?.status === 'disconnected'", "Second link cut was not detected")
    await cdp.evaluate("document.querySelector('.tab-close').click(); true")
    await cdp.wait(f"{APP}.sessions.length === 0", "Closing the disconnected tab failed")
    await link.open()
    await asyncio.sleep(4)
    assert await cdp.evaluate(f"{APP}.sessions.length === 0 && {APP}.forwards.length === 0")
    assert not await forwarded(local_port, b"after manual close"), "Manual close did not cancel recovery"
    print("Closing the disconnected tab canceled pending recovery", flush=True)


async def verify_workspace_tools(cdp, gateway_port, target_port, fixture):
    credentials = {"user": "fixture", "authType": "password", "password": "fixture-only-password"}
    gateway = {**credentials, "id": "gateway", "name": "Gateway fixture", "host": HOST, "port": gateway_port, "group": "Gateways"}
    target = {**credentials, "id": "target", "name": "Private fixture", "host": TARGET_HOST, "port": target_port,
              "group": "Lab", "jumpHostId": gateway["id"]}
    await cdp.evaluate(f"{APP}.saveConnection({json.dumps(gateway)}).then(() => {APP}.saveConnection({json.dumps(target)})).then(() => true)")
    group = "[...document.querySelectorAll('.rail-group')].find(item => item.querySelector('.rail-group-name').textContent === 'Lab')"
    await cdp.wait(f"!!({group})", "Host group is missing from the sidebar")
    await cdp.evaluate(f"({group}).click(); true")
    await cdp.wait("![...document.querySelectorAll('.rail-host-label')].some(item => item.textContent === 'Private fixture')", "Collapsing the host group did not hide its host")
    await cdp.evaluate("{ const search = document.querySelector('.rail-search-input'); search.value = 'Lab'; search.dispatchEvent(new Event('input', {bubbles: true})); } true")
    await cdp.wait("[...document.querySelectorAll('.rail-host-label')].some(item => item.textContent === 'Private fixture')", "Searching by group did not reveal its matching host")
    await cdp.evaluate("document.querySelector('.rail-host').click(); true")
    await trust(cdp, gateway["name"])
    await trust(cdp, target["name"])
    await cdp.wait(f"{APP}.activeSession?.configId === 'target' && {APP}.activeSession?.status === 'connected'",
                   "The private SSH target was not reached through the gateway")

    await cdp.wait("document.querySelector('.terminal-output').textContent.includes('recovery-fixture-ready')", "Jump session did not produce terminal output")
    await cdp.evaluate("document.querySelector('[aria-label=\"Find in terminal\"]').click(); true")
    await cdp.wait("document.activeElement === document.querySelector('.terminal-find input')", "Terminal find did not focus the field")
    await cdp.evaluate("{ const search = document.querySelector('.terminal-find input'); search.value = 'recovery-fixture'; search.dispatchEvent(new Event('input', {bubbles: true})); } true")
    await cdp.wait("!!document.querySelector('.terminal-output .xterm-decoration')", "Find did not highlight real SSH output")
    await cdp.evaluate("document.querySelector('.terminal-find [aria-label=\"Close\"]').click(); true")

    await cdp.evaluate(f"{APP}.openContextDock('sftp'); true")
    await cdp.wait(f"{APP}.activeSession.sftpLoaded", "SFTP did not list the private target over the gateway")
    dropped_file = fixture / "dropped file.txt"
    dropped_directory = fixture / "dropped folder"
    dropped_file.write_text("drop-file-content", encoding="utf-8")
    dropped_directory.mkdir()
    (dropped_directory / "nested.txt").write_text("drop-folder-content", encoding="utf-8")
    await drop_files(cdp, dropped_file, dropped_directory)
    remote = fixture / "remote" / "home" / "fixture"

    async def uploaded():
        with suppress(FileNotFoundError):
            return ((remote / dropped_file.name).read_text(encoding="utf-8") == "drop-file-content"
                    and (remote / dropped_directory.name / "nested.txt").read_text(encoding="utf-8") == "drop-folder-content")

    await eventually(uploaded, "Dragging a file and folder did not upload both through SFTP")
    assert TrackedSftp.peak_writes >= 2, "Independent SFTP transfers did not overlap on the server"
    subfolder = "/home/fixture/dropped folder"
    await cdp.wait(f"!!document.querySelector('[data-drop-directory=\"{subfolder}\"]')", "Uploaded folder missing")
    await drop_files(cdp, dropped_file, directory=subfolder)

    async def uploaded_into_folder():
        return (remote / dropped_directory.name / dropped_file.name).exists()

    await eventually(uploaded_into_folder, "File did not land in the selected folder")
    assert (remote / dropped_directory.name / dropped_file.name).read_bytes() == dropped_file.read_bytes()
    await verify_editors(cdp, remote)
    await verify_sftp_tools(cdp, fixture, remote, dropped_file, dropped_directory)
    local = await verify_sftp_panes(cdp, fixture, remote)
    await verify_sync_preview(cdp, local, remote)
    await verify_paused_transfers(cdp, local, remote)
    print("Host grouping, both host key prompts, jump-host SSH, terminal find, and SFTP file/folder drop passed", flush=True)


async def verify_editors(cdp, remote):
    for index, name in enumerate(["permission.txt", "dropped file.txt"], start=1):
        selector = f"[...document.querySelectorAll('.sftp-name-text')].find(el => el.textContent === {json.dumps(name)})"
        await cdp.wait(f"!!({selector})", "Remote file was not listed")
        await cdp.evaluate(f"({selector}).dispatchEvent(new MouseEvent('dblclick', {{bubbles:true}})); true")
        await cdp.wait(f"document.querySelectorAll('.ace_editor').length === {index}", "Editor did not open")
        await cdp.wait("document.activeElement.classList.contains('ace_text-input')", "Editor did not focus")
        await cdp.command("Input.insertText", {"text": f"draft-{index}"})
        await cdp.wait(f"{APP}.editors[{index-1}].modified", "Draft not marked as modified")
    await cdp.evaluate("document.querySelector('.file-tab').click(); true")
    await cdp.wait(f"{APP}.activeEditorId === {APP}.editors[0].id", "Could not switch editor")
    await cdp.evaluate("document.querySelector('.editor-workspace .editor-footer .arco-btn-primary').click(); true")
    await cdp.wait(f"!{APP}.editors[0].modified", "First editor did not save")
    assert "draft-1" in (remote / "permission.txt").read_text(encoding="utf-8")
    assert (remote / "dropped file.txt").read_text(encoding="utf-8") == "drop-file-content"
    await cdp.evaluate("document.querySelector('.file-tab .tab-close').click(); true")
    await cdp.wait(f"{APP}.editors.length === 1 && {APP}.editors[0].modified", "Other draft lost")
    await cdp.evaluate("document.querySelector('.file-tab .tab-close').click(); true")
    confirm = "[...document.querySelectorAll('.arco-modal-footer .arco-btn-primary')].find(button => button.offsetWidth > 0)"
    await cdp.wait(f"!!({confirm})", "Missing discard confirmation")
    await cdp.evaluate(f"({confirm}).click(); true")
    await cdp.wait(f"!{APP}.editors.length", "Discard did not close editor")
    print("Independent remote drafts, save and discard passed", flush=True)


async def verify_sftp_tools(cdp, fixture, remote, dropped_file, dropped_directory):
    await cdp.evaluate("document.querySelector('.sftp-bookmarks-trigger').click(); true")
    await cdp.wait("!!document.querySelector('.bookmark-current')", "The directory bookmark menu did not open")
    await cdp.evaluate("document.querySelector('.bookmark-current').click(); true")
    assert await cdp.evaluate("""
        JSON.parse(localStorage.getItem('lightxterm_connections')).find(entry => entry.id === 'target')
            .sftpBookmarks.includes('/home/fixture')
    """), "The bookmark was not saved to the active host"
    await cdp.evaluate("document.querySelector('.sftp-bookmarks-trigger').click(); true")
    await cdp.evaluate("document.querySelector('.sftp-path-bar').click(); true")
    await cdp.wait("!!document.querySelector('.sftp-path-bar input')", "The path field did not open")
    await cdp.evaluate("""{
        const field = document.querySelector('.sftp-path-bar input');
        field.value = '/home';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    } true""")
    await cdp.wait(f"{APP}.activeSession.sftpPath === '/home'", "The starting directory was not changed")
    await cdp.evaluate("document.querySelector('.sftp-bookmarks-trigger').click(); true")
    await cdp.wait("!!document.querySelector('.bookmark-path')", "The saved bookmark was not listed")
    await cdp.evaluate("document.querySelector('.bookmark-path').click(); true")
    await cdp.wait(f"{APP}.activeSession.sftpPath === '/home/fixture'", "The bookmark did not restore its directory")

    await cdp.wait("[...document.querySelectorAll('.sftp-name')].some(node => node.textContent.includes('permission.txt'))",
                   "The permission fixture was not visible")
    await cdp.evaluate("""{
        const file = [...document.querySelectorAll('.sftp-name')].find(node => node.textContent.includes('permission.txt'));
        file.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, clientX: 800, clientY: 230}));
    } true""")
    await cdp.wait("[...document.querySelectorAll('button')].some(node => node.textContent.trim() === 'Properties')",
                   "The properties action was not available")
    await cdp.evaluate("[...document.querySelectorAll('button')].find(node => node.textContent.trim() === 'Properties').click(); true")
    await cdp.wait("!!document.querySelector('.sftp-permissions-form input')", "The permission editor did not load remote attributes")
    await cdp.evaluate("""{
        const input = document.querySelector('.sftp-permissions-form input');
        input.value = '444';
        input.dispatchEvent(new Event('input', { bubbles: true }));
    } true""")
    await cdp.wait("!!document.querySelector('.sftp-permissions-form button:not(:disabled)')", "The permission change could not be submitted")
    await cdp.evaluate("document.querySelector('.sftp-permissions-form button').click(); true")
    await cdp.wait("document.querySelector('.properties-list').textContent.includes('(444)')", "The permission change was not applied")
    assert TrackedSftp.permissions.get(b"/home/fixture/permission.txt") == 0o444, "The server did not receive the requested mode"
    file = remote / "permission.txt"
    assert not file.stat().st_mode & stat.S_IWRITE
    file.chmod(stat.S_IWRITE | stat.S_IREAD)
    await cdp.evaluate("document.querySelector('.sftp-permissions-form').closest('.arco-modal').querySelector('.arco-modal-close-btn').click(); true")

    dropped_file.write_text("changed local source", encoding="utf-8")
    (dropped_directory / "nested.txt").write_text("changed nested source", encoding="utf-8")
    await drop_files(cdp, dropped_file, dropped_directory)
    await cdp.wait("""[...document.querySelectorAll(".transfer-task[data-status='completed']")]
                   .filter(task => task.textContent.includes('existing file(s) skipped')).length === 2""",
                   "Existing uploads were not reported as skipped")
    assert (remote / dropped_file.name).read_text(encoding="utf-8") == "drop-file-content"
    assert (remote / dropped_directory.name / "nested.txt").read_text(encoding="utf-8") == "drop-folder-content"
    await cdp.evaluate("""{
        const select = document.querySelector('.transfer-conflict');
        select.value = 'keep_both';
        select.dispatchEvent(new Event('change', { bubbles: true }));
    } true""")
    await drop_files(cdp, dropped_file, dropped_directory)

    async def copies_uploaded():
        with suppress(FileNotFoundError):
            return ((remote / "dropped file (2).txt").read_text(encoding="utf-8") == "changed local source"
                    and (remote / dropped_directory.name / "nested (2).txt").read_text(encoding="utf-8") == "changed nested source")

    await eventually(copies_uploaded, "Keep both did not create upload copies")
    assert (remote / dropped_file.name).read_text(encoding="utf-8") == "drop-file-content"

    download = fixture / "downloaded.txt"
    download.write_text("existing local download", encoding="utf-8")
    await cdp.evaluate(f"""window.__TAURI__.core.invoke('sftp_download', {{ payload: {{
        id: {APP}.activeSessionId, remote_path: '/home/fixture/dropped file.txt',
        local_path: {json.dumps(str(download))}, task_id: 'download-copy', conflict: 'keep_both',
    }}}}).then(() => true)""")
    copy = fixture / "downloaded (2).txt"

    async def copy_downloaded():
        with suppress(FileNotFoundError):
            return copy.read_text(encoding="utf-8") == "drop-file-content"

    await eventually(copy_downloaded, "Keep both did not create a download copy")
    assert download.read_text(encoding="utf-8") == "existing local download"
    assert not list(remote.rglob(".lightxterm-*.upload"))
    print(f"SFTP bookmarks, permissions, both conflict policies, and {TrackedSftp.peak_writes} overlapping writes passed", flush=True)


async def drag_between_panes(cdp, source, destination, expected_hint):
    await cdp.wait(f"!!({source}) && !!({destination})", "An SFTP drag row is missing")
    hit_test = f"""(() => {{
        const rows = [({source}), ({destination})];
        rows.forEach(row => row.scrollIntoView({{ block: 'nearest', inline: 'nearest' }}));
        return rows.map(row => {{
            const r = row.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const hit = document.elementFromPoint(x, y);
            return {{ x, y, visible: !!hit && row.contains(hit), hit: hit?.className }};
        }});
    }})()"""
    await cdp.wait(f"({hit_test}).every(point => point.visible)", "An SFTP drag row is not reachable")
    points = await cdp.evaluate(hit_test)
    start, finish = points
    start = {"x": start["x"], "y": start["y"]}
    finish = {"x": finish["x"], "y": finish["y"]}
    await cdp.command("Input.dispatchMouseEvent", {"type": "mouseMoved", **start, "buttons": 0})
    await cdp.command("Input.dispatchMouseEvent", {"type": "mousePressed", **start, "button": "left", "buttons": 1, "clickCount": 1})
    await cdp.command("Input.dispatchMouseEvent", {"type": "mouseMoved", **finish, "buttons": 1})
    await cdp.wait(f"document.querySelector('.sftp-drop-target')?.textContent.includes({json.dumps(expected_hint)})",
                   "Dragging did not identify the destination folder")
    await cdp.command("Input.dispatchMouseEvent", {"type": "mouseReleased", **finish, "button": "left", "buttons": 0, "clickCount": 1})


async def verify_sftp_panes(cdp, fixture, remote):
    local = fixture / "local-pane"
    local.mkdir()
    (local / "incoming-local").mkdir()
    (remote / "incoming-remote").mkdir()
    (local / "local folder").mkdir()
    (remote / "remote folder").mkdir()
    (local / "local folder" / "nested.txt").write_bytes(b"nested local")
    (remote / "remote folder" / "nested.txt").write_bytes(b"nested remote")
    (local / "local file.txt").write_text("uploaded from the local pane", encoding="utf-8")
    (remote / "remote file.txt").write_text("downloaded from the remote pane", encoding="utf-8")
    await cdp.evaluate(f"{APP}.sftpLocalPath = {json.dumps(str(local))}; true")
    await cdp.evaluate("document.querySelector('.dock-panes').click(); true")
    await cdp.wait("!!document.querySelector('.sftp-panes-expanded .sftp-local .local-file')",
                   "The local pane did not list the fixture directory")
    await cdp.evaluate("document.querySelector('.sftp-card button[aria-label=\\\"Refresh\\\"]').click(); true")

    await drag_between_panes(
        cdp,
        "document.querySelector('.local-file[title=\"local file.txt\"]')",
        "[...document.querySelectorAll('.sftp-name-text')].find(row => row.dataset.dropDirectory === '/home/fixture/incoming-remote')",
        "/home/fixture/incoming-remote",
    )

    async def upload_arrived():
        with suppress(FileNotFoundError):
            return (remote / "incoming-remote" / "local file.txt").read_text(encoding="utf-8") == "uploaded from the local pane"

    await eventually(upload_arrived, "Local-to-remote drag did not upload into the remote folder")

    await drag_between_panes(
        cdp,
        "[...document.querySelectorAll('.sftp-name-text')].find(row => row.textContent === 'remote file.txt')",
        "document.querySelector('.local-file[title=\"incoming-local\"]')",
        "incoming-local",
    )

    async def download_arrived():
        with suppress(FileNotFoundError):
            return (local / "incoming-local" / "remote file.txt").read_text(encoding="utf-8") == "downloaded from the remote pane"

    await eventually(download_arrived, "Remote-to-local drag did not download into the local folder")

    await drag_between_panes(
        cdp,
        "document.querySelector('.local-file[title=\"local folder\"]')",
        "[...document.querySelectorAll('.sftp-name-text')].find(row => row.dataset.dropDirectory === '/home/fixture/incoming-remote')",
        "/home/fixture/incoming-remote",
    )
    await drag_between_panes(
        cdp,
        "[...document.querySelectorAll('.sftp-name-text')].find(row => row.dataset.dropDirectory === '/home/fixture/remote folder')",
        "document.querySelector('.local-file[title=\"incoming-local\"]')",
        "incoming-local",
    )

    async def folders_arrived():
        with suppress(FileNotFoundError):
            return ((remote / "incoming-remote" / "local folder" / "nested.txt").read_bytes() == b"nested local"
                    and (local / "incoming-local" / "remote folder" / "nested.txt").read_bytes() == b"nested remote")

    await eventually(folders_arrived, "Dragging folders did not copy their contents in both directions")
    print("Expanded local and remote panes transferred files and folders by dragging in both directions", flush=True)
    return local


async def verify_sync_preview(cdp, local, remote):
    (local / "local-only.txt").write_bytes(b"left")
    (remote / "remote-only.txt").write_bytes(b"right")
    (local / "different-size.txt").write_bytes(b"left")
    (remote / "different-size.txt").write_bytes(b"longer on the right")
    for folder, seconds in ((local, 1_700_000_100), (remote, 1_700_000_000)):
        (folder / "modified.txt").write_bytes(b"same size")
        os.utime(folder / "modified.txt", (seconds, seconds))
        (folder / "metadata-match.txt").write_bytes(b"matching")
        os.utime(folder / "metadata-match.txt", (1_700_000_000, 1_700_000_000))
    (local / ".lightxterm-0123456789abcdef0123456789abcdef.download").write_bytes(b"staging only")
    await cdp.evaluate("document.querySelector('.sync-preview-open').click(); true")
    await cdp.wait("!!document.querySelector('.sync-change')", "The sync preview did not show real directory differences")
    await cdp.evaluate("""{
        const field = document.querySelector('.sync-preview input');
        field.value = 'modified.txt';
        field.dispatchEvent(new Event('input', { bubbles: true }));
    } true""")
    await cdp.wait("document.querySelector('.sync-change')?.dataset.change === 'local_newer'",
                   "The preview did not compare modified times")
    for name, kind in (("local-only.txt", "local_only"), ("remote-only.txt", "remote_only"),
                       ("different-size.txt", "size_mismatch")):
        await cdp.evaluate(f""" {{
            const field = document.querySelector('.sync-preview input');
            field.value = {json.dumps(name)};
            field.dispatchEvent(new Event('input', {{ bubbles: true }}));
        }} true""")
        await cdp.wait(f"document.querySelector('.sync-change')?.dataset.change === {json.dumps(kind)}",
                       f"The preview did not identify {name} as {kind}")
    summary = await cdp.evaluate("document.querySelector('.sync-results-header').textContent")
    assert "1 ignored" in summary, "The preview should exclude staged transfers"
    assert not (remote / "local-only.txt").exists() and not (local / "remote-only.txt").exists()
    assert (remote / "different-size.txt").read_bytes() == b"longer on the right"
    await cdp.evaluate("document.querySelector('.sync-preview').closest('.arco-modal').querySelector('.arco-modal-close-btn').click(); true")
    print("Sync preview distinguished one-sided entries, sizes and times while leaving both directories untouched", flush=True)


async def pause_task(cdp, name):
    row = f"[...document.querySelectorAll('.transfer-task')].find(task => task.querySelector('.task-name').textContent === {json.dumps(name)})"
    await cdp.wait(f"!!({row})?.querySelector('.transfer-pause')", f"No active transfer was found for {name}")
    await cdp.evaluate(f"({row}).querySelector('.transfer-pause').click(); true")
    task_id = await cdp.wait(f"({row})?.dataset.status === 'paused' && ({row}).dataset.taskId", f"Pausing {name} was not acknowledged")
    return f"document.querySelector({json.dumps(f'.transfer-task[data-task-id={task_id!r}]')})"


async def resume_task(cdp, row, name):
    await cdp.evaluate(f"({row}).querySelector('.transfer-resume').click(); true")
    await cdp.wait(f"({row})?.dataset.status === 'completed'", f"{name} did not finish in the same task after continuing")


async def verify_paused_transfers(cdp, local, remote):
    upload = local / "pause-upload.bin"
    upload_data = bytes(range(256)) * 4096
    upload.write_bytes(upload_data)
    initial_writes = TrackedSftp.written
    await drop_files(cdp, upload)
    async def started_writing():
        return TrackedSftp.written > initial_writes
    await eventually(started_writing, "The upload had not yet sent any bytes")
    row = await pause_task(cdp, upload.name)
    settled = TrackedSftp.written
    await asyncio.sleep(0.5)
    assert not (remote / upload.name).exists() and TrackedSftp.written == settled
    await resume_task(cdp, row, upload.name)
    assert (remote / upload.name).read_bytes() == upload_data

    download = remote / "pause-download.bin"
    download_data = bytes(reversed(range(256))) * 4096
    download.write_bytes(download_data)
    initial_reads = TrackedSftp.read_bytes
    await cdp.evaluate("document.querySelector('.sftp-card button[aria-label=\"Refresh\"]').click(); true")
    await drag_between_panes(
        cdp,
        "[...document.querySelectorAll('.sftp-name-text')].find(row => row.textContent === 'pause-download.bin')",
        "document.querySelector('.local-file[title=\"incoming-local\"]')",
        "incoming-local",
    )
    staging_folder = local / "incoming-local"
    async def started_downloading():
        return any(file.stat().st_size > 0 for file in staging_folder.glob(".lightxterm-*.download"))
    await eventually(started_downloading, "The download had not yet written any bytes")
    row = await pause_task(cdp, download.name)
    staging = next(staging_folder.glob(".lightxterm-*.download"))
    paused_bytes = staging.stat().st_size
    await asyncio.sleep(0.5)
    assert 0 < paused_bytes < len(download_data) and staging.stat().st_size == paused_bytes
    assert not (staging_folder / download.name).exists()
    await resume_task(cdp, row, download.name)
    assert (staging_folder / download.name).read_bytes() == download_data
    assert TrackedSftp.read_bytes >= initial_reads + len(download_data)

    folder = local / "cancel-paused-folder"
    folder.mkdir()
    (folder / "unfinished.bin").write_bytes(upload_data)
    initial_writes = TrackedSftp.written
    await drop_files(cdp, folder)
    await eventually(started_writing, "The directory upload did not start")
    row = await pause_task(cdp, folder.name)
    await cdp.evaluate(f"Array.from(({row}).querySelectorAll('button')).find(button => button.textContent.trim() === 'Cancel').click(); true")
    await cdp.wait(f"({row})?.dataset.status === 'cancelled'", "Cancelling a paused directory upload did not finish")
    assert not (remote / folder.name / "unfinished.bin").exists()
    assert not list((remote / folder.name).glob(".lightxterm-*.upload"))
    print("Native upload and download paused mid-transfer, kept their progress, and resumed in the same tasks", flush=True)


async def verify_connection_form(cdp):
    before = await cdp.evaluate(f"{APP}.connections.length")
    for save in (True, False):
        await cdp.evaluate("document.querySelector('.topbar .arco-btn-primary').click(); true")
        await cdp.wait("!!document.querySelector('.form-actions input[type=checkbox]')", "Save option missing")
        assert await cdp.evaluate(f"""(() => {{
            const gateway = {APP}.connections.find(item => item.id === 'gateway')
            const form = document.querySelector('.form-actions').closest('form')
            const user = form.querySelector('input[placeholder="root / ubuntu"]')
            const password = form.querySelector('input[autocomplete="new-password"]')
            const save = form.querySelector('.form-actions input[type=checkbox]')
            if (!save.checked || user.autocomplete !== 'off' || user.spellcheck ||
                user.getAttribute('autocapitalize') !== 'none' || password.type !== 'password') return false
            if (!{json.dumps(save)}) save.click()
            for (const [el, value] of [
                [form.querySelector('input[placeholder="e.g. 10.0.0.10"]'), gateway.host],
                [form.querySelector('.arco-input-number input'), gateway.port],
                [user, gateway.user], [password, gateway.password]
            ]) {{
                el.value = value
                el.dispatchEvent(new Event('input', {{ bubbles: true }}))
            }}
            password.closest('.arco-input-wrapper').querySelector('.arco-icon-hover').click()
            return true
        }})()""")
        await cdp.wait("document.querySelector('input[autocomplete=new-password]')?.type === 'text'", "Password toggle failed")
        await cdp.evaluate("document.querySelector('.form-actions button[type=submit]').click(); true")
        await cdp.wait("!document.querySelector('.form-actions')", "New connection did not finish")
        assert await cdp.evaluate(f"{APP}.connections.length === {before + 1}")
    assert await cdp.evaluate(f"{APP}.connections[0].name === {json.dumps(HOST)} && !!{APP}.connections[0].credentialId")
    print("New SSH profiles save by default, opt-out and password toggle passed", flush=True)


async def verify_layout_restore(cdp):
    await cdp.evaluate(f"""(() => {{
        const app = {APP}
        app.openContextDock('mcp')
        app.activeSession.pinned = true
        app.contextDockWidth = 447
        return new Promise(resolve => window.dispatchEvent(new CustomEvent('lightxterm-connect', {{
            detail: {{ config: app.connections.find(host => host.id === 'target'),
                      label: 'second fixture', respond: task => task.then(result => resolve(result.status)) }}
        }})))
    }})()""")
    await cdp.wait(f"{APP}.sessions.length === 2", "Second fixture did not connect")
    await cdp.evaluate(f"{APP}.toggleSplit('rows'); true")
    await cdp.wait("JSON.parse(localStorage.lightxterm_layout).lastWorkspace[1]?.pane === 0", "Pane order missing")
    await cdp.evaluate("location.reload(); true")
    await cdp.wait("!!document.querySelector('.workspace-restore-actions')", "Restore action missing")
    assert await cdp.evaluate(f"{APP}.sessions.length === 0")
    await cdp.evaluate("document.querySelector('.workspace-restore-actions button').click(); true")
    await cdp.wait(f"{APP}.split === 'rows' && {APP}.sessions.every(s => s.status === 'connected')",
                   "Manual restore did not reopen the split")
    assert await cdp.evaluate(f"""(() => {{
        const app = {APP}
        const [first, second] = app.sessions
        return app.activeSession === second && app.panes[0] === second.sessionId &&
            app.panes[1] === first.sessionId && !app.showContextDock && !second.pinned &&
            first.pinned && first.contextDockOpen && first.dockTab === 'mcp' &&
            first.dockWidth === 447 && !first.mcpUrl
    }})()""")
    print("Manual workspace restore kept pane order, focus, pin and independent docks", flush=True)


async def main():
    root = Path(__file__).resolve().parents[1]
    executable = root / "src-tauri" / "target" / "debug" / "lightxterm.exe"
    async with await asyncio.start_server(echo, HOST, 0) as echo_server:
        SshServer.echo_port = echo_server.sockets[0].getsockname()[1]

        async def shell(process):
            process.stdout.write("recovery-fixture-ready\n")
            while True:
                try:
                    line = await process.stdin.readline()
                except asyncssh.TerminalSizeChanged:
                    continue
                if not line:
                    process.exit(0)
                    return
                process.stdout.write(line)

        with TemporaryDirectory(prefix="lightxterm-recovery-", ignore_cleanup_errors=True) as profile:
            fixture = Path(profile)
            remote = fixture / "remote"
            (remote / "home" / "fixture").mkdir(parents=True)
            (remote / "home" / "fixture" / "permission.txt").write_text("permission fixture", encoding="utf-8")
            async with await asyncssh.listen(
                HOST, 0, server_factory=SshServer, process_factory=shell,
                server_host_keys=[asyncssh.generate_private_key("ssh-ed25519")],
                sftp_factory=lambda channel: TrackedSftp(channel, chroot=str(remote)),
            ) as target, await asyncssh.listen(
                HOST, 0, server_factory=SshServer, process_factory=shell,
                server_host_keys=[asyncssh.generate_private_key("ssh-ed25519")],
            ) as ssh:
                SshServer.target_port = target.get_port()
                link = NetworkLink(ssh.get_port())
                await link.open()
                debug_port = unused_port()
                log_path = Path(profile) / "fixture-app.log"
                with log_path.open("w+b") as log:
                    app = subprocess.Popen([executable], cwd=root, creationflags=subprocess.CREATE_NO_WINDOW,
                                           stdout=log, stderr=subprocess.STDOUT, env={
                        **os.environ, "WEBVIEW2_USER_DATA_FOLDER": profile,
                        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS": f"--remote-debugging-port={debug_port}",
                    })
                    try:
                        url = await eventually(lambda: debugger_target(debug_port), "WebView2 devtools did not start")
                        async with websockets.connect(url) as ws:
                            cdp = DevTools(ws)
                            try:
                                await verify_local_terminal(cdp)
                                await verify(cdp, link, SshServer.echo_port, debug_port, url)
                                await verify_workspace_tools(cdp, ssh.get_port(), target.get_port(), fixture)
                                await verify_layout_restore(cdp)
                                await verify_connection_form(cdp)
                                assert await cdp.evaluate("!localStorage.lightxterm_connections.includes('fixture-only-password')")
                            finally:
                                await cdp.evaluate(f"""
                                    document.querySelector('#app')?.__vue_app__ && Promise.all(
                                        {APP}.connections
                                            .filter(c => (['fixture', 'gateway', 'target'].includes(c.id) || c.name === '127.0.0.1')
                                                && c.password === 'fixture-only-password' && c.credentialId)
                                            .map(c => window.__TAURI__.core.invoke('credential', {{
                                                id: c.credentialId, action: 'delete'
                                            }}))
                                    )
                                """)
                    except Exception:
                        print(log_path.read_text(encoding="utf-8", errors="replace"), flush=True)
                        raise
                    finally:
                        app.terminate()
                        app.wait(timeout=10)
                        await link.cut()


if __name__ == "__main__":
    asyncio.run(main())
