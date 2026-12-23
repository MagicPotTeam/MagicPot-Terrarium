"""Update a released installation with the installer built from this checkout, on a real Windows.

Each scenario installs the released installer (the version users already have) into a real folder,
puts user files into the installation directory, runs the new installer and compares the hashes of
those files. The real product name, registry records and uninstaller are used, so this only runs
on a disposable GitHub-hosted runner.

The first scenario is the control: the released installer over its own installation has no guard and
must lose user files. If it does not, a pass in the other scenarios says nothing about the guard.

python check.py --old OLD.exe --old-version X --new NEW.exe --new-version Y --results DIR
"""

import argparse
import hashlib
import json
import os
import shutil
import stat
import struct
import subprocess
import sys
import time
import traceback
import winreg
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import windows_ui  # noqa: E402

PRODUCT = 'magicpot'
GUID = '3def7536-4277-5cd5-b33d-aaee9663ccca'  # UUIDv5 of the appId com.magicpot.app
UNINSTALL_KEY = r'Software\Microsoft\Windows\CurrentVersion\Uninstall' + '\\' + GUID
INSTALL_KEY = 'Software\\' + GUID
SAVED_VALUE = 'UninstallStringBeforeUpdate'  # keep-install-directory.nsh
# The real uninstaller asks this even when silent (magicpot-uninstall-cleanup.nsh); answer No.
DATA_QUESTION = ('Delete MagicPot user configuration', 7)
STEP_TIMEOUT = 420
REGISTRY_VIEWS = (
    ('HKCU', winreg.HKEY_CURRENT_USER, winreg.KEY_WOW64_64KEY),
    ('HKLM', winreg.HKEY_LOCAL_MACHINE, winreg.KEY_WOW64_64KEY),
    ('HKLM32', winreg.HKEY_LOCAL_MACHINE, winreg.KEY_WOW64_32KEY),
)
# What a user can have inside the installation directory; none of it is shipped by the installer.
USER_FILES = {
    r'ComfyUI_windows_portable\ComfyUI\models\checkpoints\fake.safetensors': 'fake model',
    r'ComfyUI_windows_portable\ComfyUI\custom_nodes\my_node\node.py': 'custom node',
    r'ComfyUI_windows_portable\python_embeded\python.exe': 'comfy python',
    r'kohakuterrarium\src\server.py': 'kt source',
    r'kt_python\python.exe': 'kt python',
    r'aiengineelectron\storage\projects.json': 'legacy user data',
    '我的 项目\\未命名 画布.json': 'user canvas',
    r'customSkills\my-own-skill\skill.json': 'a skill the user added',
    r'notes.txt': 'a loose file of the user',
}


def require_disposable_runner():
    """The scenarios install, update and uninstall the real product and delete its records."""
    if (
        os.environ.get('GITHUB_ACTIONS') != 'true'
        or os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted'
    ):
        sys.exit(
            'Refusing to run: this installs and uninstalls the real magicpot, deletes its registry '
            'records and its folders. It only runs on a disposable GitHub-hosted runner '
            '(GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=github-hosted).'
        )


# --- registry -------------------------------------------------------------------------------------


def _read_value(root, view, key, name):
    try:
        with winreg.OpenKey(root, key, 0, winreg.KEY_READ | view) as handle:
            return winreg.QueryValueEx(handle, name)[0]
    except OSError:
        return None


def _key_exists(root, view, key):
    try:
        with winreg.OpenKey(root, key, 0, winreg.KEY_READ | view):
            return True
    except OSError:
        return False


def read_records():
    """The installation records of the product, per hive."""
    found = {}
    for label, root, view in REGISTRY_VIEWS:
        if not (_key_exists(root, view, UNINSTALL_KEY) or _key_exists(root, view, INSTALL_KEY)):
            continue
        found[label] = {
            'InstallLocation': _read_value(root, view, INSTALL_KEY, 'InstallLocation'),
            'UninstallString': _read_value(root, view, UNINSTALL_KEY, 'UninstallString'),
            'DisplayVersion': _read_value(root, view, UNINSTALL_KEY, 'DisplayVersion'),
            'saved': _read_value(root, view, UNINSTALL_KEY, SAVED_VALUE),
        }
    return found


def _delete_key(root, view, key):
    try:
        with winreg.OpenKey(root, key, 0, winreg.KEY_ALL_ACCESS | view) as handle:
            while True:
                try:
                    child = winreg.EnumKey(handle, 0)
                except OSError:
                    break
                _delete_key(root, view, f'{key}\\{child}')
    except FileNotFoundError:
        return
    winreg.DeleteKeyEx(root, key, view, 0)


def delete_records():
    require_disposable_runner()
    for _, root, view in REGISTRY_VIEWS:
        for key in (UNINSTALL_KEY, INSTALL_KEY):
            _delete_key(root, view, key)


# --- files and processes --------------------------------------------------------------------------


def file_hash(path):
    if not path.is_file():
        return None
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def add_user_files(folder):
    for relative, content in USER_FILES.items():
        target = folder / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, 'utf-8')


def user_hashes(folder):
    return {relative: file_hash(folder / relative) for relative in USER_FILES}


def compare_user_files(before, after):
    lost = [name for name in USER_FILES if after[name] is None]
    changed = [name for name in USER_FILES if after[name] not in (None, before[name])]
    return lost, changed


def app_version(folder):
    """The version inside resources/app.asar: the app that is really on disk."""
    try:
        with (folder / 'resources' / 'app.asar').open('rb') as stream:
            _, header_size = struct.unpack('<II', stream.read(8))
            header = stream.read(header_size)
            length = struct.unpack('<I', header[4:8])[0]
            entry = json.loads(header[8 : 8 + length])['files']['package.json']
            stream.seek(8 + header_size + int(entry['offset']))
            return json.loads(stream.read(entry['size']))['version']
    except (OSError, KeyError, ValueError, struct.error):
        return None


def quoted_program(command_line):
    """The program of an UninstallString such as "C:\\x\\Uninstall magicpot.exe" /currentuser."""
    text = command_line or ''
    return Path(text[1:].split('"', 1)[0]) if text.startswith('"') else None


def same_folder(recorded, folder):
    if not recorded:
        return False
    return os.path.normcase(os.path.normpath(recorded)) == os.path.normcase(
        os.path.normpath(str(folder))
    )


def end_running_app():
    """The "run" box of the finish page is unticked; end and report an app that runs anyway."""
    name = f'{PRODUCT}.exe'
    pids = [pid for pid, (_, image) in windows_ui.processes().items() if image.lower() == name]
    for pid in pids:
        windows_ui.end_process(pid)
    return pids


def remove_folder(path):
    require_disposable_runner()

    def make_writable(function, target, _):
        os.chmod(target, stat.S_IWRITE)
        function(target)

    for _attempt in range(5):
        if not path.exists():
            return
        try:
            shutil.rmtree(path, onerror=make_writable)
            return
        except OSError:
            time.sleep(3)
    shutil.rmtree(path, onerror=make_writable)


def delete_file(path, timeout=30):
    """A process that has just ended can still hold its file for a moment."""
    require_disposable_runner()
    deadline = time.monotonic() + timeout
    while True:
        try:
            path.unlink()
            return
        except PermissionError:
            if time.monotonic() > deadline:
                raise
            time.sleep(1)


# --- installers -----------------------------------------------------------------------------------


def silent(installer, *flags, folder=None):
    """How a script installs silently. NSIS wants /D= last and unquoted, even with spaces."""
    line = ' '.join([f'"{installer}"', '/S', *flags])
    return f'{line} /D={folder}' if folder else line


def like_the_app(installer, folder):
    """updateManager.ts: spawn(installer, ['/D=' + directory]), with its window.

    Node quotes an argument that holds a space the same way Python does for a list.
    """
    return [str(installer), f'/D={folder}']


class Abort(Exception):
    """A step the rest of the scenario depends on failed."""


class Scenario:
    def __init__(self, check, name, title):
        self.check = check
        self.name = name
        self.title = title
        self.steps = []
        self.failures = []
        self.notes = []
        self.lost = []
        self.changed = []
        self.user_folder = None
        self._before = None

    def folder(self, name):
        # The folder name ends with the product name, as a real installation directory does.
        return self.check.work / name / PRODUCT

    def expect(self, condition, message):
        if not condition:
            self.failures.append(message)

    def require(self):
        if self.failures:
            raise Abort

    def run(self, label, command, **window_options):
        require_disposable_runner()
        self.check.log(f'  [{self.name}] {label}: {command}')
        result = windows_ui.run(
            command, questions=(DATA_QUESTION,), timeout=STEP_TIMEOUT, **window_options
        )
        result.update(
            step=label, command=command, appsEnded=end_running_app(), records=read_records()
        )
        self.steps.append(result)
        self.check.log(
            f'  [{self.name}]   exit {result["exit"]} after {result["seconds"]} s, '
            f'{len(result["pages"])} page(s), {len(result["boxes"])} message box(es)'
        )
        timed_out = ' (timed out)' if result['timedOut'] else ''
        ended = result['exit'] == 0 and not timed_out
        self.expect(ended, f'{label}: exit {result["exit"]}{timed_out}')
        self.expect(not result['unexpected'], f'{label}: unexpected message: {result["unexpected"]}')
        if result['appsEnded']:
            self.notes.append(f'{label}: the app was running afterwards and was ended')
        return result

    def expect_installed(self, folder, version, all_users=False):
        records = read_records()
        wanted = ('HKLM', 'HKLM32') if all_users else ('HKCU',)
        mine = [records[hive] for hive in wanted if hive in records]
        self.expect(
            len(mine) == 1 and len(records) == 1,
            f'records in {sorted(records)}, expected one in {wanted[0]}',
        )
        for record in mine[:1]:
            location = record['InstallLocation']
            self.expect(
                same_folder(location, folder), f'InstallLocation is {location!r}, expected {folder}'
            )
            program = quoted_program(record['UninstallString'])
            self.expect(
                program is not None and program.is_file(),
                f'UninstallString names no existing file: {record["UninstallString"]!r}',
            )
            self.expect(record['saved'] is None, f'a saved value is left: {record["saved"]!r}')
            self.expect(
                record['DisplayVersion'] == version,
                f'DisplayVersion is {record["DisplayVersion"]}, expected {version}',
            )
        found = app_version(folder)
        self.expect(found == version, f'the app in {folder} is {found}, expected {version}')
        self.expect((folder / f'{PRODUCT}.exe').is_file(), f'no {PRODUCT}.exe in {folder}')

    def install_old(self, folder, all_users=False):
        """The released version, installed by a script. Returns the installation directory."""
        if all_users:
            self.run('released version, all users, silent', silent(self.check.old, '/allusers'))
            record = read_records().get('HKLM') or read_records().get('HKLM32') or {}
            folder = Path(record.get('InstallLocation') or self.check.all_users_folder)
        else:
            self.run('released version, silent', silent(self.check.old, folder=folder))
        self.expect_installed(folder, self.check.old_version, all_users)
        self.require()
        return folder

    def put_user_files(self, folder):
        shipped = [name for name in USER_FILES if (folder / name).exists()]
        self.expect(not shipped, f'the installer ships files the check uses: {shipped}')
        self.require()
        add_user_files(folder)
        self.user_folder = folder
        self._before = user_hashes(folder)

    def expect_user_files_kept(self):
        self.lost, self.changed = compare_user_files(self._before, user_hashes(self.user_folder))
        self.expect(not self.lost, f'LOST user files: {self.lost}')
        self.expect(not self.changed, f'CHANGED user files: {self.changed}')


# --- scenarios ------------------------------------------------------------------------------------


def scenario_x(s):
    """The control: without the guard, installing over an installation loses user files."""
    folder = s.install_old(s.folder('x'))
    s.put_user_files(folder)
    s.run('released installer over itself, silent', silent(s.check.old, folder=folder))
    s.expect_installed(folder, s.check.old_version)
    # Not stored in s.lost: losing files is what is wanted here.
    lost, _ = compare_user_files(s._before, user_hashes(folder))
    s.expect(
        bool(lost),
        'the control lost no file: the released installer kept them without a guard, so a pass in '
        'the other scenarios says nothing about the guard',
    )
    s.notes.append(f'control: {len(lost)} of {len(USER_FILES)} user files lost without the guard')


def update_like_the_app(s, folder_name):
    folder = s.install_old(s.folder(folder_name))
    s.put_user_files(folder)
    s.run('new installer, started as the app does', like_the_app(s.check.new, folder), press_pages=True)
    s.expect_user_files_kept()
    s.expect_installed(folder, s.check.new_version)


def scenario_a(s):
    update_like_the_app(s, 'a')


def scenario_a2(s):
    # A space makes the app quote /D=, which the installer's own /D= reading handles differently.
    update_like_the_app(s, 'a2 with space')


def scenario_b(s):
    folder = s.install_old(s.folder('b'))
    s.put_user_files(folder)
    s.run('new installer, silent', silent(s.check.new, folder=folder))
    s.expect_user_files_kept()
    s.expect_installed(folder, s.check.new_version)


def scenario_c(s):
    folder = s.install_old(s.folder('c'))
    delete_records()
    s.notes.append('records deleted: the state of an unpacked copy updated for the first time')
    s.put_user_files(folder)
    s.run('new installer, started as the app does', like_the_app(s.check.new, folder), press_pages=True)
    s.expect_user_files_kept()
    s.expect_installed(folder, s.check.new_version)


def scenario_d(s):
    folder = s.install_old(s.folder('d'))
    s.put_user_files(folder)
    for label in ('first update', 'second update, the same new installer again'):
        if label.startswith('second'):
            # The version is already the new one: only a run that really installs brings this back.
            delete_file(folder / f'{PRODUCT}.exe')
        s.run(label, like_the_app(s.check.new, folder), press_pages=True)
        s.expect_user_files_kept()
        s.expect_installed(folder, s.check.new_version)
        s.require()


def scenario_e(s):
    old_folder = s.install_old(s.folder('e-old'))
    new_folder = s.folder('e-new')
    s.put_user_files(old_folder)
    s.run('new installer into another folder', like_the_app(s.check.new, new_folder), press_pages=True)
    s.expect_user_files_kept()
    s.expect_installed(new_folder, s.check.new_version)
    left = [p.name for p in old_folder.glob(f'Uninstall {PRODUCT}.exe*')]
    s.expect(not left, f'the previous uninstaller is still in the old folder: {left}')


def scenario_f1(s):
    folder = s.install_old(None, all_users=True)
    s.put_user_files(folder)
    s.run('new installer, all users, silent', silent(s.check.new, '/allusers'))
    s.expect_user_files_kept()
    s.expect_installed(folder, s.check.new_version, all_users=True)


def scenario_f2(s):
    folder = s.install_old(None, all_users=True)
    s.put_user_files(folder)
    run = s.run(
        'new installer with its window, "all users" chosen',
        like_the_app(s.check.new, folder),
        press_pages=True,
        choose_all_users=True,
    )
    chosen = [p['installModePage'] for p in run['pages'] if 'installModePage' in p]
    s.expect(
        bool(chosen) and chosen[0].get('allUsersChosen'), f'"all users" was not chosen: {chosen}'
    )
    s.expect_user_files_kept()
    s.expect_installed(folder, s.check.new_version, all_users=True)


def scenario_g(s):
    folder = s.install_old(s.folder('g'))
    s.put_user_files(folder)
    run = s.run(
        'new installer for all users over a per-user installation',
        like_the_app(s.check.new, folder),
        press_pages=True,
        choose_all_users=True,
    )
    s.expect_user_files_kept()
    chosen = [p['installModePage'] for p in run['pages'] if 'installModePage' in p]
    s.expect(
        bool(chosen) and chosen[0].get('allUsersChosen'), f'"all users" was not chosen: {chosen}'
    )
    records = read_records()
    machine = records.get('HKLM') or records.get('HKLM32') or {}
    s.expect(
        machine.get('DisplayVersion') == s.check.new_version,
        f'no all-users record of the new version: {records}',
    )
    found = app_version(folder)
    s.expect(found == s.check.new_version, f'the app in {folder} is {found}')
    # Both records stay (per user and all users); that is noted, not judged.
    s.notes.append(f'records afterwards: {records}')


def scenario_h(s):
    folder = s.folder('h')
    s.run('new version, silent', silent(s.check.new, folder=folder))
    s.expect_installed(folder, s.check.new_version)
    s.require()
    s.put_user_files(folder)
    s.run('released (old) installer over it, silent', silent(s.check.old, folder=folder))
    s.expect_user_files_kept()
    s.expect_installed(folder, s.check.old_version)


def scenario_i(s):
    folder = s.folder('i')
    s.run('new version, silent', silent(s.check.new, folder=folder))
    s.expect_installed(folder, s.check.new_version)
    s.require()
    s.put_user_files(folder)
    uninstaller = folder / f'Uninstall {PRODUCT}.exe'
    run = s.run('uninstall', f'"{uninstaller}" /currentuser /S')
    asked = any(DATA_QUESTION[0] in box.get('text', '') for box in run['boxes'])
    s.notes.append(f'the data question was {"answered No" if asked else "not shown"}')
    deadline = time.monotonic() + 120
    while folder.exists() and time.monotonic() < deadline:
        time.sleep(2)
    left = [str(p.relative_to(folder)) for p in folder.rglob('*') if p.is_file()]
    s.expect(not left, f'a real uninstall left files: {left[:20]}')
    s.expect(not read_records(), f'a real uninstall left records: {read_records()}')


SCENARIOS = (
    ('x', 'control: released over released must lose files', scenario_x),
    ('a', 'per user: update started as the app does', scenario_a),
    ('a2', 'the same from a folder with a space (quoted /D=)', scenario_a2),
    ('b', 'per user: silent update', scenario_b),
    ('c', 'no installation record (unpacked copy)', scenario_c),
    ('d', 'two updates in a row', scenario_d),
    ('e', 'new version into another folder', scenario_e),
    ('f1', 'all users: silent update', scenario_f1),
    ('f2', 'all users: update with its window', scenario_f2),
    ('g', 'per user to all users, same folder', scenario_g),
    ('h', 'old installer over the new version', scenario_h),
    ('i', 'a real uninstall removes the installation', scenario_i),
)


class Check:
    def __init__(self, args):
        self.old = Path(args.old).resolve()
        self.new = Path(args.new).resolve()
        self.old_version = args.old_version
        self.new_version = args.new_version
        self.results = Path(args.results).resolve()
        self.work = Path(os.environ.get('RUNNER_TEMP') or r'C:\mp-update') / 'installer-update-check'
        program_files = os.environ.get('ProgramW6432') or r'C:\Program Files'
        self.all_users_folder = Path(program_files) / PRODUCT

    def log(self, line):
        print(line, flush=True)
        with (self.results / 'run.log').open('a', encoding='utf-8') as stream:
            stream.write(line + '\n')

    def reset(self):
        """A machine without the product, so scenarios do not depend on each other."""
        require_disposable_runner()
        end_running_app()
        delete_records()
        remove_folder(self.work)
        remove_folder(self.all_users_folder)

    def write_summary(self, results):
        summary = [{k: v for k, v in r.items() if k != 'steps'} for r in results]
        (self.results / 'summary.json').write_text(
            json.dumps(summary, ensure_ascii=False, indent=1), 'utf-8'
        )

    def run_scenario(self, name, title, body):
        scenario = Scenario(self, name, title)
        started = time.monotonic()
        self.log(f'== {name}: {title}')
        try:
            self.reset()
            body(scenario)
        except Abort:
            pass
        except Exception:
            scenario.failures.append(traceback.format_exc())
        result = {
            'scenario': name,
            'title': title,
            'passed': not scenario.failures,
            'lost': scenario.lost,
            'changed': scenario.changed,
            'failures': scenario.failures,
            'notes': scenario.notes,
            'seconds': round(time.monotonic() - started, 1),
            'steps': scenario.steps,
        }
        (self.results / f'{name}.json').write_text(
            json.dumps(result, ensure_ascii=False, indent=1, default=str), 'utf-8'
        )
        for line in scenario.failures + scenario.notes:
            self.log(f'  [{name}] {line}')
        self.log(f'  [{name}] {"PASS" if result["passed"] else "FAIL"}')
        return result


def summary_table(results):
    lines = [f'{"id":<4}{"result":<8}{"lost":>5}{"changed":>9}{"seconds":>9}  title']
    for r in results:
        lines.append(
            f'{r["scenario"]:<4}{"PASS" if r["passed"] else "FAIL":<8}{len(r["lost"]):>5}'
            f'{len(r["changed"]):>9}{r["seconds"]:>9}  {r["title"]}'
        )
    return '\n'.join(lines)


def main():
    require_disposable_runner()
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('old', 'old-version', 'new', 'new-version', 'results'):
        parser.add_argument(f'--{name}', required=True)
    args = parser.parse_args()

    check = Check(args)
    for installer in (check.old, check.new):
        if not installer.is_file():
            sys.exit(f'installer not found: {installer}')
    check.results.mkdir(parents=True, exist_ok=True)
    check.log(
        f'released {check.old.name} ({check.old_version}), new {check.new.name} ({check.new_version})'
    )

    results = []
    for scenario in SCENARIOS:
        results.append(check.run_scenario(*scenario))
        # Written each time: what ran stays readable if the job is stopped later.
        check.write_summary(results)
    check.log('')
    check.log(summary_table(results))
    lost = sum(len(r['lost']) + len(r['changed']) for r in results)
    failed = [r['scenario'] for r in results if not r['passed']]
    check.log(f'user files lost or changed: {lost}; failed scenarios: {", ".join(failed) or "none"}')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
