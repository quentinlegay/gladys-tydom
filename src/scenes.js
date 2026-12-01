// -----------------------------------------------------------------------------
// Scene triggers and scene actions of the Tydom integration (manifest
// `scene_triggers` and `scene_actions`).
//
// Triggers (fired with `publishSceneEvent`, once per transition):
//   - battery_low         a device battery went low;
//   - connection_lost     the MQTT broker of tydom2mqtt became unreachable;
//   - connection_restored it is reachable again.
//
// Actions (`onSceneAction`):
//   - resync        asks tydom2mqtt to republish every device;
//   - shutter_order open / stop / close / exact position of one shutter.
// -----------------------------------------------------------------------------

import {
  DEVICE_FEATURE_CATEGORIES as CATEGORIES,
  DEVICE_FEATURE_TYPES as TYPES,
  createLogger,
} from '@gladysassistant/integration-sdk';
import { BATTERY_LOW, shutterOrder } from './widgets.js';

const logger = createLogger({ name: 'scenes' });

export const SCENE_TRIGGERS = {
  BATTERY_LOW: 'battery_low',
  CONNECTION_LOST: 'connection_lost',
  CONNECTION_RESTORED: 'connection_restored',
};

export const SCENE_ACTIONS = {
  RESYNC: 'resync',
  SHUTTER_ORDER: 'shutter_order',
};

const ORDERS = ['open', 'stop', 'close', 'position'];

function featureOf(device, category, type) {
  return (device.features ?? []).find((f) => f.category === category && f.type === type);
}

/**
 * Wire the scene triggers and actions to the bridge.
 * @returns {{ stop: () => void }}
 */
export function registerScenes(gladys, bridge) {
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

  return {
    stop() {
      bridge.off('state', stateListener);
      bridge.off('connected', connectedListener);
      bridge.off('disconnected', disconnectedListener);
    },
  };
}
