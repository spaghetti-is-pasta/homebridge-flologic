'use strict';

const crypto = require('node:crypto');
const WebSocket = require('ws');

const RECORD_SEPARATOR = '\x1e';
const MODES = { home: 1, away: 2, bypass: 4, shutoff: 8, disabled: 16 };
const WATER_OFF_FLAGS = [8, 32, 64, 32768, 1048576, 16777216, 33554432, 67108864];
const LEAK_FLAGS = [64, 32768];
const INITIAL_RECONNECT_DELAY = 5000;
const MAX_RECONNECT_DELAY = 300000;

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
    this.targetValveId = config.valveId == null ? null : String(config.valveId);
    this.responsive = false;
    this.intentionalClose = false;
    this.waiters = new Map();
    this.onValve = null;
    this.onDisconnect = null;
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
      this.ws.on('error', error => {
        this.log.warn(`FloLogic WebSocket error: ${error.message}`);
        this.rejectAll(error);
        reject(error);
      });
      this.ws.on('message', data => {
        try {
          this.handleMessage(data.toString());
        } catch (error) {
          this.log.warn(`FloLogic message handling failed: ${error.message}`);
        }
      });
      this.ws.on('close', () => {
        this.responsive = false;
        this.rejectAll(new Error('FloLogic SignalR connection closed'));
        if (!this.intentionalClose && this.onDisconnect) this.onDisconnect();
      });
    });
    this.ws.send(JSON.stringify({ protocol: 'json', version: 1 }) + RECORD_SEPARATOR);
    const loginArgs = await this.request('LoggedIn',
      () => this.invoke('Login', this.email, this.password, this.deviceName, null),
      30000, 'FloLogic login timed out');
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

  isAvailable(valve = this.valve) {
    return this.ws?.readyState === WebSocket.OPEN && this.responsive && Boolean(valve?.online);
  }

  waitFor(target) {
    let entry;
    const promise = new Promise((resolve, reject) => {
      const list = this.waiters.get(target) || [];
      entry = { resolve, reject };
      list.push(entry);
      this.waiters.set(target, list);
    });
    promise.remove = () => {
      const list = this.waiters.get(target);
      const index = list?.indexOf(entry) ?? -1;
      if (index >= 0) list.splice(index, 1);
      if (list && !list.length) this.waiters.delete(target);
    };
    return promise;
  }

  async request(target, send, timeout, message) {
    const waiter = this.waitFor(target);
    // A synchronous send error can happen before the waiter is awaited. Keep
    // its later rejection handled if the socket closes in that interval.
    waiter.catch(() => {});
    try {
      send();
      return await withTimeout(waiter, timeout, message);
    } catch (error) {
      waiter.remove();
      throw error;
    }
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
        this.selectValve(args[0]);
      }
      const list = this.waiters.get(frame.target);
      if (list?.length) {
        list.shift().resolve(args);
        if (!list.length) this.waiters.delete(frame.target);
      }
    }
  }

  selectValve(valves) {
    let valve;
    if (this.targetValveId !== null) {
      valve = valves.find(item => item?.id != null && String(item.id) === this.targetValveId);
    } else {
      const devices = valves.filter(item => item?.id != null && item.mode != null && item.isZGateway !== true);
      valve = devices.find(item => item.isZConnect === true)
        || devices.find(item => item.isAnyConnect === true)
        || devices[0];
    }
    if (valve) this.updateValve(valve, true);
    else if (this.targetValveId !== null) this.valve = null;
  }

  updateValve(valve, allowInitialSelection = false) {
    if (!valve || valve.id == null) return false;
    const valveId = String(valve.id);
    if (this.targetValveId === null) {
      if (!allowInitialSelection) return false;
      this.targetValveId = valveId;
    }
    if (valveId !== this.targetValveId) return false;
    this.valve = valve;
    if (this.onValve) this.onValve(valve);
    return true;
  }

  async refresh() {
    try {
      await this.request('ValveArraySent', () => this.invoke('RefreshValveArray', this.user),
        30000, 'FloLogic refresh timed out');
      if (!this.valve) throw new Error('FloLogic valve was not found in the account');
      this.responsive = true;
      return this.valve;
    } catch (error) {
      this.responsive = false;
      throw error;
    }
  }

  async setMode(mode) {
    if (!MODES[mode]) throw new Error(`Unsupported FloLogic mode: ${mode}`);
    if (!this.valve) throw new Error('FloLogic valve is unavailable');
    const expectedOpen = !WATER_OFF_FLAGS.some(flag => (MODES[mode] & flag) !== 0);
    const command = { active: true, created: new Date().toISOString(), userId: this.user.id, valveId: this.valve.id, mode: MODES[mode] };
    try {
      await this.request('StateChangeResult',
        () => this.invoke('RequestStateChange', this.user, this.valve, command),
        10000, 'FloLogic state change acknowledgment timed out');
    } catch (error) {
      this.log.warn(`FloLogic did not acknowledge the state change directly: ${error.message}`);
    }
    await new Promise(resolve => setTimeout(resolve, 1500));
    const valve = await this.refresh();
    const actualOpen = !WATER_OFF_FLAGS.some(flag => (Number(valve.mode) & flag) !== 0);
    if (actualOpen !== expectedOpen) throw new Error(`FloLogic did not confirm the valve ${expectedOpen ? 'opening' : 'closing'}`);
    return valve;
  }

  rejectAll(error) {
    for (const list of this.waiters.values()) for (const waiter of list) waiter.reject(error);
    this.waiters.clear();
  }

  close() {
    this.intentionalClose = true;
    if (!this.ws) return;
    if (this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
    else if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  })]).finally(() => clearTimeout(timer));
}

class FloLogicPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config;
    this.api = api;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.connection = null;
    this.accessory = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.reconnectDelay = INITIAL_RECONNECT_DELAY;
    this.started = false;
    this.starting = false;
    this.stopped = false;
    this.deviceIdentity = null;
    this.valveIdentity = null;
    this.BatteryService = this.Service.Battery || this.Service.BatteryService;
    api.on('shutdown', () => this.stop());
    if (typeof config?.email !== 'string' || !config.email.trim()
      || typeof config?.password !== 'string' || !config.password) {
      this.log.warn('FloLogic is not configured. Add your FloLogic email and password in the plugin settings.');
      return;
    }
    api.on('didFinishLaunching', () => this.start());
  }

  configureAccessory(accessory) {
    this.accessory = accessory;
    this.attachControlHandlers(accessory);
    const identity = accessory.context?.flologicDeviceIdentity;
    if (identity && typeof identity.deviceCode === 'string' && typeof identity.deviceToken === 'string') {
      this.deviceIdentity = { deviceCode: identity.deviceCode, deviceToken: identity.deviceToken };
    }
    if (accessory.context?.flologicValveId != null) this.valveIdentity = String(accessory.context.flologicValveId);
    this.log.info(`Restored FloLogic accessory: ${accessory.displayName}`);
  }

  attachControlHandlers(accessory) {
    const valve = accessory.getService(this.Service.Valve);
    if (valve) {
      valve.getCharacteristic(this.Characteristic.Active)
        .onGet(() => this.isOpen())
        .onSet(value => this.setActive(value));
      valve.getCharacteristic(this.Characteristic.InUse).onGet(() => this.isFlowing());
    }

    const leak = accessory.getService(this.Service.LeakSensor);
    if (leak) {
      leak.getCharacteristic(this.Characteristic.LeakDetected).onGet(() => this.getLeakDetected());
      leak.getCharacteristic(this.Characteristic.StatusFault).onGet(() => this.leakStatusFault());
    }
  }

  serviceCommunicationFailure() {
    return new this.api.hap.HapStatusError(
      this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
    );
  }

  async start() {
    if (this.started || this.starting || this.stopped) return;
    this.starting = true;
    try {
      if (!this.connection?.valve) await this.connectCloud();
      const name = this.connection.valve?.valveFriendlyName || this.connection.valve?.combinedName || 'FloLogic Water Valve';
      const accessoryId = this.api.hap.uuid.generate(`flologic:${this.connection.valve?.id || name}`);
      const isNewAccessory = !this.accessory;
      if (isNewAccessory) this.accessory = new this.api.platformAccessory(name, accessoryId);
      this.accessory.context = this.accessory.context || {};
      this.accessory.displayName = name;
      const service = this.accessory.getService(this.Service.Valve)
        || this.accessory.addService(this.Service.Valve, name, 'flologic-valve');
      service.getCharacteristic(this.Characteristic.ValveType).updateValue(this.Characteristic.ValveType.GENERIC_VALVE);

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
      this.attachControlHandlers(this.accessory);

      const battery = this.accessory.getService(this.BatteryService)
        || this.accessory.addService(this.BatteryService, `${name} Battery`, 'flologic-battery');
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

      const previousIdentity = this.accessory.context?.flologicDeviceIdentity;
      const previousValveIdentity = this.accessory.context?.flologicValveId;
      this.accessory.context.flologicDeviceIdentity = {
        deviceCode: this.connection.deviceCode,
        deviceToken: this.connection.deviceToken,
      };
      this.valveIdentity = String(valve.id);
      this.connection.targetValveId = this.valveIdentity;
      this.accessory.context.flologicValveId = this.valveIdentity;
      const identityChanged = previousIdentity?.deviceCode !== this.connection.deviceCode
        || previousIdentity?.deviceToken !== this.connection.deviceToken;
      const valveIdentityChanged = previousValveIdentity !== this.valveIdentity;

      // The first cloud response can arrive before the HomeKit services exist.
      // Apply the cached valve snapshot now so HomeKit does not remain in a
      // transitional “Starting…” state after a restart.
      this.updateHomeKit(this.connection.valve);
      if (isNewAccessory) this.api.registerPlatformAccessories('homebridge-flologic', 'FloLogic', [this.accessory]);
      else if (identityChanged || valveIdentityChanged) this.api.updatePlatformAccessories([this.accessory]);
      const interval = Math.max(15, Number(this.config.pollInterval || 60)) * 1000;
      this.pollTimer = setInterval(() => this.refreshCloudState(), interval);
      this.started = true;
    } catch (error) {
      this.log.error(`FloLogic startup failed: ${error.message}`);
      this.updateHomeKit(this.connection?.valve);
      this.scheduleReconnect();
    } finally {
      this.starting = false;
    }
  }

  async connectCloud() {
    const connection = new FloLogicConnection(this.log, {
      ...this.config,
      ...(this.deviceIdentity || {}),
      valveId: this.valveIdentity,
    });
    this.deviceIdentity = { deviceCode: connection.deviceCode, deviceToken: connection.deviceToken };
    connection.onValve = valve => this.updateHomeKit(valve);
    try {
      await connection.connect();
      if (!connection.valve) throw new Error('No FloLogic valve was found for this account');
    } catch (error) {
      connection.close();
      connection.rejectAll(error);
      throw error;
    }
    this.connection = connection;
    connection.onDisconnect = () => {
      this.updateHomeKit(this.connection?.valve);
      this.scheduleReconnect();
    };
    this.deviceIdentity = { deviceCode: connection.deviceCode, deviceToken: connection.deviceToken };
    this.valveIdentity = String(connection.valve.id);
    this.reconnectDelay = INITIAL_RECONNECT_DELAY;
    this.updateHomeKit(connection.valve);
  }

  async refreshCloudState() {
    try {
      await this.connection.refresh();
      this.updateHomeKit(this.connection.valve);
    } catch (error) {
      this.log.warn(`FloLogic refresh failed: ${error.message}`);
      this.updateHomeKit(this.connection?.valve);
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_DELAY);
    this.log.info(`Retrying FloLogic connection in ${Math.round(delay / 1000)} seconds`);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      try {
        if (!this.started) {
          await this.start();
          return;
        }
        if (this.connection) this.connection.close();
        this.connection = null;
        this.updateHomeKit(null);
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

  isValveAvailable(valve = this.connection?.valve) {
    return Boolean(this.connection?.isAvailable(valve));
  }

  isOpen() {
    if (!this.isValveAvailable()) throw this.serviceCommunicationFailure();
    return this.isValveOpen(this.connection.valve) ? 1 : 0;
  }

  isFlowing(valve = this.connection?.valve) {
    const flowState = Number(valve?.flowState);
    return this.isValveAvailable(valve) && [2, 4].includes(flowState);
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

  hasLeakAlert(valve = this.connection?.valve) {
    const mode = Number(valve?.mode);
    return Number.isFinite(mode) && LEAK_FLAGS.some(flag => (mode & flag) !== 0);
  }

  getLeakDetected(valve = this.connection?.valve) {
    if (!this.isValveAvailable(valve)) throw this.serviceCommunicationFailure();
    return this.hasLeakAlert(valve)
      ? this.Characteristic.LeakDetected.LEAK_DETECTED
      : this.Characteristic.LeakDetected.LEAK_NOT_DETECTED;
  }

  leakStatusFault() {
    return this.isValveAvailable()
      ? this.Characteristic.StatusFault.NO_FAULT
      : this.Characteristic.StatusFault.GENERAL_FAULT;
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

  async setActive(value) {
    const mode = Number(value) ? 'home' : 'shutoff';
    if (!this.isValveAvailable()) throw this.serviceCommunicationFailure();
    try {
      const valve = await this.connection.setMode(mode);
      this.updateHomeKit(valve);
    } catch (error) {
      this.log.warn(`FloLogic state change failed: ${error.message}`);
      this.updateHomeKit(this.connection?.valve);
      if (!this.connection?.isAvailable()) this.scheduleReconnect();
      throw this.serviceCommunicationFailure();
    }
  }

  updateHomeKit(valve) {
    if (!this.accessory) return;
    const service = this.accessory.getService(this.Service.Valve);
    if (!service) return;
    const available = this.isValveAvailable(valve);
    const leak = this.accessory.getService(this.Service.LeakSensor);
    if (leak) leak.updateCharacteristic(this.Characteristic.StatusFault,
      available ? this.Characteristic.StatusFault.NO_FAULT : this.Characteristic.StatusFault.GENERAL_FAULT);
    if (!valve) return;
    const active = this.isValveOpen(valve) ? 1 : 0;
    service.updateCharacteristic(this.Characteristic.Active, active);
    service.updateCharacteristic(this.Characteristic.InUse, this.isFlowing(valve));

    const temperature = this.accessory.getService(this.Service.TemperatureSensor);
    const currentTemperature = Number(valve.temperature);
    if (temperature && Number.isFinite(currentTemperature)) {
      temperature.updateCharacteristic(this.Characteristic.CurrentTemperature, (currentTemperature - 32) * 5 / 9);
    }
    const flow = this.accessory.getService(this.Service.ContactSensor);
    if (flow) {
      flow.updateCharacteristic(this.Characteristic.ContactSensorState,
        this.isFlowing(valve) ? this.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED : this.Characteristic.ContactSensorState.CONTACT_DETECTED);
    }
    if (leak) leak.updateCharacteristic(this.Characteristic.LeakDetected,
      this.hasLeakAlert(valve) ? this.Characteristic.LeakDetected.LEAK_DETECTED : this.Characteristic.LeakDetected.LEAK_NOT_DETECTED);
    const battery = this.accessory.getService(this.BatteryService);
    if (battery) {
      const level = this.batteryLevel();
      battery.updateCharacteristic(this.Characteristic.BatteryLevel, level);
      battery.updateCharacteristic(this.Characteristic.StatusLowBattery,
        level < 20 ? this.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW : this.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL);
    }
  }

  stop() {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.connection) this.connection.close();
  }
}

module.exports = api => api.registerPlatform('homebridge-flologic', 'FloLogic', FloLogicPlatform);
