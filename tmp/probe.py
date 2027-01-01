"""Can a remote controller set up and use cua-driver on a fresh Mac, over ssh, with only a person's clicks missing? Everything here is thrown away with the machine."""
import base64, concurrent.futures, datetime, json, os, pathlib, plistlib, re, subprocess, sys, threading, time

OUT = pathlib.Path("/tmp/probe-out"); OUT.mkdir(exist_ok=True)
HERE = pathlib.Path(__file__).resolve().parent
APP = "/Applications/CuaDriver.app"; BIN = f"{APP}/Contents/MacOS/cua-driver"
ME, BEGAN = os.environ["USER"], time.time()
SHELLS = "/opt/hermes-tools/shells/bin"
print_lock = threading.Lock()


def say(title, result="", limit=3000):
    text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False, indent=1)
    with print_lock:
        print(f"\n===== [{time.time() - BEGAN:.0f}s] {title}\n{text[:limit]}", flush=True)


def run(*argv, stdin=None, timeout=60, env=None):
    started = time.time()
    try:
        done = subprocess.run(argv, input=stdin, capture_output=True, text=True, timeout=timeout, env=env and os.environ | env)
        return done.returncode, (done.stdout + (("\n[stderr] " + done.stderr) if done.stderr.strip() else "")).strip() + f"\n[rc {done.returncode}, {time.time() - started:.1f}s]"
    except subprocess.TimeoutExpired as e:
        return -1, f"TIMEOUT {timeout}s {e.stdout!r:.500} {e.stderr!r:.500}"


SSH = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ControlMaster=auto", "-o", "ControlPath=/tmp/rt-%C", "-o", "ControlPersist=600", "-i", "/tmp/probe_key", "127.0.0.1"]
def ssh(command, stdin=None, timeout=60): return run(*SSH, command, stdin=stdin, timeout=timeout)
def there(script, timeout=120): return ssh("/bin/sh -s", stdin=script, timeout=timeout)
def shot(name): run("screencapture", "-x", str(OUT / f"{name}.png"))


# ── tools, in the background ──
def install_shells():
    return run("sh", "-c", """set -e; curl -fsSL --retry 3 -o /opt/hermes-tools/micromamba https://github.com/mamba-org/micromamba-releases/releases/download/2.10.0-1/micromamba-osx-64
chmod +x /opt/hermes-tools/micromamba; time /opt/hermes-tools/micromamba create --quiet --yes --root-prefix /opt/hermes-tools/mamba --prefix /opt/hermes-tools/shells --channel conda-forge bash=5.3 fish=4.10
ls /opt/hermes-tools/shells/bin | tr '\\n' ' ' | cut -c1-300""", timeout=200)[1][-1500:]
def install_hermes():
    return run("sh", "-c", f"""set -e; sudo install -d -o {ME} /opt/hermes /opt/data /opt/hermes-runtime
command -v uv || (curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/opt/hermes-tools INSTALLER_NO_MODIFY_PATH=1 sh) 2>&1 | tail -1
curl -fsSL https://github.com/NousResearch/hermes-agent/archive/refs/tags/v1.1.2.tar.gz | tar xz -C /opt/hermes --strip-components 1
cd /opt/hermes; U=$(command -v uv || echo /opt/hermes-tools/uv); export UV_NO_PROGRESS=1; time $U sync --frozen --no-dev --python 3.14 --extra computer-use; .venv/bin/python --version; du -sh .venv""", timeout=500)[1]


say("host", run("sh", "-c", "sw_vers; uname -m; id -un; dscl . -read /Users/$USER UserShell; command -v uv fish bash python3; bash --version | head -1; python3 --version; df -h / | tail -1")[1])
run("sudo", "install", "-d", "-o", ME, "/opt/hermes-tools", "/opt/hermes-runtime")
pool = concurrent.futures.ThreadPoolExecutor()
shells, hermes = pool.submit(install_shells), pool.submit(install_hermes)

# ── ssh to this machine, login shell fish ──
run("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "/tmp/probe_key")
ssh_dir = pathlib.Path.home() / ".ssh"; ssh_dir.mkdir(mode=0o700, exist_ok=True)
with (ssh_dir / "authorized_keys").open("a") as f: f.write("\n" + pathlib.Path("/tmp/probe_key.pub").read_text())
os.chmod(ssh_dir / "authorized_keys", 0o600)
run("sudo", "dseditgroup", "-o", "edit", "-a", ME, "-t", "user", "com.apple.access_ssh")
run("sudo", "sh", "-c", "echo 'StrictModes no' > /etc/ssh/sshd_config.d/000-probe.conf; launchctl enable system/com.openssh.sshd; launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist")
say("shells", shells.result())
say("chsh", run("sh", "-c", f"sudo dscl . -create /Users/{ME} UserShell {SHELLS}/fish; dscl . -read /Users/{ME} UserShell; {SHELLS}/bash --version | head -1; {SHELLS}/fish --version")[1])
say("ssh, through fish", ssh("status is-login; echo fish $version; launchctl managername")[1])

# ── the setup script, as a person would be asked to finish it ──
SETUP = (HERE / "init.sh").read_text()
def setup(): return there(f"mkdir -p /opt/hermes-runtime/desktop; cat > /opt/hermes-runtime/desktop/init.sh <<'SETUP_EOF'\n{SETUP}\nSETUP_EOF\nsh /opt/hermes-runtime/desktop/init.sh < /dev/null; echo RT_RC=$?", timeout=300)[1]
say("first run", setup()); time.sleep(3); shot("guide")
say("guide", run("sh", "-c", "pgrep -fl 'permissions grant'; cat /opt/hermes-runtime/desktop/grant.log")[1])


def status():
    found = there(f"{BIN} permissions status --json")[1]
    try: return json.JSONDecoder().raw_decode(found[found.index("{"):])[0]
    except ValueError: return {"text": found}


def watch(title, seconds):
    last, started = None, time.time()
    while time.time() - started < seconds:
        now = status()
        now.get("source", {}).clear()
        if now != last:
            say(f"{title} +{time.time() - started:.0f}s", now); last = now
        if now.get("direct_capture_verification"): break
        time.sleep(1.5)
    return last


# ── a person's clicks, pre-recorded (only ever on a disposable machine) ──
requirement = run("sh", "-c", f"codesign -d -r- {APP} 2>/dev/null | sed -n 's/^.*designated => //p'")[1].split("\n[rc")[0].strip()
pathlib.Path("/tmp/req.txt").write_text(requirement + "\n"); run("csreq", "-r", "/tmp/req.txt", "-b", "/tmp/req.bin")
blob = pathlib.Path("/tmp/req.bin").read_bytes().hex()
far = datetime.datetime(3024, 1, 1)
plist = pathlib.Path.home() / "Library/Group Containers/group.com.apple.replayd/ScreenCaptureApprovals.plist"
plist.parent.mkdir(parents=True, exist_ok=True)
plist.write_bytes(plistlib.dumps({"com.trycua.driver": {"kScreenCaptureAlertableUsageCount": 0, "kScreenCaptureApprovalLastAlerted": far, "kScreenCaptureApprovalLastUsed": far,
                                                         "kScreenCapturePrivacyHintDate": far, "kScreenCapturePrivacyHintPolicy": 2592000}}, fmt=plistlib.FMT_BINARY))
run("killall", "replayd")
for service in ("kTCCServiceAccessibility", "kTCCServiceScreenCapture"):
    say(f"switch on {service}", run("sudo", "sqlite3", "-cmd", ".timeout 30000", "/Library/Application Support/com.apple.TCC/TCC.db",
        "INSERT OR REPLACE INTO access(service,client,client_type,auth_value,auth_reason,auth_version,csreq,flags,indirect_object_identifier_type,indirect_object_identifier,indirect_object_code_identity,last_modified) "
        f"VALUES ('{service}','com.trycua.driver',0,2,2,1,X'{blob}',0,0,'UNUSED',NULL,strftime('%s','now'))")[1])
    run("sudo", "killall", "tccd"); watch(f"after {service}", 12)
shot("after-switches")
final = watch("waiting for the guide to finish", 45)
say("processes and log", run("sh", "-c", "pgrep -fl cua-driver; cat /opt/hermes-runtime/desktop/grant.log; ls -la ~/.cua-driver")[1])
say("second run", setup())
if not status().get("direct_capture_verification"):
    shot("still-missing")
    say("restart the daemon", there(f"{BIN} stop; sleep 1; open -n -g -a {APP} --args serve --no-overlay; sleep 4; {BIN} status")[1]); say("status", status())
    say("grant again", there(f"{BIN} permissions grant < /dev/null 2>&1 | tail -20", timeout=200)[1]); shot("granted-again")
    say("third run", setup())

# ── hermes, its driver reached over ssh ──
built = hermes.result(); say("hermes", "\n".join(line for line in built.splitlines() if not line.startswith((" + ", "+ "))), 5000)
driver = pathlib.Path("/opt/hermes-tools/driver"); driver.write_text("#!/bin/sh\nexec " + " ".join(SSH) + " \"/bin/sh -c 'exec " + BIN + " $*'\"\n"); driver.chmod(0o755)
pathlib.Path("/opt/data/config.yaml").write_text("terminal: {ssh_host: 127.0.0.1, ssh_user: " + ME + "}\n")
run("sudo", "install", "-d", "-o", ME, "/etc/hermes"); pathlib.Path("/etc/hermes/config.yaml").write_text("terminal: {backend: ssh}\nbot_desktop: {placement: gateway}\n")
HENV = {"HERMES_HOME": "/opt/data", "HOME": "/opt/data", "HERMES_CUA_DRIVER_CMD": str(driver), "HERMES_INTERACTIVE": "1", "HERMES_DISABLE_LAZY_INSTALLS": "1"}
say("managed settings", run("sh", "-c", "/opt/hermes/.venv/bin/hermes config get --json bot_desktop; /opt/hermes/.venv/bin/hermes config get --json terminal.backend; /opt/hermes/.venv/bin/hermes config set a.b.c.host 127.0.0.1; cat /opt/data/config.yaml", env=HENV, timeout=120)[1][:900])
run("swiftc", "-o", "/tmp/ask", str(HERE / "ask.swift"), timeout=180)
pathlib.Path("/tmp/note.txt").write_text("")
run("open", "-a", "TextEdit", "/tmp/note.txt"); time.sleep(4)
say("use", run("/opt/hermes/.venv/bin/python", str(HERE / "use.py"), str(driver), env=HENV, timeout=240)[1], 9000)
say("note on disk", pathlib.Path("/tmp/note.txt").read_text())
shot("end")
run("sh", "-c", f"cp /opt/data/cache/images/* {OUT}/")
say("log of the guide", run("sh", "-c", "pgrep -fl 'permissions grant'; cat /opt/hermes-runtime/desktop/grant.log")[1])
say("taken away", there(f"{BIN} stop; for s in Accessibility ScreenCapture; do tccutil reset $s com.trycua.driver; done; rm -rf {APP} ~/.cua-driver ~/Library/Caches/cua-driver; pgrep -fl cua-driver; ls {APP}")[1])
