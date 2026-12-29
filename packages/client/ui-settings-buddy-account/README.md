# Buddy account settings

The desktop profile registers one sidebar launcher and the `account` settings section for the workspace owner. Both read the same `buddyAccount/watchState` stream. Signing out or switching accounts checks for active work and returns the user to the native login window. The launcher resets its expiry notification after each successful login.

The Web profile keeps the official account settings and notifications. Buddy credentials stay in the Host.
