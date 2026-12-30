# Buddy account settings

The desktop profile registers one sidebar launcher and the `account` settings section for the workspace owner. Both read the same `buddyAccount/watchState` stream. Signing out or switching accounts checks for active work and returns the user to the native login window. The launcher resets its expiry notification after each successful login.

The Web profile keeps the official account settings and notifications. Buddy credentials stay in the Host.

The desktop overlay waits for required first grants. Switching accounts stays available. A failure or a 25-second wait offers retry and background entry. The footer reopens pending updates after dismissal. Each window acknowledges its own active module revision. Updating keeps the page open, and cancelling skips replacements that have not started. A restart action asks the native application to confirm a relaunch. Outside Desktop the card explains how to restart manually.
