# iDrive 7 System Monitor

An activity monitor for BMW iDrive 7 head units (MGU): what uses the head unit's memory and processor. It is installed through the [MGU Store](https://github.com/robertnisipeanu/mgu-store) and runs on the app runtime and GPU renderer from [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps).

**System Monitor and its Maintenance Tool are car-tested and working on a 2019 BMW 530e with iDrive 7.** The current Store packages target iDrive 7. We’re looking for iDrive 8 testers to validate the app and Maintenance workflows on real vehicles.

| App | Version | Internet | Reads from the car |
| :--- | :---: | :---: | :--- |
| [System Monitor](#system-monitor) | 1.1.20 | No | Head-unit processes and app inventory |

## Install

1. In the car, open **MGU Store > Sources > Add source** and enter `statist1c/idrive7-system-monitor`.
2. Add `cauliflowermossgrape/idrive7-apps` as a source too, and install the renderer (`idrive7-renderd`) and the controller gate (`mgu-inputgate`) from it. Most cars that run these apps already have them.
3. Install System Monitor. MGU Store installs **System Monitor Maintenance Tool** from the same source as a required dependency before installing the app. New versions show up in the Store.

**Maintenance tools**

- **System Monitor Maintenance Tool** is required and comes from the same MGU Store source. The Store installs it with System Monitor. It provides the local UID inventory and guarded Maintenance actions.
- **Orphan UID Cleaner** is optional. Add `statist1c/Orphan-UID-Cleaner` as a separate MGU Store source to install it. Open **System Monitor → Maintenance → Orphan UID Cleaner** to control Automatic Cleanup and Reporting and see recent results. [Orphan UID Cleaner](https://github.com/statist1c/Orphan-UID-Cleaner)

## System Monitor

![System Monitor](docs/screenshots/sys_monitor.png)

Shows what uses the head unit's memory and processor, like a computer's activity monitor.

- Overview, per-core processor use and temperature, and every app and program with its memory and how much it grew in the last 3 minutes, which makes leaks easy to spot. Tap any column heading to sort by it, again to reverse; tap a row for its details, with a chart of its memory over those 3 minutes.
- Apps from the MGU Store are shown by name, BMW's own apps by their user id.
- Process details include **Kill process**. It requests a graceful stop through the maintenance backend for eligible third-party app processes. BMW, system and protected app processes cannot be stopped here.
- Foreground only: nothing is read or drawn while the app is off screen, and leaving it lets go of everything it gathered. The head unit ends the idle process itself (an app may not quit on its own: the head unit treats that as a crash).

**Maintenance → Network** lists non-loopback IPv4 addresses and subnet masks. When present, `socnet0` and `vethhost0` appear first, followed by `vlan144`. Scroll to see additional addresses. This view is read-only.

## Maintenance tab

> **Use Maintenance with care.** The required **System Monitor Maintenance Tool** can stop a running app. Use **Kill process** while parked and confirm you have selected the intended app. Stopping it can interrupt what it is doing or lose unsaved work. The tool only accepts eligible Store-installed third-party processes.

**Diagnostic reporting** defaults to on with Cleaner 0.4.11. Reports go to greenxhome.org unless the owner configured a different receiver. Use **Maintenance → Orphan UID Cleaner → Reporting** to turn uploads off or back on with Maintenance Tool 0.4.4. Saved settings carry forward. [What the Cleaner sends](https://github.com/statist1c/Orphan-UID-Cleaner#between-boot-diagnostics-and-reporting)

Open **Maintenance** between **Processes** and **Settings**. The left menu opens **Orphaned UIDs**, **Backups**, and **Orphan UID Cleaner**. Right-edge chevrons mark the Backups and Cleaner submenus, which show only their own controls.

- **Orphaned UIDs** groups apps by count and shows the last successful scan time. Use **Scan** beside the UID counts to refresh the list.
- **Backups** puts **Create backup** on the left. The action is enabled when the backend supports snapshot creation.
- **Orphan UID Cleaner** puts **Automatic cleanup** and **Reporting** on the left. **Reporting** shows **Unavailable** when its state is unavailable from the Maintenance backend. Short hints below the controls explain when cleanup takes effect and what Reporting sends. Cleanup history stays on the right.

**Back** replaces **Scan** in Backups and Orphan UID Cleaner. From a backup detail it returns to the backup list. The **Back** button in a UID detail returns to the previous scroll position.

**System Monitor Maintenance Tool** runs as a separate local service. It uses the supported Store tool installation path and requires no patches to Updater or Deploy. It provides UID inventory, orphan review, and existing backup listing, preview and verification. **Kill process** requests a confirmed graceful stop for eligible Store-installed third-party apps.

In **Maintenance**, open **Orphan UID Cleaner** from the left-side buttons. The view shows recent runs, verified releases and why candidates were skipped. Install or update [Orphan UID Cleaner](https://github.com/statist1c/Orphan-UID-Cleaner) separately from its Store source. With Cleaner 0.4.7 or later and Maintenance Tool 0.2.0, you can turn automatic cleanup on or off. It defaults to on. The setting controls new work at startup and allows an interrupted transaction to finish recovery.

With Maintenance Tool 0.3.1 and Orphan UID Cleaner 0.4.8, **Free (Remove)** beside **Back** queues a selected older BMW orphan for the next startup after confirmation. The action requires a restart. The newest orphan stays protected. The cleaner rechecks the UID and verifies a backup before freeing it. The list sorts by last modification time within each app. Maintenance Tool 0.3.1 also makes the orphan list and next-startup recovery available in DevConnect 0.2.28 through its existing local maintenance connection. Snapshot creation and package restore remain disabled.

With Maintenance Tool 0.4.5 and Cleaner 0.4.14, queue several UIDs individually with **Free (Remove)** or use **Select** in **Orphaned UIDs**, tick any orphaned row, and choose **Free**. The registered copy is display-only. The confirmation shows how many selections can be queued and how many are already queued or ineligible. The Cleaner processes requests in order at startup and carries unfinished requests to a later reboot when the cleanup time or backup budget is reached. Maintenance timestamps use DD/MM/YYYY followed by the local time.

With Maintenance Tool 0.4.6 and Cleaner 0.4.19, newly confirmed requests record additional home identity information so a filesystem device number change at reboot can be distinguished from a changed home. Refresh both Store sources before making new selections.

UID details show recent manual requests and results with timestamps and the specific reason for refusals. With Cleaner 0.4.9 and Maintenance Tool 0.4.2, a refused ownership case can also show the read-only follow-up and which checks remain incomplete.

**Backups** can delete an individual MGU Deploy rollback snapshot or all removable snapshots with Maintenance Tool 0.4.1. Both actions require confirmation and permanently remove the selected rollback copies. The factory `stock` set and Orphan UID Cleaner archives are excluded. Deletion waits for you to retry if MGU Deploy is busy. Where the standalone tool is absent, System Monitor can still connect to a compatible installation of the earlier updater-backed patch.

| Processor | Processes |
| :---: | :---: |
| ![System Monitor Processor](docs/screenshots/sys_monitor_processor.png) | ![System Monitor Processes](docs/screenshots/sys_monitor_processes.png) |

The screenshots were generated from System Monitor 1.1.17 using sample data.

### Maintenance previews

| Orphaned UIDs | UID details |
| --- | --- |
| ![Main Maintenance menu with Scan and submenu chevrons](docs/screenshots/maintenance-header-orphans.png) | ![UID details and Back button](docs/screenshots/maintenance-uid-detail.png) |

| Backups | Orphan UID Cleaner |
| --- | --- |
| ![Backups submenu with Create Backup and Back](docs/screenshots/maintenance-header-backups.png) | ![Cleaner submenu with Automatic Cleanup, Reporting, and recent results](docs/screenshots/maintenance-header-cleaner.png) |

![Process details with the stop control disabled for a protected process](docs/screenshots/maintenance-header-process.png)

### No temperature tile?

The temperature comes from the kernel's sensors (`/sys/class/thermal` and `/sys/class/hwmon`). When the head unit doesn't let an app read any of them, the tile is left out, and the app's log (`sys_monitor.log` in its data folder) lists every sensor it found. The log only holds problems like this one; when everything works it stays empty.

## Development

The legacy patch in `deploy/maintenance-backend.patch` targets mgu-store tag `mgu-deploy@0.8.32`. System Monitor keeps its monitoring screens available without a Maintenance backend.

- `python3 kit/tools/build.py sys_monitor` builds `dist/sys_monitor@<version>.mgu`. It needs `oap-sdk`, extracted from your own head unit with `kit/tools/extract_sdk.js`.
- `node kit/tools/emu.js sys_monitor` runs the app in the browser emulator, with sample data on a computer without Linux `/proc`.
- The tests are in `kit/tools/test_*.js` and run in CI on Node 8.9.4 and 8.16.2, the versions on the head units.
- `node kit/tools/test_sys_monitor_layout.js [dir]` draws every page from the sample data and fails when a text leaves the page or its panel or overlaps another; with a folder, it also saves each page there as a PNG.

For the platform itself (signals, renderer, controller input, deploying over SSH) see [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps).

## Credits and license

Built on [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT): the runtime and renderer. The [MGU Store](https://github.com/robertnisipeanu/mgu-store) is by Robert Nisipeanu.

Released under GPL-3.0-or-later ([`LICENSE`](LICENSE)). The MIT notice of idrive7-apps is kept in [`LICENSE.MIT`](LICENSE.MIT) and ships with every app package. `kit/renderd` keeps its own licence files.

Not affiliated with or endorsed by BMW AG.
