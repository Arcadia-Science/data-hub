# Test watchers on AWS

`uv run test-watchers <command> --env staging` runs real watchers that report to staging, and puts them into any state the app can show. It is the staging side of the [local test watchers](local-development.md#test-watchers), with the same commands and states, and one command more, `resume`. They run on two machines in AWS:

- **Linux:** one container for each of the 10 instruments that the seed shows as online, the same containers as locally.
- **Windows:** one watcher as the real Windows service, for the instrument **Windows Test PC**, which only staging has.

- [Set it up once](#set-it-up-once)
- [Use it](#use-it)
- [What differs from local](#what-differs-from-local)
- [What it costs](#what-it-costs)
- [Limits](#limits)
- [When something is wrong](#when-something-is-wrong)
- [Remove it](#remove-it)
- [How it works](#how-it-works)

## Set it up once

For everyone, in this order:

1. **Reseed staging** with the [Reseed staging workflow](ci-and-deployment.md#reseed-staging-reseed-stagingyml). It adds Windows Test PC. `up` refuses a Data Hub that doesn't have all 11 instruments.
2. **Check which Slack channel staging posts new runs to.** Every run from `drop-files` is announced there.
3. **Create the watchers' token.** Sign in to staging as an admin and create a token with the **Watcher** preset under **Settings → Access tokens**. Copy it.
4. **Store it in AWS**, in `us-west-1`, as an encrypted parameter. This keeps it out of your shell's history and the list of running programs. Paste the token and press Return after the first line:

   ```sh
   read -rs WATCHER_TOKEN
   printf %s "$WATCHER_TOKEN" | aws ssm put-parameter --region us-west-1 --type SecureString \
     --name /data-hub/test-watchers/watcher-token --value file:///dev/stdin
   unset WATCHER_TOKEN
   ```

5. **Deploy the machines**, as an AWS admin: `make test-watchers-deploy`. It creates the stack `data-hub-test-watchers` from [infra/test-watchers.yaml](../../infra/test-watchers.yaml). CI never deploys it. The machines are on afterwards, so run `up`, or `down` to turn them off.

For each person who uses it:

1. Copy `packages/test-watchers/.env.example` to `packages/test-watchers/.env.staging`, which Git ignores.
2. Fill in staging's address, and a second token. An admin creates it on staging with **Customize scopes** and exactly `instruments:read`, `watchers:read` and `watchers:admin`. It can't be the watchers' token, because Data Hub refuses `watchers:admin` to a token that has registered a watcher.
3. Sign in to AWS (such as with `aws sso login`), and set `AWS_PROFILE` if you use a profile. An AWS admin can do everything here. Anyone else needs these permissions:

   | Permission | For |
   | --- | --- |
   | `cloudformation:DescribeStacks` | Finding the machines |
   | `ec2:DescribeInstances`, `ec2:StartInstances`, `ec2:StopInstances` | Turning them on and off |
   | `ssm:DescribeInstanceInformation`, `ssm:SendCommand`, `ssm:GetCommandInvocation` | Running commands on them |
   | `ssm:DescribeParameters` | Checking that the token is stored. The command never reads it |

   Whoever may run commands on the machines can also read the watchers' token there.

To replace the watchers' token, revoke the old one on staging first. Its watchers still belong to it until then, and Data Hub refuses them to any other token. Then run step 4 again with `--overwrite`, and `up`.

## Use it

```sh
uv run test-watchers up --env staging                             # turn the machines on, install, start all 11
uv run test-watchers up --ref my-branch --env staging             # the same, with the code of a branch
uv run test-watchers resume --env staging                         # turn the machines on again, and keep the files
uv run test-watchers status --env staging                         # what the app shows, and what was asked for
uv run test-watchers set hina-microscope unresponsive --env staging
uv run test-watchers set windows-test-pc restarting --env staging
uv run test-watchers drop-files jolene-fplc --env staging         # one new run; --runs 3 for more
uv run test-watchers down --env staging                           # stop the watchers, then turn the machines off
```

- **`up` installs the newest commit of the `staging` branch**, whatever you have checked out. `--ref` takes another branch of this repository that is on GitHub, and nothing else, because that code gets the watchers' token. Run `up` again to update. It always starts over with 11 watchers that are online and empty watch folders.
- **`resume` keeps the files on the PCs.** It only turns on the machines that are off, and waits until the PCs are back. It installs nothing and changes nothing on the machines. Use it after the nightly power-off to go on with the same version and files, such as when files have to sit on a PC for days before they are due to be deleted. Use `up` for a new version or a fresh start.
- **After `resume`, a PC that was off is `online`,** whatever state it was in before. A PC that was on keeps its state.
- **After `down`, you need `up`.** `down` deletes the Linux containers and the files in them, and keeps the Windows watcher from starting by itself. `resume` gives up after 5 minutes then, and says so.
- **If a PC isn't running, `set` and `drop-files` name the command that starts it.** That is `up` when its machine was deleted or has no test watcher installed. Otherwise it is `resume`, such as when the machine is only off, starting or shutting down. A machine that has only just come on may not take commands yet. They then say to try again in a few minutes.
- **If a machine is turned off while `resume` waits for its PCs, it stops and says so.** It doesn't turn the machine on again, because that could undo someone's `down`. Run `resume` again.
- **`up` can be run in any state**, and again after it was cut off. The version that was running stays until the new one is ready.
- **Both machines turn off every night at 8 pm Pacific time.** The next day, run `resume` to go on with the same files, or `up` to start over.
- **Several people can use it at once.** There is one set of machines, so the last command wins.

## What differs from local

- **Only staging has `resume`.** Local containers start again by themselves whenever Docker does.
- **`unresponsive` and `never-checked-in` take their 5 and 15 minutes.** Local changes a time in the database to skip the wait. Staging never does that, and `set` says when the state will show.
- **Windows Test PC really restarts.** `restarting` restarts Windows. The app shows Restarting, and Online again once Windows is back. Another `set` in the seconds before Windows goes down cancels the restart.
- **Windows Test PC has no `settings-unavailable`.** Something has to sit between the service and Data Hub for that, and nothing on that machine does.
- **Watchers talk to Data Hub every 15 seconds** and not every 5, so a `set` that changes settings takes up to half a minute.
- **The Lambda processes what `drop-files` uploads.** The files hold a line of text, so processing fails for instruments whose files it reads, such as the gel imager.

## What it costs

At the on-demand prices that AWS published for US West (N. California) on December 24, 2026 ([EC2](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/us-west-1/index.csv), [public addresses](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonVPC/current/us-west-1/index.csv)):

| | On, per hour | Off |
| --- | --- | --- |
| Linux, `t3.medium` | $0.0496 | |
| Windows, `t3.medium` with its license | $0.0680 | |
| Two public addresses | $0.0100 | |
| Two disks, 20 GB and 40 GB | | $5.76 a month, on or off |
| **Together** | **$0.13** | **$5.76 a month** |

So 8 hours on cost about $1, and a month without ever turning them off about $99. A machine that is busy for long, such as during an install, uses extra CPU at $0.05 per vCPU-hour. Staging's own costs for the watchers' requests and for processing files come on top.

## Limits

- **People can get alerts.** Turning the machines off makes 11 instruments go offline, and about half an hour later their subscribers are told, where staging's [offline alerts](ci-and-deployment.md#web-application-vercel) run. `down` shows them as stopped. The nightly power-off shows the Windows one as Restarting first, and as Unresponsive after 15 minutes.
- **The nightly power-off can miss.** AWS may refuse it if someone turns a machine on in the seconds around 8 pm. Both machines then run until the next night, or until `down`.
- **A release marked mandatory is tried and fails.** A setting (`DATA_HUB_WATCHER_UPDATE_IDLE_TICKS`) keeps the watchers from updating themselves, but a [mandatory release](https://datahub.arcadiascience.com/docs/watcher-releases) ignores it. These watchers aren't installed the way a lab PC's is, so the update fails and the version under test stays. Each watcher tries again about every 15 minutes, and reports an `update_failed` event each time.
- **Only four PCs can delete uploaded files:** Windows Test PC, Agilent 4150 TapeStation, Shaker Incubator E and SpectraMax iD5 Plate Reader. They do it only once someone sets the instrument to **Delete** in the app. The other seven do a dry run then, as every watcher outside production does unless its PC [allows deleting](watcher.md#outside-production). `may_delete_files` in `pcs.py` says which PCs do. Data Hub turns Delete back into a dry run when a watcher registers again, which `set` does for `no-settings`, `connecting` and `never-checked-in`, and for the next state after `deregistered`.
- **Staging only.** Nothing here can be pointed at production: `up` refuses it, because it has no Windows Test PC.

## When something is wrong

The command says what to do about a missing sign-in, stack, token or settings file. To look at a machine itself, open a shell on it. This needs the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html), and the stack's outputs have the IDs:

```sh
aws cloudformation describe-stacks --region us-west-1 --stack-name data-hub-test-watchers --query 'Stacks[0].Outputs'
aws ssm start-session --region us-west-1 --target <instance ID>
```

| Machine | Where to look |
| --- | --- |
| Linux | `sudo docker logs test-watcher-<instrument ID>`: the watcher's log, and what the program did |
| Windows | `C:\test-watcher\program.log`: what the program did |
| Windows | `C:\ProgramData\DataHubWatcher\watcher.log`: the watcher's own log |

An install is in the history of Systems Manager, under **Run Command** in the AWS console, with what it printed.

If a watcher doesn't come online and its log says `Token is not authorized for this watcher`, the instrument has a watcher that another token registered. Deregister it in the app, and the test watcher registers again within a few minutes.

If a machine is broken, delete the stack and create it again. Nothing on the machines has to be kept.

## Remove it

1. `make test-watchers-teardown` deletes the machines, their disks, the network and the roles.
2. `aws ssm delete-parameter --region us-west-1 --name /data-hub/test-watchers/watcher-token` deletes the stored token.
3. Revoke both tokens on staging under **Settings → Access tokens**.

The watchers stay in the app as offline until the next reseed.

## How it works

The code is in [packages/test-watchers/](../../packages/test-watchers/):

- **`aws.py`** has the power states of a machine as a table, and the calls to AWS. Nothing remembers a machine's state. It is worked out from AWS each time, so a command that was cut off can be run again.
- **`staging.py`** builds the commands that run on the machines. They go through Systems Manager, with your own AWS sign-in. One that isn't delivered within 30 seconds never runs, so it can't arrive after a restart. One that was running when a machine went off is run again once it is on, before any newer one. A request is encoded as letters and digits, so nothing in it can be read as a command. The PC waits for an answer, not the command, so a `set` takes 3 or 4 round trips.
- **`install.sh` and `install.ps1`** install a version. They download the code of one commit from GitHub and prepare it next to the version that runs. The last step switches over: on Linux by recreating the containers, on Windows by changing the path in `C:\test-watcher\current.txt`. The scripts come from your checkout, and what they install from the branch.
- **`windows.py`** is what only the Windows machine has. A scheduled task keeps the program running, and the program registers the service and drives it. It forgets what it was asked for when Windows restarts, because it then writes to another folder. The folder is named after a key in the part of the registry that Windows keeps in memory.
- **The Windows service has its automatic recovery turned off.** Windows would bring back a watcher 60 seconds after `unresponsive` killed it. The program starts a watcher that died by accident within seconds. Windows doesn't start the service at boot either, because it does that about two minutes late, when someone may have asked for another state. The program starts it.
- **The machines accept no connections.** They may talk to Systems Manager and read the watchers' token. They don't use the AWS policy `AmazonSSMManagedInstanceCore`, because it allows reading every parameter in the account. The containers can't get at the Linux machine's AWS access.

[Testing](testing.md#trying-a-watcher-state-by-hand) says how this is tested, and what can only be tried on AWS.
