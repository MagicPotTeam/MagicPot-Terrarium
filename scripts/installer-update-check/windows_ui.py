"""Start an installer or uninstaller and look after its windows.

Used by check.py. Only window messages to the started program and the processes it starts are
sent; nothing in this file installs or deletes anything by itself.
"""

import ctypes
import ctypes.wintypes as wt
import subprocess
import time

user32 = ctypes.WinDLL('user32', use_last_error=True)
kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)

ENUM_PROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

WM_GETTEXT, WM_COMMAND = 0x000D, 0x0111
BM_GETCHECK, BM_SETCHECK = 0x00F0, 0x00F1
GWL_STYLE = -16
CHECKBOX_STYLES = {2, 3, 5, 6}
RADIO_STYLES = {4, 9}
SMTO_ABORTIFHUNG = 0x0002
TH32CS_SNAPPROCESS = 0x00000002
# Cancel, No, OK: the order in which an unexpected message box is dismissed.
DISMISS_ORDER = (2, 7, 1)


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ('dwSize', wt.DWORD),
        ('cntUsage', wt.DWORD),
        ('th32ProcessID', wt.DWORD),
        ('th32DefaultHeapID', ctypes.c_size_t),
        ('th32ModuleID', wt.DWORD),
        ('cntThreads', wt.DWORD),
        ('th32ParentProcessID', wt.DWORD),
        ('pcPriClassBase', wt.LONG),
        ('dwFlags', wt.DWORD),
        ('szExeFile', wt.WCHAR * 260),
    ]


def _declare(library, name, restype, *argtypes):
    function = getattr(library, name)
    function.restype = restype
    function.argtypes = argtypes
    return function


EnumWindows = _declare(user32, 'EnumWindows', wt.BOOL, ENUM_PROC, wt.LPARAM)
EnumChildWindows = _declare(user32, 'EnumChildWindows', wt.BOOL, wt.HWND, ENUM_PROC, wt.LPARAM)
GetWindowThreadProcessId = _declare(
    user32, 'GetWindowThreadProcessId', wt.DWORD, wt.HWND, ctypes.POINTER(wt.DWORD)
)
IsWindowVisible = _declare(user32, 'IsWindowVisible', wt.BOOL, wt.HWND)
IsWindowEnabled = _declare(user32, 'IsWindowEnabled', wt.BOOL, wt.HWND)
GetClassNameW = _declare(user32, 'GetClassNameW', ctypes.c_int, wt.HWND, wt.LPWSTR, ctypes.c_int)
GetWindowLongW = _declare(user32, 'GetWindowLongW', wt.LONG, wt.HWND, ctypes.c_int)
GetDlgItem = _declare(user32, 'GetDlgItem', wt.HWND, wt.HWND, ctypes.c_int)
GetDlgCtrlID = _declare(user32, 'GetDlgCtrlID', ctypes.c_int, wt.HWND)
PostMessageW = _declare(user32, 'PostMessageW', wt.BOOL, wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM)
SendMessageTimeoutW = _declare(
    user32,
    'SendMessageTimeoutW',
    wt.LPARAM,
    wt.HWND,
    wt.UINT,
    wt.WPARAM,
    wt.LPARAM,
    wt.UINT,
    wt.UINT,
    ctypes.POINTER(ctypes.c_size_t),
)
CreateToolhelp32Snapshot = _declare(kernel32, 'CreateToolhelp32Snapshot', wt.HANDLE, wt.DWORD, wt.DWORD)
Process32FirstW = _declare(
    kernel32, 'Process32FirstW', wt.BOOL, wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)
)
Process32NextW = _declare(
    kernel32, 'Process32NextW', wt.BOOL, wt.HANDLE, ctypes.POINTER(PROCESSENTRY32W)
)
CloseHandle = _declare(kernel32, 'CloseHandle', wt.BOOL, wt.HANDLE)


def processes():
    """{pid: (parent pid, image name)} of everything running now."""
    snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snapshot in (None, ctypes.c_void_p(-1).value):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(entry)
        found = {}
        more = Process32FirstW(snapshot, ctypes.byref(entry))
        while more:
            found[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile)
            more = Process32NextW(snapshot, ctypes.byref(entry))
        return found
    finally:
        CloseHandle(snapshot)


def end_process(pid):
    subprocess.run(['taskkill', '/PID', str(pid), '/T', '/F'], capture_output=True)


def _follow(known, table, existing):
    """Add new children of the known processes to `known`; return those still running.

    A process that already ran before the start cannot be a child, even if its recorded parent
    id has since been reused by one of ours.
    """
    grew = True
    while grew:
        grew = False
        for pid, (parent, _) in table.items():
            if parent in known and pid not in known and pid not in existing:
                known.add(pid)
                grew = True
    return {pid for pid in known if pid in table}


def _class_of(hwnd):
    buffer = ctypes.create_unicode_buffer(128)
    GetClassNameW(hwnd, buffer, 128)
    return buffer.value


def _send(hwnd, message, wparam=0, lparam=0):
    result = ctypes.c_size_t(0)
    sent = SendMessageTimeoutW(
        hwnd, message, wparam, lparam, SMTO_ABORTIFHUNG, 5000, ctypes.byref(result)
    )
    return result.value if sent else None


def _text_of(hwnd):
    buffer = ctypes.create_unicode_buffer(2000)
    if _send(hwnd, WM_GETTEXT, len(buffer), ctypes.addressof(buffer)) is None:
        return ''
    return buffer.value.strip()


def _button_kind(hwnd):
    return GetWindowLongW(hwnd, GWL_STYLE) & 0x0F


def _children_of(hwnd):
    found = []

    def collect(child, _):
        found.append(child)
        return True

    EnumChildWindows(hwnd, ENUM_PROC(collect), 0)
    return found


def _dialogs_of(pids):
    found = []

    def collect(hwnd, _):
        owner = wt.DWORD()
        GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value in pids and IsWindowVisible(hwnd) and _class_of(hwnd) == '#32770':
            found.append(hwnd)
        return True

    EnumWindows(ENUM_PROC(collect), 0)
    return found


def _shown(children, class_name):
    return [child for child in children if IsWindowVisible(child) and _class_of(child) == class_name]


def _describe(hwnd):
    texts = []
    for child in _children_of(hwnd):
        if IsWindowVisible(child) and _class_of(child) in ('Static', 'Button', 'Edit'):
            text = _text_of(child)
            if text:
                texts.append(text[:400])
    return {'title': _text_of(hwnd), 'texts': texts[:24]}


def _is_wizard(hwnd):
    # The NSIS wizard always has Next (1), Cancel (2) and Back (3), shown or not.
    return all(GetDlgItem(hwnd, item) for item in (1, 2, 3))


def _fill_in_page(hwnd, choose_all_users):
    """Untick every box (no app start, no download) and, if wanted, pick "all users"."""
    buttons = _shown(_children_of(hwnd), 'Button')
    page = _describe(hwnd)
    page['unticked'] = []
    for button in buttons:
        if _button_kind(button) in CHECKBOX_STYLES and _send(button, BM_GETCHECK) == 1:
            _send(button, BM_SETCHECK, 0)
            page['unticked'].append(_text_of(button))
    radios = [button for button in buttons if _button_kind(button) in RADIO_STYLES]
    for_all = [radio for radio in radios if 'all users' in _text_of(radio).replace('&', '').lower()]
    if for_all:
        page['installModePage'] = {'allUsersPreselected': _send(for_all[0], BM_GETCHECK) == 1}
        if choose_all_users:
            # The page reads the radio state when it is left; setting it needs no active window.
            for radio in radios:
                _send(radio, BM_SETCHECK, 1 if radio == for_all[0] else 0)
            page['installModePage']['allUsersChosen'] = _send(for_all[0], BM_GETCHECK) == 1
    return page


def run(command, *, press_pages=False, choose_all_users=False, questions=(), timeout=900):
    """Run `command` until it and every process it started have ended.

    press_pages: press Next / Install / Finish on each wizard page (a run with its window).
    choose_all_users: pick "all users" on the install-mode page.
    questions: (text fragment, button id) pairs for the message boxes that are expected. Any
    other message box is dismissed and reported as unexpected.
    """
    existing = set(processes())
    started = time.monotonic()
    root = subprocess.Popen(command)
    known = {root.pid}
    pages, boxes, unexpected = [], [], []
    pressed, answered = {}, {}
    timed_out = False
    while True:
        # Asked before the snapshot: whatever an ended process started is already in it.
        ended = root.poll() is not None
        running = _follow(known, processes(), existing)
        if ended and not running - {root.pid}:
            break
        if time.monotonic() - started > timeout:
            timed_out = True
            boxes.extend({'openAtTimeout': _describe(hwnd)} for hwnd in _dialogs_of(running))
            for pid in running:
                end_process(pid)
            break
        for hwnd in _dialogs_of(running):
            if _is_wizard(hwnd):
                if not press_pages:
                    continue
                next_button = GetDlgItem(hwnd, 1)
                page_windows = tuple(sorted(_shown(_children_of(hwnd), '#32770')))
                ready = IsWindowVisible(next_button) and IsWindowEnabled(next_button)
                if not page_windows or not ready:
                    continue
                signature = (page_windows, _text_of(next_button))
                last = pressed.get(hwnd)
                # The same page again: give it time; press once more only if it stays.
                if last and last[0] == signature and time.monotonic() - last[1] < 30:
                    continue
                time.sleep(0.7)  # let the page finish setting up its controls
                if not IsWindowEnabled(next_button):
                    continue
                page = _fill_in_page(hwnd, choose_all_users)
                page['pressed'] = signature[1]
                pages.append(page)
                PostMessageW(hwnd, WM_COMMAND, 1, next_button)
                pressed[hwnd] = (signature, time.monotonic())
                continue
            children = _children_of(hwnd)
            buttons = _shown(children, 'Button')
            if not buttons:
                continue  # progress notes such as "verifying installer"
            if time.monotonic() - answered.get(hwnd, -60.0) < 10:
                continue
            text = ' '.join(filter(None, (_text_of(label) for label in _shown(children, 'Static'))))
            ids = [GetDlgCtrlID(button) for button in buttons]
            choice = next((button for fragment, button in questions if fragment in text), None)
            if choice not in ids:
                choice = next((button for button in DISMISS_ORDER if button in ids), ids[0])
                unexpected.append(text)
            boxes.append({'text': text, 'buttons': ids, 'pressed': choice})
            PostMessageW(hwnd, WM_COMMAND, choice, GetDlgItem(hwnd, choice))
            answered[hwnd] = time.monotonic()
        time.sleep(0.3)
    return {
        'exit': root.poll(),
        'seconds': round(time.monotonic() - started, 1),
        'timedOut': timed_out,
        'pages': pages,
        'boxes': boxes,
        'unexpected': unexpected,
    }
