# What to drive, and what CI already proves

CI runs the CLI against a real control plane over real hosts on the fake runtime
in `apps/cli/tests/stack.test.ts`. Each row names the feature, then the commands
that drive it here, with `--json` fields to check. `cb` is
`.agents/skills/verify-clankerbox/scripts/cb.sh "$RUN"`.

| Feature | Drive it here | Check |
| --- | --- | --- |
| Create, stop, start, delete | `cb create dev --base ubuntu --runtime smolvm --size small`, then `cb stop dev`, `cb start dev`, `cb delete dev` | `cb get dev --json`: `state` and `desired` after each, and `phase` `settled`; `NotFound` after the delete. Also: a stop of a stopped machine leaves `state` and `desired` `stopped` |
| Setup and host key | `cb template build "$RUN/recipes/web.yaml"`, `cb create app --template web`, then `cat "$RUN/recipe-ran"` | `get app --json` has `hostKey`; the `cat` prints `web-recipe` |
| A setup that fails | a template file whose `setup` names a script that exits 1, then `cb template build <file> --json` | `error.tag` `ScriptFailed`; `template get <name> --json` has the build `failed` with the error; `machines` lists no builder |
| A create takes no setup | `cb create bad --base ubuntu --runtime smolvm --size small --setup "$RUN/recipes/web"`, and `cb create --help` | exit 1, and stderr names `--setup` as an unrecognized flag; the help lists no `--setup` |
| Templates | `cb template build "$RUN/recipes/web.yaml"`, `cb template list`, `cb create fast --template web`, `cb template build "$RUN/recipes/web.yaml"`, `cb create old --template web@1 --size medium` | the builds print `web@1` and `web@2`; `template list` shows `web  ubuntu  web@1  ready`; `get fast --json` has `template` `web@1`; `runtime-calls.txt` has `restore fast` and no `create fast`; `checkpoint list` shows no copy |
| Checkpoints, fork, restore | `cb checkpoint capture app snap`, `cb restore snap copy`, `cb fork app twin`, `cb checkpoint delete snap` | `checkpoint get snap --json` has `machine` and `phase` `ready` |
| Resize and capacity | `cb resize app --size medium`, `cb capacity --json` | a running machine's resize answers once it runs again at its new class, `runtime-calls.txt` showing `stop`, `resize`, `start`; a stopped one's grows in place; a class with less RAM or disk is refused `Unsizable`; `capacity` counts no stopped machine |
| RAM budget, one host | `RUN=$(launch.sh smolvm 8192)`; create `medium`, then `small` | the second create's `error.tag` is `Capacity`, `retryable` `true`; `capacity --json` has `limit` |
| A create moves to the next host | `RUN=$(launch.sh smolvm 8192 2)`; create `medium`, then `medium` | both `settled` with bare IDs; `capacity --json` shows one on each host; the client saw no host |
| An unreachable host | `fault.sh "$RUN" kill-host smolvm-2` on a two-host run | `hosts --json` lists `smolvm-2` as down; a machine there reads `state` `unknown`; a create lands on `smolvm-1` |
| A runtime's name | `cb hosts`, `cb hosts --json`, `cb get dev --json` | the hosts table has a `RUNTIME` column; each host that answers has `runtime`, and a machine has `runtime`, with no `traits` on either |
| A create on a named host | `RUN=$(launch.sh smolvm 8192 2)`; `cb create pin --base ubuntu --runtime smolvm --size small --host smolvm-2`, then `--host nope` | `capacity --json` counts `pin` on `smolvm-2`; `--host nope` answers `NotOffered`; `template build --host` lands the builder alike |
| A base no host names | `cb create img --base fedora --runtime smolvm --size small` | `NotOffered`, naming the bases its hosts offer, with no call in `runtime-calls.txt` |
| An upgrade from trunk | launch from a trunk worktree, create `keep` and capture `snap`, then `upgrade.sh "$RUN" <worktree>` | `get keep --json` has `runtime`; `checkpoint get snap --json` still reads `ready` |
| A mixed fleet | `RUN=$(launch.sh fixed:1,smolvm:1)`, `cb hosts --json` | `fixed-1` and `smolvm-1` both `up`, with `runtime` `fixed` and `smolvm` |
| Size classes | on `launch.sh fixed:1`, `cb create ci --base ubuntu --runtime fixed --size small`, then `cb create odd --base ubuntu --runtime fixed --size xlarge --json`, and `cb hosts` | `ci` is `settled` with `size` `small`; `odd` is refused `Unsizable` with no `create odd` in `runtime-calls.txt`; `hosts` lists `fixed-1`'s sizes `small,medium,large` |
| A machine stops on its own | `fault.sh "$RUN" drift fixed-1 ci` on a running `ci` | `get ci --json` reads `running` again within a few rechecks; `runtime-calls.txt` has `drift ci`, then `start ci` |
| A make that lands late | `fault.sh "$RUN" land-late fixed-1`, then `cb create late --base ubuntu --runtime fixed --size small --json` | the create's `error.tag` is `Internal`; `get late --json` has `phase` `failed` and `state` `missing`; `runtime-calls.txt` has `make late`, `landed late`, then `delete <instance>`; `host-fixed-1.log` has the `sweep: deleting machine <instance>` line |
| The control plane dies mid-create | see the skill's Faults section | the table there |
| A host restarts mid-capture or mid-delete | see the skill's Faults section | the second table there |
| SSH config sync | `cb machines` | `$(cat "$RUN/home")/.ssh/clankerbox` has the one block `Host *.cbx` |
| `ssh-known-hosts` | `cb ssh-known-hosts app app.example` | prints `app.example <hostKey>` |
| `exec` | `cb exec app --user user --env TOKEN=t -- sh -c 'echo "$CLANKERBOX_USER $TOKEN"; exit 3'`, then `cb stop app` and `cb exec app --json -- true` | prints `user t` and exits 3; on the stopped machine `error.tag` is `WrongState` |
| Labels, expiry and a stop that captures | `cb create tagged --base ubuntu --runtime smolvm --size small --label app=web`, `cb stop tagged --capture snap --label app=web --expires 1d`, `cb machines --label app=web`, `cb checkpoint list --label app=web`, `cb checkpoint get snap --json` | `get tagged --json` has `desired` `stopped`; `runtime-calls.txt` has `stop tagged` before `capture snap`; each list shows only what carries the label, and `--label app=api` lists nothing; `checkpoint get` has `labels` and `expiresAt` |

On a `tart` run (`launch.sh tart`) the base is `macos`, so drive with
`--base macos --runtime tart` on a create; the run's template files name `macos` already. A capture or fork takes a
stopped machine. A copy, a clone or a resize takes a class with at least its
source's RAM and disk, on every runtime.

Not drivable here:

- `ssh` and `ssh-proxy`, which need an sshd in the machine. `ssh.test.ts`
  covers them.
