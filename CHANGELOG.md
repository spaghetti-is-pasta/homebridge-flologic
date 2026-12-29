# Changelog

## 0.2.8

- Register valve and leak sensor handlers as soon as a saved accessory is restored.
- Return a HomeKit communication failure while the valve is offline during startup.
- Use the current valve snapshot when updating leak state during reconnects.

## 0.2.7

- Report valve command failures to HomeKit and verify the requested state before confirming success.
- Mark the leak sensor as faulted when FloLogic is unreachable or the valve is offline.
- Back off reconnect attempts and close the previous connection before retrying.
- Keep updates scoped to the configured valve when an account has multiple valves.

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
