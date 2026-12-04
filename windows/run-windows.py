"""Windows service entry point: PDFium, UTF-8 processes and ASCII OMR staging.

Canonical application source is maintained locally. This entry point serves
public-site only and never exposes the legacy score-material directory.
"""
import atexit
import faulthandler
import os
import functools
import json
import shutil
import subprocess as _subprocess
import sys
import tempfile
import threading
import time
import traceback
import types
import weakref
from pathlib import Path

root = Path(__file__).resolve().parent
os.environ['CLARINET_ROOT'] = str(root)
os.environ.setdefault('CLARINET_HOST', '0.0.0.0')
os.environ.setdefault('CLARINET_PORT', '3000')
os.environ['PYTHONUTF8'] = '1'  # child startup; parent pipes set encoding explicitly below

# Under pythonw.exe (the scheduled task) there is no console: send output to logs/
LOG_ROTATE_BYTES = 5 * 1024 * 1024


def rotate_log(path: Path) -> None:
    # Windows cannot rename a log the running server holds open, so rotate at startup only.
    try:
        if path.stat().st_size > LOG_ROTATE_BYTES:
            os.replace(path, path.with_name(path.name + '.1'))
    except OSError:
        pass


if sys.stdout is None or sys.stderr is None:
    (root / 'logs').mkdir(exist_ok=True)
    for _log_name in ('player.log', 'player-error.log'):
        rotate_log(root / 'logs' / _log_name)
    sys.stdout = open(root / 'logs' / 'player.log', 'a', encoding='utf-8', buffering=1)
    sys.stderr = open(root / 'logs' / 'player-error.log', 'a', encoding='utf-8', buffering=1)
HOMR_SELECT = 'homr-select.json'


def selected_homr(install_root: Path) -> Path:
    """The homr recognizer to run: the one homr-select.json names, else the shared runtime.

    homr-runtime is also the service's own Python, so a homr upgrade is installed
    beside it and switched to by writing {"homr": "<absolute path to homr.exe>"}
    to this file; deleting the file switches back. A selection that is unreadable
    or names a missing file falls back to the shared runtime, so recognition never
    ends up without an engine. Releases never ship or replace this file.
    """
    default = install_root / 'homr-runtime' / 'Scripts' / 'homr.exe'
    try:
        chosen = Path(json.loads((install_root / HOMR_SELECT).read_text(encoding='utf-8'))['homr'])
    except (OSError, ValueError, KeyError, TypeError):
        return default
    return chosen if chosen.is_absolute() and chosen.is_file() else default


os.environ.setdefault('CLARINET_HOMR', str(selected_homr(root)))
print(f"homr recognizer: {os.environ['CLARINET_HOMR']}", flush=True)

import pypdfium2 as pdfium

import server

server.SITE = root / 'public-site'
if not (server.SITE / 'index.html').is_file():
    raise SystemExit('Public site is missing; the legacy site will not be served.')


# --- PDF rendering with serialized PDFium calls ---------------------------------

# PDFium shares process-global state even between different documents. Keep
# creation, rendering and destruction inside the same lock, including errors.
_pdf_lock = threading.RLock()


def _serialized_pdf(function):
    @functools.wraps(function)
    def invoke(*args, **kwargs):
        with _pdf_lock:
            return function(*args, **kwargs)
    return invoke

def _open_pdf(path: Path) -> pdfium.PdfDocument:
    try:
        document = pdfium.PdfDocument(str(path))
    except pdfium.PdfiumError as error:
        raise RuntimeError('cannot open PDF') from error
    if len(document) == 0:
        document.close()
        raise RuntimeError('cannot open PDF')
    return document


@_serialized_pdf
def pdf_page_count(pdf_path: Path) -> int:
    document = _open_pdf(pdf_path)
    try:
        return len(document)
    finally:
        document.close()


@_serialized_pdf
def extract_pdf_pages(source: Path, target: Path, first_page: int, last_page: int) -> None:
    document = _open_pdf(source)
    try:
        if first_page < 1 or last_page < first_page or last_page > len(document):
            raise RuntimeError('invalid page range')
        output = pdfium.PdfDocument.new()
        try:
            output.import_pages(document, list(range(first_page - 1, last_page)))
            output.save(str(target))
        finally:
            output.close()
    finally:
        document.close()
    if not target.is_file():
        raise RuntimeError('無法擷取選擇的 PDF 頁面')


@_serialized_pdf
def render_pdf(pdf_path: Path, pages_dir: Path) -> list[str]:
    pages_dir.mkdir(parents=True, exist_ok=True)
    for old_page in pages_dir.glob('page-*.png'):
        old_page.unlink()
    document = _open_pdf(pdf_path)
    try:
        for index in range(len(document)):
            page = document[index]
            try:
                width, _height = page.get_size()
                scale = min(3.0, 1800 / max(width, 1))
                bitmap = page.render(scale=scale, fill_color=(255, 255, 255, 255))
                try:
                    with bitmap.to_pil() as image:
                        image.save(pages_dir / f'page-{index + 1}.png', format='PNG')
                finally:
                    bitmap.close()
            finally:
                page.close()
    finally:
        document.close()
    pages = server.ordered_page_files(pages_dir)
    if not pages:
        raise RuntimeError('PDF 沒有可顯示的頁面')
    return [f'pages/{page.name}' for page in pages]


server.pdf_page_count = pdf_page_count
server.extract_pdf_pages = extract_pdf_pages
server.render_pdf = render_pdf


# --- Windows file sharing and non-ASCII image paths -------------------------

_atomic_json_original = server.atomic_json
_json_lock_guard = threading.Lock()
_json_locks = weakref.WeakValueDictionary()
_json_retry_delays = (.01, .02, .04, .08, .16, .25, .4)


def atomic_json(path: Path, value: dict) -> None:
    # Unique temporary files alone do not serialize ReplaceFile/MoveFileEx on
    # Windows. Readers can also briefly hold the destination without DELETE
    # sharing, so retry sharing/access conflicts with a bounded backoff.
    key = os.path.normcase(str(path.resolve()))
    with _json_lock_guard:
        lock = _json_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _json_locks[key] = lock
    with lock:
        for attempt in range(len(_json_retry_delays) + 1):
            try:
                _atomic_json_original(path, value)
                return
            except PermissionError:
                if attempt == len(_json_retry_delays):
                    raise
                time.sleep(_json_retry_delays[attempt])


server.atomic_json = atomic_json
_run_homr_page_original = server.run_homr_page


def homr_work_root() -> Path:
    path = Path(os.environ.get('CLARINET_HOMR_WORK', str(root.parent / 'cache' / 'homr-windows'))).resolve()
    if not str(path).isascii():
        raise RuntimeError('CLARINET_HOMR_WORK must be an ASCII-only path on Windows')
    path.mkdir(parents=True, exist_ok=True)
    return path


def run_homr_page(png_path: Path, job, timeout_seconds: int) -> tuple[Path, Path]:
    # OpenCV's Windows imread cannot open a UTF-8 absolute filename containing
    # Chinese characters. Only generated page images are staged here; original
    # PDFs and library files stay in place. Use the existing process manager so
    # cancellation and timeouts still terminate the actual recognizer process.
    if job is not None and job.cancelled.is_set():
        raise server.ProcessingCancelled('辨識已取消')
    with tempfile.TemporaryDirectory(prefix='page-', dir=homr_work_root()) as directory:
        staged = Path(directory) / 'page.png'
        shutil.copyfile(png_path, staged)
        xml, staff = _run_homr_page_original(staged, job, timeout_seconds)
        output_xml = png_path.with_suffix('.musicxml')
        output_staff = png_path.with_suffix('.txt')
        shutil.copyfile(xml, output_xml)
        if staff.is_file():
            shutil.copyfile(staff, output_staff)
        return output_xml, output_staff


server.run_homr_page = run_homr_page


_run_homr_segmentation_original = server.run_homr_segmentation


def run_homr_segmentation(png_path: Path, job, timeout_seconds: int) -> bool:
    # Same OpenCV limitation as run_homr_page: the sidecar loads the page with
    # homr's imread, so it runs on an ASCII-staged copy and only the finished
    # JSON comes back, next to the original page. Never raises except for a
    # cancelled job; any failure means that page aligns without segmentation.
    if job is not None and job.cancelled.is_set():
        raise server.ProcessingCancelled('辨識已取消')
    target = server.homr_segmentation_path(png_path)
    partial = target.with_name(target.name + '.tmp')
    try:
        target.unlink(missing_ok=True)
        partial.unlink(missing_ok=True)
        with tempfile.TemporaryDirectory(prefix='seg-', dir=homr_work_root()) as directory:
            staged = Path(directory) / 'page.png'
            shutil.copyfile(png_path, staged)
            if not _run_homr_segmentation_original(staged, job, timeout_seconds):
                return False
            shutil.copyfile(server.homr_segmentation_path(staged), partial)
            os.replace(partial, target)
            return True
    except server.ProcessingCancelled:
        raise
    except Exception:
        return False
    finally:
        try:
            partial.unlink(missing_ok=True)
        except OSError:
            pass


server.run_homr_segmentation = run_homr_segmentation


# --- Tailscale (Windows CLI talks to the system service; no socket flag) -----

TAILSCALE_EXE = Path(os.environ.get('ProgramFiles', r'C:\Program Files')) / 'Tailscale' / 'tailscale.exe'
server.TAILSCALE_CLI_CANDIDATES = (str(TAILSCALE_EXE),)


def tailscale_json(*arguments: str) -> dict:
    if not TAILSCALE_EXE.is_file():
        return {}
    try:
        result = _subprocess.run(
            [str(TAILSCALE_EXE), *arguments], capture_output=True, text=True,
            encoding='utf-8', timeout=2, check=True,
            creationflags=_subprocess.CREATE_NO_WINDOW,
        )
        value = server.json.loads(result.stdout)
        return value if isinstance(value, dict) else {}
    except (OSError, _subprocess.SubprocessError, ValueError):
        return {}


server.tailscale_json = tailscale_json


# --- Console-less child processes --------------------------------------------

def _text_encoding(kwargs: dict) -> None:
    if (kwargs.get('text') or kwargs.get('universal_newlines')) and kwargs.get('encoding') is None:
        kwargs['encoding'] = 'utf-8'


class _Popen(_subprocess.Popen):
    def __init__(self, args, *rest, **kwargs):
        _text_encoding(kwargs)
        # CREATE_NO_WINDOW prevents console flashes; GUI applications retain their UI.
        kwargs.setdefault('creationflags', _subprocess.CREATE_NO_WINDOW)
        super().__init__(args, *rest, **kwargs)


_shim = types.ModuleType('subprocess')
_shim.__dict__.update(_subprocess.__dict__)
_shim.Popen = _Popen


def _run(*args, **kwargs):
    _text_encoding(kwargs)
    kwargs.setdefault('creationflags', _subprocess.CREATE_NO_WINDOW)
    # subprocess.run uses its own module's Popen, not our shim's Popen.
    # Set UTF-8 here as well for the non-managed recognizer/preflight path.
    return _subprocess.run(*args, **kwargs)


_shim.run = _run
server.subprocess = _shim


# --- Timestamped logs and staying up ---------------------------------------------

class TimestampedStream:
    """Prefix every line with local time; server.py's own log lines carry none."""

    def __init__(self, stream):
        self._stream = stream
        self._lock = threading.Lock()
        self._line_start = True

    def write(self, text: str) -> int:
        with self._lock:
            for part in text.splitlines(keepends=True):
                if self._line_start:
                    self._stream.write(time.strftime('%Y-%m-%d %H:%M:%S '))
                self._stream.write(part)
                self._line_start = part.endswith(('\n', '\r'))
        return len(text)

    def flush(self) -> None:
        self._stream.flush()

    def __getattr__(self, name):
        return getattr(self._stream, name)


_restart_requested = threading.Event()


class RestartingHTTPServer(server.ThreadingHTTPServer):
    request_queue_size = 128

    # The toolbar's 「關閉」 button (/api/shutdown) ends server.main(). Nobody at
    # the PC would start it again, so serve() turns that into a restart.
    def shutdown(self) -> None:
        _restart_requested.set()
        super().shutdown()


server.ThreadingHTTPServer = RestartingHTTPServer


def serve(main=None, sleep=time.sleep, clock=time.monotonic) -> None:
    """Run the player until Ctrl+C. /api/shutdown restarts it after 2 s; a crash
    in main() restarts it after 10 s, backing off to 5 min while it keeps failing.
    To really stop it, stop or disable the scheduled task."""
    main = main or server.main
    crash_delay = 10
    while True:
        _restart_requested.clear()
        started = clock()
        try:
            main()
        except Exception:
            traceback.print_exc()
            if clock() - started >= 60:
                crash_delay = 10
            print(f'player crashed; restarting in {crash_delay} s', file=sys.stderr, flush=True)
            sleep(crash_delay)
            crash_delay = min(crash_delay * 2, 300)
            continue
        if not _restart_requested.is_set():
            return  # Ctrl+C in a foreground run
        crash_delay = 10
        print('stopped from /api/shutdown; restarting in 2 s', flush=True)
        sleep(2)


def configure_logging() -> None:
    sys.stdout = TimestampedStream(sys.stdout)
    sys.stderr = TimestampedStream(sys.stderr)
    faulthandler.enable(file=sys.stderr._stream)  # native crashes (onnxruntime, PDFium) leave a stack
    print(f'player process start pid={os.getpid()} version={server.app_version()}', flush=True)
    atexit.register(lambda: print(f'player process exit pid={os.getpid()}', flush=True))


if __name__ == '__main__':
    configure_logging()
    serve()
