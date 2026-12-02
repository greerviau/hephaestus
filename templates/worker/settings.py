def update_settings(path, change):
    """Applies change(settings) to T3's settings file under a lock, retrying if T3 wrote it meanwhile."""
    import fcntl, json, os, tempfile
    lock_dir = os.path.join(os.environ["HOME"], ".hephaestus")
    os.makedirs(lock_dir, mode=0o700, exist_ok=True)
    with open(os.path.join(lock_dir, "settings.lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for _ in range(10):
            before = os.stat(path).st_mtime_ns if os.path.exists(path) else None
            settings = json.load(open(path)) if before is not None else {}
            result = change(settings)
            if result is None:
                return None
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".hephaestus-", suffix=".tmp")
            with os.fdopen(fd, "w") as f:
                json.dump(settings, f, indent=2)
                f.write("\n")
            os.chmod(tmp, 0o600)
            after = os.stat(path).st_mtime_ns if os.path.exists(path) else None
            if after != before:
                os.remove(tmp)
                continue
            os.replace(tmp, path)
            return result
        raise SystemExit("T3 kept changing its settings file; try again")
