"""Whether a change to the shared inputs reaches each domain of ci-cd.yml.

`aube-lock.yaml` and `mise.toml` are edited for every part of the repository,
so a change to one says nothing on its own about the deploy or the Rust apps.
This prints `ts=`, `deploy=`, `rust=` and `styles=` (each `true` or `false`)
for the change between two commits:

- aube-lock.yaml: any change reaches `ts`, whose jobs install and check the
  whole workspace. It reaches `deploy` when an entry in the runtime dependency
  closure of `packages/infra` (the Pulumi program) was added, removed or
  changed, following workspace members, plus the root's runtime `dependencies`,
  which Node's resolution can reach from any package. A workspace member is
  recognised by its package name rather than by how the lockfile writes the
  version (`link:<path>` or the member's own version), so a change of format
  cannot hide one. devDependencies are test tooling the deploy never loads, so
  they reach `ts` alone. A change to the lockfile's settings or format reaches
  both.
- mise.toml: a tool a domain's jobs install (node, aube and age for `ts`; node, aube,
  pulumi, op, jq and kubectl for `deploy`; rust for `rust`; node, rust and Tailwind for
  `styles`),
  or anything outside [tools] and [tasks], such as [env], which every job reads.
- Tasks: one a domain's jobs run, or one those tasks depend on. A task is an
  entry of mise.toml's [tasks], or a file under mise-tasks/ named by its path
  (`pulumi/bootstrap` is `pulumi:bootstrap`, and `_default` names its
  directory) that lists its dependencies in a `#MISE depends=[...]` header.

    python3 shared_inputs.py BASE HEAD
"""

import fnmatch
import json
import os
import re
import subprocess
import sys
import tomllib

TS_TOOLS = {"node", "aube", "age"}
DEPLOY_TOOLS = {"node", "aube", "pulumi", "op", "jq", "kubectl"}
RUST_TOOLS = {"rust"}
STYLES_TOOLS = {"node", "rust", "github:tailwindlabs/tailwindcss"}
TS_TASKS = {"auth", "lint", "fmt:check", "typecheck", "test"}
DEPLOY_TASKS = {"auth", "pulumi"}
STYLES_TASKS = {"css"}

ENTRY_SECTIONS = {"importers", "packages", "snapshots"}
DEP_SECTIONS = {"dependencies", "optionalDependencies"}


def show(rev, path):
    out = subprocess.run(["git", "show", f"{rev}:{path}"], capture_output=True, text=True)
    return out.stdout if out.returncode == 0 else ""


def unquote(s):
    s = s.strip()
    return s[1:-1] if len(s) >= 2 and s[0] == s[-1] and s[0] in "'\"" else s


def entry_key(line):
    """The key of a two-space-indented entry, quoted or not, with any inline `{}`."""
    body = line.strip()
    if body[0] in "'\"":
        return body[1 : body.index(body[0], 1)]
    return re.sub(r":(\s.*)?$", "", body)


def lock_units(text):
    """Each lockfile entry by (section, key); top-level keys outside the entry sections by ("top", key)."""
    units, current = {}, None
    for line in text.splitlines():
        if not line.strip():
            continue
        if not line.startswith(" "):
            section = line.split(":", 1)[0]
            current = None if section in ENTRY_SECTIONS else ("top", section)
            if current:
                units[current] = [line]
            last_section = section
        elif current and current[0] == "top":
            units[current].append(line)
        elif line.startswith("  ") and not line.startswith("   "):
            current = (last_section, entry_key(line))
            units[current] = [line]
        elif current:
            units[current].append(line)
    return {k: "\n".join(v) for k, v in units.items()}


def deps(body, sections=DEP_SECTIONS):
    """(name, version) pairs an importer or snapshot entry depends on."""
    out, section, name = [], None, None
    for line in body.splitlines()[1:]:
        indent = len(line) - len(line.lstrip())
        text = line.strip()
        if indent == 4:
            section = text.rstrip(":")
        elif section not in sections:
            continue
        elif indent == 6:
            key, _, value = text.partition(":")
            name = unquote(key)
            if value.strip():
                out.append((name, unquote(value)))
        elif indent == 8 and text.startswith("version:"):
            out.append((name, unquote(text.partition(":")[2])))
    return out


def lock_reaches_deploy(old, new, members):
    before, after = lock_units(old), lock_units(new)
    changed = {k for k in before.keys() | after.keys() if before.get(k) != after.get(k)}
    if not changed:
        return False
    if any(section == "top" for section, _ in changed):
        return True

    def root_runtime(units):
        return deps(units.get(("importers", "."), ""), {"dependencies"})

    if root_runtime(before) != root_runtime(after):
        return True

    graph = {}
    for units in (before, after):
        for (section, key), body in units.items():
            if section == "importers" and key != ".":
                edges = graph.setdefault(("importers", key), set())
                for name, version in deps(body):
                    if name in members:
                        edges.add(("importers", members[name]))
                    elif version.startswith("link:"):
                        edges.add(("importers", os.path.normpath(os.path.join(key, version[5:]))))
                    else:
                        edges.add(("snapshots", f"{name}@{version}"))
            elif section == "snapshots":
                edges = graph.setdefault(("snapshots", key), set())
                for name, version in deps(body):
                    edges.add(("snapshots", f"{name}@{version}"))
        graph.setdefault(("importers", "packages/infra"), set()).update(
            ("snapshots", f"{name}@{version}") for name, version in root_runtime(units)
        )

    seen, stack = set(), [("importers", "packages/infra")]
    while stack:
        node = stack.pop()
        if node not in seen:
            seen.add(node)
            stack.extend(graph.get(node, ()))
    # A `packages` entry holds what a snapshot of that name and version
    # installs, whatever peers the snapshot was resolved with.
    installed = {key.split("(", 1)[0] for section, key in seen if section == "snapshots"}

    def runtime_changed(key):
        """Whether an importer's runtime dependencies differ. Its
        devDependencies are tooling the deploy never loads, and the root's
        runtime dependencies were compared above."""
        unit = ("importers", key)
        return key != "." and deps(before.get(unit, "")) != deps(after.get(unit, ""))

    return any(
        (section, key) in seen or (section == "packages" and key in installed)
        for section, key in changed
        if section != "importers" or runtime_changed(key)
    )


def task_name(path):
    """The mise task a file under mise-tasks/ defines."""
    parts = path.removeprefix("mise-tasks/").split("/")
    if parts[-1] == "_default":
        parts.pop()
    return ":".join(parts)


def tasks_at(rev, toml):
    """Task name to (definition, dependencies) for every task at a revision:
    the files under mise-tasks/ and the [tasks] table of mise.toml."""
    out = subprocess.run(["git", "ls-tree", "-r", "--name-only", rev, "mise-tasks"], capture_output=True, text=True)
    tasks = {}
    for path in out.stdout.split() if out.returncode == 0 else []:
        text = show(rev, path)
        match = re.search(r"^#MISE depends=(.*?)\s*$", text, re.M)
        tasks[task_name(path)] = (text, json.loads(match.group(1)) if match else [])
    for name, task in toml.get("tasks", {}).items():
        tasks[name] = (json.dumps(task, sort_keys=True), task.get("depends", []))
    # mise takes a lone name as well as a list.
    return {name: (text, [depends] if isinstance(depends, str) else depends) for name, (text, depends) in tasks.items()}


def mise_reaches(old, new, rev_before, rev_after):
    """(ts, deploy, rust, styles) for a change to mise.toml or to a task."""
    before = tomllib.loads(old) if old else {}
    after = tomllib.loads(new) if new else {}
    tasks_before, tasks_after = tasks_at(rev_before, before), tasks_at(rev_after, after)
    tools_before, tools_after = before.pop("tools", {}), after.pop("tools", {})
    before.pop("tasks", None), after.pop("tasks", None)
    if before != after:
        return True, True, True, True
    tools = {t for t in tools_before.keys() | tools_after.keys() if tools_before.get(t) != tools_after.get(t)}
    tasks = {t for t in tasks_before.keys() | tasks_after.keys() if tasks_before.get(t) != tasks_after.get(t)}

    # A dependency may be a glob (`lint:*`), which depends on every task it
    # matches.
    names = tasks_before.keys() | tasks_after.keys()
    graph = {}
    for table in (tasks_before, tasks_after):
        for name, (_, depends) in table.items():
            for d in depends:
                graph.setdefault(name, set()).update(fnmatch.filter(names, d.split()[0]) or [d.split()[0]])

    def reached(roots):
        seen, stack = set(), list(roots)
        while stack:
            name = stack.pop()
            if name not in seen:
                seen.add(name)
                stack.extend(graph.get(name, ()))
        return bool(seen & tasks)

    return (
        bool(tools & TS_TOOLS) or reached(TS_TASKS),
        bool(tools & DEPLOY_TOOLS) or reached(DEPLOY_TASKS),
        bool(tools & RUST_TOOLS),
        bool(tools & STYLES_TOOLS) or reached(STYLES_TASKS),
    )


def workspace_members(*revisions):
    """Package name to importer path, for every workspace member either revision lists."""
    members = {}
    for rev, lock in revisions:
        for section, key in lock_units(lock):
            if section == "importers" and key != ".":
                try:
                    name = json.loads(show(rev, f"{key}/package.json") or "{}").get("name")
                except json.JSONDecodeError:
                    name = None
                if name:
                    members[name] = key
    return members


def main():
    base, head = sys.argv[1:3]
    old_lock, new_lock = show(base, "aube-lock.yaml"), show(head, "aube-lock.yaml")
    lock_ts = old_lock != new_lock
    lock_deploy = lock_ts and lock_reaches_deploy(old_lock, new_lock, workspace_members((base, old_lock), (head, new_lock)))
    mise_ts, mise_deploy, mise_rust, mise_styles = mise_reaches(
        show(base, "mise.toml"), show(head, "mise.toml"), base, head
    )
    print(f"ts={str(lock_ts or mise_ts).lower()}")
    print(f"deploy={str(lock_deploy or mise_deploy).lower()}")
    print(f"rust={str(mise_rust).lower()}")
    print(f"styles={str(mise_styles).lower()}")


main()
