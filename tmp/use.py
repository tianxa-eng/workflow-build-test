"""The screen of another machine through hermes' own backend: the slot hermes keeps for a private daemon names a command that goes there."""
import json, subprocess, sys, time

sys.path.insert(0, "/opt/hermes")
import model_tools  # noqa: F401  registers the built-in tools
from tools.computer_use import tool
from tools.computer_use.cua_backend import CuaDriverBackend, cua_driver_child_env
from tools.computer_use.cua_backend_session import _CuaDriverSession

DRIVER = sys.argv[1]


class There:
    socket_path, notebook_start = "", False
    def start(self): pass
    def stop(self): pass
    def proxy_invocation(self): return DRIVER, ["mcp", "--no-overlay"]
    def child_env(self): return cua_driver_child_env()


class Session(_CuaDriverSession):
    def call_tool(self, name, args, timeout=30.0):
        started = time.time(); done = super().call_tool(name, args, timeout)
        print(f"   {name} {time.time() - started:.2f}s error={done.get('isError')}", flush=True); return done


class Backend(CuaDriverBackend):
    def __init__(self):
        super().__init__("standard"); self._embedded_daemon = There()
        self._session = Session(self._bridge, self._embedded_daemon); self._session.set_transport_reset_callback(self._handle_transport_reset)
    def _prepare_runtime(self): pass


def act(action, **args):
    started = time.time()
    try: done = tool._dispatch(backend, action, {"action": action, **args}, session_id="probe")
    except Exception as e: done = f"{type(e).__name__}: {e}"
    text = done["text_summary"] if isinstance(done, dict) else done
    print(f"== {action} {json.dumps(args)[:120]} ({time.time() - started:.1f}s)\n{text[:900]}", flush=True)
    return text


backend = Backend(); started = time.time(); backend.start(); print(f"connected {time.time() - started:.1f}s", flush=True)
act("capture", app="screen")
act("list_windows")
seen = act("capture", app="TextEdit")
act("type", text="typed from another machine")
act("key", keys="cmd+s"); time.sleep(1)
asking = subprocess.Popen(["/tmp/ask"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True); time.sleep(5)
act("capture", app="screen")
act("list_windows")
act("capture", app="coreautha")
act("type", text="nope")
act("click", element=1)
asking.kill()
backend.stop()
