# Changelog

## 0.2.6

- Support the battery service name used by Homebridge 2 while keeping older Homebridge compatibility.
- Retry initial cloud connections and clean up pending requests when the connection fails.
- Persist FloLogic device identity and mask the password in plugin settings.

## 0.2.5

- Declare HAP support for Homebridge plugin verification.
- Fix the configuration schema's required fields and add the platform name.

## 0.2.4

- Skip FloLogic cloud startup when email or password is missing.
- Catch and log WebSocket and message-handler errors.
- Add a plugin icon for Homebridge verification.
