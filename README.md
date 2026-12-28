# homebridge-flologic

Homebridge platform plugin for FloLogic Connect water valves.

## What it exposes

- **FloLogic Valve** — a HomeKit Valve, named from the valve’s FloLogic friendly name. `On` opens the valve (FloLogic Home mode); `Off` closes it (Shutoff mode).
- **Temperature** — the valve’s water temperature, reported in °F.
- **Water Flow** — a contact sensor that opens only when FloLogic reports active flow.
- **Leak Alert** — a leak sensor for FloLogic leak conditions.
- **Battery** — valve battery level and low-battery status, when reported by the device.

The valve’s HomeKit `In Use` indicator follows actual water flow. An open but idle valve may appear as “Starting…” in Apple Home; the Water Flow sensor is the authoritative flow indicator.

The plugin polls FloLogic periodically, applies pushed updates, and reconnects automatically after a cloud connection loss. HomeKit reports the Leak Alert sensor as faulted while the valve or FloLogic connection is unavailable.

## Install

Install `homebridge-flologic` from the Homebridge web UI, then add a **FloLogic** platform with your FloLogic account email and password. Credentials stay in Homebridge's local configuration and must not be committed to Git.

The default cloud hub is `https://hub-cloudapps-prod.azurewebsites.net`.

The Water Flow and Leak Alert sensors can be used in HomeKit automations and notifications.

## Development

```sh
npm install
node --check index.js
```

This project is an independent implementation of the protocol used by the FloLogic mobile application. It is not affiliated with FloLogic.
