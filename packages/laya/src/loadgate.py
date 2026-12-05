"""Steps aside when something else is using the GPU.

A watcher samples the card once a second. The card counts as busy when the median of the last five
utilization readings, or the video memory in use by other processes, is over LAYA_BUSY_PCT (80).
While it is busy, /v1/systemone answers 503 with Retry-After, so a client moves to its next server,
and after LAYA_BUSY_UNLOAD_S (30) seconds of it the checkpoints leave video memory. The card counts as
free again after LAYA_FREE_S (10) seconds with GPU utilization more than ten points below the limit,
video memory in use by other processes more than two points below it, and no watched game running.
The checkpoint then comes back. Utilization is not read while a request of ours is running, because
our own work would otherwise count against us. Anything that is not a CUDA device is never busy.

A game on the card counts as busy at once. LAYA_GAME_PROCS lists the program names to watch (default the two ARK
Survival Ascended programs), and the checkpoints leave video memory LAYA_GAME_UNLOAD_S (5) seconds after one starts.
Neither the game ending nor an idle unload brings them back on its own: the next request loads them again.

After LAYA_IDLE_UNLOAD_S (600) seconds with no request the checkpoints also leave video memory, so an idle server
holds none (0 turns this off). The first request after that loads them again before it answers. A server that has just
started holds none either: the first request loads them.

GET /load reports the same state for a client that wants to choose a server before it asks.

When LAYA_FAILOVER_URLS lists other Laya servers as comma-separated base URLs, a POST to /v1/systemone that arrives while this server is busy goes to the first server whose /load reports ready and not busy, and its response returns to the caller with an `x-laya-served-by` header naming that server. If the setting is unset or empty, or no listed server can answer, the caller gets the same 503 with Retry-After as before. LAYA_FAILOVER_PROBE_S (default 2) is the timeout in seconds for the /load probe, and LAYA_FAILOVER_TIMEOUT_S (default 120) is the timeout for the forwarded request, which does not count as served here and so does not reset the idle timer. Only the content type and `x-laya-forwarded: 1` are sent on, and a server that receives that header never forwards the request again, so two busy servers cannot pass a request back and forth. GET /load includes `sample_error`, holding the pynvml error text when the card cannot be read and null when it can, and the game check and idle unload keep running without those readings.

POST /yield unloads the checkpoints and adapters immediately, empties the CUDA cache, and answers 200 with JSON: `yielded` says whether anything was loaded, and `checkpoints_in_memory` is false. It counts as an idle unload, so GET /load still reports ready and the next /v1/systemone request reloads them first. The unload waits for a running request without blocking the event loop. Only loopback requests are served, and a request with an Origin header gets 403, since a web page could send it without a preflight when the server binds to all interfaces.
"""

import asyncio
import json
import os
import statistics
import threading
import time
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.request import Request, urlopen

CONTEXT_BYTES = 400 * 1024 * 1024   # what a CUDA context holds besides our tensors
DEFAULT_GAMES = "ArkAscended.exe,ArkAscendedServer.exe"
VRAM_MARGIN = 2.0   # other processes can hold video memory even when the GPU is idle


def running_games(names):
    """The names from `names` that are running now, matched without case. Windows only; elsewhere none."""
    wanted = {n.strip().lower() for n in names if n.strip()}
    if not wanted or os.name != "nt":
        return []
    import ctypes
    from ctypes import wintypes

    class Entry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", wintypes.LONG), ("dwFlags", wintypes.DWORD),
                    ("szExeFile", ctypes.c_wchar * 260)]

    k32 = ctypes.windll.kernel32
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    snap = k32.CreateToolhelp32Snapshot(0x2, 0)   # TH32CS_SNAPPROCESS
    if snap in (None, wintypes.HANDLE(-1).value):
        return []
    found = set()
    try:
        entry = Entry()
        entry.dwSize = ctypes.sizeof(Entry)
        ok = k32.Process32FirstW(wintypes.HANDLE(snap), ctypes.byref(entry))
        while ok:
            if entry.szExeFile.lower() in wanted:
                found.add(entry.szExeFile)
            ok = k32.Process32NextW(wintypes.HANDLE(snap), ctypes.byref(entry))
    finally:
        k32.CloseHandle(wintypes.HANDLE(snap))
    return sorted(found)


def empty_cuda_cache():
    """Hand cached video memory back to the driver. It does nothing without torch or a CUDA card."""
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except ImportError:
        pass


LOCAL_CLIENTS = {"127.0.0.1", "::1", "::ffff:127.0.0.1"}
# The most a busy request may carry while it waits to be handed to another server; a longer one is refused instead of held in memory.
MAX_FORWARD_BODY = int(os.environ.get("LAYA_MAX_BODY", str(8 * 1024 * 1024)))


class LoadWatch:
    def __init__(self, device, on_unload=None, on_reload=None):
        self.device = str(device)
        self.limit = float(os.environ.get("LAYA_BUSY_PCT", "80"))
        self.margin = 10.0
        self.unload_after = float(os.environ.get("LAYA_BUSY_UNLOAD_S", "30"))
        self.free_after = float(os.environ.get("LAYA_FREE_S", "10"))
        self.game_names = [n for n in os.environ.get("LAYA_GAME_PROCS", DEFAULT_GAMES).split(",") if n.strip()]
        self.game_unload_after = float(os.environ.get("LAYA_GAME_UNLOAD_S", "5"))
        self.idle_unload_after = float(os.environ.get("LAYA_IDLE_UNLOAD_S", "600"))
        self.on_unload, self.on_reload = on_unload, on_reload
        self.inflight = 0
        self.lock = threading.Lock()
        self.util = []
        self.gpu_util = None
        self.vram_other_pct = None
        self.sample_error = None
        self.busy = False
        self.reasons = []
        self.unloaded = False
        self.unload_reason = None   # "busy", "game" or "idle": only a busy card brings the checkpoints back by itself
        self.last_active = None
        self.requests = 0
        self._busy_since = None
        self._free_since = None
        self._nvml = None
        self.enabled = self.device.startswith("cuda")
        if self.enabled:
            threading.Thread(target=self._loop, name="loadwatch", daemon=True).start()

    # -- sampling

    def _open(self):
        if self._nvml is None:
            import pynvml
            pynvml.nvmlInit()
            index = int(self.device.split(":")[1]) if ":" in self.device else 0
            self._nvml = (pynvml, pynvml.nvmlDeviceGetHandleByIndex(index), index)
        return self._nvml

    def sample(self):
        nv, handle, index = self._open()
        import torch
        util = nv.nvmlDeviceGetUtilizationRates(handle).gpu
        mem = nv.nvmlDeviceGetMemoryInfo(handle)
        ours = (torch.cuda.memory_reserved(index) if torch.cuda.is_initialized() else 0) + CONTEXT_BYTES
        other = max(0, mem.used - ours) / mem.total * 100
        return util, other

    def _loop(self):
        while True:
            try:
                self.tick()
            except Exception:
                pass
            time.sleep(1.0)

    def tick(self, now=None):
        games = running_games(self.game_names)
        try:
            util, other_pct = self.sample()
            error = None
        except Exception as exc:
            util, other_pct = 0.0, 0.0
            error = str(exc)
        with self.lock:
            self.sample_error = error
        self.step(util, other_pct, time.time() if now is None else now, games)

    def touch(self, now=None):
        """A request started or finished."""
        self.last_active = time.time() if now is None else now

    def idle_seconds(self, now=None):
        if self.last_active is None:
            return None
        return round((time.time() if now is None else now) - self.last_active, 1)

    def mark_loaded(self):
        """The checkpoints came back through a request, not through the watcher."""
        with self.lock:
            self.unloaded, self.unload_reason = False, None

    def step(self, util, other_pct, now, games=()):
        """One reading. Split from the loop so it can be tested with made-up numbers."""
        with self.lock:
            if self.last_active is None:
                self.last_active = now
            if self.inflight == 0:
                self.util = (self.util + [util])[-5:]
            # Our own work in flight makes a reading meaningless, so with no earlier readings it counts as none.
            self.gpu_util = statistics.median(self.util) if self.util else (0.0 if self.inflight else util)
            self.vram_other_pct = other_pct
            hot = [name for name, v in (("GPU use", self.gpu_util), ("video memory", other_pct)) if v > self.limit]
            calm = self.gpu_util < self.limit - self.margin and other_pct < self.limit - VRAM_MARGIN and not games
            reason = None
            stale = False
            if hot or games:
                self._free_since = None
                if self._busy_since is None:
                    self._busy_since = now
                self.busy = True
                self.reasons = [f"{n} over {self.limit:.0f}%" for n in hot] + [f"{g} running" for g in games]
                limit = self.game_unload_after if games else self.unload_after
                stale = now - self._busy_since >= limit
                reason = "game" if games else "busy"
            elif self.busy:
                self.reasons = [f"recovering: GPU use {self.gpu_util:.0f}%, video memory {other_pct:.0f}%"]
                if not calm:
                    self._free_since = None
                else:
                    if self._free_since is None:
                        self._free_since = now
                    if now - self._free_since >= self.free_after:
                        self.busy, self.reasons, self._busy_since, self._free_since = False, [], None, None
            if self.busy:
                unload, reload_ = stale and not self.unloaded, False
            else:
                unload = False
                reload_ = self.unloaded and self.unload_reason == "busy"
                if (not self.unloaded and self.idle_unload_after > 0 and self.inflight == 0
                        and now - self.last_active >= self.idle_unload_after):
                    unload, reason = True, "idle"
        if unload and self.on_unload:
            self.on_unload()
            self.unloaded, self.unload_reason = True, reason
        elif reload_ and self.on_reload:
            self.on_reload()
            self.unloaded, self.unload_reason = False, None

    def yield_now(self):
        """Unload now, counted as an idle unload, and return whether anything was in memory."""
        with self.lock:
            was_loaded = not self.unloaded
        if was_loaded and self.on_unload:
            self.on_unload()
            with self.lock:
                self.unloaded = True
                if self.unload_reason is None:
                    self.unload_reason = "idle"
        empty_cuda_cache()
        return was_loaded

    def status(self):
        with self.lock:
            # An idle unload still answers: the next request loads the checkpoints first, and a client that skipped a
            # server reporting not ready would never send it one.
            ready = not self.unloaded or self.unload_reason in ("idle", "game")
            return {"ready": ready, "busy": self.busy, "reasons": list(self.reasons), "device": self.device,
                    "gpu_util_pct": self.gpu_util, "vram_other_pct": self.vram_other_pct, "limit_pct": self.limit,
                    "sample_error": self.sample_error,
                    "checkpoints_in_memory": not self.unloaded, "unload_reason": self.unload_reason, "idle_s": self.idle_seconds(), "requests": self.requests, "watching": self.enabled}


class LoadGate:
    """ASGI middleware: forward or answer 503 while busy, report GET /load, and count requests in flight."""

    def __init__(self, app, watch):
        self.app, self.watch = app, watch
        self.failover_urls = [url.strip().rstrip("/") for url in os.environ.get("LAYA_FAILOVER_URLS", "").split(",")
                              if url.strip()]
        self.failover_probe_s = float(os.environ.get("LAYA_FAILOVER_PROBE_S", "2"))
        self.failover_timeout_s = float(os.environ.get("LAYA_FAILOVER_TIMEOUT_S", "120"))

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path, method = scope["path"], scope["method"]
        if path == "/load" and method == "GET":
            return await self._json(send, 200, self.watch.status())
        if path == "/yield" and method == "POST":
            client = (scope.get("client") or ("", 0))[0]
            if client not in LOCAL_CLIENTS or any(k == b"origin" for k, _ in scope.get("headers") or []):
                return await self._json(send, 403, {"error": "forbidden"})
            # The unload waits for a running request to finish, so it runs in an executor to keep the event loop free.
            was_loaded = await asyncio.get_running_loop().run_in_executor(None, self.watch.yield_now)
            return await self._json(send, 200, {"yielded": was_loaded, "checkpoints_in_memory": False})
        if path == "/v1/systemone" and method == "POST":
            if self.watch.busy:
                headers = dict(scope.get("headers") or [])
                if self.failover_urls and b"x-laya-forwarded" not in headers:
                    too_large = lambda: self._json(send, 413, {"error": "The request is too large"})  # noqa: E731
                    declared = headers.get(b"content-length", b"").decode("latin-1")
                    if declared.isdigit() and int(declared) > MAX_FORWARD_BODY:
                        return await too_large()
                    chunks, total = [], 0
                    while True:
                        message = await receive()
                        if message["type"] == "http.disconnect":
                            return
                        chunk = message.get("body", b"")
                        total += len(chunk)
                        if total > MAX_FORWARD_BODY:
                            return await too_large()
                        chunks.append(chunk)
                        if not message.get("more_body", False):
                            break
                    content_type = headers.get(b"content-type", b"application/json").decode("latin-1")
                    response = await asyncio.get_running_loop().run_in_executor(
                        None, self._forward, b"".join(chunks), content_type)
                    if response is not None:
                        status, data, url = response
                        return await self._body(send, status, data, [(b"x-laya-served-by", url.encode("latin-1"))])
                body = {"error": "busy", "reasons": self.watch.reasons, "retry_after_s": 5}
                return await self._json(send, 503, body, [(b"retry-after", b"5")])
            self.watch.inflight += 1
            self.watch.requests += 1
            self.watch.touch()
            try:
                return await self.app(scope, receive, send)
            finally:
                self.watch.inflight -= 1
                self.watch.touch()
        return await self.app(scope, receive, send)

    def _forward(self, body, content_type):
        for url in self.failover_urls:
            try:
                with urlopen(url + "/load", timeout=self.failover_probe_s) as response:
                    state = json.load(response)
                if not isinstance(state, dict) or state.get("ready") is not True or state.get("busy") is not False:
                    continue
                request = Request(url + "/v1/systemone", data=body,
                                  headers={"content-type": content_type, "x-laya-forwarded": "1"}, method="POST")
                try:
                    response = urlopen(request, timeout=self.failover_timeout_s)
                except HTTPError as exc:
                    response = exc
                with response:
                    if response.status >= 500:
                        continue
                    return response.status, response.read(), url
            except HTTPError as exc:
                exc.close()
            except (OSError, ValueError, HTTPException):
                continue
        return None

    @staticmethod
    async def _json(send, status, body, extra=()):
        return await LoadGate._body(send, status, json.dumps(body).encode(), extra)

    @staticmethod
    async def _body(send, status, data, extra=()):
        headers = [(b"content-type", b"application/json"), (b"content-length", str(len(data)).encode()), *extra]
        await send({"type": "http.response.start", "status": status, "headers": headers})
        await send({"type": "http.response.body", "body": data})
