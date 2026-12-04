# Prints one FACTS line about this machine: its OS, CPU architecture, toolchains, IP addresses, and
# its load average, IO pressure, memory, and disk use.
# Each fact is read on its own, so one that fails is left unreported and the rest still print.
import json, os, platform, re, shutil, socket, subprocess

FAILED = object()

def guard(read):
    try:
        return read()
    except Exception:
        return FAILED

def known(fields):
    # A fact whose read failed is left out, or null at the top level, so it shows as not reported.
    return {k: v for k, v in fields.items() if v is not FAILED}

def output(*command, any_exit=False, limit=300):
    # A tool that is not installed, fails, or hangs counts as absent. A version line is cut short,
    # but a caller that parses the whole output passes limit=None.
    path = shutil.which(command[0])
    if path is None:
        return None
    try:
        done = subprocess.run([path, *command[1:]], stdin=subprocess.DEVNULL, capture_output=True,
                              text=True, errors="replace", timeout=20)
    except (OSError, subprocess.SubprocessError):
        return None
    text = (done.stdout.strip() or done.stderr.strip())[:limit]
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

def memory():
    # Available memory counts what the system can hand out without swapping, not only free pages.
    system = platform.system()
    if system == "Linux":
        fields = {}
        with open("/proc/meminfo") as f:
            for line in f:
                name, _, rest = line.partition(":")
                fields[name] = int(rest.split()[0]) * 1024
        return {"total": fields["MemTotal"], "available": fields["MemAvailable"]}
    if system == "Darwin":
        total = int(output("sysctl", "-n", "hw.memsize"))
        stats = output("vm_stat", limit=None)
        page = int(re.search(r"page size of (\d+)", stats).group(1))
        pages = dict((name.strip(), int(value.strip().rstrip("."))) for name, value in
                     (line.split(":", 1) for line in stats.splitlines()[1:] if ":" in line))
        # A missing counter fails the reading rather than counting as zero.
        free = sum(pages[name] for name in ("Pages free", "Pages inactive", "Pages speculative"))
        return {"total": total, "available": free * page}
    import ctypes
    class Status(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong),
                    ("total", ctypes.c_ulonglong), ("available", ctypes.c_ulonglong),
                    ("page_total", ctypes.c_ulonglong), ("page_available", ctypes.c_ulonglong),
                    ("virtual_total", ctypes.c_ulonglong), ("virtual_available", ctypes.c_ulonglong),
                    ("extended", ctypes.c_ulonglong)]
    status = Status(length=ctypes.sizeof(Status))
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
        raise OSError("GlobalMemoryStatusEx failed")
    return {"total": status.total, "available": status.available}

def disk():
    usage = shutil.disk_usage(os.path.expanduser("~"))
    return {"total": usage.total, "free": usage.free}

def io_pressure():
    # Only Linux with pressure stall information has this file; elsewhere the read fails and the
    # reading is left out.
    with open("/proc/pressure/io") as f:
        for line in f:
            if line.startswith("full "):
                return float(re.search(r"\bavg60=([\d.]+)", line).group(1))
    raise OSError("no full line")

def addresses():
    # The standard library cannot list interfaces, so each OS's own tool is read. Loopback and
    # link-local addresses are left in, since Hephaestus drops them.
    system = platform.system()
    if system == "Windows" or system.upper().startswith(("MSYS", "MINGW", "CYGWIN")):
        # ipconfig's labels follow the display language, so PowerShell lists the bare addresses,
        # and without it the resolver gives those of the machine's own name.
        listed = output("powershell", "-NoProfile", "-NonInteractive", "-Command",
                        "Get-NetIPAddress | ForEach-Object IPAddress", limit=None)
        if listed is not None:
            return listed.split()
        return [info[4][0] for info in socket.getaddrinfo(socket.gethostname(), None)]
    text = (output("ip", "-o", "addr", "show", limit=None) if system == "Linux" else None) \
        or output("ifconfig", limit=None)
    if text is None:
        raise OSError("no interface listing")
    # ip and ifconfig write "inet 10.0.0.5/24" or "inet6 fd00::5 prefixlen".
    return re.findall(r"\binet6?\s+(?:addr:\s*)?([0-9A-Fa-f:.]+)", text)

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
    "addresses": guard(addresses),
    # Windows has no load average, so its load is left unreported.
    "resources": known({
        "load": guard(lambda: list(os.getloadavg())),
        "cpus": guard(os.cpu_count),
        "memory": guard(memory),
        "disk": guard(disk),
        "io_pressure": guard(io_pressure),
    }),
}
facts = {k: (None if v is FAILED else v) for k, v in facts.items()}
print("FACTS " + json.dumps(facts, separators=(",", ":")), flush=True)
