'use strict';

const crypto = require('node:crypto');
const WebSocket = require('ws');

const RECORD_SEPARATOR = '\x1e';
const MODES = { home: 1, away: 2, bypass: 4, shutoff: 8, disabled: 16 };
const WATER_OFF_FLAGS = [8, 32, 64, 32768, 1048576, 16777216, 33554432, 67108864];
const LEAK_FLAGS = [64, 32768];

function customCharacteristic(Characteristic, name, uuid, format, unit) {
  return class FloLogicCharacteristic extends Characteristic {
    constructor() {
      super(name, uuid);
      this.setProps({ format, unit, perms: [Characteristic.Perms.READ, Characteristic.Perms.NOTIFY] });
      this.value = this.getDefaultValue();
    }
  };
}

class FloLogicConnection {
  constructor(log, config) {
    this.log = log;
    this.hub = (config.hubUrl || 'https://hub-cloudapps-prod.azurewebsites.net').replace(/\/$/, '');
    this.email = config.email;
    this.password = config.password;
    this.deviceName = config.deviceName || 'Homebridge';
    this.deviceCode = config.deviceCode || `HB-${crypto.randomUUID()}`;
    this.deviceToken = config.deviceToken || crypto.randomBytes(24).toString('base64url');
    this.relogToken = '';
    this.ws = null;
    this.user = null;
    this.valve = null;
    this.waiters = new Map();
    this.onValve = null;
  }

  async connect() {
    const headers = this.headers();
    const response = await fetch(`${this.hub}/signalr/negotiate?negotiateVersion=1`, { method: 'POST', headers });
    if (!response.ok) throw new Error(`FloLogic negotiate failed: HTTP ${response.status}`);
    const negotiated = await response.json();
    const token = negotiated.connectionToken || negotiated.connectionId;
    if (!token) throw new Error('FloLogic negotiate returned no connection token');
    const wsUrl = `${this.hub.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')}/signalr?id=${encodeURIComponent(token)}`;
    await new Promise((resolve, reject) => {
      this.ws = new WebSocket(wsUrl, { headers: this.headers() });
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
      this.ws.on('message', data => this.handleMessage(data.toString()));
      this.ws.on('close', () => this.rejectAll(new Error('FloLogic SignalR connection closed')));
    });
    this.ws.send(JSON.stringify({ protocol: 'json', version: 1 }) + RECORD_SEPARATOR);
    const loggedIn = this.waitFor('LoggedIn');
    this.invoke('Login', this.email, this.password, this.deviceName, null);
    const loginArgs = await withTimeout(loggedIn, 30000, 'FloLogic login timed out');
    if (!loginArgs[0] || typeof loginArgs[0] !== 'object') throw new Error('FloLogic returned an invalid login response');
    this.user = loginArgs[0];
    this.relogToken = this.user.relogToken || this.relogToken;
    // The service does not consistently emit ValveSent after Login. Requesting
    // the valve array explicitly is reliable across app and cloud versions.
    await this.refresh();
    return this.valve;
  }

  headers() {
    return {
      userDeviceCode: this.deviceCode,
      userDeviceToken: this.deviceToken,
      relogToken: this.relogToken,
      OsPlatform: 'iOS',
      AppVer: 'homebridge-flologic',
      DeviceName: this.deviceName,
      Accept: '*/*',
    };
  }

  invoke(target, ...arguments_) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('FloLogic connection is not open');
    this.ws.send(JSON.stringify({ type: 1, target, arguments: arguments_ }) + RECORD_SEPARATOR);
  }

  waitFor(target) {
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(target) || [];
      list.push({ resolve, reject });
      this.waiters.set(target, list);
    });
  }

  handleMessage(text) {
    for (const raw of text.split(RECORD_SEPARATOR)) {
      if (!raw) continue;
      let frame;
      try { frame = JSON.parse(raw); } catch { continue; }
      if (frame.type !== 1) continue;
      const args = frame.arguments || [];
      if (frame.target === 'LoggedIn' && args[0]?.relogToken) this.relogToken = args[0].relogToken;
      if (frame.target === 'ValveSent' && args[0]) this.updateValve(args[0]);
      if (frame.target === 'ValveArraySent' && Array.isArray(args[0])) {
        const valve = args[0].find(item => item.isZConnect === true) || args[0].find(item => item.isAnyConnect === true && item.isZGateway !== true) || args[0][0];
        if (valve) this.updateValve(valve);
      }
      const list = this.waiters.get(frame.target);
      if (list?.length) list.shift().resolve(args);
    }
  }

  updateValve(valve) {
    this.valve = valve;
    if (this.onValve) this.onValve(valve);
  }

  async refresh() {
    const waiter = this.waitFor('ValveArraySent');
    this.invoke('RefreshValveArray', this.user);
    await withTimeout(waiter, 30000, 'FloLogic refresh timed out');
    return this.valve;
  }

  async setMode(mode) {
    const command = { active: true, created: new Date().toISOString(), userId: this.user.id, valveId: this.valve.id, mode: MODES[mode] };
    const waiter = this.waitFor('StateChangeResult');
    this.invoke('RequestStateChange', this.user, this.valve, command);
    try {
      await withTimeout(waiter, 10000, 'FloLogic state change acknowledgment timed out');
    } catch (error) {
      this.log.warn(`FloLogic did not acknowledge the state change directly: ${error.message}`);
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
    await this.refresh();
  }

  rejectAll(error) {
    for (const list of this.waiters.values()) for (const waiter of list) waiter.reject(error);
    this.waiters.clear();
  }

  close() { if (this.ws) this.ws.close(); }
}

function withTimeout(promise, ms, message) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))]);
}

class FloLogicPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config;
    this.api = api;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.CurrentFlowCharacteristic = customCharacteristic(this.Characteristic, 'Current Flow', 'E4C4B9A0-20C6-4B25-9D20-9C3AC8E315A1', this.Characteristic.Formats.FLOAT, 'oz/min');
    this.ModeCharacteristic = customCharacteristic(this.Characteristic, 'FloLogic Mode', 'E4C4B9A1-20C6-4B25-9D20-9C3AC8E315A1', this.Characteristic.Formats.STRING, undefined);
    this.connection = null;
    this.accessory = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.reconnectDelay = 1000;
    this.flowCharacteristic = null;
    this.modeCharacteristic = null;
    api.on('didFinishLaunching', () => this.start().catch(error => this.log.error(`FloLogic startup failed: ${error.message}`)));
    api.on('shutdown', () => this.stop());
  }

  configureAccessory(accessory) {
    this.accessory = accessory;
    this.log.info(`Restored FloLogic accessory: ${accessory.displayName}`);
  }

  async start() {
    await this.connectCloud();
    const name = this.connection.valve?.valveFriendlyName || this.connection.valve?.combinedName || 'FloLogic Water Valve';
    const accessoryId = this.api.hap.uuid.generate(`flologic:${this.connection.valve?.id || name}`);
    const isNewAccessory = !this.accessory;
    if (isNewAccessory) this.accessory = new this.api.platformAccessory(name, accessoryId);
    this.accessory.displayName = name;
    const service = this.accessory.getService(this.Service.Valve)
      || this.accessory.addService(this.Service.Valve, name, 'flologic-valve');
    service.getCharacteristic(this.Characteristic.Active).onGet(() => this.isOpen());
    service.getCharacteristic(this.Characteristic.Active).onSet(value => this.setActive(value));
    service.getCharacteristic(this.Characteristic.InUse).onGet(() => this.isFlowing());
    service.getCharacteristic(this.Characteristic.ValveType).updateValue(this.Characteristic.ValveType.GENERIC_VALVE);
    this.flowCharacteristic = service.characteristics.find(characteristic => characteristic.UUID === this.CurrentFlowCharacteristic.UUID)
      || service.addCharacteristic(this.CurrentFlowCharacteristic);
    this.modeCharacteristic = service.characteristics.find(characteristic => characteristic.UUID === this.ModeCharacteristic.UUID)
      || service.addCharacteristic(this.ModeCharacteristic);
    this.flowCharacteristic.onGet(() => this.currentFlow());
    this.modeCharacteristic.onGet(() => this.modeName());

    const temperature = this.accessory.getService(this.Service.TemperatureSensor)
      || this.accessory.addService(this.Service.TemperatureSensor, `${name} Temperature`, 'flologic-temperature');
    temperature.getCharacteristic(this.Characteristic.CurrentTemperature)
      .onGet(() => this.currentTemperature());

    const flow = this.accessory.getService(this.Service.ContactSensor)
      || this.accessory.addService(this.Service.ContactSensor, `${name} Water Flow`, 'flologic-flow');
    flow.getCharacteristic(this.Characteristic.ContactSensorState)
      .onGet(() => this.isFlowing() ? this.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED : this.Characteristic.ContactSensorState.CONTACT_DETECTED);

    const leak = this.accessory.getService(this.Service.LeakSensor)
      || this.accessory.addService(this.Service.LeakSensor, `${name} Leak Alert`, 'flologic-leak');
    leak.getCharacteristic(this.Characteristic.LeakDetected)
      .onGet(() => this.hasLeakAlert() ? this.Characteristic.LeakDetected.LEAK_DETECTED : this.Characteristic.LeakDetected.LEAK_NOT_DETECTED);

    const battery = this.accessory.getService(this.Service.BatteryService)
      || this.accessory.addService(this.Service.BatteryService, `${name} Battery`, 'flologic-battery');
    battery.getCharacteristic(this.Characteristic.BatteryLevel).onGet(() => this.batteryLevel());
    battery.getCharacteristic(this.Characteristic.StatusLowBattery).onGet(() =>
      this.batteryLevel() < 20 ? this.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW : this.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);

    const valve = this.connection.valve;
    const info = this.accessory.getService(this.Service.AccessoryInformation);
    info.setCharacteristic(this.Characteristic.Manufacturer, 'FloLogic');
    info.setCharacteristic(this.Characteristic.Model, valve.deviceTypeName || 'FloLogic Connect');
    info.setCharacteristic(this.Characteristic.SerialNumber, String(valve.uuid || valve.macAddress || valve.id || 'unknown'));
    info.setCharacteristic(this.Characteristic.FirmwareRevision,
      String(valve.softwareVersionSemantic || valve.softwareVersion || valve.valveAndCpFirmwareVersionString || 'unknown'));

    // The first cloud response can arrive before the HomeKit services exist.
    // Apply the cached valve snapshot now so HomeKit does not remain in a
    // transitional “Starting…” state after a restart.
    this.updateHomeKit(this.connection.valve);
    if (isNewAccessory) this.api.registerPlatformAccessories('homebridge-flologic', 'FloLogic', [this.accessory]);
    const interval = Math.max(15, Number(this.config.pollInterval || 60)) * 1000;
    this.pollTimer = setInterval(() => this.refreshCloudState(), interval);
  }

  async connectCloud() {
    const connection = new FloLogicConnection(this.log, this.config);
    connection.onValve = valve => this.updateHomeKit(valve);
    await connection.connect();
    this.connection = connection;
    this.reconnectDelay = 1000;
    this.updateHomeKit(connection.valve);
  }

  async refreshCloudState() {
    try {
      await this.connection.refresh();
      this.reconnectDelay = 1000;
    } catch (error) {
      this.log.warn(`FloLogic refresh failed: ${error.message}`);
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 60000);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        if (this.connection) this.connection.close();
        await this.connectCloud();
        this.log.info('FloLogic cloud connection restored');
      } catch (error) {
        this.log.warn(`FloLogic reconnect failed: ${error.message}`);
        this.scheduleReconnect();
      }
    }, delay);
  }

  isValveOpen(valve) {
    const mode = Number(valve?.mode);
    return Number.isFinite(mode) && !WATER_OFF_FLAGS.some(flag => (mode & flag) !== 0);
  }

  isOpen() { return this.isValveOpen(this.connection?.valve) ? 1 : 0; }

  isFlowing() {
    const valve = this.connection?.valve;
    const flowState = Number(valve?.flowState);
    return Boolean(valve?.online) && [2, 4].includes(flowState);
  }

  currentFlow() {
    const value = Number(this.connection?.valve?.currentFlow);
    if (!Number.isFinite(value)) throw new Error('FloLogic flow rate is unavailable');
    return value;
  }

  modeName() {
    const mode = Number(this.connection?.valve?.mode);
    if (mode === MODES.home) return 'Home';
    if (mode === MODES.away) return 'Away';
    if (mode === MODES.bypass) return 'Bypass';
    if (mode === MODES.shutoff) return 'Shutoff';
    if (mode === MODES.disabled) return 'Disabled';
    if (this.isValveOpen(this.connection?.valve)) return 'Open';
    return 'Alert';
  }

  hasLeakAlert() {
    const mode = Number(this.connection?.valve?.mode);
    return Number.isFinite(mode) && LEAK_FLAGS.some(flag => (mode & flag) !== 0);
  }

  batteryLevel() {
    const value = Number(this.connection?.valve?.batteryLevel);
    return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 100;
  }

  currentTemperature() {
    const value = Number(this.connection?.valve?.temperature);
    if (!Number.isFinite(value)) throw new Error('FloLogic temperature is unavailable');
    return (value - 32) * 5 / 9;
  }

  setActive(value) {
    const mode = Number(value) ? 'home' : 'shutoff';
    const requested = Number(value) ? 1 : 0;
    const service = this.accessory?.getService(this.Service.Valve);
    if (service) service.updateCharacteristic(this.Characteristic.Active, requested);
    this.connection.setMode(mode)
      .then(() => this.updateHomeKit(this.connection.valve))
      .catch(error => {
        this.log.warn(`FloLogic background state change failed: ${error.message}`);
        this.connection.refresh().then(() => this.updateHomeKit(this.connection.valve)).catch(() => {});
      });
  }

  updateHomeKit(valve) {
    if (!this.accessory || !valve) return;
    const service = this.accessory.getService(this.Service.Valve);
    if (!service) return;
    const active = this.isValveOpen(valve) ? 1 : 0;
    service.updateCharacteristic(this.Characteristic.Active, active);
    service.updateCharacteristic(this.Characteristic.InUse, this.isFlowing());

    const temperature = this.accessory.getService(this.Service.TemperatureSensor);
    const currentTemperature = Number(valve.temperature);
    if (temperature && Number.isFinite(currentTemperature)) {
      temperature.updateCharacteristic(this.Characteristic.CurrentTemperature, (currentTemperature - 32) * 5 / 9);
    }
    const flow = this.accessory.getService(this.Service.ContactSensor);
    if (flow) {
      flow.updateCharacteristic(this.Characteristic.ContactSensorState,
        this.isFlowing() ? this.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED : this.Characteristic.ContactSensorState.CONTACT_DETECTED);
    }
    const currentFlow = Number(valve.currentFlow);
    if (this.flowCharacteristic && Number.isFinite(currentFlow)) this.flowCharacteristic.updateValue(currentFlow);
    if (this.modeCharacteristic) this.modeCharacteristic.updateValue(this.modeName());
    const leak = this.accessory.getService(this.Service.LeakSensor);
    if (leak) leak.updateCharacteristic(this.Characteristic.LeakDetected,
      this.hasLeakAlert() ? this.Characteristic.LeakDetected.LEAK_DETECTED : this.Characteristic.LeakDetected.LEAK_NOT_DETECTED);
    const battery = this.accessory.getService(this.Service.BatteryService);
    if (battery) {
      const level = this.batteryLevel();
      battery.updateCharacteristic(this.Characteristic.BatteryLevel, level);
      battery.updateCharacteristic(this.Characteristic.StatusLowBattery,
        level < 20 ? this.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW : this.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);
    }
  }

  stop() {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.connection) this.connection.close();
  }
}

module.exports = api => api.registerPlatform('homebridge-flologic', 'FloLogic', FloLogicPlatform);
