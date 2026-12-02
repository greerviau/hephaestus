# Prints one FACTS line about this machine: its OS, CPU architecture, and toolchains.
# Each fact is read on its own, so one that fails is left unreported and the rest still print.
import json, os, platform, shutil, subprocess

FAILED = object()

def guard(read):
    try:
        return read()
    except Exception:
        return FAILED

def known(fields):
    # A fact whose read failed is left out, or null at the top level, so it shows as not reported.
    return {k: v for k, v in fields.items() if v is not FAILED}

def output(*command, any_exit=False):
    # A tool that is not installed, fails, or hangs counts as absent.
    path = shutil.which(command[0])
    if path is None:
        return None
    try:
        done = subprocess.run([path, *command[1:]], stdin=subprocess.DEVNULL, capture_output=True,
                              text=True, errors="replace", timeout=20)
    except (OSError, subprocess.SubprocessError):
        return None
    text = (done.stdout.strip() or done.stderr.strip())[:300]
    return text if (done.returncode == 0 or any_exit) and text else None

def linux():
    with open("/etc/os-release") as f:
        return f.read()

def windows():
    system = platform.system()
    if not (system == "Windows" or system.upper().startswith(("MSYS", "MINGW", "CYGWIN"))):
        return None
    return output("cmd.exe", "/c", "ver") or platform.version()

def msvc():
    root = os.environ.get("ProgramFiles(x86)") or os.environ.get("PROGRAMFILES(X86)")
    if root:
        vswhere = os.path.join(root, "Microsoft Visual Studio", "Installer", "vswhere.exe")
        if os.path.exists(vswhere):
            found = output(vswhere, "-latest", "-products", "*", "-requires",
                           "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
                           "-property", "catalog_productDisplayVersion")
            if found:
                return found
    # cl prints its banner on stderr whatever it exits with when given no file.
    banner = output("cl", any_exit=True)
    return banner if banner and "Compiler Version" in banner else None

def python():
    return "Python " + platform.python_version()

system = guard(platform.system)
facts = {
    "system": system,
    "release": guard(platform.release),
    "machine": guard(platform.machine),
    "linux": guard(linux) if system == "Linux" else None,
    "mac": guard(lambda: platform.mac_ver()[0] or None),
    "windows": guard(windows),
    "tools": known({
        "xcode": guard(lambda: output("xcodebuild", "-version")),
        "msvc": guard(msvc),
        "docker": guard(lambda: output("docker", "--version")),
        "node": guard(lambda: output("node", "--version")),
        "python": guard(python),
        "git": guard(lambda: output("git", "--version")),
    }),
}
facts = {k: (None if v is FAILED else v) for k, v in facts.items()}
print("FACTS " + json.dumps(facts, separators=(",", ":")), flush=True)
