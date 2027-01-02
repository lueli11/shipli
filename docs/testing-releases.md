# Testing a release on Proxmox

The night test on GitHub covers one VM: install, update, app, database, restore and `shipli update-nodes`. When the installer, `infra/` or anything about several servers changed, a release is also tried on real Proxmox VE (see [Versions](../CONTRIBUTING.md#versions)). You do not need spare servers for that: Proxmox runs inside a VM. This page describes the setup and lists what to check.

## The test network

One Proxmox host is enough. Everything runs in VMs of its own, on a VLAN of its own, so nothing touches your other machines.

| VM | Size | Job |
|---|---|---|
| Gateway | 2 cores, 4 GB, 50 GB | Router for the test VLAN, DHCP, and an NFS share that plays the NAS |
| Proxmox 1 to 3 | 6 cores, 12 GB, 90 GB each, CPU type `host` | Proxmox VE with one Shipli VM each |

- **Nested virtualization** has to be on: `cat /sys/module/kvm_intel/parameters/nested` (or `kvm_amd`) shows `Y` or `1`.
- **Close the way back.** On the gateway, allow the test VLAN to reach the internet and block all private networks. A mistake in a test then stays in the test.
- **Install Proxmox by itself.** With `proxmox-auto-install-assistant` the ISO fetches its answers from the gateway. All three hosts take about 10 minutes at the same time.
- **Do not join the hosts into a Proxmox cluster**, and give them all the same host name. That is the harder case for the installer.

### Disks

Three clusters inside VMs write a lot, and every write waits for the disk. On a SATA SSD shared with other VMs, this slows the others down as well. Watch `/proc/pressure/io`: if `some avg10` goes above 20, stop.

If the host has enough free memory, put the test disks there. They only have to live as long as the test:

```sh
mkdir -p /mnt/shipli-test && mount -t tmpfs -o size=75G,mode=700 shipli-test /mnt/shipli-test
truncate -s 90G /mnt/shipli-test/1.raw
qm set <id> --scsi0 "$(losetup -f --show /mnt/shipli-test/1.raw),cache=unsafe,discard=on,iothread=1,ssd=1"
```

Leave room for the other VMs, and run a small loop that stops the test VMs when free memory gets low.

A slow disk is worth one run on purpose: it found bugs that never show up on a fast one.

## What to check

Install the test version with the command from its release notes.

1. **Install:** automatic mode, three hosts, one wrong password. Close the window while it runs, then look at `shipli status`.
2. **Interrupt it:** switch a host off in the middle. `shipli status` has to name the step and the next command, and `shipli install` has to continue there.
3. **Use it:** deploy an app without a Dockerfile (Railpack), one with a Dockerfile, a database, a persistent folder. Push, roll back.
4. **Backup:** set `SHIPLI_BACKUP_TARGET` to the NFS share, run `shipli update <version>`, wait for the first backup.
5. **Restore:** write a mark into a folder and a database, back up, change the mark, and restore both in the interface. Then `shipli restore shipli-db`, then `shipli restore all` on new VMs. Look at the marks each time: a restore that reports success can still have brought back the wrong data.
6. **Update:** from the last release to the test version. Apps have to keep running. Then once more with the button under Updates, and switch off the server with the primary database in the middle of it.
7. **Servers:** `shipli update-nodes`. Then switch off the host with the primary database and write to a database meanwhile: no confirmed row may be missing.
8. **Walls:** `infra/isolation-test.sh`.

## Results

December 2026, three Proxmox VE 9.3 hosts as described above, one Shipli VM on each (4 cores, 8 GB, 60 GB), v0.4.1-rc.2 and v0.4.2-rc.1 to rc.3:

| Test | Result |
|---|---|
| Fresh install, three VMs, test disks in memory | 22 min, no questions after the start |
| First app with Railpack, then the same app again | 5:51 min, then 47 s |
| Update from v0.4.0 to v0.4.1-rc.2, one VM | 85 s, interface and app always reachable, variable and database kept |
| Update from v0.4.1-rc.2 to v0.4.2-rc.1, three VMs | interface and apps always reachable |
| Update to a version that does not start | back on the old one by itself after 6 min, interface always reachable |
| `shipli update-nodes`: new k3s and Ubuntu updates on three VMs | 20 min in total; interface away for at most 20 s at a time, an app with a folder once for 1:39 min |
| Host switched off without warning | interface back after 44 s, an app with a folder after 1:39 min, in a second run 4:14 min |
| Same, while writing to a database with two instances | 87 s without writes, none of 162 confirmed rows lost |
| Restore from the NAS: folder, database, Shipli's own database | 1:13 min, 1:46 min, 2:11 min |
| Undo the restore of Shipli's database | 1:29 min, apps kept running |
| New VMs from the backups, two projects | install 24 min, Shipli's own database 2:29 min, `shipli restore all` 3:25 min, both apps built again 11 min later; folder and database with the right content |
| Isolation test | everything as expected |
| Disk filled to 87 % | alarm after 15 min |

What it found, all fixed before the release:

- The VM kept the lock of the installer that had started it. After that, `shipli status` said "is working on" for good and every other command refused to start.
- The installer gave up when k3s did not join at the first attempt, which happens on slow disks.
- The last window of the installer covered the hints of the check before it.
- On new VMs, `shipli restore all` reported success but brought back a database from before an earlier restore. Longhorn keeps backing up the replaced volume for seven days. Shipli's own database, itself from an older backup, no longer knew that it was replaced, or did not know the new volume at all.

## Clean up

Delete the test VMs with `qm destroy <id> --purge`, unmount the tmpfs, remove the ISO, and check that the storage is back where it was.
