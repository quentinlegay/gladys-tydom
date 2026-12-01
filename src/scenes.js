// -----------------------------------------------------------------------------
// Scene triggers and scene actions of the Tydom integration (manifest
// `scene_triggers` and `scene_actions`).
//
// Triggers (fired with `publishSceneEvent`, once per transition):
//   - battery_low         a device battery went low;
//   - connection_lost     the MQTT broker of tydom2mqtt became unreachable;
//   - connection_restored it is reachable again;
//   - gateway_unresponsive tydom2mqtt lost the Tydom gateway (the watchdog
//                         restarts it);
//   - gateway_restored    tydom2mqtt publishes again after that;
//   - new_device          tydom2mqtt announced a device not added in Gladys.
//
// Actions (`onSceneAction`):
//   - resync          asks tydom2mqtt to republish every device;
//   - shutter_order   open / stop / close / exact position of one shutter;
//   - shutters_order  open / stop / close several shutters (all if none chosen);
//   - light_order     on / off / brightness of one light;
//   - set_setpoint    target temperature of one thermostat;
//   - gate_pulse      one impulse to a gate or door (Tydom switch).
// -----------------------------------------------------------------------------

import {
  DEVICE_FEATURE_CATEGORIES as CATEGORIES,
  DEVICE_FEATURE_TYPES as TYPES,
  createLogger,
} from '@gladysassistant/integration-sdk';
import { BATTERY_LOW, selectShutters, shutterOrder } from './widgets.js';

const logger = createLogger({ name: 'scenes' });

export const SCENE_TRIGGERS = {
  BATTERY_LOW: 'battery_low',
  CONNECTION_LOST: 'connection_lost',
  CONNECTION_RESTORED: 'connection_restored',
  GATEWAY_UNRESPONSIVE: 'gateway_unresponsive',
  GATEWAY_RESTORED: 'gateway_restored',
  NEW_DEVICE: 'new_device',
};

export const SCENE_ACTIONS = {
  RESYNC: 'resync',
  SHUTTER_ORDER: 'shutter_order',
  SHUTTERS_ORDER: 'shutters_order',
  LIGHT_ORDER: 'light_order',
  SET_SETPOINT: 'set_setpoint',
  GATE_PULSE: 'gate_pulse',
};

const ORDERS = ['open', 'stop', 'close', 'position'];
const GROUP_ORDERS = ['open', 'stop', 'close'];
const LIGHT_ORDERS = ['on', 'off', 'brightness'];

// Devices announced in this window after the first broker connection are the
// retained discovery replay, not new devices.
const NEW_DEVICE_BASELINE_MS = 60_000;

function featureOf(device, category, type) {
  return (device.features ?? []).find((f) => f.category === category && f.type === type);
}

function lastValue(bridge, feature) {
  const value = bridge.valueOf(feature.external_id) ?? feature.last_value;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Wire the scene triggers and actions to the bridge.
 * @param {object} gladys  SDK instance
 * @param {import('./tydom/bridge.js').TydomBridge} bridge
 * @param {object} [options]
 * @param {import('node:events').EventEmitter} [options.watchdog]  emits 'restart'
 * @param {number} [options.baselineMs]  see NEW_DEVICE_BASELINE_MS
 * @param {() => number} [options.now]
 * @returns {{ stop: () => void }}
 */
export function registerScenes(
  gladys,
  bridge,
  { watchdog, baselineMs = NEW_DEVICE_BASELINE_MS, now = Date.now } = {},
) {
  /** @type {Map<string, boolean>} last "battery is low" verdict per feature */
  const lowBattery = new Map();
  let connectionUp = null;

  async function fire(key, data) {
    try {
      await gladys.publishSceneEvent(key, data);
    } catch (err) {
      logger.warn(`Scene event ${key} not published: ${err.message}`);
    }
  }

  // --- battery_low ------------------------------------------------------------
  async function onState(feature, value) {
    const isDefect = feature.feature.type === TYPES.BATTERY_LOW.BINARY;
    const isLevel = feature.feature.type === TYPES.BATTERY.INTEGER;
    if (
      !(isDefect && feature.feature.category === CATEGORIES.BATTERY_LOW) &&
      !(isLevel && feature.feature.category === CATEGORIES.BATTERY)
    ) {
      return;
    }
    const low = isDefect ? value === 1 : value <= BATTERY_LOW;
    const before = lowBattery.get(feature.externalId);
    lowBattery.set(feature.externalId, low);
    // The first value seen is a replay of the retained state, not a transition.
    if (!low || before !== false) return;

    const devices = await gladys.getDevices();
    const device = devices.find((d) =>
      (d.features ?? []).some((f) => f.external_id === feature.externalId),
    );
    // Not added in Gladys: no scene can refer to it.
    if (!device) return;
    const level = featureOf(device, CATEGORIES.BATTERY, TYPES.BATTERY.INTEGER);
    const known = isLevel
      ? value
      : level
        ? (bridge.valueOf(level.external_id) ?? level.last_value)
        : null;
    await fire(SCENE_TRIGGERS.BATTERY_LOW, {
      device: device.external_id,
      device_name: device.name,
      level: typeof known === 'number' && Number.isFinite(known) ? known : null,
    });
  }
  const stateListener = (feature, value) => {
    onState(feature, value).catch((err) => logger.warn(`battery_low failed: ${err.message}`));
  };
  bridge.on('state', stateListener);

  // --- connection_lost / connection_restored ----------------------------------
  const connectedListener = () => {
    const wasDown = connectionUp === false;
    connectionUp = true;
    if (wasDown) fire(SCENE_TRIGGERS.CONNECTION_RESTORED, {});
  };
  const disconnectedListener = (reason) => {
    // The MQTT client retries every few seconds: fire once per outage.
    if (connectionUp === false) return;
    const wasUp = connectionUp === true;
    connectionUp = false;
    if (wasUp) fire(SCENE_TRIGGERS.CONNECTION_LOST, { reason: String(reason ?? '') });
  };
  bridge.on('connected', connectedListener);
  bridge.on('disconnected', disconnectedListener);

  // --- gateway_unresponsive / gateway_restored --------------------------------
  // The watchdog restarts tydom2mqtt at most every few minutes while it stays
  // silent: fire once per outage, and "restored" at its next live message.
  let gatewayDown = false;
  const restartListener = (reason) => {
    if (gatewayDown) return;
    gatewayDown = true;
    fire(SCENE_TRIGGERS.GATEWAY_UNRESPONSIVE, { reason: String(reason ?? '') });
  };
  const activityListener = () => {
    if (!gatewayDown) return;
    gatewayDown = false;
    fire(SCENE_TRIGGERS.GATEWAY_RESTORED, {});
  };
  watchdog?.on('restart', restartListener);
  bridge.on('activity', activityListener);

  // --- new_device -------------------------------------------------------------
  /** external ids of the devices already announced by tydom2mqtt */
  const announced = new Set();
  let baselineUntil = null;
  const baselineListener = () => {
    baselineUntil ??= now() + baselineMs;
  };
  bridge.on('connected', baselineListener);
  async function onDevices(devices) {
    const fresh = devices.filter((d) => !announced.has(d.external_id));
    for (const d of fresh) announced.add(d.external_id);
    if (baselineUntil === null || now() < baselineUntil || fresh.length === 0) return;
    const created = new Set((await gladys.getDevices()).map((d) => d.external_id));
    for (const d of fresh) {
      if (created.has(d.external_id)) continue;
      const tydomId = (d.params ?? []).find((p) => p.name === 'tydom_id')?.value ?? null;
      await fire(SCENE_TRIGGERS.NEW_DEVICE, { device_name: d.name, tydom_id: tydomId });
    }
  }
  const devicesListener = (devices) => {
    onDevices(devices).catch((err) => logger.warn(`new_device failed: ${err.message}`));
  };
  bridge.on('devices', devicesListener);

  // --- Actions ----------------------------------------------------------------
  gladys.onSceneAction(SCENE_ACTIONS.RESYNC, async () => {
    if (!bridge.connected) throw new Error('The MQTT broker is not connected');
    await bridge.requestResync();
    return { devices: bridge.buildDevices().length };
  });

  gladys.onSceneAction(SCENE_ACTIONS.SHUTTER_ORDER, async (fields) => {
    if (!ORDERS.includes(fields.order)) throw new Error(`Unknown order: ${fields.order}`);
    const device = (await gladys.getDevices()).find((d) => d.external_id === fields.shutter);
    if (!device) throw new Error('This shutter is not added in Gladys');
    const position = Number(fields.position);
    if (fields.order === 'position' && (fields.position == null || !Number.isFinite(position))) {
      throw new Error('Fill in the position (0-100) for the "Exact position" order');
    }
    const order = shutterOrder(device, fields.order, position);
    if (!order) throw new Error(`This shutter does not support the "${fields.order}" order`);
    if (!bridge.connected) throw new Error('The MQTT broker is not connected');
    await bridge.setValue(order.feature.external_id, order.value);
    return { order: fields.order };
  });

  async function deviceOf(externalId, what) {
    const device = (await gladys.getDevices()).find((d) => d.external_id === externalId);
    if (!device) throw new Error(`This ${what} is not added in Gladys`);
    return device;
  }

  function requireBroker() {
    if (!bridge.connected) throw new Error('The MQTT broker is not connected');
  }

  gladys.onSceneAction(SCENE_ACTIONS.SHUTTERS_ORDER, async (fields) => {
    if (!GROUP_ORDERS.includes(fields.order)) throw new Error(`Unknown order: ${fields.order}`);
    requireBroker();
    const shutters = selectShutters(await gladys.getDevices(), { devices: fields.shutters });
    const orders = shutters.map((d) => shutterOrder(d, fields.order)).filter(Boolean);
    if (orders.length === 0) throw new Error(`No shutter takes the "${fields.order}" order`);
    const results = await Promise.allSettled(
      orders.map((o) => bridge.setValue(o.feature.external_id, o.value)),
    );
    const sent = results.filter((r) => r.status === 'fulfilled').length;
    if (sent === 0) throw results[0].reason;
    return { shutters: sent };
  });

  gladys.onSceneAction(SCENE_ACTIONS.LIGHT_ORDER, async (fields) => {
    if (!LIGHT_ORDERS.includes(fields.order)) throw new Error(`Unknown order: ${fields.order}`);
    const device = await deviceOf(fields.light, 'light');
    const binary = featureOf(device, CATEGORIES.LIGHT, TYPES.LIGHT.BINARY);
    const brightness = featureOf(device, CATEGORIES.LIGHT, TYPES.LIGHT.BRIGHTNESS);
    let feature;
    let value;
    if (fields.order === 'brightness') {
      const level = Number(fields.brightness);
      if (fields.brightness == null || !Number.isFinite(level)) {
        throw new Error('Fill in the brightness (0-100) for the "Brightness" order');
      }
      feature = brightness;
      value = Math.round(Math.min(100, Math.max(0, level)));
    } else {
      feature = binary;
      value = fields.order === 'on' ? 1 : 0;
    }
    if (!feature) throw new Error(`This light does not support the "${fields.order}" order`);
    requireBroker();
    await bridge.setValue(feature.external_id, value);
    return { order: fields.order };
  });

  gladys.onSceneAction(SCENE_ACTIONS.SET_SETPOINT, async (fields) => {
    const device = await deviceOf(fields.thermostat, 'thermostat');
    const feature = featureOf(device, CATEGORIES.THERMOSTAT, TYPES.THERMOSTAT.TARGET_TEMPERATURE);
    if (!feature) throw new Error('This device has no target temperature');
    const wanted = Number(fields.temperature);
    if (fields.temperature == null || !Number.isFinite(wanted)) {
      throw new Error('Fill in the target temperature');
    }
    const step = feature.step || 0.5;
    const min = Number.isFinite(feature.min) ? feature.min : -Infinity;
    const max = Number.isFinite(feature.max) ? feature.max : Infinity;
    const value = Math.min(max, Math.max(min, Math.round(wanted / step) * step));
    requireBroker();
    await bridge.setValue(feature.external_id, value);
    return { temperature: value };
  });

  gladys.onSceneAction(SCENE_ACTIONS.GATE_PULSE, async (fields) => {
    const device = await deviceOf(fields.device, 'gate or door');
    const feature = featureOf(device, CATEGORIES.SWITCH, TYPES.SWITCH.BINARY);
    if (!feature) throw new Error('This device is not a Tydom gate or door');
    requireBroker();
    // Tydom gates and doors are impulse-driven: one order toggles them, the
    // Gladys state just follows.
    const value = lastValue(bridge, feature) === 1 ? 0 : 1;
    await bridge.setValue(feature.external_id, value);
  });

  return {
    stop() {
      bridge.off('state', stateListener);
      bridge.off('connected', connectedListener);
      bridge.off('disconnected', disconnectedListener);
      bridge.off('connected', baselineListener);
      bridge.off('activity', activityListener);
      bridge.off('devices', devicesListener);
      watchdog?.off('restart', restartListener);
    },
  };
}
