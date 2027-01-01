"""Everything that touches the driver goes through ssh to localhost, the way a remote controller would do it."""
import base64, json, os, pathlib, secrets, subprocess, time

OUT = pathlib.Path("/tmp/probe-out"); OUT.mkdir(exist_ok=True)
HERE = pathlib.Path(__file__).resolve().parent
VERSION, SHA = "0.82.1", "586c628a976251254a5373b388fd96b660208191a82d685d36b9245a4ff4a260"
APP = "/Applications/CuaDriver.app"
BIN = f"{APP}/Contents/MacOS/cua-driver"
PRIVATE = "/tmp/hc-probe.sock"
PASSWORD = "Tmp-" + secrets.token_hex(6)


def run(*argv, stdin=None, timeout=60):
    try:
        done = subprocess.run(argv, input=stdin, capture_output=True, text=True, timeout=timeout)
        return done.returncode, done.stdout + (("\n[stderr] " + done.stderr) if done.stderr.strip() else "")
    except subprocess.TimeoutExpired:
        return -1, f"TIMEOUT {timeout}s"


def ssh(command, stdin=None, timeout=60):
    return run("ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-i", "/tmp/probe_key", "localhost", command, stdin=stdin, timeout=timeout)


def say(title, result="", limit=3000):
    text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False, indent=1)
    print(f"\n===== {title}\n{text.replace(PASSWORD, '<PW>')[:limit]}", flush=True)


def call(tool, args, socket="", timeout=60):
    """Arguments travel on stdin, never in argv."""
    started = time.time()
    code, out = ssh(f"{BIN} call {tool}" + (f" --socket {socket}" if socket else ""), stdin=json.dumps({"session": "probe", **args}), timeout=timeout)
    start = out.find("{")
    try:
        value = json.JSONDecoder().raw_decode(out[start:])[0] if start >= 0 else {"text": out}
    except ValueError:
        value = {"text": out}
    for key in ("screenshot_png_b64", "screenshot_base64"):
        if isinstance(value, dict) and value.get(key):
            path = OUT / f"{tool}-{int(time.time())}.png"
            path.write_bytes(base64.b64decode(value[key])); value[key] = f"<png {path.name}>"
    return {"rc": code, "seconds": round(time.time() - started, 2), "out": value}


def shot(name):
    run("screencapture", "-x", str(OUT / f"{name}.png"))


def rows(state):
    return [{k: v for k, v in e.items() if k in ("element_index", "index", "role", "subrole", "label", "title", "value", "placeholder", "enabled", "focused", "actions", "element_token")}
            for e in (state["out"].get("elements") or [])]


def ask():
    return subprocess.Popen(["/tmp/ask"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)


def agent_pids():
    return [int(p) for p in run("pgrep", "-x", "coreautha")[1].split() if p.isdigit()]


say("host", run("sh", "-c", "sw_vers; uname -m; sysctl -n hw.model; csrutil status; id -un; stat -f %Su /dev/console; launchctl managername")[1])

# ssh to ourselves
run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "/tmp/probe_key")
ssh_dir = pathlib.Path.home() / ".ssh"; ssh_dir.mkdir(mode=0o700, exist_ok=True)
with (ssh_dir / "authorized_keys").open("a") as f: f.write("\n" + pathlib.Path("/tmp/probe_key.pub").read_text())
run("chmod", "go-w", str(pathlib.Path.home()), str(ssh_dir))
run("sudo", "dseditgroup", "-o", "edit", "-a", os.environ["USER"], "-t", "user", "com.apple.access_ssh")
run("sudo", "sh", "-c", "echo 'StrictModes no' > /etc/ssh/sshd_config.d/000-probe.conf")
os.chmod(ssh_dir / "authorized_keys", 0o600)
run("sudo", "systemsetup", "-f", "-setremotelogin", "on")
run("sudo", "launchctl", "enable", "system/com.openssh.sshd")
run("sudo", "launchctl", "bootstrap", "system", "/System/Library/LaunchDaemons/ssh.plist")
time.sleep(2)
code, text = ssh("id -un; launchctl managername; umask")
say("ssh", text)
if code:
    say("why", run("sh", "-c", "ls -lde ~ ~/.ssh ~/.ssh/authorized_keys; cat /etc/ssh/sshd_config.d/*; dscl . -read /Groups/com.apple.access_ssh; log show --last 1m --predicate 'process CONTAINS \"sshd\"' | tail -20")[1])
    raise SystemExit("cannot ssh to this machine")

# 1. install the pinned archive
say("install", ssh(f"""set -e; cd /tmp; curl -fsSL -o cua.tgz https://github.com/trycua/cua/releases/download/cua-driver-rs-v{VERSION}/cua-driver-rs-{VERSION}-darwin-universal.tar.gz
echo "{SHA}  cua.tgz" | shasum -a 256 -c -; tar -tzf cua.tgz | awk -F/ '{{print $1"/"$2"/"$3}}' | sort -u | head -20; rm -rf cua-x; mkdir cua-x; tar -xzf cua.tgz -C cua-x
find cua-x -maxdepth 3 -name CuaDriver.app; rm -rf {APP}; cp -R "$(find cua-x -maxdepth 3 -name CuaDriver.app | head -1)" {APP}
codesign -dv {APP} 2>&1 | grep -E 'Identifier|Team'; spctl -a -vv {APP} 2>&1; {BIN} --version""", timeout=180)[1])

# 2. nobody has granted anything yet
say("start without permissions", ssh(f"open -n -g -a {APP} --args serve; for i in $(seq 40); do {BIN} status >/dev/null 2>&1 && break; sleep 0.5; done; {BIN} status; echo rc=$?")[1])
say("permissions status", ssh(f"{BIN} permissions status --json")[1])
say("list_windows ungranted", call("list_windows", {}))
say("desktop ungranted", call("get_desktop_state", {}))
time.sleep(4); shot("ungranted-guide")
ssh(f"{BIN} stop")

# 3. a person's clicks, pre-recorded (disposable machine only)
requirement = run("sh", "-c", f"codesign -d -r- {APP} 2>/dev/null | sed -n 's/^.*designated => //p'")[1].strip()
pathlib.Path("/tmp/req.txt").write_text(requirement + "\n")
run("csreq", "-r", "/tmp/req.txt", "-b", "/tmp/req.bin")
blob = pathlib.Path("/tmp/req.bin").read_bytes().hex()
values = ",".join(f"('{s}','com.trycua.driver',0,2,2,1,X'{blob}',0,0,'UNUSED',NULL,strftime('%s','now'))" for s in ("kTCCServiceAccessibility", "kTCCServiceScreenCapture"))
say("seed", run("sudo", "sqlite3", "-cmd", ".timeout 30000", "/Library/Application Support/com.apple.TCC/TCC.db",
    "INSERT OR REPLACE INTO access(service,client,client_type,auth_value,auth_reason,auth_version,csreq,flags,indirect_object_identifier_type,indirect_object_identifier,indirect_object_code_identity,last_modified) VALUES " + values)[1] or "ok")
def start_daemon():
    return ssh(f"open -n -g -a {APP} --args serve --no-overlay; for i in $(seq 40); do {BIN} status >/dev/null 2>&1 && break; sleep 0.5; done; {BIN} status; echo rc=$?")[1]
run("sudo", "killall", "tccd")
say("restart", start_daemon())
say("granted, capture not yet approved", ssh(f"{BIN} permissions status --json")[1])
say("desktop before approval", call("get_desktop_state", {}))
shot("before-capture-approval")
import plistlib, datetime
far = datetime.datetime(3024, 1, 1)
plist = pathlib.Path.home() / "Library/Group Containers/group.com.apple.replayd/ScreenCaptureApprovals.plist"
plist.parent.mkdir(parents=True, exist_ok=True)
say("approvals the image ships", run("sh", "-c", f"ls -la '{plist.parent}'; plutil -p '{plist}'")[1])
ssh(f"{BIN} stop"); run("killall", "replayd")
plist.write_bytes(plistlib.dumps({"com.trycua.driver": {"kScreenCaptureAlertableUsageCount": 0, "kScreenCaptureApprovalLastAlerted": far, "kScreenCaptureApprovalLastUsed": far,
                                                         "kScreenCapturePrivacyHintDate": far, "kScreenCapturePrivacyHintPolicy": 2592000}}, fmt=plistlib.FMT_BINARY))
run("killall", "replayd"); time.sleep(1)
say("approvals now", run("plutil", "-p", str(plist))[1])
say("restart", start_daemon())
say("capture after approval", {k: v for k, v in call("get_desktop_state", {"screenshot_out_file": "/tmp/probe-out/desktop-first.png"})["out"].items() if k != "elements"})
say("approvals after a capture", run("plutil", "-p", str(plist))[1])

# 4. a real system password dialog
me = os.environ["USER"]
for attempt in (["dscl", ".", "-passwd", f"/Users/{me}", PASSWORD], ["sysadminctl", "-resetPasswordFor", me, "-newPassword", PASSWORD],
                ["sh", "-c", f"dscl . -delete /Users/{me} AuthenticationAuthority; dscl . -passwd /Users/{me} {PASSWORD}"]):
    say("set password via " + attempt[0], str(run("sudo", *attempt)))
    if run("dscl", ".", "-authonly", me, PASSWORD)[0] == 0:
        break
say("password set", str(run("dscl", ".", "-authonly", os.environ["USER"], PASSWORD)))
say("compile", str(run("swiftc", "-o", "/tmp/ask", str(HERE / "ask.swift"), timeout=180)))
asking = ask(); time.sleep(5); shot("dialog")
say("dialog processes", run("sh", "-c", "pgrep -fl 'coreautha|SecurityAgent|LocalAuthentication'")[1])
say("list_windows, no pid", [[w.get(k) for k in ("app_name", "pid", "window_id", "layer", "title")] for w in call("list_windows", {"on_screen_only": True})["out"].get("windows", [])])
say("list_apps mentions", [a for a in call("list_apps", {})["out"].get("apps", []) if "auth" in json.dumps(a).lower()])


def find_dialog(socket=""):
    for pid in agent_pids():
        listed = call("list_windows", {"pid": pid, "on_screen_only": True}, socket)
        for w in listed["out"].get("windows", []):
            state = call("get_window_state", {"pid": pid, "window_id": w["window_id"], "tree_format": "elements", "include_screenshot": False}, socket)
            if not socket:
                text = call("get_window_state", {"pid": pid, "window_id": w["window_id"], "tree_format": "markdown", "include_screenshot": False})
                say("markdown tree", str(text["out"].get("tree_markdown")))
            yield pid, w, state, listed["seconds"]


secure = lambda es: next((e for e in es if "Secure" in json.dumps(e)), None)
for pid, w, state, seconds in find_dialog():
    say(f"standard sees window ({seconds}s + {state['seconds']}s)", w); say("rows", rows(state), 6000)
    (OUT / "standard-state.json").write_text(json.dumps(state["out"], indent=1))
    full = call("get_window_state", {"pid": pid, "window_id": w["window_id"], "screenshot_out_file": "/tmp/probe-out/dialog-window.png"}); say("window screenshot", {k: v for k, v in full["out"].items() if k not in ("elements", "tree_markdown")})
    field = secure(state["out"].get("elements") or [])
    if field:
        say("standard set_value", call("set_value", {"pid": pid, "window_id": w["window_id"], "element_token": field["element_token"], "value": "nope"}))
        say("standard type_text", call("type_text", {"pid": pid, "window_id": w["window_id"], "element_token": field["element_token"], "text": "nope"}))
say("whole screen", {k: v for k, v in call("get_desktop_state", {"screenshot_out_file": "/tmp/probe-out/desktop.png"})["out"].items() if k != "elements"})

# 5. a short-lived private daemon that may answer prompts
def start_private():
    return ssh(f"open -n -g -a {APP} --args serve --embedded --socket {PRIVATE} --no-permissions-gate --permission-mode unrestricted --dangerously-bypass-approvals --no-overlay; "
               f"for i in $(seq 40); do {BIN} status --socket {PRIVATE} >/dev/null 2>&1 && break; sleep 0.25; done; {BIN} status --socket {PRIVATE}; echo rc=$?")[1]


def fill(value, how="set_value"):
    for pid, w, state, _ in find_dialog(PRIVATE):
        es = state["out"].get("elements") or []
        field = secure(es)
        if not field:
            continue
        where = {"pid": pid, "window_id": w["window_id"]}
        args = {**where, "element_token": field["element_token"], ("value" if how == "set_value" else "text"): value}
        say(f"{how}", call(how, args, PRIVATE))
        after = call("get_window_state", {**where, "tree_format": "elements", "include_screenshot": False}, PRIVATE)
        say("rows after", rows(after), 6000); shot(f"after-{how}-{int(time.time())}")
        buttons = [e for e in after["out"].get("elements") or [] if e.get("role") == "AXButton"]
        ok = next((b for b in buttons if str(b.get("label") or b.get("title")) in ("OK", "Use Password", "Unlock")), None)
        say("button", ok)
        if ok:
            say("click", call("click", {**where, "element_token": ok["element_token"]}, PRIVATE))
        else:
            say("return", call("press_key", {**where, "key": "return"}, PRIVATE))
        time.sleep(2); shot(f"submitted-{how}-{int(time.time())}")
        return
    say("no dialog with a secure field")


say("private daemon", start_private())
fill("wrong-" + secrets.token_hex(3))
for pid, w, state, _ in find_dialog(PRIVATE): say("after a wrong password", w); say("rows", rows(state), 5000)
say("asker after wrong", str(asking.poll()))
fill(PASSWORD)
try: say("asker", asking.communicate(timeout=10)[0])
except subprocess.TimeoutExpired: say("asker", "still waiting"); asking.kill()

asking = ask(); time.sleep(4)
fill(PASSWORD, "type_text")
try: say("asker (type_text)", asking.communicate(timeout=10)[0])
except subprocess.TimeoutExpired: say("asker (type_text)", "still waiting"); asking.kill()
say("recording", call("get_recording_state", {}, PRIVATE))
say("stop private", ssh(f"{BIN} stop --socket {PRIVATE}; echo rc=$?; sleep 1; {BIN} status; echo shared rc=$?; ls -la /tmp/hc-probe.sock; pgrep -fl cua-driver")[1])
say("password left on disk or in logs?", run("sh", "-c", f"grep -rlF '{PASSWORD}' ~/.cua-driver ~/Library/Caches/cua-driver ~/Library/Logs ~/Library/Application\\ Support/Cua* 2>/dev/null; log show --last 5m 2>/dev/null | grep -cF '{PASSWORD}'", timeout=120)[1] or "none")
