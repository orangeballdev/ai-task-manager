"""Locks this process down with Landlock (Linux), then becomes the given command.

Everything an agent runs is started through this file (src/lib/agent-sandbox.ts builds the policy),
so the limits hold for the agent and every process it starts, whatever their environment says, and
can't be lifted again from inside. Needs no privileges.

  agent-sandbox.py --check                      exit 0 and print the ABI when it works here
  agent-sandbox.py <policy JSON> <command...>

Policy: `protect` paths are out of reach, except for `rw` / `ro` paths inside them. Outside them,
everything can be read and only `rw` can be written. In a `scopes` folder (the task workspaces) only
the sub folder in use is open. `ports` are TCP ports that can't be connected to.
If any of this can't be applied, the command is not started.
"""
import ctypes, json, os, signal, stat, struct, sys

CREATE, ADD_RULE, RESTRICT = 444, 445, 446  # the same on every architecture
RULE_PATH, RULE_PORT = 1, 2
PR_SET_NO_NEW_PRIVS = 38

EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1, 2, 4, 8
REFER, TRUNCATE = 1 << 13, 1 << 14
READ = EXECUTE | READ_FILE | READ_DIR
ON_FILES = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE
CONNECT_TCP = 2
SCOPE_SOCKETS_AND_SIGNALS = 3

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long


def call(number, *args):
    result = libc.syscall(ctypes.c_long(number), *args)
    if result < 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return result


def abi():
    return call(CREATE, None, ctypes.c_size_t(0), ctypes.c_uint32(1))


# The git commands that run hooks. Only for these is it worth the time the port rules take.
HOOK_COMMANDS = {"commit", "push", "pull", "merge", "rebase", "checkout", "switch", "cherry-pick", "am"}


def inside(path, folder):
    return path == folder or path.startswith(folder.rstrip("/") + "/")


class Ruleset:
    def __init__(self, version, ports):
        self.all = (1 << 13) - 1 | (REFER if version >= 2 else 0) | (TRUNCATE if version >= 3 else 0)
        net = CONNECT_TCP if ports and version >= 4 else 0
        attr = struct.pack("QQQ", self.all, net, SCOPE_SOCKETS_AND_SIGNALS if version >= 6 else 0)
        self.fd = call(CREATE, attr, ctypes.c_size_t(len(attr)), ctypes.c_uint32(0))
        if net:
            # Landlock only knows what is allowed, so every other port gets a rule.
            blocked = set(ports)
            rule = (ctypes.c_uint64 * 2)(CONNECT_TCP, 0)
            fixed = [ctypes.c_long(ADD_RULE), ctypes.c_int(self.fd), ctypes.c_int(RULE_PORT), ctypes.byref(rule), ctypes.c_uint32(0)]
            syscall = libc.syscall
            for port in range(65536):
                if port not in blocked:
                    rule[1] = port
                    if syscall(*fixed) != 0:
                        raise OSError(ctypes.get_errno(), "port rule")

    def add(self, kind, attr):
        call(ADD_RULE, ctypes.c_int(self.fd), ctypes.c_int(kind), attr, ctypes.c_uint32(0))

    def allow(self, path, rights):
        try:
            fd = os.open(path, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            return  # gone, or not ours to open: stays closed
        try:
            mode = os.fstat(fd).st_mode
            if stat.S_ISLNK(mode):
                return  # what it points to has its own rule
            rights &= self.all if stat.S_ISDIR(mode) else ON_FILES & self.all
            self.add(RULE_PATH, struct.pack("=Qi", rights, fd))
        finally:
            os.close(fd)

    def allow_except(self, path, rights, protect):
        """Rules cover whole folders, so one holding a protected path is opened entry by entry."""
        if any(inside(path, p) for p in protect):
            return
        if not any(inside(p, path) for p in protect):
            return self.allow(path, rights)
        try:
            names = os.listdir(path)
        except OSError:
            return
        for name in names:
            child = os.path.join(path, name)
            if not os.path.islink(child):
                self.allow_except(child, rights, protect)

    def enforce(self):
        if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
            raise OSError(ctypes.get_errno(), "no_new_privs")
        call(RESTRICT, ctypes.c_int(self.fd), ctypes.c_uint32(0))
        os.close(self.fd)


def apply(policy, command):
    real = lambda key: [os.path.realpath(p) for p in policy.get(key, [])]
    protect, rw, ro, scopes = real("protect"), real("rw"), real("ro"), real("scopes")
    # The workspace in use: the one we run in and, for the app's own git calls, the ones they name.
    used = [os.getcwd()] + ([a for a in command if a.startswith("/")] if policy.get("scopesFromArgs") else [])
    for path in map(os.path.realpath, used):
        for scope in scopes:
            if path != scope and inside(path, scope):
                rw.append(os.path.join(scope, os.path.relpath(path, scope).split(os.sep)[0]))
    protect += scopes

    ports = policy.get("ports", [])
    if policy.get("scopesFromArgs") and not HOOK_COMMANDS.intersection(command):
        ports = []
    rules = Ruleset(abi(), ports)
    rules.allow_except("/", READ, protect)
    for paths, rights in ((rw, rules.all), (ro, READ)):
        for path in paths:
            # Opening a folder never opens a protected path that lies further inside it.
            rules.allow_except(path, rights, [p for p in protect if inside(p, path)])
    rules.enforce()


def check():
    version = abi()
    if version < 2:
        raise OSError(0, "Landlock ABI %d is too old" % version)
    Ruleset(version, []).enforce()
    try:
        os.listdir("/")
    except PermissionError:
        print(version)
        return
    raise OSError(0, "Landlock has no effect here")


def main():
    if sys.argv[1:] == ["--check"]:
        return check()
    policy, command = json.loads(sys.argv[1]), sys.argv[2:]
    apply(policy, command)
    # Python ignores these, and an ignored signal stays ignored in the program we become.
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
    os.execvp(command[0], command)


try:
    main()
except Exception as err:
    sys.stderr.write("Agent isolation: %s\n" % err)
    sys.exit(126)
