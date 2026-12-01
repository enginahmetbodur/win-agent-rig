# Install Win-Agent-Rig on another computer

## Requirements
- Windows 10 or Windows 11.
- Node.js 22.5 or newer, available on PATH. Check it with `node --version`.
- Git.
- At least one of the agent CLIs installed, and signed in for the same Windows user that runs Win-Agent-Rig.

## Install
1. Copy the installer `Win-Agent-Rig_<version>_x64-setup.exe` to the computer.
2. Double-click the installer.
3. Windows SmartScreen will warn that the installer is from an unknown publisher, because it is not signed.
4. Click "More info".
5. Click "Run anyway".
6. Choose the installer language (English or Turkish) and follow the steps.

The installer is per-user. It does not need administrator rights. It adds a Start menu shortcut.

## Start
1. Open the Start menu.
2. Click "Win-Agent-Rig".
3. Wait a few seconds for the window to show the dashboard.

## Where the data lives
- The database, backups and logs are in `%LOCALAPPDATA%\Win-Agent-Rig\`.
- The install folder is not written to after install.

## Update
1. Close Win-Agent-Rig.
2. Run the newer installer.
3. Start Win-Agent-Rig.

The database is upgraded at the first start. A backup is made before the upgrade.

## Uninstall
1. Open Windows Settings, then Apps, then Installed apps.
2. Select Win-Agent-Rig and click Uninstall.

The data folder `%LOCALAPPDATA%\Win-Agent-Rig\` stays behind. Delete it by hand to remove all missions, teams and logs.

## If the window shows a start-up error
- "Node.js was not found on PATH" (or Node is too old): install Node.js 22.5 or newer from https://nodejs.org. Then start Win-Agent-Rig again. Open a new sign-in session if the PATH did not update.
- "Port ... is already in use by another program": close the program that uses the port. Then start Win-Agent-Rig again.
- "Another Win-Agent-Rig instance is already using the database": close the other Win-Agent-Rig window. Then start Win-Agent-Rig again.

The server log is `%LOCALAPPDATA%\Win-Agent-Rig\logs\server.log`. Send it to the maintainer if the problem stays.
