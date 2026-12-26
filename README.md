# homebridge-flologic

Homebridge platform plugin for FloLogic Connect water valves.

The plugin uses FloLogic's cloud SignalR service and exposes the valve as a HomeKit Valve service. Home mode maps to open, and Shutoff mode maps to closed. Status is refreshed periodically and unsolicited valve updates are applied when the cloud session pushes them.

## Install

Install the plugin from the Homebridge web UI or from a local checkout.

Add a FloLogic platform and enter the FloLogic account email and password in Homebridge. Credentials belong in Homebridge's local configuration and must not be committed to Git.

The default cloud hub is `https://hub-cloudapps-prod.azurewebsites.net`.

## Development

```sh
npm install
node --check index.js
```

This project is an independent implementation of the protocol used by the FloLogic mobile application. It is not affiliated with FloLogic.
