import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { TydomBridge } from '../src/tydom/bridge.js';
import { normalizeConfig } from '../src/config.js';
import { COVER_STATE } from '../src/tydom/mapping.js';
import { SCENE_ACTIONS, SCENE_TRIGGERS, registerScenes } from '../src/scenes.js';
import {
  climateConfig,
  coverBatteryConfig,
  coverConfig,
  gateConfig,
  lightConfig,
} from './fixtures/discovery.js';

const FIXTURES = [coverConfig, coverBatteryConfig, lightConfig, gateConfig, climateConfig];

function createFakeMqtt() {
  const client = new EventEmitter();
  client.connected = true;
  client.publications = [];
  client.subscribe = (_topics, _opts, cb) => cb?.(null);
  client.publish = (topic, payload, _opts, cb) => {
    client.publications.push({ topic, payload });
    cb?.(null);
  };
  client.end = () => {};
  client.receive = (topic, payload) =>
    client.emit(
      'message',
      topic,
      Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)),
    );
  return client;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

async function setup({ watchdog, baselineMs = 0, now } = {}) {
  const client = createFakeMqtt();
  const discovery = createFakeGladys();
  const probe = new TydomBridge(discovery, { debounceMs: 0, connect: () => client });
  probe.start(normalizeConfig({ mqtt_host: 'h' }));
  for (const f of FIXTURES) client.receive(f.topic, f.payload);
  await flush();
  const devices = probe.buildDevices().map((d) => ({ ...d, name: `${d.name} (Gladys)` }));
  probe.stop();

  const gladys = createFakeGladys({ devices });
  const bridge = new TydomBridge(gladys, { debounceMs: 0, connect: () => client });
  bridge.start(normalizeConfig({ mqtt_host: 'h' }));
  for (const f of FIXTURES) client.receive(f.topic, f.payload);
  await flush();
  const scenes = registerScenes(gladys, bridge, { watchdog, baselineMs, now });
  await gladys.connect();
  return { gladys, client, bridge, scenes, devices };
}

const batteryFeature = (devices) =>
  devices
    .flatMap((d) => d.features.map((f) => ({ d, f })))
    .find(({ f }) => f.category === 'battery-low' || f.category === 'battery');

test('connection_lost and connection_restored fire once per outage', async () => {
  const { gladys, bridge } = await setup();
  bridge.emit('connected');
  bridge.emit('disconnected', 'offline');
  bridge.emit('disconnected', 'offline');
  bridge.emit('connected');
  await flush();
  const events = gladys.fake.sceneEvents.map((e) => e.body?.key ?? e.key);
  assert.deepEqual(events, [SCENE_TRIGGERS.CONNECTION_LOST, SCENE_TRIGGERS.CONNECTION_RESTORED]);
});

test('battery_low fires on the transition to low, never on the first replay', async () => {
  const { gladys, bridge, devices } = await setup();
  const found = batteryFeature(devices);
  assert.ok(found, 'the fixtures carry a battery feature');
  const feature = { externalId: found.f.external_id, feature: found.f };
  bridge.recordValue(feature, 80);
  bridge.recordValue(feature, 10);
  bridge.recordValue(feature, 5);
  await flush();
  const events = gladys.fake.sceneEvents;
  assert.equal(events.length, 1);
  const body = events[0].body ?? events[0];
  assert.equal(body.key, SCENE_TRIGGERS.BATTERY_LOW);
  assert.equal(body.data.device, found.d.external_id);
  assert.equal(body.data.device_name, found.d.name);
  assert.equal(body.data.level, 10);
});

test('resync scene action asks tydom2mqtt to republish', async () => {
  const { gladys, client } = await setup();
  const ack = await gladys.fake.sceneAction(SCENE_ACTIONS.RESYNC, {});
  assert.equal(ack.success, true);
  assert.ok(ack.data.outputs.devices >= 1);
  assert.ok(client.publications.length >= 1);
  client.connected = false;
  const failed = await gladys.fake.sceneAction(SCENE_ACTIONS.RESYNC, {});
  assert.equal(failed.success, false);
});

test('shutter_order scene action drives a shutter', async () => {
  const { gladys, client, devices } = await setup();
  const shutter = devices.find((d) => d.features.some((f) => f.category === 'shutter'));
  const ack = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTER_ORDER, {
    shutter: shutter.external_id,
    order: 'close',
  });
  assert.equal(ack.success, true);
  assert.deepEqual(ack.data.outputs, { order: 'close' });
  assert.ok(client.publications.length >= 1);
  assert.equal(COVER_STATE.CLOSE !== undefined, true);

  const bad = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTER_ORDER, {
    shutter: shutter.external_id,
    order: 'position',
  });
  assert.equal(bad.success, false);
  const unknown = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTER_ORDER, {
    shutter: 'nope',
    order: 'open',
  });
  assert.equal(unknown.success, false);
});

const eventKeys = (gladys) => gladys.fake.sceneEvents.map((e) => e.body?.key ?? e.key);
const eventBody = (e) => e.body ?? e;
const byCategory = (devices, category) =>
  devices.find((d) => d.features.some((f) => f.category === category));
const featureOf = (device, category, type) =>
  device.features.find((f) => f.category === category && f.type === type);

test('gateway_unresponsive fires once per watchdog outage, gateway_restored after', async () => {
  const watchdog = new EventEmitter();
  const { gladys, bridge } = await setup({ watchdog });
  bridge.emit('activity');
  watchdog.emit('restart', 'tydom2mqtt does not answer');
  watchdog.emit('restart', 'tydom2mqtt does not answer');
  bridge.emit('activity');
  bridge.emit('activity');
  await flush();
  assert.deepEqual(eventKeys(gladys), [
    SCENE_TRIGGERS.GATEWAY_UNRESPONSIVE,
    SCENE_TRIGGERS.GATEWAY_RESTORED,
  ]);
  assert.equal(eventBody(gladys.fake.sceneEvents[0]).data.reason, 'tydom2mqtt does not answer');
});

test('new_device fires for a device announced after the baseline, not added in Gladys', async () => {
  let clock = 0;
  const { gladys, bridge, devices } = await setup({ baselineMs: 1000, now: () => clock });
  bridge.emit('connected');
  // Retained replay: part of the baseline.
  bridge.emit('devices', devices);
  clock = 2000;
  const known = devices[0];
  const fresh = {
    name: 'Volet chambre',
    external_id: known.external_id.replace(/[^:]+$/, '1699999999_1699999999'),
    features: [],
    params: [{ name: 'tydom_id', value: '1699999999_1699999999' }],
  };
  bridge.emit('devices', [...devices, fresh]);
  bridge.emit('devices', [...devices, fresh]);
  await flush();
  const events = gladys.fake.sceneEvents.filter(
    (e) => eventBody(e).key === SCENE_TRIGGERS.NEW_DEVICE,
  );
  assert.equal(events.length, 1);
  assert.deepEqual(eventBody(events[0]).data, {
    device_name: 'Volet chambre',
    tydom_id: '1699999999_1699999999',
  });
});

test('new_device stays silent during the baseline window', async () => {
  let clock = 0;
  const { gladys, bridge, devices } = await setup({ baselineMs: 1000, now: () => clock });
  bridge.emit('connected');
  bridge.emit('devices', devices.slice(0, 1));
  clock = 500;
  bridge.emit('devices', devices);
  await flush();
  assert.equal(gladys.fake.sceneEvents.length, 0);
});

test('shutters_order sends the order to every shutter, or to the chosen ones', async () => {
  const { gladys, client, devices } = await setup();
  const shutter = byCategory(devices, 'shutter');
  const all = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTERS_ORDER, { order: 'close' });
  assert.equal(all.success, true);
  assert.deepEqual(all.data.outputs, { shutters: 1 });
  assert.equal(client.publications.at(-1).payload, 'DOWN');

  const chosen = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTERS_ORDER, {
    shutters: [shutter.external_id],
    order: 'open',
  });
  assert.equal(chosen.success, true);
  assert.equal(client.publications.at(-1).payload, 'UP');

  const none = await gladys.fake.sceneAction(SCENE_ACTIONS.SHUTTERS_ORDER, {
    shutters: ['nope'],
    order: 'open',
  });
  assert.equal(none.success, false);
});

test('light_order turns a light on, off and sets its brightness', async () => {
  const { gladys, client, devices } = await setup();
  const light = byCategory(devices, 'light');
  const off = await gladys.fake.sceneAction(SCENE_ACTIONS.LIGHT_ORDER, {
    light: light.external_id,
    order: 'off',
  });
  assert.equal(off.success, true);
  assert.deepEqual(client.publications.at(-1), {
    topic: lightConfig.payload.command_topic,
    payload: 'OFF',
  });
  const dim = await gladys.fake.sceneAction(SCENE_ACTIONS.LIGHT_ORDER, {
    light: light.external_id,
    order: 'brightness',
    brightness: 40,
  });
  assert.equal(dim.success, true);
  assert.deepEqual(client.publications.at(-1), {
    topic: lightConfig.payload.brightness_command_topic,
    payload: '40',
  });
  const missing = await gladys.fake.sceneAction(SCENE_ACTIONS.LIGHT_ORDER, {
    light: light.external_id,
    order: 'brightness',
  });
  assert.equal(missing.success, false);
  const notLight = await gladys.fake.sceneAction(SCENE_ACTIONS.LIGHT_ORDER, {
    light: byCategory(devices, 'shutter').external_id,
    order: 'on',
  });
  assert.equal(notLight.success, false);
});

test('set_setpoint rounds and clamps the target temperature', async () => {
  const { gladys, client, devices } = await setup();
  const thermostat = byCategory(devices, 'thermostat');
  const ack = await gladys.fake.sceneAction(SCENE_ACTIONS.SET_SETPOINT, {
    thermostat: thermostat.external_id,
    temperature: 19.3,
  });
  assert.equal(ack.success, true);
  assert.deepEqual(ack.data.outputs, { temperature: 19.5 });
  assert.deepEqual(client.publications.at(-1), {
    topic: climateConfig.payload.temperature_command_topic,
    payload: '19.5',
  });
  const max = featureOf(thermostat, 'thermostat', 'target-temperature').max;
  const high = await gladys.fake.sceneAction(SCENE_ACTIONS.SET_SETPOINT, {
    thermostat: thermostat.external_id,
    temperature: 80,
  });
  assert.equal(high.data.outputs.temperature, max);
  const wrong = await gladys.fake.sceneAction(SCENE_ACTIONS.SET_SETPOINT, {
    thermostat: byCategory(devices, 'light').external_id,
    temperature: 20,
  });
  assert.equal(wrong.success, false);
});

test('gate_pulse sends one impulse to a gate', async () => {
  const { gladys, client, devices } = await setup();
  const gate = byCategory(devices, 'switch');
  const ack = await gladys.fake.sceneAction(SCENE_ACTIONS.GATE_PULSE, {
    device: gate.external_id,
  });
  assert.equal(ack.success, true);
  assert.deepEqual(client.publications.at(-1), {
    topic: gateConfig.payload.command_topic,
    payload: 'TOGGLE',
  });
  client.connected = false;
  const offline = await gladys.fake.sceneAction(SCENE_ACTIONS.GATE_PULSE, {
    device: gate.external_id,
  });
  assert.equal(offline.success, false);
});
